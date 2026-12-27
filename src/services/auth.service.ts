import httpStatus from "http-status";
import {BigNumber} from "ethers";
import {AuthSignatureRequest, Prisma} from "@prisma/client";
import {ApiError, isErc6492Signature, SimulatedCall, validateSIWEMessage,} from "../utils";
import {prisma} from "../config/prisma-client";
import {Configuration} from "../config/config-manager";
import {ModuleSelection, Network} from "../models/network";
import {Alerts} from "../models/alert/alerts";
import {Signers} from "../models/signer/signers";
import {MessageStatements, OTP_VALIDITY_MINUTES} from "../utils/constants";
import {LookupAccount, lookupAccounts} from "../utils/account-lookup";
import {
  AccountMetadata,
  mergeAccountMetadata,
  pendingRegistrationMetadata,
  splitPendingRegistrationMetadata,
  storedAccountMetadata,
} from "../utils/account-metadata";
import {guardianSetupReads, resolveInitData} from "../utils/account-init-data";
import {
  EXPIRED,
  INVALID_CHALLENGE,
  TOO_MANY_TRIES,
  VERIFICATION_MAX_TRIES,
  VerificationRejection,
  challengeClosed,
  refusedTry,
} from "../utils/target-verification";
import {
  SIGNATURE_REQUEST_MAX_PER_WINDOW,
  SignatureRequestRefusal,
  signatureRequestLockKey,
  signatureRequestRefusal,
  signatureRequestWindowStart,
} from "../utils/signature-request-limits";
import {checkRecoveryModule} from "./recovery-modules.service";
import {requireVerifiedTarget} from "./verification.service";
import logger from "../utils/logger";

const log = logger.child({ component: "auth" });

// How many times a metadata write reads the row again after finding it changed (or created) by another write.
const ACCOUNT_METADATA_WRITE_ATTEMPTS = 3;

// The metadata of an account on a chain (src/utils/account-metadata.ts), one AuthAccountMetadata row shared by its
// registrations there. A write replaces the app's keys whole with `sent` (undefined: kept as stored), keeps the
// service's reserved keys, and sets those of `service` (the init data a registration keeps, src/utils/account-init-data.ts)
// (mergeAccountMetadata); the row is deleted when nothing is left. No transaction: the row is changed only if it is the
// row read (its id) and its updatedAt is still the one read (a conditional updateMany, as in verification.service.ts),
// so a write made in between is merged, not lost: the row is read again. Returns the object as stored. The object, its
// keys and its values are never logged: log lines carry metadataEntries, the number of entries sent, and initData.
const writeAccountMetadata = async (
  account: string,
  chainId: number,
  sent: AccountMetadata | undefined,
  service: AccountMetadata = {},
): Promise<AccountMetadata> => {
  account = account.toLowerCase();
  for (let attempt = 0; attempt < ACCOUNT_METADATA_WRITE_ATTEMPTS; attempt++) {
    const row = await prisma.authAccountMetadata.findFirst({
      where: {account, chainId},
      select: {id: true, metadata: true, updatedAt: true},
    });
    const merged = mergeAccountMetadata(storedAccountMetadata(row?.metadata), sent, service);
    const empty = Object.keys(merged).length === 0;
    if (!row) {
      if (empty) return merged;
      try {
        await prisma.authAccountMetadata.create({data: {account, chainId, metadata: merged}});
        return merged;
      } catch (e) {
        // created by another write in between (email and phone registered in parallel): merge into it
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") continue;
        throw e;
      }
    }
    // the id too: a row deleted and created again in between can have the same updatedAt
    const unchanged = {id: row.id, account, chainId, updatedAt: row.updatedAt};
    // set, and later than the value read even within the same millisecond, so that every write changes it
    const updatedAt = new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1));
    const {count} = empty
      ? await prisma.authAccountMetadata.deleteMany({where: unchanged})
      : await prisma.authAccountMetadata.updateMany({where: unchanged, data: {metadata: merged, updatedAt}});
    if (count === 1) return merged;
  }
  throw new Error("account metadata not written: it kept changing while being written");
};

const readAccountMetadata = async (account: string, chainId: number): Promise<AccountMetadata> => {
  const row = await prisma.authAccountMetadata.findFirst({
    where: {account: account.toLowerCase(), chainId},
    select: {metadata: true},
  });
  return storedAccountMetadata(row?.metadata);
};

// The log field for metadata that was sent or written: its number of entries, never the object.
const metadataLogFields = (metadata?: AccountMetadata) => metadata === undefined ? {} : {metadataEntries: Object.keys(metadata).length};

// The address of the network's guardian, which a registration is bound to (and a sponsored deployment checks for).
export const registrationGuardian = (network: Network) => Signers.instance().getSigner(network.guardian!)!.signer();

// A code that is refused: wrong, expired, or sent to a challenge that takes no more codes (the rules and the answers
// are those of src/utils/target-verification.ts).
const challengeRefused = (rejection: VerificationRejection) => new ApiError(rejection.status, rejection.message);

// The registration that /submit (after its code) and register (with a verifiedTargetToken) create. Both then log it and
// write the account's metadata when some was sent (left out, the stored one is kept) or init data is kept (the reserved
// keys _factory / _factoryData, src/utils/account-init-data.ts). The registration comes first: a
// request that stops in between leaves a registration with its previous metadata, never metadata without a
// registration.
const storeRegistration = (guardian: string, account: string, chainId: number, channel: string, target: string) => {
  return prisma.authRegistration.create(
    {
      data: {
        account: account.toLowerCase(),
        chainId,
        channel,
        target,
        guardian
      }
    }
  );
};

export const createRegistration = async (
  account: string,
  chainId: number,
  channel: string,
  target: string,
  message: string,
  signature: string,
  verifiedTargetToken?: string,
  metadata?: AccountMetadata,
): Promise<{challengeId: string} | {registrationId: string, guardianAddress: string}> => {
  const network = Network.instances.get(chainId.toString())!;
  if (!network.guardian){
    throw new ApiError(httpStatus.BAD_REQUEST, `Recovery Guardian is not enabled on this network`);
  }
  const alertChannel = Alerts.instance().getAlertChannel(network.alert ?? "", channel);
  if (!alertChannel){
    throw new ApiError(httpStatus.BAD_REQUEST, `Target channel '${channel}' is not supported on this network`);
  }
  //
  const sanitizedTarget = await alertChannel.sanitizeTarget(target);
  if (!sanitizedTarget) {
    throw new ApiError(httpStatus.FORBIDDEN, `Target is not compatible with the '${channel}' channel`);
  }
  // A token is checked before the SIWE message: a refused token leaves the nonce free (the same signed message can be
  // sent again without the token) and costs no RPC call. It never replaces the account's signature.
  const verification = verifiedTargetToken === undefined
    ? undefined
    : await requireVerifiedTarget(verifiedTargetToken, "register", {channel, target: sanitizedTarget});
  //
  let statement = MessageStatements["auth-register"];
  statement = statement.replace("{{target}}", target);
  statement = statement.replace("{{channel}}", channel);
  // When init data may be kept (options.counterfactualAccounts.storeInitData), a wrapped signature also asks whether
  // deploying the account installs the guardian, in the same simulation as the signature check (no extra eth_call).
  const {storeInitData} = Configuration.instance().counterfactualAccounts;
  const moduleAddresses = network.modules.map((module) => module.address);
  let reads: SimulatedCall[] | undefined;
  if (storeInitData !== "never" && isErc6492Signature(signature)) {
    reads = guardianSetupReads(account, await registrationGuardian(network), moduleAddresses);
  }
  // the account signs; an ERC-6492-wrapped signature of an account that is not deployed yet is verified in simulation
  const siwe = reads === undefined
    ? await validateSIWEMessage(message, account, chainId, statement, signature)
    : await validateSIWEMessage(message, account, chainId, statement, signature, reads);
  const counterfactual = siwe.counterfactual;
  //
  target = sanitizedTarget;
  const existingRegistration = await prisma.authRegistration.findFirst({
    where: {
      account: {equals: account.toLowerCase()},
      chainId: {equals: chainId},
      channel: {equals: channel},
      target: {equals: target.toLowerCase()},
    }
  });
  // the deployment call of an undeployed account, when the policy keeps it ({} otherwise; keeping nothing removes nothing)
  const initData = resolveInitData(storeInitData, siwe, moduleAddresses);
  const keepsInitData = Object.keys(initData.entries).length > 0;
  if (existingRegistration){
    // Still a 409. With a verified target, the init data the request carries is stored first, behind the same account
    // signature and verified target as a new registration: a register with a token has no pending request to keep it
    // when the write below fails, so the register sent again is what stores it. It needs a newly signed message: the
    // first one's nonce stays used once its signature was verified.
    if (verification && keepsInitData) {
      await writeAccountMetadata(account, chainId, undefined, initData.entries);
      log.info(
        {
          registrationId: existingRegistration.id, account: existingRegistration.account, chainId, channel,
          verificationId: verification.verificationId, accountDeployed: !counterfactual, ...initData.log,
        },
        "auth registration init data stored"
      );
    }
    throw new ApiError(httpStatus.CONFLICT, `An active registration already exists for ${account} on chainId ${chainId} on the '${channel}' channel`);
  }
  //
  if (verification) {
    // the target was verified: no second code
    const registration = await storeRegistration(await registrationGuardian(network), account, chainId, channel, target);
    log.info(
      {
        registrationId: registration.id, account: registration.account, chainId, channel, verification: "token",
        verificationId: verification.verificationId, accountDeployed: !counterfactual, ...metadataLogFields(metadata),
        ...initData.log,
      },
      "auth registration created"
    );
    // after the line above: a failed write answers 500, and the registration it leaves is in the log; the register
    // sent again then stores the init data (the 409 above), and the app sets its own keys with POST /v1/auth/metadata
    if (metadata !== undefined || keepsInitData) {
      await writeAccountMetadata(account, chainId, metadata, initData.entries);
    }
    return {registrationId: registration.id, guardianAddress: registration.guardian};
  }
  //
  const [challenge, challengeHash] = await alertChannel.generateChallenge(account.toLowerCase());
  await alertChannel.sendMessage("authRegistrationOtp", target, {
    otp: challenge,
    account,
    chainId,
    expiresInMinutes: OTP_VALIDITY_MINUTES,
  });
  //
  let authRegistrationRequest = await prisma.authRegistrationRequest.create(
    {
      data: {
        account: account.toLowerCase(),
        chainId,
        channel,
        target,
        // kept until /submit creates the registration, with the init data kept (null when there is neither)
        metadata: pendingRegistrationMetadata(metadata, initData.entries),
        challengeHash,
        verified: false,
        tries: 0,
        expiresAt: new Date(Date.now() + OTP_VALIDITY_MINUTES*60*1000)
      }
    }
  );
  // the target (email / phone number) and the OTP are never logged
  log.info(
    {
      challengeId: authRegistrationRequest.id, account: account.toLowerCase(), chainId, channel, accountDeployed: !counterfactual,
      ...metadataLogFields(metadata), ...initData.log,
    },
    "auth registration requested"
  );
  return {challengeId: authRegistrationRequest.id};
};

export const submitRegistrationChallenge = async (challengeId: string, challenge: string) => {
  const registrationRequest = await prisma.authRegistrationRequest.findFirst({where: {id: {equals: challengeId}}});
  if (!registrationRequest){
    throw new ApiError(httpStatus.NOT_FOUND, `challengeId not found`);
  }
  // the metadata sent with register, if any (undefined: none was sent), and the init data register kept
  const {sent: pendingMetadata, service: pendingInitData} = splitPendingRegistrationMetadata(registrationRequest.metadata);
  const initDataPending = Object.keys(pendingInitData).length > 0;
  const initDataLogFields = initDataPending ? {initData: "kept"} : {};
  //
  const network = Network.instances.get(registrationRequest.chainId.toString())!;
  if (!network.guardian){
    throw new ApiError(httpStatus.BAD_REQUEST, `Recovery Guardian is not enabled on this network`);
  }
  const alertChannel = Alerts.instance().getAlertChannel(network.alert ?? "", registrationRequest.channel);
  if (!alertChannel){
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, `Channel '${registrationRequest.channel}' no longer exists, please contact support`);
  }
  // read before the try is counted, so that a signer that fails uses up no try, and before the claim below, so that
  // only the lookup and the insert stand between the claim and the registration
  const guardian = await registrationGuardian(network);
  //
  const currentDate = new Date(Date.now());
  // The try is counted before the code is checked, by one conditional update (as in verification.service.ts): each
  // update is atomic, so however many submits arrive at once, at most VERIFICATION_MAX_TRIES wrong codes are checked
  // per challenge. `verified` is not part of the condition: a verified challenge takes its code again until it
  // expires (the same code sent again after a failed response).
  const counted = await prisma.authRegistrationRequest.updateMany({
    data: {tries: {increment: 1}},
    where: {id: registrationRequest.id, expiresAt: {gt: currentDate}, tries: {lt: VERIFICATION_MAX_TRIES}}
  });
  if (counted.count === 0) {
    const current = await prisma.authRegistrationRequest.findUnique({where: {id: registrationRequest.id}});
    throw challengeRefused((current ?? registrationRequest).expiresAt <= currentDate ? EXPIRED : TOO_MANY_TRIES);
  }
  //
  const validChallenge = await alertChannel.verifyChallenge(
    challenge,
    registrationRequest.challengeHash,
    registrationRequest.account.toLowerCase()
  );
  if (!validChallenge){
    // the try stays counted
    throw challengeRefused(INVALID_CHALLENGE);
  }
  // Only the submit that turns `verified` from false to true creates the registration (a conditional updateMany, as in
  // verification.service.ts): two submits at once, or the same code sent again after a failed response, never make two.
  // The try counted for the right code is taken back, with the claim or on its own, so tries count wrong codes (plus
  // a try while its code is being checked).
  const {count: firstSubmit} = await prisma.authRegistrationRequest.updateMany({
    data: {verified: true, verifiedAt: currentDate, tries: {decrement: 1}},
    where: {id: registrationRequest.id, verified: false}
  });
  if (firstSubmit === 0) {
    await prisma.authRegistrationRequest.update({
      data: {tries: {decrement: 1}},
      where: {id: registrationRequest.id}
    });
  }
  // The account's registration of this target on the chain, when there is one already: the one this challenge created
  // (its code sent again), or one made meanwhile through another challenge or a verifiedTargetToken (only register
  // checks for a registration, before the code is sent). It is answered, and no second one is created.
  let registration;
  let created = false;
  try {
    registration = await prisma.authRegistration.findFirst({
      where: {
        account: registrationRequest.account,
        chainId: registrationRequest.chainId,
        channel: registrationRequest.channel,
        target: registrationRequest.target,
      }
    });
    if (!registration && firstSubmit === 1) {
      registration = await storeRegistration(
        guardian,
        registrationRequest.account,
        registrationRequest.chainId,
        registrationRequest.channel,
        registrationRequest.target,
      );
      created = true;
    }
  } catch (error) {
    // Neither found nor created: the submit that made the claim gives it back, so that the same code can be sent
    // again. If that fails too, the request stays verified without a registration, and the target is registered again
    // with a new code.
    if (firstSubmit === 1) {
      try {
        await prisma.authRegistrationRequest.updateMany({
          data: {verified: false, verifiedAt: null},
          where: {id: registrationRequest.id, verified: true}
        });
      } catch (err) {
        log.warn({ challengeId: registrationRequest.id, err }, "registration challenge not released");
      }
    }
    throw error;
  }
  if (!registration) {
    // Submitted before, and no registration: it was deleted since, or the first submit has not created it yet (or
    // stopped before it did). The target is then registered again, with a new code.
    throw new ApiError(httpStatus.BAD_REQUEST, `challengeId already verified`);
  }
  if (created) {
    log.info(
      {
        registrationId: registration.id, account: registration.account, chainId: registration.chainId, channel: registration.channel, verification: "otp",
        ...metadataLogFields(pendingMetadata), ...initDataLogFields,
      },
      "auth registration created"
    );
  } else {
    log.info(
      {
        challengeId: registrationRequest.id, registrationId: registration.id, account: registration.account, chainId: registration.chainId,
        channel: registration.channel, ...metadataLogFields(pendingMetadata), ...initDataLogFields,
      },
      firstSubmit === 1 ? "auth registration already exists" : "auth registration submitted again"
    );
  }
  // The metadata sent with register and the init data it kept: written after the registration, and cleared once
  // written, not before. A submit that fails here keeps them on the request, and the same code sent again stores them.
  if (pendingMetadata !== undefined || initDataPending) {
    await writeAccountMetadata(registration.account, registration.chainId, pendingMetadata, pendingInitData);
    try {
      await prisma.authRegistrationRequest.update({
        data: {metadata: Prisma.DbNull},
        where: {id: registrationRequest.id}
      });
    } catch (err) {
      log.warn({ challengeId: registrationRequest.id, err }, "pending registration metadata not cleared");
    }
  }
  //
  return [registration.id, registration.guardian];
};

export const fetchRegistrations = async (account: string, chainId: number, message: string, signature: string) => {
  //
  let statement = MessageStatements["auth-fetch"];
  await validateSIWEMessage(message, account, chainId, statement, signature);
  //
  const registrations = await prisma.authRegistration.findMany({
    where: {
      account: {equals: account.toLowerCase()},
      chainId: {equals: chainId},
    },
    select: {
      id: true,
      channel: true,
      target: true
    }
  });
  // read from a registration only: a metadata row left without one is never returned
  const metadata = registrations.length > 0 ? await readAccountMetadata(account, chainId) : {};
  return {registrations, metadata};
};

export const deleteRegistration = async (registrationId: string, message: string, signature: string) => {
  const authRegistration = await prisma.authRegistration.findFirst({where: {id: {equals: registrationId},}});
  if (!authRegistration){
    throw new ApiError(httpStatus.NOT_FOUND, `Could not find registration with this id`);
  }
  //
  let statement = MessageStatements["auth-delete"];
  statement = statement.replace("{{id}}", authRegistration.id);
  await validateSIWEMessage(message, authRegistration.account, authRegistration.chainId, statement, signature);
  // The account's metadata on this chain, reserved keys included, goes with its last registration there, and first: a
  // request that stops in between leaves a registration without metadata, never metadata without a registration.
  const where = {account: authRegistration.account.toLowerCase(), chainId: authRegistration.chainId};
  const registrationCount = await prisma.authRegistration.count({where});
  if (registrationCount <= 1) {
    await prisma.authAccountMetadata.deleteMany({where});
  }
  //
  await prisma.authRegistration.delete({
    where: {id: registrationId}
  });
  // And again once it is gone: two deletes at once each count the other's registration above and leave the metadata to
  // it, and a metadata write can land in between. The registration is deleted either way, so a failure here is logged.
  try {
    if (await prisma.authRegistration.count({where}) === 0) {
      await prisma.authAccountMetadata.deleteMany({where});
    }
  } catch (err) {
    log.warn({ ...where, err }, "account metadata not removed with the last registration");
  }
  return true;
};

// POST /v1/auth/metadata: replaces the app's metadata of an account on a chain ({} removes it; the service's reserved
// keys stay), signed by the account. The SIWE check comes before the registration check, so the endpoint does not tell
// an unsigned caller whether an account is registered. No guardian check: the metadata stays editable if the network's
// guardian is removed from the config.
export const setAccountMetadata = async (
  account: string,
  chainId: number,
  metadata: AccountMetadata,
  message: string,
  signature: string,
): Promise<AccountMetadata> => {
  const statement = MessageStatements["auth-metadata"];
  // the account signs; an ERC-6492-wrapped signature of an account that is not deployed yet is verified in simulation
  const {counterfactual} = await validateSIWEMessage(message, account, chainId, statement, signature);
  //
  account = account.toLowerCase();
  const registrationCount = await prisma.authRegistration.count({where: {account, chainId}});
  if (registrationCount === 0) {
    throw new ApiError(httpStatus.NOT_FOUND, `No registrations found for this account on this chainId`);
  }
  const stored = await writeAccountMetadata(account, chainId, metadata);
  log.info(
    { account, chainId, metadataEntries: Object.keys(metadata).length, accountDeployed: !counterfactual },
    "auth account metadata updated"
  );
  // as stored: with the service's reserved keys, if any
  return stored;
};

// The accounts registered with the target a verifiedTargetToken proves (POST /v1/auth/accounts), with when each was
// first registered and its metadata; the rule is in src/utils/account-lookup.ts. It can be called again while the token
// lives. Neither the target, the accounts found nor their metadata are logged.
export const listAccounts = async (verifiedTargetToken: string): Promise<LookupAccount[]> => {
  const {verificationId, channel, target} = await requireVerifiedTarget(verifiedTargetToken, "lookup");
  // Registrations as stored: no on-chain check (the guardian may have been removed since).
  const registrations = await prisma.authRegistration.findMany({
    where: {channel, target, chainId: {in: Network.supportedChainIds}},
    select: {account: true, chainId: true, createdAt: true},
  });
  // the metadata of the accounts found, in one query
  const metadataRows = registrations.length === 0 ? [] : await prisma.authAccountMetadata.findMany({
    where: {
      account: {in: [...new Set(registrations.map(({account}) => account.toLowerCase()))]},
      chainId: {in: Network.supportedChainIds},
    },
    select: {account: true, chainId: true, metadata: true},
  });
  const accounts = lookupAccounts(registrations, Network.supportedChainIds, metadataRows);
  log.info({ verificationId, channel, accountCount: accounts.length }, "account lookup completed");
  return accounts;
};

// The limits on signature requests hold under parallel requests because the read that admits a request and the row it
// creates are made in one transaction holding a Postgres advisory lock (this class, a key of the account and chain, as
// the sponsored deployment does per chain). The lock is held for one read and one write; the chain checks run before
// it. The transaction is pinned to READ COMMITTED, whatever the database's default: each statement after the lock must
// see what the previous holder committed. Under REPEATABLE READ or SERIALIZABLE the snapshot is taken by the first
// statement, the lock itself, before the lock is granted, so the read misses the previous holder's request and the
// limits fail.
const SIGNATURE_REQUEST_LOCK_CLASS = 0x53494752;
const SIGNATURE_REQUEST_TRANSACTION = {maxWait: 5_000, timeout: 10_000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted};

// Whether the limits refuse a new signature request for the account on the chain at `now`, from its latest requests.
const signatureRequestRefusalAt = async (db: Prisma.TransactionClient, account: string, chainId: number, now: Date) => {
  const latest = await db.authSignatureRequest.findMany({
    where: {account, chainId, createdAt: {gte: signatureRequestWindowStart(now)}},
    orderBy: {createdAt: "desc"},
    take: SIGNATURE_REQUEST_MAX_PER_WINDOW,
    select: {createdAt: true},
  });
  return signatureRequestRefusal(latest.map(({createdAt}) => createdAt), now);
};

const signatureRequestRefused = (account: string, chainId: number, {limit, retryAfterSeconds}: SignatureRequestRefusal) => {
  log.warn(
    { account, chainId, limit, retryAfterSeconds, statusCode: httpStatus.TOO_MANY_REQUESTS },
    "signature request refused"
  );
  return new ApiError(
    httpStatus.TOO_MANY_REQUESTS,
    limit === "cooldown"
      ? `A signature was just requested for this account, try again in a minute`
      : `Too many signature requests for this account, try again later`,
    true,
    "",
    {reason: `signature-request-${limit}`, retryAfterSeconds},
  );
};

// A code refused for a signature request: logged with the account, since wrong codes on a recovery are what an
// operator looks for (the code and the target are never logged).
const signatureChallengeRefused = (
  request: {id: string, account: string, chainId: number},
  challenge: {id: string, channel: string},
  rejection: VerificationRejection,
) => {
  const fields = {
    requestId: request.id, challengeId: challenge.id, account: request.account, chainId: request.chainId,
    channel: challenge.channel, statusCode: rejection.status,
  };
  if (rejection === TOO_MANY_TRIES) {
    log.warn(fields, "signature challenge out of tries");
  } else {
    log.info(fields, "signature challenge refused");
  }
  return challengeRefused(rejection);
};

export const requestSignature = async (
  account: string,
  newOwners: string[],
  newThreshold: number,
  chainId: number,
  {module: recoveryModule}: ModuleSelection,
) => {
  const network = Network.instances.get(chainId.toString())!;
  if (!network.guardian){
    throw new ApiError(httpStatus.BAD_REQUEST, `Recovery Guardian is not enabled on this network`);
  }
  const signer = Signers.instance().getSigner(network.guardian)!;
  const guardianAddress = (await signer.signer()).toLowerCase();
  account = account.toLowerCase();
  newOwners = newOwners.map((e) => e.toLowerCase());
  //
  const accountRegistrations = await prisma.authRegistration.findMany({
    where: {
      account: {equals: account},
      chainId
    }
  });
  if (accountRegistrations.length == 0){
    throw new ApiError(httpStatus.BAD_REQUEST, `No registrations found for this account on this chainId`);
  }
  // An early look at the limits (src/utils/signature-request-limits.ts), which only spares the chain calls below for an
  // account that is over them; the count that admits a request is made under the account's lock, further down.
  const refusedEarly = await signatureRequestRefusalAt(prisma, account, chainId, new Date());
  if (refusedEarly) {
    throw signatureRequestRefused(account, chainId, refusedEarly);
  }
  const guardians = await checkRecoveryModule(network, recoveryModule, account, newOwners);
  if (!guardians.includes(guardianAddress)){
    throw new ApiError(httpStatus.BAD_REQUEST, `This account has not set '${guardianAddress}' as a guardian`);
  }
  const recoveryNonce: BigNumber = await recoveryModule.contract.nonce(account);
  //
  const requiredVerifications = Math.floor(accountRegistrations.length/2)+1;
  // The request is admitted and created in one transaction holding the account's advisory lock, so parallel requests
  // for an account, in any number of processes on the database, cannot all pass the limits: each sees the ones
  // admitted before it. A request refused there writes nothing, and no code is made or sent for it.
  let admission: {request: AuthSignatureRequest} | {refusal: SignatureRequestRefusal};
  try {
    admission = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(${SIGNATURE_REQUEST_LOCK_CLASS}::integer, ${signatureRequestLockKey(account, chainId)}::integer)`;
      // the time the limits are counted at is the request's own, so the next holder of the lock counts it
      const createdAt = new Date();
      const refusal = await signatureRequestRefusalAt(tx, account, chainId, createdAt);
      if (refusal) return {refusal};
      const request = await tx.authSignatureRequest.create({
        data: {
          account,
          newOwners,
          newThreshold,
          chainId,
          nonce: recoveryNonce.toBigInt(),
          requiredVerifications,
          moduleAddress: recoveryModule.address,
          createdAt,
        }
      });
      return {request};
    }, SIGNATURE_REQUEST_TRANSACTION);
  } catch (error) {
    // the lock or a connection was not had in time
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2028") {
      log.warn({ account, chainId, err: error }, "signature request not admitted in time");
      throw new ApiError(httpStatus.SERVICE_UNAVAILABLE, `The signature request could not be made right now, try again`);
    }
    throw error;
  }
  if ("refusal" in admission) {
    throw signatureRequestRefused(account, chainId, admission.refusal);
  }
  const authSignatureRequest = admission.request;
  const auths: {challengeId: string, channel: string, target: string}[] = [];
  let deleteRequest: [boolean, string] = [false, ""];
  for (const registration of accountRegistrations){
    const alertChannel = Alerts.instance().getAlertChannel(network.alert ?? "", registration.channel);
    if (!alertChannel){
      deleteRequest = [true, `Channel '${registration.channel}' is no longer supported on this network, please contact support`];
      break;
    }
    const [challenge, challengeHash] = await alertChannel.generateChallenge(account);
    const signatureRequestVerification = await prisma.signatureRequestVerification.create({
      data: {
        channel: registration.channel,
        target: registration.target,
        challengeHash,
        verified: false,
        tries: 0,
        expiresAt: new Date(Date.now() + OTP_VALIDITY_MINUTES*60*1000),
        authSignatureRequestId: authSignatureRequest.id,
      }
    });
    alertChannel.sendMessage("signatureRequestOtp", registration.target, {
      otp: challenge,
      account,
      chainId,
      newOwners,
      newThreshold,
      expiresInMinutes: OTP_VALIDITY_MINUTES,
    });
    auths.push({
      challengeId: signatureRequestVerification.id,
      channel: registration.channel,
      target: await alertChannel.maskTarget(registration.target),
    })
  }
  if (deleteRequest[0]){
    throw new ApiError(httpStatus.BAD_REQUEST, deleteRequest[1]);
  }
  return {
    requestId: authSignatureRequest.id,
    requiredVerifications,
    auths,
  };
};

export const submitSignatureRequestChallenge = async (requestId: string, challengeId: string, challenge: string) => {
  const signatureRequest = await prisma.authSignatureRequest.findFirst({where: {id: {equals: requestId}}});
  if (!signatureRequest){
    throw new ApiError(httpStatus.NOT_FOUND, `requestId not found`);
  }
  //
  const network = Network.instances.get(signatureRequest.chainId.toString())!;
  if (!network.guardian){
    throw new ApiError(httpStatus.BAD_REQUEST, `Recovery Guardian is not enabled on this network`);
  }
  const challengeRequest = await prisma.signatureRequestVerification.findFirst({
    where: {
      id: {equals: challengeId},
      authSignatureRequestId: {equals: requestId},
    }
  });
  if (!challengeRequest){
    throw new ApiError(httpStatus.NOT_FOUND, `challengeId not found for this requestId`);
  }
  //
  const alertChannel = Alerts.instance().getAlertChannel(network.alert ?? "", challengeRequest.channel);
  if (!alertChannel){
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, `Channel '${challengeRequest.channel}' no longer exists, please contact support`);
  }
  // A challenge that takes no more codes (verified, expired, out of tries) is refused here, before the chain call
  // below: submits to a dead challenge cost one read. The conditional update further down is what decides.
  const readAt = new Date();
  if (challengeClosed(challengeRequest, readAt)){
    throw signatureChallengeRefused(signatureRequest, challengeRequest, refusedTry(challengeRequest, readAt));
  }
  // The module saved on the request: a signature for another module would look valid but never verify on chain.
  const recoveryModule = network.requireRequestModule(signatureRequest.moduleAddress);
  const signer = Signers.instance().getSigner(network.guardian)!;
  const guardianAddress = (await signer.signer()).toLowerCase();
  const isGuardianEnabled = await recoveryModule.contract.isGuardian(signatureRequest.account, guardianAddress);
  if (!isGuardianEnabled){
    throw new ApiError(httpStatus.BAD_REQUEST, `This account has not set '${guardianAddress}' as a guardian`);
  }
  // The try is counted before the code is checked, by one conditional update (as in verification.service.ts), and
  // after the chain call, so that a failing node uses up no try. Each update is atomic: however many submits arrive
  // at once, at most VERIFICATION_MAX_TRIES wrong codes are checked per challenge, which is what 6 digits rely on.
  const currentDate = new Date(Date.now());
  const counted = await prisma.signatureRequestVerification.updateMany({
    data: {tries: {increment: 1}},
    where: {id: challengeRequest.id, verified: false, expiresAt: {gt: currentDate}, tries: {lt: VERIFICATION_MAX_TRIES}}
  });
  if (counted.count === 0) {
    const current = await prisma.signatureRequestVerification.findUnique({where: {id: challengeRequest.id}});
    throw signatureChallengeRefused(signatureRequest, challengeRequest, refusedTry(current ?? challengeRequest, currentDate));
  }
  //
  const validChallenge = await alertChannel.verifyChallenge(
    challenge,
    challengeRequest.challengeHash,
    signatureRequest.account.toLowerCase()
  );
  if (!validChallenge){
    // the try stays counted
    throw signatureChallengeRefused(signatureRequest, challengeRequest, INVALID_CHALLENGE);
  }
  // The try counted for the right code is taken back with the update that marks the challenge verified, so tries count
  // wrong codes (plus a try while its code is being checked). A right code that finds the challenge verified meanwhile
  // (the same code twice at once) takes its try back on its own and goes on: both are answered.
  const {count: firstSubmit} = await prisma.signatureRequestVerification.updateMany({
    data: {verified: true, verifiedAt: currentDate, tries: {decrement: 1}},
    where: {id: challengeRequest.id, verified: false}
  });
  if (firstSubmit === 0) {
    await prisma.signatureRequestVerification.update({
      data: {tries: {decrement: 1}},
      where: {id: challengeRequest.id}
    });
  }
  //
  const challenges  = await prisma.signatureRequestVerification.findMany({
    where: {
      authSignatureRequestId: {equals: requestId},
    }
  });
  let collectedVerifications = 0;
  for (const challenge of challenges) {
    if (challenge.verified) collectedVerifications++;
  }
  if (collectedVerifications >= signatureRequest.requiredVerifications){
    const recoveryHash = await recoveryModule.getRecoveryHash(
      signatureRequest.account,
      signatureRequest.newOwners,
      signatureRequest.newThreshold,
      signatureRequest.nonce,
    );
    const signature = await signer.sign(recoveryHash);
    await prisma.authSignatureRequest.update({
      data: {
        guardian: guardianAddress,
        signature,
      },
      where: {id: signatureRequest.id}
    });
    return {
      success: true,
      signer: guardianAddress,
      signature,
    };
  }
  //
  return {success: true};
};
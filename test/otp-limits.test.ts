import {ethers} from "ethers";
import {Prisma} from "@prisma/client";
import {prisma} from "../src/config/prisma-client";
import {Configuration} from "../src/config/config-manager";
import {ModuleSelection, Network} from "../src/models/network";
import {Alerts} from "../src/models/alert/alerts";
import {EmailAlertChannel} from "../src/models/alert/email-alert-channel";
import {Signers} from "../src/models/signer/signers";
import {Signer} from "../src/models/signer/signer";
import {AccountEventTracker} from "../src/models/events/account-event-tracker";
import {ApiError} from "../src/utils/error";
import {VERIFICATION_MAX_TRIES} from "../src/utils/target-verification";
import {
    SIGNATURE_REQUEST_COOLDOWN_MS,
    SIGNATURE_REQUEST_MAX_PER_WINDOW,
    signatureRequestLockKey,
} from "../src/utils/signature-request-limits";
import {
    createRegistration,
    requestSignature,
    submitRegistrationChallenge,
    submitSignatureRequestChallenge,
} from "../src/services/auth.service";
import {activateSubscription, createSubscription} from "../src/services/alerts.service";

// The limits on codes against a real database (Postgres: ./test.sh; no chain, no Mailpit, no app boot): what
// test/verification-rules.test.ts checks on in-memory tables depends on two things only Postgres can show, that a
// conditional UPDATE counts each try once however many arrive at once, and that the advisory lock of a signature
// request admits requests one after the other. The module's chain reads, the SIWE checks and the sending of messages
// are faked; the rows are on a chain id no config uses and are deleted at the end.

const mockChain = {checkRecoveryModule: jest.fn(), nonce: jest.fn(), isGuardian: jest.fn()};
jest.mock("../src/services/recovery-modules.service", () => ({
    ...jest.requireActual("../src/services/recovery-modules.service"),
    checkRecoveryModule: (...args: unknown[]) => mockChain.checkRecoveryModule(...args),
}));
const mockSiwe = {validateSIWEMessage: jest.fn(), validateOwnerSIWEMessage: jest.fn(), requireAccountOwner: jest.fn()};
jest.mock("../src/utils", () => ({
    ...jest.requireActual("../src/utils"),
    validateSIWEMessage: (...args: unknown[]) => mockSiwe.validateSIWEMessage(...args),
    validateOwnerSIWEMessage: (...args: unknown[]) => mockSiwe.validateOwnerSIWEMessage(...args),
    requireAccountOwner: (...args: unknown[]) => mockSiwe.requireAccountOwner(...args),
}));
jest.mock("../src/utils/logger", () => {
    const quiet: Record<string, unknown> = {};
    for (const level of ["trace", "debug", "info", "warn", "error", "fatal", "flush"]) quiet[level] = () => undefined;
    quiet.child = () => quiet;
    return {__esModule: true, default: quiet};
});

jest.setTimeout(120 * 1000);

const CHAIN_ID = 999998;
const ALERT = "otp-limits-alert";
const SIGNER = "otp-limits-signer";
const GUARDIAN = "0x9999999999999999999999999999999999999999";
const OWNER = "0x4444444444444444444444444444444444444444";
const NEW_OWNER = "0x5555555555555555555555555555555555555555";
const MODULE = "0x38275826e1933303e508433dd5f289315da2541c";
const GUARDIAN_SIGNATURE = `0x${"ab".repeat(65)}`;

jest.spyOn(Configuration, "instance").mockReturnValue(
    {indexerAlert: ALERT, counterfactualAccounts: {erc6492: true, storeInitData: "never"}} as unknown as Configuration
);
Signers.instance().addSigner({id: SIGNER, signer: async () => GUARDIAN, sign: async () => GUARDIAN_SIGNATURE} as unknown as Signer);
const recoveryModule = {
    address: MODULE,
    contract: {
        nonce: (...args: unknown[]) => mockChain.nonce(...args),
        isGuardian: (...args: unknown[]) => mockChain.isGuardian(...args),
    },
    getRecoveryHash: async () => ethers.utils.id("recovery hash"),
};
// the network without its constructor (which starts an indexer)
Network.instances.add(Object.assign(Object.create(Network.prototype) as Network, {
    chainId: CHAIN_ID, name: "otp-limits", guardian: SIGNER, alert: ALERT, modules: [recoveryModule],
}));
const channel = new EmailAlertChannel(ALERT, undefined, {endpoint: "https://webhook.example.com/"});
Alerts.instance().addAlertChannel(ALERT, channel);
// the code sent to each target, latest last
const sent = new Map<string, string[]>();
jest.spyOn(channel, "sendMessage").mockImplementation(async (_templateId, target, data) => {
    sent.set(target, [...(sent.get(target) ?? []), (data as {otp: string}).otp]);
    return true;
});
const addSubscription = jest.spyOn(AccountEventTracker.instance(), "addSubscription").mockImplementation(() => undefined);

const accounts: string[] = [];
const newAccount = () => {
    const account = ethers.utils.getAddress(ethers.utils.hexlify(ethers.utils.randomBytes(20)));
    accounts.push(account.toLowerCase());
    return account;
};
let targets = 0;
const run = Date.now();
const newTarget = () => `otp-limits-${run}-${++targets}@example.com`;
const codeFor = (target: string) => sent.get(target)!.at(-1)!;
const wrongCode = (code: string) => code === "000000" ? "111111" : "000000";
const outcome = (promise: Promise<unknown>) => promise.then(
    (value) => ({value}),
    (e: ApiError) => ({status: e.statusCode, message: e.message, reason: e.details?.reason}),
);
const count = <T>(items: T[], matches: (item: T) => boolean) => items.filter(matches).length;
const INVALID = "Invalid challenge";
const TOO_MANY = "Too many invalid challenges, request a new code";

// An account with a registered email on the chain.
const registered = async () => {
    const account = newAccount();
    const target = newTarget();
    await prisma.authRegistration.create({data: {account: account.toLowerCase(), chainId: CHAIN_ID, channel: "email", target, guardian: GUARDIAN}});
    return {account, target};
};
const askSignature = (account: string) => requestSignature(account, [NEW_OWNER], 1, CHAIN_ID, {module: recoveryModule, fallback: false} as unknown as ModuleSelection);
// Signature requests made earlier, each an hour before the next and the latest one `latestAgoMs` ago.
const earlierRequests = async (account: string, howMany: number, latestAgoMs: number) => {
    for (let i = 0; i < howMany; i++) {
        await prisma.authSignatureRequest.create({data: {
            account: account.toLowerCase(), newOwners: [NEW_OWNER.toLowerCase()], newThreshold: 1, chainId: CHAIN_ID, nonce: 7n,
            requiredVerifications: 1, moduleAddress: MODULE, createdAt: new Date(Date.now() - latestAgoMs - i * 60 * 60 * 1000),
        }});
    }
};
const requestsOf = (account: string) => prisma.authSignatureRequest.count({where: {account: account.toLowerCase(), chainId: CHAIN_ID}});

beforeEach(() => {
    mockChain.checkRecoveryModule.mockReset().mockResolvedValue([GUARDIAN.toLowerCase()]);
    mockChain.nonce.mockReset().mockResolvedValue(ethers.BigNumber.from(7));
    mockChain.isGuardian.mockReset().mockResolvedValue(true);
    mockSiwe.validateSIWEMessage.mockReset().mockResolvedValue({counterfactual: false});
    mockSiwe.validateOwnerSIWEMessage.mockReset().mockResolvedValue({deployment: undefined});
    mockSiwe.requireAccountOwner.mockReset().mockResolvedValue({owners: [OWNER.toLowerCase()], deployed: true});
    addSubscription.mockClear();
});

afterAll(async () => {
    const requests = await prisma.authSignatureRequest.findMany({where: {chainId: CHAIN_ID}, select: {id: true}});
    await prisma.signatureRequestVerification.deleteMany({where: {authSignatureRequestId: {in: requests.map(({id}) => id)}}});
    await prisma.authSignatureRequest.deleteMany({where: {chainId: CHAIN_ID}});
    await prisma.authRegistrationRequest.deleteMany({where: {chainId: CHAIN_ID}});
    await prisma.authRegistration.deleteMany({where: {chainId: CHAIN_ID}});
    await prisma.alertSubscription.deleteMany({where: {account: {in: accounts}}});
    await prisma.$disconnect();
});

describe("the codes of a signature request (Postgres)", () => {
    test("of 60 wrong codes sent at once, 5 are checked, and the right code is then refused", async () => {
        const {account, target} = await registered();
        const {requestId, auths: [{challengeId}]} = await askSignature(account);
        const code = codeFor(target);
        const checked = jest.spyOn(channel, "verifyChallenge");
        try {
            const results = await Promise.all(Array.from({length: 60}, () => outcome(submitSignatureRequestChallenge(requestId, challengeId, wrongCode(code)))));
            expect(count(results, (result) => "message" in result && result.message === INVALID)).toBe(VERIFICATION_MAX_TRIES);
            expect(count(results, (result) => "message" in result && result.message === TOO_MANY)).toBe(60 - VERIFICATION_MAX_TRIES);
            expect(checked).toHaveBeenCalledTimes(VERIFICATION_MAX_TRIES);

            expect(await outcome(submitSignatureRequestChallenge(requestId, challengeId, code))).toMatchObject({status: 403, message: TOO_MANY});
            expect(checked).toHaveBeenCalledTimes(VERIFICATION_MAX_TRIES);
        } finally {
            checked.mockRestore();
        }
        expect(await prisma.signatureRequestVerification.findUnique({where: {id: challengeId}})).toMatchObject({verified: false, tries: 5});
        expect((await prisma.authSignatureRequest.findUnique({where: {id: requestId}}))!.signature).toBeNull();
    });

    test("the right code after wrong ones yields the signature, and the stored tries are the wrong codes", async () => {
        const {account, target} = await registered();
        const {requestId, auths: [{challengeId}]} = await askSignature(account);
        const code = codeFor(target);
        for (let i = 0; i < 3; i++) {
            expect(await outcome(submitSignatureRequestChallenge(requestId, challengeId, wrongCode(code)))).toMatchObject({status: 403, message: INVALID});
        }
        expect(await submitSignatureRequestChallenge(requestId, challengeId, code))
            .toEqual({success: true, signer: GUARDIAN.toLowerCase(), signature: GUARDIAN_SIGNATURE});
        expect(await prisma.signatureRequestVerification.findUnique({where: {id: challengeId}}))
            .toMatchObject({verified: true, verifiedAt: expect.any(Date), tries: 3});
        expect(await outcome(submitSignatureRequestChallenge(requestId, challengeId, code))).toMatchObject({status: 400, message: "challengeId already verified"});
    });

    test("the right code sent 10 times at once is answered each time, and leaves no try counted", async () => {
        const {account, target} = await registered();
        const {requestId, auths: [{challengeId}]} = await askSignature(account);
        const results = await Promise.all(Array.from({length: 10}, () => outcome(submitSignatureRequestChallenge(requestId, challengeId, codeFor(target)))));
        // each is answered with the signature, or found the challenge verified before its try was counted
        for (const result of results) {
            expect([GUARDIAN_SIGNATURE, "challengeId already verified", TOO_MANY])
                .toContain("value" in result ? (result.value as {signature: string}).signature : result.message);
        }
        expect(count(results, (result) => "value" in result)).toBeGreaterThanOrEqual(1);
        expect(await prisma.signatureRequestVerification.findUnique({where: {id: challengeId}})).toMatchObject({verified: true, tries: 0});
    });
});

describe("the limits on signature requests (Postgres)", () => {
    const COOLDOWN = {status: 429, reason: "signature-request-cooldown"};
    const LIMIT = {status: 429, reason: "signature-request-limit"};

    test("of 12 requests sent at once for an account, one is admitted", async () => {
        const {account, target} = await registered();
        const results = await Promise.all(Array.from({length: 12}, () => outcome(askSignature(account))));
        expect(count(results, (result) => "value" in result)).toBe(1);
        expect(results.filter((result) => !("value" in result))).toEqual(Array.from({length: 11}, () => expect.objectContaining(COOLDOWN)));
        expect(await requestsOf(account)).toBe(1);
        expect(sent.get(target)).toHaveLength(1);
    });

    test("requests sent at once never pass 5 within 24 hours", async () => {
        const {account, target} = await registered();
        await earlierRequests(account, SIGNATURE_REQUEST_MAX_PER_WINDOW - 1, SIGNATURE_REQUEST_COOLDOWN_MS + 1000);
        const results = await Promise.all(Array.from({length: 12}, () => outcome(askSignature(account))));
        expect(count(results, (result) => "value" in result)).toBe(1);
        expect(results.filter((result) => !("value" in result))).toEqual(Array.from({length: 11}, () => expect.objectContaining(LIMIT)));
        expect(await requestsOf(account)).toBe(SIGNATURE_REQUEST_MAX_PER_WINDOW);
        expect(sent.get(target)).toHaveLength(1);

        expect(await outcome(askSignature(account))).toMatchObject(LIMIT);
    });

    test("a request is refused within a minute of the last one and admitted after it, with requests older than 24 hours not counted", async () => {
        const {account} = await registered();
        await earlierRequests(account, 1, SIGNATURE_REQUEST_COOLDOWN_MS - 5000);
        expect(await outcome(askSignature(account))).toMatchObject(COOLDOWN);

        const other = await registered();
        await earlierRequests(other.account, 1, SIGNATURE_REQUEST_COOLDOWN_MS + 1000);
        // 8 more, all older than 24 hours
        for (let i = 0; i < 8; i++) {
            await prisma.authSignatureRequest.create({data: {
                account: other.account.toLowerCase(), newOwners: [NEW_OWNER.toLowerCase()], newThreshold: 1, chainId: CHAIN_ID, nonce: 7n,
                requiredVerifications: 1, moduleAddress: MODULE, createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000 - i * 1000),
            }});
        }
        expect(await outcome(askSignature(other.account))).toHaveProperty("value.requestId");
    });

    test("accounts do not wait for each other's limits, whatever the sign of their lock key", async () => {
        const several = await Promise.all(Array.from({length: 8}, registered));
        // the lock key is a signed 32-bit integer: both signs go through the same statement
        while (!several.some(({account}) => signatureRequestLockKey(account, CHAIN_ID) < 0)
            || !several.some(({account}) => signatureRequestLockKey(account, CHAIN_ID) > 0)) {
            several.push(await registered());
        }
        const results = await Promise.all(several.map(({account}) => outcome(askSignature(account))));
        expect(count(results, (result) => "value" in result)).toBe(several.length);
    });

    test("the transaction that admits a request is READ COMMITTED", async () => {
        // what the limits rely on: the statements after the lock see what the previous holder committed
        const [{transaction_isolation: level}] = await prisma.$transaction(
            (tx) => tx.$queryRaw<{transaction_isolation: string}[]>`SHOW transaction_isolation`,
            {isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted},
        );
        expect(level).toBe("read committed");
    });
});

describe("the code of a registration (Postgres)", () => {
    const pending = async () => {
        const account = newAccount();
        const target = newTarget();
        const {challengeId} = await createRegistration(account, CHAIN_ID, "email", target, "siwe message", "0x1234") as {challengeId: string};
        return {account, target, challengeId, code: codeFor(target)};
    };

    test("of 40 wrong codes sent at once, 5 are checked, and the right code is then refused", async () => {
        const {target, challengeId, code} = await pending();
        const results = await Promise.all(Array.from({length: 40}, () => outcome(submitRegistrationChallenge(challengeId, wrongCode(code)))));
        expect(count(results, (result) => "message" in result && result.message === INVALID)).toBe(VERIFICATION_MAX_TRIES);
        expect(count(results, (result) => "message" in result && result.message === TOO_MANY)).toBe(40 - VERIFICATION_MAX_TRIES);
        expect(await outcome(submitRegistrationChallenge(challengeId, code))).toMatchObject({status: 403, message: TOO_MANY});
        expect(await prisma.authRegistrationRequest.findUnique({where: {id: challengeId}})).toMatchObject({verified: false, tries: 5});
        expect(await prisma.authRegistration.count({where: {chainId: CHAIN_ID, target}})).toBe(0);
    });

    test("the right code after wrong ones registers, sent again it answers the same registration, and tries stay the wrong codes", async () => {
        const {target, challengeId, code} = await pending();
        await outcome(submitRegistrationChallenge(challengeId, wrongCode(code)));
        await outcome(submitRegistrationChallenge(challengeId, wrongCode(code)));
        const created = await submitRegistrationChallenge(challengeId, code);
        expect(await submitRegistrationChallenge(challengeId, code)).toEqual(created);
        expect(await prisma.authRegistrationRequest.findUnique({where: {id: challengeId}})).toMatchObject({verified: true, tries: 2});
        expect(await prisma.authRegistration.count({where: {chainId: CHAIN_ID, target}})).toBe(1);
    });
});

describe("the code of an alert subscription (Postgres)", () => {
    const pending = async () => {
        const account = newAccount();
        const target = newTarget();
        const {subscriptionId} = await createSubscription(account, OWNER, CHAIN_ID, "email", target, "siwe message", "0x1234");
        return {account, target, subscriptionId, code: codeFor(target)};
    };

    test("of 40 wrong codes sent at once, 5 are checked, and the right code is then refused", async () => {
        const {subscriptionId, code} = await pending();
        const results = await Promise.all(Array.from({length: 40}, () => outcome(activateSubscription(subscriptionId, wrongCode(code)))));
        expect(count(results, (result) => "message" in result && result.message === INVALID)).toBe(VERIFICATION_MAX_TRIES);
        expect(count(results, (result) => "message" in result && result.message === TOO_MANY)).toBe(40 - VERIFICATION_MAX_TRIES);
        expect(await outcome(activateSubscription(subscriptionId, code))).toMatchObject({status: 403, message: TOO_MANY});
        expect(await prisma.alertSubscription.findUnique({where: {id: subscriptionId}})).toMatchObject({active: false, verified: false, tries: 5});
        expect(addSubscription).not.toHaveBeenCalled();
    });

    test("the right code sent 10 times at once activates the subscription once", async () => {
        const {subscriptionId, code} = await pending();
        const results = await Promise.all(Array.from({length: 10}, () => outcome(activateSubscription(subscriptionId, code))));
        expect(count(results, (result) => "value" in result)).toBe(1);
        expect(addSubscription).toHaveBeenCalledTimes(1);
        expect(await prisma.alertSubscription.findUnique({where: {id: subscriptionId}})).toMatchObject({active: true, verified: true, tries: 0});
    });
});

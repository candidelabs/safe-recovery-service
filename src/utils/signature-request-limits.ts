import {createHash} from "node:crypto";

// Limits on POST /v1/auth/signature/request. The request carries no signature: anyone who knows an account can ask the
// guardian to approve its recovery, and each request sends a code to every target registered for the account. A code
// takes VERIFICATION_MAX_TRIES (5) wrong guesses (src/utils/target-verification.ts), so the number of requests an
// account gets is what bounds the guesses at its codes: SIGNATURE_REQUEST_MAX_PER_WINDOW * 5 per channel a day, out of
// 1,000,000 codes. It also bounds the messages a stranger can have sent to the account's targets.
// The rules live here, apart from the database, so they are tested without one; auth.service.ts applies them.
//
// The limits are per account and chain, not per caller: the caller proves nothing before the code, so there is nothing
// else to count by. Whoever uses them up therefore delays the owner's own request until the window moves on. That is
// the price of the cap, and it is why the limits stop new requests only: a challenge already sent keeps its own tries,
// and its id is known to the caller that requested it.

// A request within this time of the account's latest one on the chain is refused.
export const SIGNATURE_REQUEST_COOLDOWN_MS = 60 * 1000;
// Requests per account and chain within the window, after which none is admitted until older ones leave it.
export const SIGNATURE_REQUEST_MAX_PER_WINDOW = 5;
export const SIGNATURE_REQUEST_WINDOW_MS = 24 * 60 * 60 * 1000;

export type SignatureRequestLimit = "cooldown" | "limit";

export interface SignatureRequestRefusal {
  limit: SignatureRequestLimit;
  // seconds until a request is admitted again (if no other is made meanwhile)
  retryAfterSeconds: number;
}

export const signatureRequestWindowStart = (now: Date): Date => new Date(now.getTime() - SIGNATURE_REQUEST_WINDOW_MS);

/**
 * Why a new request is refused, or undefined when it is admitted, given when the account's latest requests on the
 * chain were made (any order; the newest SIGNATURE_REQUEST_MAX_PER_WINDOW within the window are enough). When both
 * limits apply, the one that lasts longer is named.
 */
export function signatureRequestRefusal(latest: readonly Date[], now: Date): SignatureRequestRefusal | undefined {
  const windowStart = signatureRequestWindowStart(now).getTime();
  const recent = latest.map((date) => date.getTime()).filter((time) => time >= windowStart).sort((a, b) => b - a);
  if (recent.length === 0) return undefined;
  const cooldownEnds = recent[0] + SIGNATURE_REQUEST_COOLDOWN_MS;
  // the window has room again once the oldest of its newest SIGNATURE_REQUEST_MAX_PER_WINDOW requests leaves it
  const windowFrees = recent.length >= SIGNATURE_REQUEST_MAX_PER_WINDOW
    ? recent[SIGNATURE_REQUEST_MAX_PER_WINDOW - 1] + SIGNATURE_REQUEST_WINDOW_MS
    : 0;
  const refusedUntil = Math.max(cooldownEnds, windowFrees);
  if (refusedUntil <= now.getTime()) return undefined;
  return {
    limit: windowFrees >= cooldownEnds ? "limit" : "cooldown",
    retryAfterSeconds: Math.ceil((refusedUntil - now.getTime()) / 1000),
  };
}

/**
 * The key of the Postgres advisory lock under which an account's requests on a chain are admitted one after the other
 * (the second int4 of pg_advisory_xact_lock(int, int)): 32 bits of a hash of the chain and the lower-case account.
 * Two accounts with the same key only wait for each other.
 */
export const signatureRequestLockKey = (account: string, chainId: number): number =>
  createHash("sha256").update(`${chainId}:${account.toLowerCase()}`).digest().readInt32BE(0);

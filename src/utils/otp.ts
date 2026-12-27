import {randomInt} from "node:crypto";

// The number of digits of a code sent by email or SMS. The messages and the clients that read a code rely on it.
export const OTP_DIGITS = 6;

/**
 * A new code: OTP_DIGITS decimal digits, leading zeros kept, every value as likely as any other. crypto.randomInt
 * draws from the system's CSPRNG and discards the draws that would favor part of the range. Random bytes taken
 * modulo 10, as the codes were made before, do not: 256 is not a multiple of 10, so each of the digits 0 to 5 came
 * up 26 times in 256 and each of the others 25 times.
 */
export const newOtp = (): string => randomInt(0, 10 ** OTP_DIGITS).toString().padStart(OTP_DIGITS, "0");

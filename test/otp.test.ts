import crypto from "node:crypto";
import {ethers} from "ethers";
import {EmailAlertChannel} from "../src/models/alert/email-alert-channel";
import {SMSAlertChannel} from "../src/models/alert/sms-alert-channel";
import {OTP_DIGITS, newOtp} from "../src/utils/otp";

// The codes sent by email and SMS (src/utils/otp.ts) and the channels that make them. No database, no chain, and
// nothing is sent.

jest.mock("../src/utils/logger", () => {
    const quiet: Record<string, unknown> = {};
    for (const level of ["trace", "debug", "info", "warn", "error", "fatal", "flush"]) quiet[level] = () => undefined;
    quiet.child = () => quiet;
    return {__esModule: true, default: quiet};
});

const webhook = {endpoint: "https://webhook.example.com/"};
const channels = [
    new EmailAlertChannel("otp-alert", undefined, webhook),
    new SMSAlertChannel("otp-alert", undefined, webhook),
];

// crypto.randomInt answering `value` (its synchronous form, the one newOtp calls)
const randomIntReturning = (value: number) =>
    (jest.spyOn(crypto, "randomInt") as unknown as jest.SpyInstance<number, [number, number]>).mockReturnValue(value);

// The share of the digits 0 to 5 among the digits of `count` codes.
const lowDigitShare = (newCode: () => string, count: number): number => {
    let low = 0;
    for (let i = 0; i < count; i++) {
        for (const digit of newCode()) {
            if (digit <= "5") low++;
        }
    }
    return low / (count * OTP_DIGITS);
};

afterEach(() => jest.restoreAllMocks());

describe("newOtp", () => {
    test("draws one number from the whole range of codes, its upper bound excluded", () => {
        const randomIntSpy = randomIntReturning(123456);
        expect(newOtp()).toBe("123456");
        expect(randomIntSpy).toHaveBeenCalledTimes(1);
        expect(randomIntSpy).toHaveBeenCalledWith(0, 1_000_000);
    });

    test.each([
        [0, "000000"],
        [7, "000007"],
        [42, "000042"],
        [99_999, "099999"],
        [999_999, "999999"],
    ])("a drawn %d is the code %s, leading zeros kept", (drawn, code) => {
        randomIntReturning(drawn);
        expect(newOtp()).toBe(code);
    });

    test("every code has 6 digits", () => {
        expect(OTP_DIGITS).toBe(6);
        for (let i = 0; i < 5000; i++) {
            expect(newOtp()).toMatch(/^\d{6}$/);
        }
    });

    // Six of the ten digits are 60 % of the digits of uniform codes. Bytes taken modulo 10 gave them 156 / 256
    // (60.9 %). With 200 000 codes the share is known to about 0.045 % (one standard deviation), so the midpoint
    // between the two is more than 10 standard deviations from each: neither assertion fails by chance.
    test("no digit is favored, as the digits 0 to 5 were by bytes taken modulo 10", () => {
        const CODES = 200_000;
        const midpoint = (0.6 + 156 / 256) / 2;
        const bytesModulo10 = () => Array.from(crypto.randomBytes(OTP_DIGITS), (byte) => byte % 10).join("");

        const share = lowDigitShare(newOtp, CODES);
        expect(share).toBeLessThan(midpoint);
        expect(share).toBeGreaterThan(0.6 - (midpoint - 0.6));
        // the control: the way the codes were made before is told apart by this check
        expect(lowDigitShare(bytesModulo10, CODES)).toBeGreaterThan(midpoint);
    });
});

describe("the channels' codes", () => {
    test.each(channels.map((channel) => [channel.channelName, channel] as const))(
        "the %s channel makes its code with newOtp and hashes it with the seed",
        async (_name, channel) => {
            randomIntReturning(7);
            const [code, hash] = await channel.generateChallenge("seed");
            expect(code).toBe("000007");
            expect(hash).toBe(ethers.utils.id("seed000007"));
            expect(await channel.verifyChallenge("000007", hash, "seed")).toBe(true);
            expect(await channel.verifyChallenge("000008", hash, "seed")).toBe(false);
        },
    );
});

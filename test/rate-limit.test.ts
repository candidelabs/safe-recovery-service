import supertest from "supertest";
import express, {type Express} from "express";
import {parseOtpRateLimit, parseTrustProxy} from "../src/config/config-manager";
import {CODE_ROUTES, clientRateLimit, rateLimitKey} from "../src/middlewares/rate-limit";

// The rate limits (src/middlewares/rate-limit.ts): what a client is (an IPv4 address, or the /64 of an IPv6 one),
// options.trustProxy and options.otpRateLimit, and the two limits on the real app (src/index.ts). As in
// test/authentication.test.ts, config.json is replaced by the config below and the boot step that reads the database
// never resolves, so the app is built but never listens: no database and no chain. The requests are answered by the
// rate limit or by the validation of an empty body, before any service runs.

let mockRawConfig: Record<string, any>;
jest.mock("../src/utils/file", () => ({readFile: () => mockRawConfig}));
jest.mock("../src/services/recovery-modules.service", () => ({
    ...jest.requireActual("../src/services/recovery-modules.service"),
    assignLegacyRequestRows: () => new Promise(() => {}),
}));

// loading the app for a config takes seconds when the suites run in parallel
jest.setTimeout(60 * 1000);

const V0_1_0_3_MINUTES = "0x949d01d424bE050D09C16025dd007CB59b3A8c66";
const CHAIN_ID = 11155111;
const API_KEY = "test-api-key-0123456789abcdef";

const config = (options: Record<string, unknown>): Record<string, any> => ({
    options: {env: "development", port: 4337, indexerAlert: "alert", ...options},
    signers: [{id: "signer", privateKey: `0x${"11".repeat(32)}`}],
    alerts: [{id: "alert", channels: {email: {webhook: {endpoint: "https://webhook.example.com/"}}}}],
    networks: {
        sepolia: {
            enabled: true,
            chainId: CHAIN_ID,
            jsonRpcEndpoint: "http://127.0.0.1:1",
            recoveryModules: [{address: V0_1_0_3_MINUTES, fallback: true, indexer: {enabled: false, startBlock: 0}}],
            guardian: "signer",
            alerts: "alert",
        },
    },
});

// The real app with these options, and its configuration.
const load = (options: Record<string, unknown>): {app: Express, configuration: {trustProxy: number, rateLimit: number, otpRateLimit?: number}} => {
    mockRawConfig = config(options);
    let loaded: ReturnType<typeof load> | undefined;
    jest.isolateModules(() => {
        const app = require("../src/index").app;
        loaded = {app, configuration: require("../src/config/config-manager").Configuration.instance()};
    });
    return loaded!;
};

// A request as a reverse proxy forwards it: the client's address is the last entry of X-Forwarded-For.
const from = (app: Express, address: string | undefined, method: "get" | "post", path: string) => {
    const request = supertest(app)[method](path);
    return (address === undefined ? request : request.set("X-Forwarded-For", address)).then((response) => response.status);
};
const statuses = async (count: number, send: (i: number) => Promise<number>) => {
    const results: number[] = [];
    for (let i = 0; i < count; i++) results.push(await send(i));
    return results;
};
const times = (count: number, status: number) => Array.from({length: count}, () => status);
const NETWORK_CONFIG = `/v1/config/getNetworkConfig?chainId=${CHAIN_ID}`;

describe("rateLimitKey", () => {
    test("an IPv4 address is its own key, mapped into IPv6 or not", () => {
        expect(rateLimitKey("203.0.113.7")).toBe("203.0.113.7");
        expect(rateLimitKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
        expect(rateLimitKey("::FFFF:203.0.113.7")).toBe("203.0.113.7");
        expect(rateLimitKey("::ffff:cb00:7107")).toBe("203.0.113.7");
        expect(rateLimitKey("0:0:0:0:0:ffff:203.0.113.7")).toBe("203.0.113.7");
        expect(rateLimitKey("::ffff:203.0.113.8")).not.toBe(rateLimitKey("::ffff:203.0.113.7"));
    });

    test("an IPv6 address is its /64, however it is written", () => {
        const key = "2001:db8:1:2::/64";
        expect(rateLimitKey("2001:db8:1:2:3:4:5:6")).toBe(key);
        expect(rateLimitKey("2001:db8:1:2::1")).toBe(key);
        expect(rateLimitKey("2001:db8:1:2::")).toBe(key);
        expect(rateLimitKey("2001:0DB8:0001:0002:ffff:ffff:ffff:ffff")).toBe(key);
        expect(rateLimitKey("2001:db8:1:2:0:0:192.0.2.1")).toBe(key);
        expect(rateLimitKey("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
        expect(rateLimitKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
        expect(rateLimitKey("2001:db8::")).toBe("2001:db8:0:0::/64");
        expect(rateLimitKey("::1")).toBe("0:0:0:0::/64");
        expect(rateLimitKey("::")).toBe("0:0:0:0::/64");
        expect(rateLimitKey("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
        expect(rateLimitKey("64:ff9b::192.0.2.1")).toBe("64:ff9b:0:0::/64");
    });

    test("anything else is still a key", () => {
        expect(rateLimitKey(undefined)).toBe("unknown");
        expect(rateLimitKey("")).toBe("unknown");
        expect(rateLimitKey("not-an-address")).toBe("not-an-address");
    });
});

describe("parseTrustProxy", () => {
    test.each([
        [undefined, 0], [null, 0], ["~", 0],
        [false, 0], ["false", 0], ["FALSE", 0], [0, 0], ["0", 0],
        [true, 1], ["true", 1], ["True", 1], [1, 1], ["1", 1],
        [2, 2], ["2", 2], [" 3 ", 3],
    ])("reads %p as %p proxies", (value, hops) => {
        expect(parseTrustProxy(value)).toBe(hops);
    });

    test.each([[-1], [1.5], ["1.5"], ["yes"], [""], ["1e2"], [1000], [{}], [[1]], [NaN]])("rejects %p", (value) => {
        expect(() => parseTrustProxy(value))
            .toThrow("Options.trustProxy must be true, false or the number of reverse proxies in front of the service.");
    });
});

describe("parseOtpRateLimit", () => {
    test.each([[undefined], [null], ["~"]])("reads %p as no limit of their own", (value) => {
        expect(parseOtpRateLimit(value)).toBeUndefined();
    });

    test("takes a positive integer, also as a string", () => {
        expect(parseOtpRateLimit(7)).toBe(7);
        expect(parseOtpRateLimit("7")).toBe(7);
        expect(parseOtpRateLimit(" 80 ")).toBe(80);
    });

    test.each([[0], [-1], [1.5], ["1.5"], [""], [" "], ["many"], [true], [{}], [[3]]])("rejects %p", (value) => {
        expect(() => parseOtpRateLimit(value)).toThrow("Options.otpRateLimit must be a positive integer.");
    });
});

describe("clientRateLimit", () => {
    const appWith = (trustProxy: number, limit: number) => {
        const app = express();
        if (trustProxy > 0) app.set("trust proxy", trustProxy);
        app.use(clientRateLimit(limit));
        app.get("/", (_req, res) => { res.send("ok"); });
        return app;
    };

    test("the addresses of one /64 share one allowance, and another /64 has its own", async () => {
        const app = appWith(1, 5);
        const results = await statuses(60, (i) => from(app, `2001:db8:aa:bb::${(i + 1).toString(16)}`, "get", "/"));
        expect(results).toEqual([...times(5, 200), ...times(55, 429)]);
        expect(await from(app, "2001:db8:aa:bb:ffff:ffff:ffff:ffff", "get", "/")).toBe(429);
        expect(await from(app, "2001:db8:aa:bc::1", "get", "/")).toBe(200);
    });

    test("each IPv4 address has its own allowance, mapped into IPv6 or not", async () => {
        const app = appWith(1, 2);
        expect(await statuses(3, () => from(app, "198.51.100.1", "get", "/"))).toEqual([200, 200, 429]);
        expect(await from(app, "::ffff:198.51.100.1", "get", "/")).toBe(429);
        expect(await from(app, "198.51.100.2", "get", "/")).toBe(200);
        expect(await from(app, "::ffff:198.51.100.3", "get", "/")).toBe(200);
    });

    test("with one proxy trusted, the entries a client wrote ahead of the proxy's do not change who it is", async () => {
        const app = appWith(1, 3);
        const results = await statuses(10, (i) => from(app, `198.51.100.${i + 10}, 203.0.113.9`, "get", "/"));
        expect(results).toEqual([...times(3, 200), ...times(7, 429)]);
    });

    test("with no proxy trusted, X-Forwarded-For is ignored", async () => {
        const app = appWith(0, 3);
        const results = await statuses(10, (i) => from(app, `198.51.100.${i + 10}`, "get", "/"));
        expect(results).toEqual([...times(3, 200), ...times(7, 429)]);
    });

    test("each limit has its own counters", async () => {
        const app = express();
        app.set("trust proxy", 1);
        app.use("/a", clientRateLimit(1), (_req, res) => { res.send("a"); });
        app.use("/b", clientRateLimit(1), (_req, res) => { res.send("b"); });
        expect(await statuses(2, () => from(app, "198.51.100.1", "get", "/a"))).toEqual([200, 429]);
        expect(await statuses(2, () => from(app, "198.51.100.1", "get", "/b"))).toEqual([200, 429]);
    });
});

describe("the app's rate limits", () => {
    // every endpoint that sends a code or checks one (a POST with an empty body is answered 400 by its validation)
    const CODE_ENDPOINTS = [
        "/v1/auth/register",
        "/v1/auth/submit",
        "/v1/auth/verification/request",
        "/v1/auth/verification/submit",
        "/v1/auth/signature/request",
        "/v1/auth/signature/submit",
        "/v1/alerts/subscribe",
        "/v1/alerts/activate",
    ];

    test("every code endpoint is under a code route", () => {
        for (const endpoint of CODE_ENDPOINTS) {
            expect(CODE_ROUTES.some((route) => endpoint === route || endpoint.startsWith(`${route}/`))).toBe(true);
        }
    });

    test("the code endpoints share options.otpRateLimit per client, below the general limit", async () => {
        const {app, configuration} = load({trustProxy: 1, rateLimit: 30, otpRateLimit: 3});
        expect(configuration).toMatchObject({trustProxy: 1, rateLimit: 30, otpRateLimit: 3});
        const client = "2001:db8:1:1::a";
        expect(await statuses(4, () => from(app, client, "post", "/v1/auth/signature/submit"))).toEqual([400, 400, 400, 429]);
        // one allowance for all of them, and for every address of the client's /64
        for (const endpoint of CODE_ENDPOINTS) {
            expect(await from(app, "2001:db8:1:1::b", "post", endpoint)).toBe(429);
        }
        // the other endpoints are not under it
        expect(await from(app, client, "get", NETWORK_CONFIG)).toBe(200);
        expect(await from(app, client, "post", "/v1/auth/accounts")).toBe(400);
        expect(await from(app, client, "post", "/v1/auth/metadata")).toBe(400);
        // another client has its own allowance
        expect(await statuses(4, () => from(app, "2001:db8:1:2::a", "post", "/v1/auth/signature/submit"))).toEqual([400, 400, 400, 429]);
        expect(await statuses(4, () => from(app, "198.51.100.7", "post", "/v1/alerts/activate"))).toEqual([400, 400, 400, 429]);
    });

    test("options.rateLimit counts every request of a client", async () => {
        const {app} = load({trustProxy: 1, rateLimit: 6, otpRateLimit: 50});
        const client = "2001:db8:2:1::a";
        expect(await statuses(3, () => from(app, client, "get", NETWORK_CONFIG))).toEqual(times(3, 200));
        expect(await statuses(3, () => from(app, client, "post", "/v1/auth/submit"))).toEqual(times(3, 400));
        expect(await from(app, "2001:db8:2:1:ffff::1", "get", NETWORK_CONFIG)).toBe(429);
        expect(await from(app, "2001:db8:2:1:ffff::1", "post", "/v1/auth/submit")).toBe(429);
        expect(await from(app, "2001:db8:2:2::a", "get", NETWORK_CONFIG)).toBe(200);
    });

    test("without options.otpRateLimit the code endpoints are under options.rateLimit only", async () => {
        const {app, configuration} = load({trustProxy: true, rateLimit: 4});
        expect(configuration).toMatchObject({trustProxy: 1, rateLimit: 4});
        expect(configuration.otpRateLimit).toBeUndefined();
        expect(await statuses(5, () => from(app, "198.51.100.1", "post", "/v1/auth/signature/request"))).toEqual([400, 400, 400, 400, 429]);
    });

    test("without options.trustProxy no proxy is trusted: the header does not make a new client", async () => {
        const {app, configuration} = load({rateLimit: 50, otpRateLimit: 3});
        expect(configuration.trustProxy).toBe(0);
        const results = await statuses(6, (i) => from(app, `198.51.100.${i + 1}`, "post", "/v1/auth/signature/submit"));
        expect(results).toEqual([400, 400, 400, 429, 429, 429]);
    });

    test("under an API key the code endpoints are limited the same, and a wrong key uses none of their allowance", async () => {
        const {app} = load({trustProxy: 1, rateLimit: 50, otpRateLimit: 2, authentication: {apiKey: API_KEY}});
        const client = "198.51.100.9";
        expect(await statuses(3, () => from(app, client, "post", "/wrong-key/v1/auth/signature/submit"))).toEqual(times(3, 401));
        expect(await statuses(3, () => from(app, client, "post", `/${API_KEY}/v1/auth/signature/submit`))).toEqual([400, 400, 429]);
        expect(await from(app, client, "post", `/${API_KEY}/v1/alerts/activate`)).toBe(429);
        expect(await from(app, client, "get", `/${API_KEY}${NETWORK_CONFIG}`)).toBe(200);
    });

    test("a bad options.trustProxy or options.otpRateLimit fails the configuration", () => {
        // the configuration alone: src/instrument.ts ends the process when it throws
        const configure = (options: Record<string, unknown>) => () => jest.isolateModules(() => {
            require("../src/config/config-manager").Configuration.instance(config(options));
        });
        expect(configure({trustProxy: "sometimes", rateLimit: 50})).toThrow("Options.trustProxy must be true, false or the number of reverse proxies");
        expect(configure({trustProxy: 1, rateLimit: 50, otpRateLimit: 0})).toThrow("Options.otpRateLimit must be a positive integer.");
        expect(configure({trustProxy: 2, rateLimit: 50, otpRateLimit: "4"})).not.toThrow();
    });
});

import {isIP} from "node:net";
import type {Request, RequestHandler} from "express";
import rateLimit from "express-rate-limit";

// The service's rate limits: requests per client and minute, counted in this process (each replica counts its own).
//
// A client is told apart by request.ip: the connection's address, or the entry of X-Forwarded-For that
// options.trustProxy names when reverse proxies are trusted (src/index.ts). Counting by that address as it is written
// would give an IPv6 client a new allowance per address, and a single subscriber is routinely handed a whole /64
// (2^64 addresses), so an IPv6 client is its /64. An IPv4 client that reaches a dual-stack socket arrives as an
// IPv4-mapped IPv6 address (::ffff:a.b.c.d) and is counted as that IPv4 address, not as one shared /64.

// The first 64 bits of an IPv6 address: its 16-bit groups 0 to 3.
const IPV6_CLIENT_GROUPS = 4;

// The eight 16-bit groups of an IPv6 address that net.isIP accepted (no zone id).
const ipv6Groups = (address: string): number[] => {
  let text = address;
  // a dotted IPv4 tail stands for the last two groups
  const tail = text.slice(text.lastIndexOf(":") + 1);
  if (tail.includes(".")) {
    const [a, b, c, d] = tail.split(".").map(Number);
    text = `${text.slice(0, text.lastIndexOf(":") + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  // "::" stands for as many zero groups as are missing
  const [head, rest] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = rest ? rest.split(":") : [];
  const zeros = rest === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...new Array<string>(zeros).fill("0"), ...right].map((group) => parseInt(group, 16));
};

/**
 * The key a client's requests are counted under: an IPv4 address as it is, an IPv4-mapped IPv6 address as its IPv4
 * address, any other IPv6 address as its /64. Anything that is not an address is its own key ("unknown" when there
 * is none), so it is still limited.
 */
export const rateLimitKey = (ip: string | undefined): string => {
  if (!ip) return "unknown";
  // a zone id (fe80::1%eth0) names an interface, not a client
  const address = ip.split("%")[0];
  if (isIP(address) !== 6) return address;
  const groups = ipv6Groups(address);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".");
  }
  return `${groups.slice(0, IPV6_CLIENT_GROUPS).map((group) => group.toString(16)).join(":")}::/64`;
};

/**
 * A limit of `limit` requests per client and minute (429 above it). Each call has its own counters.
 */
export const clientRateLimit = (limit: number): RequestHandler => rateLimit({
  validate: {xForwardedForHeader: false},
  windowMs: 60 * 1000, // 1 minute
  limit, // per client (rateLimitKey) and window
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
  keyGenerator: (request: Request) => rateLimitKey(request.ip),
});

// The endpoints that send a code or check one, relative to the service's routes (each path and what is under it).
// When options.otpRateLimit is set they get that limit of their own, below the general one: a client has no reason to
// call them often, and each call either sends a message someone pays for or is a guess at a code.
export const CODE_ROUTES = [
  "/v1/auth/register",
  "/v1/auth/submit",
  "/v1/auth/verification",
  "/v1/auth/signature",
  "/v1/alerts/subscribe",
  "/v1/alerts/activate",
];

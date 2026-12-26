import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { Request } from "express";
import type { Config } from "./app.js";

// Google's free Gemini terms don't allow apps offered to people in the EEA,
// the UK or Switzerland. Their territories with own codes are included too.
const blockedCountries = new Set(
  [
    "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE",
    "IS LI NO GB CH",
    "AX GF GP MQ RE YT MF GI GG JE IM",
  ]
    .join(" ")
    .split(" "),
);

const sha256 = (value: string) => createHash("sha256").update(value).digest();

// One home or office usually holds a whole IPv6 /64, so it counts as one.
function network(ip: string) {
  if (isIP(ip) !== 6) return ip;
  // URL writes every IPv6 form the same way: lower case, hex groups, one "::".
  const host = new URL(`http://[${ip.split("%")[0]}]`).hostname.slice(1, -1);
  const [head, tail] = host
    .split("::")
    .map((part) => part.split(":").filter(Boolean));
  const groups =
    tail === undefined
      ? head
      : [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail];
  if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff")
    return groups
      .slice(6)
      .flatMap((group) => {
        const value = parseInt(group, 16);
        return [value >> 8, value & 255];
      })
      .join(".");
  return groups.slice(0, 4).join(":") + "::";
}

// Visitor headers count only when the sender knows the proxy's secret.
export function visitorOf(req: Request, secret?: string) {
  const sent = req.headers["x-lab-proxy-secret"];
  const trusted =
    !!secret &&
    typeof sent === "string" &&
    timingSafeEqual(sha256(sent), sha256(secret));
  const address = trusted ? req.headers["x-lab-client-ip"] : undefined;
  const country = trusted ? req.headers["x-lab-country"] : undefined;
  return {
    ip: network(
      typeof address === "string" && isIP(address)
        ? address
        : (req.ip ?? "unknown"),
    ),
    country:
      typeof country === "string" && /^[A-Z]{2}$/.test(country)
        ? country
        : null,
  };
}

// An unknown country is not allowed, except in local development.
export function liveAllowed(
  req: Request,
  config: Pick<Config, "production" | "proxySecret">,
) {
  const { country } = visitorOf(req, config.proxySecret);
  return country ? !blockedCountries.has(country) : !config.production;
}

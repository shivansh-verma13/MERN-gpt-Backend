import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { Request } from "express";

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

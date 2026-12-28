// Takes contact details out of a résumé before it is stored or sent anywhere.
// This lessens what is shared. It does not catch everything, such as names.
const REMOVED = "[removed]";

const EMAIL =
  /(?<![\p{L}\p{N}._%+-])(?:mailto:)?[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/giu;

// An address may end before the punctuation of the sentence around it.
const REST = String.raw`[^\s<>"]*[^\s<>".,;:!?)\]}']`;
const PATH = String.raw`\/(?:${REST})?`;
const WEB_ADDRESS = new RegExp(
  String.raw`\b(?:https?:\/\/|www\.)${REST}`,
  "gi",
);
const PROFILE = new RegExp(
  String.raw`\b(?:linkedin|github|gitlab)\.com(?![\p{L}\p{N}-])(?:${PATH})?`,
  "giu",
);
// Without "https", only a known ending in lower case counts, so that
// "ASP.NET", "B.Tech" and "Node.js" stay.
const ENDINGS =
  "com|org|net|edu|gov|in|io|dev|me|ai|app|co|uk|us|au|ca|de|fr|nl|sg|ae|xyz|tech|site|online|info|biz|design|studio|blog|gg";
const DOMAIN = new RegExp(
  String.raw`(?<![\p{L}\p{N}@./-])((?:[\p{L}\p{N}][\p{L}\p{N}-]*\.)+(?:${ENDINGS}))(?![\p{L}\p{N}-]|\.[\p{Ll}\p{N}])(?:${PATH})?`,
  "gu",
);
// Names of tools that are written like addresses.
const TOOLS = new Set(["socket.io", "asp.net", "ado.net", "vb.net"]);

const GAP = String.raw`[ .\u00a0\u2010-\u2013-]`;
// Any run of digit groups that could hold a phone number.
const NUMBERS = new RegExp(
  String.raw`(?<![\p{L}\p{N}_]|\p{N}[.:-])(?:\(\+?\d{1,5}\)|\+?\d+)(?:${GAP}?\(\d{1,5}\)|${GAP}\d+|(?<=\))\d+)*`,
  "gu",
);
const MONEY = /(?:[₹$€£¥]|\b(?:rs|inr|usd|eur|gbp)\b\.?)\s*$/i;

// Only the usual ways of writing a phone number, so that dates, year ranges,
// amounts and versions stay.
function isPhone(text: string, before: string) {
  const groups = text.match(/\d+/g)!;
  const total = groups.join("").length;
  if (/^\(?\+/.test(text)) return total >= 8 && total <= 15;
  if (MONEY.test(before)) return false;

  const [first] = groups;
  const shape = groups.map((group) => group.length).join("-");
  if (groups.length === 1)
    return (
      (total === 10 && !first.endsWith("000000")) ||
      (total === 11 && first.startsWith("0")) ||
      (total === 12 && first.startsWith("91"))
    );
  if (shape === "3-3-4") return true;
  if (shape === "1-3-3-4") return first === "1";
  if (shape === "2-10") return first === "91";
  if (shape === "5-5" || shape === "2-5-5") {
    const [start, end] = groups.slice(-2);
    return (
      (shape === "5-5" ? !text.includes(".") : first === "91") &&
      /^[6-9]/.test(start) &&
      // Such as "60000-80000", a salary band.
      !(start.endsWith("00") && end.endsWith("00"))
    );
  }
  if (total < 10 || total > 12) return false;
  if (text.startsWith("(")) return !/^(?:19|20)\d\d$/.test(first);
  return first.startsWith("0") && first.length >= 3;
}

// No phone number is written longer than this. It also keeps long runs quick.
const LONGEST = 40;

// Takes the longest phone number from each place in a run of digit groups.
function removePhones(run: string, offset: number, all: string) {
  const groups = [...run.matchAll(/\(?\+?\d+\)?/g)];
  let out = "";
  let done = 0;
  for (let i = 0; i < groups.length; i++) {
    const from = groups[i].index;
    let last = i;
    while (groups[last + 1] && groups[last + 1].index - from < LONGEST) last++;
    for (let j = last; j >= i; j--) {
      const to = groups[j].index + groups[j][0].length;
      const text = run.slice(from, to);
      const after = all.slice(offset + to, offset + to + 2);
      if (
        /^(?:[\p{L}\p{N}_%]|:\p{N})/u.test(after) ||
        (text.includes(".") && /^\.\d/.test(after)) ||
        !isPhone(
          text,
          all.slice(Math.max(0, offset + from - 12), offset + from),
        )
      )
        continue;
      out += run.slice(done, from) + REMOVED;
      done = to;
      i = j;
      break;
    }
  }
  return out + run.slice(done);
}

export function removeContacts(text: string): string {
  return text
    .replace(EMAIL, REMOVED)
    .replace(WEB_ADDRESS, REMOVED)
    .replace(PROFILE, REMOVED)
    .replace(DOMAIN, (address: string, domain: string) =>
      TOOLS.has(domain.toLowerCase()) || !/\p{L}.*\./u.test(domain)
        ? address
        : REMOVED,
    )
    .replace(NUMBERS, removePhones);
}

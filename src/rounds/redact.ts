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
  String.raw`\b(?:linkedin|github|gitlab)\.com${PATH}`,
  "giu",
);
// Without "https", only a known ending in lower case counts, so that
// "ASP.NET", "B.Tech" and "Node.js" stay. Without a path as well, a capital
// letter shows a name, such as "Booking.com".
const ENDINGS =
  "com|org|net|edu|gov|in|io|dev|me|ai|app|co|uk|us|au|ca|de|fr|nl|sg|ae|xyz|tech|site|online|info|biz|design|studio|blog|gg";
const DOMAIN = new RegExp(
  String.raw`(?<![\p{L}\p{N}@./-])((?:[\p{L}\p{N}][\p{L}\p{N}-]*\.)+(?:${ENDINGS}))(?![\p{L}\p{N}-]|\.[\p{Ll}\p{N}])(${PATH})?`,
  "gu",
);
// Names of tools that are written like addresses.
const TOOLS = new Set(
  "socket.io asp.net ado.net vb.net java.io draw.io fly.io quay.io k6.io sentry.io snyk.io codepen.io crates.io huggingface.co character.ai perplexity.ai together.ai otter.ai x.ai diagrams.net monday.com make.com booking.com amazon.com salesforce.com zoho.com auth0.com naukri.com flipkart.com".split(
    " ",
  ),
);

const GAP = String.raw`[ .\u00a0\u2010-\u2013-]`;
// Any run of digit groups that could hold a phone number.
const NUMBERS = new RegExp(
  String.raw`(?<![\p{L}\p{N}_]|\p{N}[.:-])(?:\(\+?\d{1,5}\)|\+?\d+)(?:${GAP}?\(\d{1,5}\)|${GAP}\d+|(?<=\))\d+)*`,
  "gu",
);
const MONEY = /(?:[₹$€£¥]|\b(?:rs|inr|usd|eur|gbp)\b\.?)\s*$/i;
// What a number counts: in lower case, one space after it on the same line.
const COUNTED =
  /^\+? (?:(?:daily|monthly|active|unique|new|total|paying|registered) )?(?:users|rows|events|requests|records|customers|downloads|visitors|views|orders|transactions|patients|students|members|installs|clicks|lines|files|items|documents|subscribers|followers|sales|units|tickets|queries|hits|impressions|sessions|devices|products|accounts)\b/;
// What is listed as IDs may not be a phone number either.
const IDS = /\bIDs\b[\s:#]*$/;

// A count can only be told from a phone number that is not laid out as usual: a
// "+" with too few digits, or ten in a row that start low. Where unsure, the
// number goes, as a lost count is better than a phone number left in.
const mayBeCount = (text: string) => {
  const digits = text.replace(/\D/g, "");
  return text.startsWith("+") ? digits.length < 10 : /^[1-5]\d{9}$/.test(text);
};

// Such as "75000-99999", with ends too even to be a phone number.
const isRange = (text: string) => /^\d{3}00[-\u2013]\d{3}(?:00|99)$/.test(text);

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
      const after = all.slice(offset + to, offset + to + 30);
      const before = all.slice(Math.max(0, offset + from - 12), offset + from);
      if (
        /^(?:[\p{L}\p{N}_%]|:\p{N})/u.test(after) ||
        (text.includes(".") && /^\.\d/.test(after)) ||
        (mayBeCount(text) && COUNTED.test(after)) ||
        (IDS.test(before) && (mayBeCount(text) || isRange(text))) ||
        !isPhone(text, before)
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
    .replace(DOMAIN, (address: string, domain: string, path?: string) => {
      // Such as "2.in", which is no address.
      if (!/\p{L}.*\./u.test(domain)) return address;
      const name = /^\p{Lu}/u.test(domain) || TOOLS.has(domain.toLowerCase());
      return !path && name ? address : REMOVED;
    })
    .replace(NUMBERS, removePhones);
}

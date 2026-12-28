// The quantities a text states, so that a rewritten answer can be held to the
// ones the person gave. Where it is unclear, a word counts: the cost is only
// that a better answer is not shown.

const listed = (words: string, value: (index: number) => number) =>
  words.split(" ").map((word, i): [string, number] => [word, value(i)]);

const UNITS = new Map(
  listed(
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen",
    (i) => i,
  ),
);
const TENS = new Map(
  listed(
    "twenty thirty forty fifty sixty seventy eighty ninety",
    (i) => (i + 2) * 10,
  ),
);
const MAGNITUDES = new Map([
  ["dozen", 12],
  ["hundred", 100],
  ["thousand", 1000],
  ["lakh", 100_000],
  ["million", 1_000_000],
  ["crore", 10_000_000],
  ["billion", 1_000_000_000],
]);
const SHARES: [RegExp, string][] = [
  [/^(?:half|halve|halves|halved|halving)$/, "half"],
  [/^(?:double|doubles|doubled|doubling)$/, "double"],
  [/^(?:triple|triples|tripled|tripling)$/, "triple"],
  [/^(?:quadruple|quadruples|quadrupled|quadrupling)$/, "quadruple"],
  [/^(?:twice|thrice|\p{L}+fold)$/u, "$&"],
];
// Written against a number, as in "10k".
const SUFFIXES: Record<string, number> = {
  k: 1000,
  m: 1_000_000,
  mn: 1_000_000,
  b: 1_000_000_000,
  bn: 1_000_000_000,
  l: 100_000,
  cr: 10_000_000,
};
// "one" beside these points at something and does not count it.
const NOT_BEFORE_ONE = new Set(
  "no any every each some the this that which another".split(" "),
);
const NOT_AFTER_ONE = new Set("of another by who that which".split(" "));

// Commas are dropped only from a number grouped the Western or the Indian way,
// so that "wards 3,12" stays two numbers.
const GROUPED = /^(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})(?:\.\d+)?$/;

export function quantities(text: string): (number | string)[] {
  const tokens =
    text
      .normalize("NFKC")
      .toLowerCase()
      // A hyphen joins "twenty-five", so it is not kept as a break.
      .match(/\d+(?:,\d+)*(?:\.\d+)?|\p{L}+|[^\s\p{L}\p{N}\u2010\u2011-]/gu) ??
    [];
  const found: (number | string)[] = [];
  // The number being read: "five hundred and five thousand".
  let total = 0;
  // The last of "thousand", "lakh" and the like in it.
  let scale = 0;
  let current: number | null = null;
  let last: "unit" | "tens" | "magnitude" | "digits" | null = null;
  const end = () => {
    // Rounded, as 2.3 million is not quite 2300000 in binary.
    if (current !== null) found.push(Number((total + current).toPrecision(12)));
    total = 0;
    scale = 0;
    current = null;
    last = null;
  };
  const isNumber = (word = "") => UNITS.has(word) || TENS.has(word);

  for (let i = 0; i < tokens.length; i++) {
    const word = tokens[i];
    const next = tokens[i + 1];
    const plural = word.endsWith("s") && MAGNITUDES.has(word.slice(0, -1));
    const magnitude = MAGNITUDES.get(plural ? word.slice(0, -1) : word);

    const part = /^(third|quarter)(s?)$/.exec(word);
    if (part) {
      // "two thirds" and "a quarter" are amounts. "the third" and "the first
      // quarter" are not.
      const of = part[1] === "third" ? 3 : 4;
      const one = current === 1 || ["a", "an"].includes(tokens[i - 1]);
      if (current !== null && (part[2] || one)) {
        found.push(`${total + current}/${of}`);
        total = scale = 0;
        current = last = null;
      } else {
        end();
        if (one) found.push(`1/${of}`);
        else if (part[2]) found.push(word);
      }
    } else if (/^\d/.test(word)) {
      // "2 crore 40 lakh" is one number.
      const more =
        last === "magnitude" && current === 0 && MAGNITUDES.has(next ?? "");
      if (!more) end();
      const parts = GROUPED.test(word)
        ? [word.replaceAll(",", "")]
        : word.split(",");
      for (const [j, part] of parts.entries()) {
        if (j) end();
        current = Number(part);
        last = "digits";
      }
      const times = Object.hasOwn(SUFFIXES, next ?? "") ? SUFFIXES[next] : 0;
      if (times && current !== null) {
        current *= times;
        last = "magnitude";
        i++;
      }
    } else if (magnitude) {
      if (current === null) {
        // "thousands of them" names no number, but is still a quantity.
        if (plural) {
          found.push(word);
          continue;
        }
        current = magnitude;
      } else if (magnitude === 100 || magnitude === 12) current *= magnitude;
      else {
        // "crore ... lakh" adds up, and "thousand million" multiplies.
        total =
          current && magnitude < scale
            ? total + current * magnitude
            : (total + current) * magnitude;
        scale = magnitude;
        current = 0;
      }
      last = "magnitude";
    } else if (word === "tens") {
      end();
      found.push(word);
    } else if (TENS.has(word)) {
      if (last !== "magnitude") end();
      current = (current ?? 0) + TENS.get(word)!;
      last = "tens";
    } else if (UNITS.has(word)) {
      const value = UNITS.get(word)!;
      const joins =
        last === "magnitude" || (last === "tens" && value > 0 && value < 10);
      if (!joins) end();
      const pointing =
        word === "one" &&
        !joins &&
        !MAGNITUDES.has(next ?? "") &&
        (NOT_BEFORE_ONE.has(tokens[i - 1]) ||
          NOT_AFTER_ONE.has(next ?? "") ||
          // "one by one"
          (tokens[i - 1] === "by" && tokens[i - 2] === "one"));
      if (pointing) continue;
      current = (current ?? 0) + value;
      last = "unit";
    } else if (word === "and" && last === "magnitude" && isNumber(next)) {
      continue;
    } else {
      end();
      const share = SHARES.find(([pattern]) => pattern.test(word));
      if (share) found.push(word.replace(...share));
    }
  }
  end();
  return found;
}

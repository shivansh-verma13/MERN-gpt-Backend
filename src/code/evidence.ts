import { matcher, type Ledger } from "./tools.js";
import type { Evidence, Snapshot } from "./types.js";

const MIN_QUOTE = 8;

const lineBreaks = (text: string) => text.split("\n").length - 1;

// The full lines around a match, or nothing if the match leaves out code on them.
// Half a line can mean the opposite, as when a "//" or a "!" is dropped.
function wholeLines(text: string, start: number, end: number) {
  const first = text.lastIndexOf("\n", start - 1) + 1;
  const next = text.indexOf("\n", end);
  const last = next === -1 ? text.length : next;
  if (
    text.slice(first, start).trim() ||
    !/^[\s;,{]*$/.test(text.slice(end, last))
  )
    return null;
  return text.slice(first, last);
}

// What an escape stands for, given what follows its first backslash.
export const unescapeOne = (code: string) =>
  code === "t" ? "\t" : code === "n" || code === "r\\n" ? "\n" : code;

const normalised = (quote: string) => quote.replaceAll("\r\n", "\n").trim();

// Models often escape a quote once more than JSON needs. A start that is only
// blank once undone would let "\not" match "ot", so that gives nothing.
function unescaped(quote: string) {
  const out = quote.replace(/\\(r\\n|[nt"\\])/g, (_, code: string) =>
    unescapeOne(code),
  );
  return out.split("\n")[0].trim() ? out : "";
}

// Every place where the quote is found as whole lines.
function matches(text: string, path: string, quote: string): Evidence[] {
  const wanted = normalised(quote);
  if ([...wanted.replace(/\s/g, "")].length < MIN_QUOTE) return [];

  const found: Evidence[] = [];
  let line = 1;
  let seen = 0;
  for (
    let at = text.indexOf(wanted);
    at !== -1;
    at = text.indexOf(wanted, at + 1)
  ) {
    line += lineBreaks(text.slice(seen, at));
    seen = at;
    const full = wholeLines(text, at, at + wanted.length);
    if (full !== null)
      found.push({
        path,
        from: line,
        to: line + lineBreaks(wanted),
        quote: full,
      });
  }
  return found;
}

// Finds a quote of whole lines in the file, and works out its lines here.
export function locate(
  snapshot: Snapshot,
  ledger: Ledger,
  path: string,
  quote: string,
): Evidence | null {
  const text = snapshot.files.find((file) => file.path === path)?.text;
  if (text === undefined) return null;
  // Only when the quote as given is nowhere, not even in part of a line. Else
  // a refused part of one line could match another that does the opposite.
  const given = normalised(quote);
  // A stray break at the end must not get part of a line past that rule.
  const bare = given.replace(/(?:(?:\\r)?\\n)+$/, "").trimEnd();
  const found = matches(
    text,
    path,
    text.includes(given)
      ? given
      : text.includes(bare)
        ? bare
        : unescaped(given),
  );

  // What was opened most recently is what the interviewer most likely means.
  for (const range of [...ledger.opened].reverse()) {
    const inside = found.find(
      ({ from, to }) =>
        range.path === path && from >= range.from && to <= range.to,
    );
    if (inside) return inside;
  }
  return found[0] ?? null;
}

// Only a search that found nothing, in all of the code, shows something is not there.
export function provedAbsent(
  snapshot: Snapshot,
  ledger: Ledger,
  text: string,
): boolean {
  const same = matcher(text.trim(), true);
  const searched = ledger.searches.filter((search) => same.test(search.text));
  return (
    snapshot.complete &&
    searched.length > 0 &&
    searched.every((search) => search.hits === 0)
  );
}

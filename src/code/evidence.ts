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

// Finds a quote of whole lines in the file, and works out its lines here.
export function locate(
  snapshot: Snapshot,
  ledger: Ledger,
  path: string,
  quote: string,
): Evidence | null {
  const text = snapshot.files.find((file) => file.path === path)?.text;
  const wanted = quote.replaceAll("\r\n", "\n").trim();
  if (text === undefined || [...wanted.replace(/\s/g, "")].length < MIN_QUOTE)
    return null;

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

import { z } from "zod";
import type { Snapshot } from "./types.js";

export type Ledger = {
  opened: { path: string; from: number; to: number }[];
  searches: { text: string; hits: number }[];
};

export type ToolDefinition = {
  name: string;
  description: string;
  schema: object;
};

const MAX_READ_LINES = 200;
const MAX_RESULTS = 30;
const MAX_READ_WIDTH = 1000;
const MAX_SEARCH_WIDTH = 300;

// A file that ends in a line break has no extra empty last line.
function splitLines(text: string) {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

// Plain text, ignoring letter case.
export const matcher = (text: string, whole = false) => {
  const plain = text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return new RegExp(whole ? `^${plain}$` : plain, "iu");
};

// For what the interviewer typed, wherever it is repeated back in a step.
const short = (text: string) => {
  const line = text.replace(/\s+/g, " ");
  return line.length > 60 ? `${line.slice(0, 60)}...` : line;
};

const count = (total: number, noun: string) =>
  `${total} ${noun}${total === 1 ? "" : "s"}`;

// Keeps the part starting at `at` in view. The mark is beside the code, never in it.
function cut(line: string, width: number, at = 0, length = 0) {
  if (line.length <= width) return { text: line };
  const before = Math.max(0, Math.floor((width - length) / 2));
  const start = Math.max(0, Math.min(at - before, line.length - width));
  return { text: line.slice(start, start + width), cut: true };
}

// Lines from `from` to `to` as the interviewer is shown them.
const numbered = (all: string[], from: number, to: number) =>
  all.slice(from - 1, to).map((line, index) => ({
    line: from + index,
    ...cut(line, MAX_READ_WIDTH),
  }));

// Every opened line once, file by file, with ranges that touch joined up.
function merged(snapshot: Snapshot, ranges: Ledger["opened"]) {
  return snapshot.files.flatMap(({ path, text }) => {
    const joined: { from: number; to: number }[] = [];
    for (const { from, to } of ranges
      .filter((range) => range.path === path)
      .sort((a, b) => a.from - b.from)) {
      const last = joined.at(-1);
      if (last && from <= last.to + 1) last.to = Math.max(last.to, to);
      else joined.push({ from, to });
    }
    const all = splitLines(text);
    return joined.map(({ from, to }) => ({
      path,
      from,
      to,
      lines: numbered(all, from, to),
    }));
  });
}

// The code behind the ledger, at most `max` characters as it is sent. What was
// opened last is taken first, and a range that doesn't fit is left out whole.
// One too long to ever fit is shortened from its end instead.
export function openedCode(snapshot: Snapshot, ledger: Ledger, max: number) {
  const taken: Ledger["opened"] = [];
  let code: ReturnType<typeof merged> = [];
  const take = (range: Ledger["opened"][number]) => {
    const next = merged(snapshot, [...taken, range]);
    if (JSON.stringify(next).length > max) return false;
    taken.push(range);
    code = next;
    return true;
  };
  for (const range of [...ledger.opened].reverse()) {
    if (JSON.stringify(merged(snapshot, [range])).length <= max) {
      take(range);
      continue;
    }
    // Halves its way to the longest start of the range that still fits.
    const before = taken.length;
    let low = range.from;
    let high = range.to - 1;
    let fits: number | undefined;
    while (low <= high) {
      const to = Math.floor((low + high) / 2);
      if (take({ ...range, to })) {
        taken.length = before;
        fits = to;
        low = to + 1;
      } else high = to - 1;
    }
    if (fits !== undefined) take({ ...range, to: fits });
  }
  return code;
}

type Result = { output: unknown; step: string };

const failed = (error: string, step: string): Result => ({
  output: { error },
  step,
});

function tool<Shape extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: Shape,
  run: (args: z.output<z.ZodObject<Shape>>) => Result,
) {
  const input = z.strictObject(shape);
  return {
    definition: { name, description, schema: z.toJSONSchema(input) },
    run(args: unknown) {
      const parsed = input.safeParse(args);
      if (parsed.success) return run(parsed.data);
      const [issue] = parsed.error.issues;
      const where = issue.path.join(".") || "the arguments";
      return failed(
        `Check ${where} for ${name}: ${short(issue.message)}.`,
        `Could not use ${name.replace("_", " ")} with those details`,
      );
    },
  };
}

export function createTools(snapshot: Snapshot, ledger: Ledger) {
  const files = new Map(
    snapshot.files.map((file) => [file.path, splitLines(file.text)]),
  );
  const lineNumber = z.number().int().min(1).optional();

  const listFiles = tool(
    "list_files",
    "List the files under a folder with their line counts, and what was left out and why. Give an empty folder for the whole repo.",
    { folder: z.string() },
    ({ folder }) => {
      const under = (path: string) => !folder || path.startsWith(`${folder}/`);
      const found = [...files]
        .filter(([path]) => under(path))
        .map(([path, lines]) => ({ path, lines: lines.length }));
      const skipped = snapshot.skipped.filter(
        ({ path, reason }) =>
          under(path) ||
          (path === folder && reason === "dependency or build folder"),
      );
      if (folder && !found.length && !skipped.length)
        return failed(
          "There is no folder by that name; use a path from the repo root with no slash at either end, or an empty text for the whole repo.",
          `Looked for a folder that is not there, ${short(folder)}`,
        );
      return {
        output: { files: found, skipped, complete: snapshot.complete },
        step: `Listed the files in ${folder ? short(folder) : "the whole repo"}`,
      };
    },
  );

  const readFile = tool(
    "read_file",
    `Read numbered lines of one file, at most ${MAX_READ_LINES} at a time. Lines start at 1 and both ends are included. Very long lines are cut and marked. Quotes used as evidence must be complete lines.`,
    { path: z.string(), from: lineNumber, to: lineNumber },
    ({ path, from = 1, to = from + MAX_READ_LINES - 1 }) => {
      const all = files.get(path);
      if (!all)
        return failed(
          "There is no file at that path; use a path exactly as list_files shows it.",
          `Looked for a file that is not there, ${short(path)}`,
        );
      const name = short(path);
      if (to < from)
        return failed(
          '"to" must not be smaller than "from".',
          `Asked for lines of ${name} in the wrong order`,
        );
      const lines = numbered(
        all,
        from,
        Math.min(to, from + MAX_READ_LINES - 1),
      );
      const totalLines = all.length;
      if (!lines.length)
        return {
          output: { path, totalLines, lines },
          step: `Looked past the end of ${name}, which has ${count(totalLines, "line")}`,
        };
      const last = from + lines.length - 1;
      ledger.opened.push({ path, from, to: last });
      return {
        output: { path, from, to: last, totalLines, lines },
        step:
          from === last
            ? `Opened ${name}, line ${from}`
            : `Opened ${name}, lines ${from} to ${last}`,
      };
    },
  );

  const searchCode = tool(
    "search_code",
    `Find lines containing a piece of plain text (not a pattern), ignoring letter case. The text must be on one line with at least 2 characters that are not spaces. Shows at most ${MAX_RESULTS} lines and counts them all.`,
    { text: z.string() },
    (args) => {
      // Padding would find nothing and so seem to show the text is absent.
      const text = args.text.trim();
      if (/[\r\n]/.test(text) || [...text.replace(/\s/g, "")].length < 2)
        return failed(
          "Search for text on a single line with at least 2 characters that are not spaces.",
          "Could not search for that text",
        );
      const pattern = matcher(text);
      const results = [];
      let hits = 0;
      for (const [path, lines] of files)
        for (const [index, line] of lines.entries()) {
          const match = pattern.exec(line);
          if (!match) continue;
          hits += 1;
          if (results.length < MAX_RESULTS)
            results.push({
              path,
              line: index + 1,
              ...cut(line, MAX_SEARCH_WIDTH, match.index, match[0].length),
            });
        }
      ledger.searches.push({ text, hits });
      return {
        output: {
          searched: text,
          hits,
          results,
          more: hits > results.length,
        },
        step: `Searched the code for "${short(text)}", ${count(hits, "matching line")}`,
      };
    },
  );

  const tools = [listFiles, readFile, searchCode];
  return {
    definitions: tools.map(({ definition }): ToolDefinition => definition),
    run(name: string, args: unknown): Result {
      const chosen = tools.find((each) => each.definition.name === name);
      return chosen
        ? chosen.run(args)
        : failed(
            "There is no tool by that name; use list_files, read_file or search_code.",
            "Tried a tool that does not exist",
          );
    },
  };
}

import { createHash } from "node:crypto";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { AgentError, type AgentModel } from "../src/code/agent.js";
import { geminiAgent, WRITER } from "../src/code/gemini-agent.js";
import {
  CHECK_REQUESTS,
  PREPARE_REQUESTS,
  questionInput,
} from "../src/code/interviewer-prompts.js";
import {
  checkAnswer,
  overall,
  prepareQuestions,
  Rejected,
  startRound,
  type CheckedAnswer,
  type CodeQuestion,
} from "../src/code/interviewer.js";
import { RepoError, type Evidence, type Snapshot } from "../src/code/types.js";

export const MARKS_FILE = "questions.txt";
export const MAX_ANSWER = 5000;
const QUESTIONS = 3;
const WAIT = 5000;
// The writer's free limit is 5 requests a minute.
const WRITER_WAIT = 15_000;
// Each kind of work may also use its round's one spare request.
const MOST_REQUESTS = {
  prepare: PREPARE_REQUESTS + 1,
  answer: CHECK_REQUESTS + 1,
};
const MAX_RUN = 1000;

type Models = { reader: AgentModel; writer: AgentModel };
type Print = (text: string) => void;
type Load = (address: string) => Promise<Snapshot>;
type Clock = { now(): number; sleep(ms: number): Promise<unknown> };

// An error whose message is our own words, so it is safe to print.
export class LabError extends Error {}

const AGENT_ERRORS: Record<AgentError["code"], string> = {
  budget: "The limit on AI requests has been reached",
  quota: "The AI service's own request limit has been reached for now",
  unavailable:
    "The AI service did not answer; if this keeps happening, check the key and the model name",
  invalid_output: "The AI did not give a usable reply",
};

// runAgent also ends with invalid_output when what reads a reply has a bug.
export const isExpected = ({ code, cause }: AgentError) =>
  code !== "invalid_output" || cause === undefined || cause instanceof Rejected;

// The name of an error's class is ours or the language's, unlike its message.
const ownFault = (error: unknown) =>
  `Our own code failed (${error instanceof Error ? error.constructor.name : "not an error"}).`;

// Never the error itself: what it holds can include code, answers or a key.
export function explain(error: unknown): string {
  if (error instanceof LabError) return error.message;
  if (error instanceof AgentError && !isExpected(error))
    return ownFault(error.cause);
  if (error instanceof AgentError) {
    // The model's name is from our own settings.
    const model = error.model ? ` for ${error.model}` : "";
    return `${AGENT_ERRORS[error.code]}${model} (${error.code}).`;
  }
  if (error instanceof RepoError)
    return `The repo could not be read (${error.code}). ${error.message}`;
  if (error instanceof DOMException && error.name === "TimeoutError")
    return "Reading the repo from GitHub took too long.";
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^E[A-Z]{2,20}$/.test(code)
    ? `A file could not be read or saved (${code}).`
    : ownFault(error);
}

// Control and direction characters from a repo could change what a terminal shows.
export const printable = (text: string) =>
  text.replace(
    /(?![\n\t])[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
    "\ufffd",
  );

const indent = (text: string, by = "  ") =>
  text
    .split("\n")
    .map((line) => (by + line).trimEnd())
    .join("\n");

function showLines({ path, from, to, quote }: Evidence) {
  const where = from === to ? `line ${from}` : `lines ${from}-${to}`;
  const lines = quote
    .split("\n")
    .map((line, i) => `${String(from + i).padStart(6)} | ${line}`.trimEnd());
  return [`${path}, ${where}`, ...lines].join("\n");
}

// Which models a run uses, and the name its results are saved under.
export function modelNames(env: Record<string, string | undefined>) {
  const reader = env.GEMINI_MODEL ?? "gemini-3.5-flash-lite";
  const writer = env.GEMINI_WRITER_MODEL || WRITER.model;
  return { reader, writer, both: `${reader} + ${writer}` };
}

export const labModels = (
  key: string,
  names: ReturnType<typeof modelNames>,
  timeout: number,
): Models => ({
  reader: geminiAgent(key, names.reader, timeout),
  writer: geminiAgent(key, names.writer, WRITER.timeout, WRITER.settings),
});

// The prepared cases.

const text = z.string().trim().min(1);
const answerText = text.max(MAX_ANSWER);
const casesSchema = z
  .array(
    z.strictObject({
      repo: z.string().regex(/^[\w-]+\/[\w.-]+$/),
      sha: z.string().regex(/^[0-9a-f]{40}$/),
      questions: z
        .array(
          z.strictObject({
            topic: questionInput.shape.topic,
            text,
            facts: z.array(text).min(1),
            basis: z
              .array(z.strictObject({ path: text, quote: z.string().min(1) }))
              .min(1),
            correct: answerText,
            wrong: answerText,
          }),
        )
        .length(2),
    }),
  )
  .length(5)
  .refine(
    (cases) =>
      new Set(cases.map(({ repo }) => repoName(repo).toLowerCase())).size ===
      cases.length,
    "each repo must have its own name",
  );
export type Case = z.infer<typeof casesSchema>[number];

const repoName = (repo: string) => repo.split("/")[1];

export function readCases(json: string): Case[] {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    throw new LabError("The cases file is not valid JSON.");
  }
  const read = casesSchema.safeParse(data);
  if (read.success) return read.data;
  const [issue] = read.error.issues;
  throw new LabError(
    `The cases file is wrong at ${issue.path.join(".") || "the top"}: ${issue.message}`,
  );
}

// A plain comparison, apart from the code whose evidence it checks.
export function linesMatch(
  snapshot: Snapshot,
  { path, from, to, quote }: Evidence,
): boolean {
  const lines = snapshot.files
    .find((file) => file.path === path)
    ?.text.split("\n");
  return (
    lines !== undefined &&
    from >= 1 &&
    to >= from &&
    to <= lines.length &&
    lines.slice(from - 1, to).join("\n") === quote
  );
}

export function findLines(snapshot: Snapshot, path: string, quote: string) {
  const file = snapshot.files.find((each) => each.path === path);
  const height = quote.split("\n").length;
  const count = file?.text.split("\n").length ?? 0;
  for (let from = 1; from + height - 1 <= count; from++) {
    const found = { path, from, to: from + height - 1, quote };
    if (linesMatch(snapshot, found)) return found;
  }
  return null;
}

export async function loadCase({ repo, sha }: Case, load: Load) {
  const snapshot = await load(`https://github.com/${repo}/tree/${sha}`);
  if (snapshot.sha !== sha)
    throw new LabError(
      `GitHub sent ${repo} at another commit, not the commit in the cases file.`,
    );
  return snapshot;
}

export async function checkCases(cases: Case[], load: Load, print: Print) {
  let all = 0;
  let found = 0;
  for (const each of cases) {
    const snapshot = await loadCase(each, load);
    print(`${each.repo} at ${each.sha}`);
    for (const [index, { basis }] of each.questions.entries())
      for (const { path, quote } of basis) {
        all += 1;
        const at = findLines(snapshot, path, quote);
        if (at) found += 1;
        print(
          at
            ? `  found, question ${index + 1}: ${showLines(at).split("\n")[0]}`
            : `  NOT FOUND, ${repoName(each.repo)} question ${index + 1}: ${path}\n${indent(quote, "    ")}`,
        );
      }
  }
  print(`${found} of ${all} quotes are there as complete lines.`);
  return found === all;
}

// The command and the run it belongs to.

const USAGE = `Use one of:
  npm run accuracy -- --max-requests 25   check with real AI, sending at most 25 requests
  npm run accuracy -- --score             show the score so far, without AI
  npm run accuracy -- --check-cases       check the prepared quotes, without AI
The limit has to be a whole number from ${MOST_REQUESTS.answer} to ${MAX_RUN}.`;

export function readCommand(
  args: string[],
):
  | { mode: "run"; maxRequests: number }
  | { mode: "score" }
  | { mode: "check-cases" } {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        "max-requests": { type: "string" },
        score: { type: "boolean" },
        "check-cases": { type: "boolean" },
      },
    }));
  } catch {
    throw new LabError(`That command could not be read.\n${USAGE}`);
  }
  if (values.score && values["check-cases"])
    throw new LabError(`Choose --score or --check-cases, not both.\n${USAGE}`);
  if (values.score) return { mode: "score" };
  if (values["check-cases"]) return { mode: "check-cases" };
  const given = values["max-requests"];
  if (given === undefined)
    throw new LabError(`Say how many AI requests may be sent.\n${USAGE}`);
  const maxRequests = /^\d{1,6}$/.test(given) ? Number(given) : 0;
  if (maxRequests < MOST_REQUESTS.answer || maxRequests > MAX_RUN)
    throw new LabError(`--max-requests can't be used as given.\n${USAGE}`);
  return { mode: "run", maxRequests };
}

type SourceFile = { path: string; text: string };

// Results made by different versions must never be mixed.
export function fingerprint(
  modelName: string,
  casesText: string,
  code: SourceFile[],
) {
  const same = (each: string) => each.replaceAll("\r\n", "\n");
  const files = code
    .map(({ path, text }) => [path, same(text)])
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash("sha256")
    .update(JSON.stringify([modelName, same(casesText), files]))
    .digest("hex")
    .slice(0, 12);
}

// Counts every request before it is sent. `failure` remembers why requests can't
// go on, as checkAnswer hides that when it still has a first check to give.
// `refused` says that the model itself ended the work, which only a safety check does.
export function limitModel(models: Models, max: number, clock: Clock) {
  let last: number | undefined;
  let lastWritten: number | undefined;
  const limit =
    (model: AgentModel, writing: boolean): AgentModel =>
    async (request) => {
      try {
        if (limited.used >= max)
          throw new AgentError("budget", "This run's limit has been reached.");
        limited.used += 1;
        if (writing) limited.written += 1;
        const ready = Math.max(
          last === undefined ? 0 : last + WAIT,
          writing && lastWritten !== undefined ? lastWritten + WRITER_WAIT : 0,
        );
        const wait = ready - clock.now();
        if (wait > 0) await clock.sleep(wait);
        try {
          return await model(request);
        } finally {
          last = clock.now();
          if (writing) lastWritten = last;
        }
      } catch (error) {
        if (error instanceof AgentError && error.code === "invalid_output")
          limited.refused = true;
        else limited.failure = { error };
        if (writing && error instanceof AgentError && error.code === "quota")
          limited.writerOut = true;
        throw error;
      }
    };
  const limited = {
    used: 0,
    written: 0,
    failure: undefined as { error: unknown } | undefined,
    refused: false,
    // The writer has run out of requests, though the reader may not have.
    writerOut: false,
    reader: limit(models.reader, false),
    writer: limit(models.writer, true),
  };
  return limited;
}

// The results on disk, one file for each unit of work.

type UnitRef =
  | { id: string; kind: "prepare"; from: Case }
  | {
      id: string;
      kind: "answer";
      from: Case;
      question: number;
      expected: "correct" | "wrong";
    };

export function listUnits(cases: Case[]): UnitRef[] {
  return [
    ...cases.map((from) => ({
      id: `prepare-${repoName(from.repo)}`,
      kind: "prepare" as const,
      from,
    })),
    ...cases.flatMap((from) =>
      from.questions.flatMap((_, question) =>
        (["correct", "wrong"] as const).map((expected) => ({
          id: `answer-${repoName(from.repo)}-${question + 1}-${expected}`,
          kind: "answer" as const,
          from,
          question,
          expected,
        })),
      ),
    ),
  ];
}

const FAILED = {
  refused: "refused by Google's safety check",
  noReply: "no usable reply in the requests it had",
  tooFew: "too few valid questions",
} as const;

// As interviewer.ts words it when searches prove that something is not there.
const PROVED_ABSENT = /We searched all the code for ".+" and found nothing\.$/s;

const evidenceSchema = z.object({
  path: z.string(),
  from: z.number().int(),
  to: z.number().int(),
  quote: z.string(),
  matched: z.boolean(),
});
const unitBase = {
  id: z.string(),
  model: z.string(),
  requests: z.number().int().positive(),
  failed: z.enum(Object.values(FAILED)).nullable(),
};
const unitSchema = z
  .discriminatedUnion("kind", [
    z.object({
      ...unitBase,
      kind: z.literal("prepare"),
      questions: z
        .array(
          z.object({
            id: z.string(),
            topic: z.string(),
            text: z.string(),
            facts: z.array(z.string()),
            flow: z.array(z.string()),
            basis: z.array(evidenceSchema).min(1),
          }),
        )
        .max(QUESTIONS),
    }),
    z.object({
      ...unitBase,
      kind: z.literal("answer"),
      claims: z.array(
        z.object({
          text: z.string(),
          result: z.enum(["supported", "contradicted", "unsettled"]),
          evidence: z.array(evidenceSchema),
          note: z.string(),
          wouldSettle: z.string().nullable(),
        }),
      ),
      stronger: z
        .object({ text: z.string(), evidence: z.array(evidenceSchema) })
        .nullable(),
    }),
  ])
  // What our own code can never have saved.
  .superRefine((unit, context) => {
    const refuse = (message: string) =>
      context.addIssue({ code: "custom", message });
    if (unit.kind === "prepare") {
      if (unit.questions.some(({ id }, index) => id !== `q${index + 1}`))
        refuse("its questions are not q1 to q3 in order");
      if ((unit.failed !== null) !== unit.questions.length < QUESTIONS)
        refuse("its questions don't fit whether it failed");
      return;
    }
    if ((unit.failed !== null) !== !unit.claims.length)
      refuse("its claims don't fit whether it failed");
    for (const { result, evidence, note } of unit.claims) {
      if (result === "contradicted" && !evidence.length)
        refuse("a contradicted claim has no evidence");
      if (
        result === "supported" &&
        !evidence.length &&
        !PROVED_ABSENT.test(note)
      )
        refuse("a supported claim has no evidence and no proved absence");
    }
  });
export type Unit = z.infer<typeof unitSchema>;

const isMissing = (error: unknown) =>
  (error as { code?: unknown } | null)?.code === "ENOENT";

async function readIfThere(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

// The unit in a saved text, or what is wrong with it.
function readUnit(saved: string, ref: UnitRef, modelName: string) {
  let data: unknown;
  try {
    data = JSON.parse(saved);
  } catch {
    return "it is not valid JSON";
  }
  const { data: unit, error } = unitSchema.safeParse(data);
  if (error) {
    const [{ path, message, code }] = error.issues;
    return code === "custom"
      ? message
      : `it is wrong at ${path.join(".") || "the top"}`;
  }
  if (unit.id !== ref.id || unit.kind !== ref.kind)
    return "it is the result of other work";
  return unit.model === modelName ? unit : "it was made with another model";
}

export async function readResults(
  dir: string,
  cases: Case[],
  modelName: string,
) {
  const units = new Map<string, Unit>();
  for (const ref of listUnits(cases)) {
    const path = join(dir, `${ref.id}.json`);
    const saved = await readIfThere(path);
    if (saved === null) continue;
    const unit = readUnit(saved, ref, modelName);
    if (typeof unit === "string")
      throw new LabError(
        `The saved result ${path} can't be used: ${unit}. Delete that file to do its work again.${
          ref.kind === "prepare"
            ? ` If ${MARKS_FILE} is there too, rename it: its marks for this repo belong to the old questions. A new one is then written, and you can copy your marks for the other repos into it.`
            : ""
        }`,
      );
    units.set(ref.id, unit);
  }
  return units;
}

async function saveUnit(dir: string, unit: Unit) {
  const path = join(dir, `${unit.id}.json`);
  await writeFile(`${path}.tmp`, `${JSON.stringify(unit, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
}

// The questions for a person to mark.

export type Marks = Map<string, { good: boolean | null; note: string }>;
type Prepared = Extract<Unit, { kind: "prepare" }>["questions"][number];

const INTRO = `Questions the AI wrote, for a person to judge.

After "Mark:" write yes if the question is relevant and correct, or no if it is not.
Relevant: it asks why the code is as it is, or what that causes or prevents.
Correct: the question and all of its facts fit the quoted lines and the repo.
After "Note:" you can say why. Change nothing else.
`;

function markable(units: Map<string, Unit>) {
  const found = new Map<string, Prepared>();
  for (const unit of units.values())
    if (unit.kind === "prepare")
      for (const question of unit.questions)
        found.set(
          `${unit.id.slice("prepare-".length)} ${question.id}`,
          question,
        );
  return found;
}

// All of it is indented, so nothing in it can pass as a heading or a mark.
const describeQuestion = ({ topic, text, facts, basis }: Prepared) =>
  printable(
    indent(
      [
        `Topic: ${topic}`,
        "Question:",
        indent(text),
        "Facts:",
        ...facts.map((fact) => indent(`- ${fact}`)),
        "Code:",
        ...basis.map((each) => indent(showLines(each))),
      ].join("\n"),
    ),
  );

const questionsText = (units: Map<string, Unit>) =>
  [
    INTRO,
    ...[...markable(units)].map(
      ([name, question]) =>
        `### ${name}\n\n${describeQuestion(question)}\n\nMark:\nNote:\n`,
    ),
  ].join("\n");

async function writeQuestions(
  dir: string,
  cases: Case[],
  units: Map<string, Unit>,
  print: Print,
) {
  if (cases.some(({ repo }) => !units.has(`prepare-${repoName(repo)}`))) return;
  const path = join(dir, MARKS_FILE);
  try {
    // A link appears all at once, and never replaces a file with marks in it.
    await writeFile(`${path}.tmp`, questionsText(units));
    await link(`${path}.tmp`, path);
  } catch (error) {
    if ((error as { code?: unknown }).code !== "EEXIST") throw error;
  } finally {
    await rm(`${path}.tmp`, { force: true });
  }
  print(`The questions to mark are in ${path}`);
}

export function readMarks(file: string, units: Map<string, Unit>): Marks {
  const tidy = (part: string) =>
    part
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n")
      .trim();
  const wrong = (name: string, what: string) =>
    new LabError(`${MARKS_FILE}, "${printable(name)}": ${printable(what)}`);
  const questions = markable(units);
  const marks: Marks = new Map();
  const [, ...sections] = file.replaceAll("\r\n", "\n").split(/^### /m);
  for (const section of sections) {
    const [heading, ...lines] = section.split("\n");
    const name = heading.trim();
    const question = questions.get(name);
    if (!question) throw wrong(name, "there is no such question.");
    if (marks.has(name)) throw wrong(name, "it is there more than once.");
    const at = lines.flatMap((line, i) => (/^mark\b/i.test(line) ? [i] : []));
    if (at.length !== 1)
      throw wrong(name, 'it needs exactly one line that starts with "Mark:".');
    const rest = lines.slice(at[0] + 1).join("\n");
    const mark = /^Mark:(.*)$/i.exec(lines[at[0]])?.[1].trim().toLowerCase();
    if (mark === undefined || !["", "yes", "no"].includes(mark))
      throw wrong(
        name,
        `the mark has to be yes or no, not "${lines[at[0]].slice(0, 80)}".`,
      );
    if (!/^\s*Note:/i.test(rest))
      throw wrong(name, 'the line after the mark has to start with "Note:".');
    if (
      tidy(lines.slice(0, at[0]).join("\n")) !==
      tidy(describeQuestion(question))
    )
      throw wrong(name, "its text no longer matches the saved question.");
    marks.set(name, {
      good: mark ? mark === "yes" : null,
      note: rest.replace(/^\s*Note:/i, "").trim(),
    });
  }
  for (const name of questions.keys())
    if (!marks.has(name)) throw wrong(name, "it is missing from the file.");
  return marks;
}

export async function loadMarks(dir: string, units: Map<string, Unit>) {
  const file = await readIfThere(join(dir, MARKS_FILE));
  return file === null ? null : readMarks(file, units);
}

// Running.

function caseQuestion(
  snapshot: Snapshot,
  { from, question }: Extract<UnitRef, { kind: "answer" }>,
): CodeQuestion {
  const { topic, text, facts, basis } = from.questions[question];
  return {
    id: `q${question + 1}`,
    topic,
    text,
    facts,
    flow: [...new Set(basis.map(({ path }) => path))],
    basis: basis.map(({ path, quote }) => {
      const found = findLines(snapshot, path, quote);
      if (!found)
        throw new LabError(
          `A quote in the cases file is not in ${from.repo}. Run --check-cases.`,
        );
      return found;
    }),
  };
}

async function runUnit(
  ref: UnitRef,
  snapshot: Snapshot,
  limited: ReturnType<typeof limitModel>,
  modelName: string,
): Promise<Unit> {
  const before = limited.used;
  limited.refused = false;
  const round = startRound(snapshot);
  const { signal } = new AbortController();
  const check = (evidence: Evidence[]) =>
    evidence.map((each) => ({ ...each, matched: linesMatch(snapshot, each) }));

  let questions: CodeQuestion[] = [];
  let checked: CheckedAnswer = { claims: [], stronger: null };
  let failed: Unit["failed"] = null;
  try {
    if (ref.kind === "prepare")
      questions = await prepareQuestions(round, limited, signal);
    else
      checked = await checkAnswer(
        round,
        caseQuestion(snapshot, ref),
        ref.from.questions[ref.question][ref.expected],
        limited.reader,
        signal,
      );
  } catch (error) {
    if (
      !(error instanceof AgentError && error.code === "invalid_output") ||
      !isExpected(error)
    )
      throw error;
    const rejected = error.cause instanceof Rejected ? error.cause : null;
    if (ref.kind === "prepare") questions = rejected?.kept ?? [];
    failed = limited.refused
      ? FAILED.refused
      : ref.kind === "prepare" && rejected
        ? FAILED.tooFew
        : FAILED.noReply;
  }
  if (limited.failure) throw limited.failure.error;

  const base = {
    id: ref.id,
    model: modelName,
    requests: limited.used - before,
    failed,
  };
  if (ref.kind === "prepare")
    return {
      ...base,
      kind: "prepare",
      questions: questions.map((each) => ({
        ...each,
        basis: check(each.basis),
      })),
    };
  const { claims, stronger } = checked;
  return {
    ...base,
    kind: "answer",
    claims: claims.map((claim) => ({
      ...claim,
      evidence: check(claim.evidence),
    })),
    stronger: stronger && { ...stronger, evidence: check(stronger.evidence) },
  };
}

// Does what is left, as far as the limit allows. True once every unit is saved.
export async function runAccuracy({
  cases,
  dir,
  reader,
  writer,
  modelName,
  maxRequests,
  load,
  clock,
  print,
}: Models & {
  cases: Case[];
  dir: string;
  modelName: string;
  maxRequests: number;
  load: Load;
  clock: Clock;
  print: Print;
}): Promise<boolean> {
  await mkdir(dir, { recursive: true });
  const units = await readResults(dir, cases, modelName);
  const all = listUnits(cases);
  const limited = limitModel({ reader, writer }, maxRequests, clock);
  const snapshots = new Map<Case, Snapshot>();

  const tooBig = new Set<UnitRef["kind"]>();

  let stopped: string | undefined;
  for (const ref of all) {
    if (units.has(ref.id)) continue;
    // Only preparing needs the writer, so the answers can still be checked.
    if (ref.kind === "prepare" && limited.writerOut) continue;
    // A unit that might not fit is left for later, so no request is wasted.
    const left = maxRequests - limited.used;
    if (MOST_REQUESTS[ref.kind] > left) {
      if (!tooBig.has(ref.kind))
        print(
          `Left for later: ${ref.id} can need ${MOST_REQUESTS[ref.kind]} requests, and this run has ${left} left.`,
        );
      tooBig.add(ref.kind);
      continue;
    }
    try {
      const snapshot =
        snapshots.get(ref.from) ?? (await loadCase(ref.from, load));
      snapshots.set(ref.from, snapshot);
      const unit = await runUnit(ref, snapshot, limited, modelName);
      await saveUnit(dir, unit);
      units.set(ref.id, unit);
      const ending = unit.failed ? `, but it failed: ${unit.failed}` : "";
      print(`Done: ${ref.id} (requests: ${unit.requests})${ending}`);
    } catch (error) {
      stopped = `Stopped at ${ref.id}, which was not saved. ${explain(error)}`;
      if (ref.kind === "prepare" && limited.writerOut) {
        // The next unit must not be refused for this one's failure.
        limited.failure = undefined;
        continue;
      }
      print(stopped);
      stopped = undefined;
      break;
    }
  }
  if (stopped) print(stopped);

  await writeQuestions(dir, cases, units, print);
  const finished = units.size === all.length;
  const least = Math.min(
    ...all
      .filter(({ id }) => !units.has(id))
      .map(({ kind }) => MOST_REQUESTS[kind]),
  );
  const next =
    least > maxRequests
      ? `What is left needs --max-requests ${least} or more.`
      : "Run the same command again to carry on from here.";
  print(
    `AI requests used: ${limited.used} of at most ${maxRequests}, ${limited.written} of them to the writer, which has a free limit of 20 a day and 5 a minute`,
  );
  print(
    finished
      ? `All ${all.length} pieces of work are done.`
      : `${units.size} of ${all.length} pieces of work are done. ${next}`,
  );
  return finished;
}

// Scoring.

type Status = "PASS" | "FAIL" | "NOT FINISHED";

export function score(
  cases: Case[],
  units: Map<string, Unit>,
  marks: Marks | null,
) {
  const wrong: string[] = [];
  const all = listUnits(cases);
  const missing = (kind?: string, expected?: string) =>
    all.filter(
      (ref) =>
        !units.has(ref.id) &&
        (!kind || ref.kind === kind) &&
        (!expected || (ref.kind === "answer" && ref.expected === expected)),
    ).length;

  let quotes = 0;
  let matched = 0;
  let good = 0;
  let unmarked = 0;
  const outcomes = {
    correct: { supported: 0, contradicted: 0 },
    wrong: { supported: 0, contradicted: 0 },
  };
  const count = (id: string, evidence: (Evidence & { matched: boolean })[]) => {
    for (const each of evidence) {
      quotes += 1;
      if (each.matched) matched += 1;
      else
        wrong.push(
          `${id}: these lines are not in the repo\n${indent(showLines(each))}`,
        );
    }
  };

  for (const ref of all) {
    const unit = units.get(ref.id);
    if (!unit) continue;
    const name = repoName(ref.from.repo);
    if (unit.kind === "prepare") {
      const lost = QUESTIONS - unit.questions.length;
      if (lost)
        wrong.push(
          `${name}: ${lost} ${lost === 1 ? "question" : "questions"} missing (${unit.failed})`,
        );
      for (const question of unit.questions) {
        count(ref.id, question.basis);
        const mark = marks?.get(`${name} ${question.id}`);
        if (!mark || mark.good === null) unmarked += 1;
        else if (mark.good) good += 1;
        else
          wrong.push(
            `${name} ${question.id}: marked no${mark.note && `, "${mark.note}"`}\n${indent(question.text)}`,
          );
      }
    } else if (ref.kind === "answer") {
      const { claims, stronger } = unit;
      for (const { evidence } of [...claims, ...(stronger ? [stronger] : [])])
        count(ref.id, evidence);
      const result = unit.failed ? "failed" : overall(unit);
      if (result === "supported" || result === "contradicted")
        outcomes[ref.expected][result] += 1;
      if (
        result === (ref.expected === "correct" ? "supported" : "contradicted")
      )
        continue;
      wrong.push(
        [
          `${name}, question ${ref.question + 1}, ${ref.expected} answer: ${result === "failed" ? `no usable result (${unit.failed})` : result}`,
          `  Question: ${ref.from.questions[ref.question].text}`,
          `  Answer: ${ref.from.questions[ref.question][ref.expected]}`,
          ...claims.map((claim) => indent(showClaim(claim))),
        ].join("\n"),
      );
    }
  }

  const check = (
    label: string,
    value: string,
    mark: string,
    unfinished: number,
    ok: boolean,
  ): { label: string; value: string; mark: string; status: Status } => ({
    label,
    value,
    mark,
    status: unfinished ? "NOT FINISHED" : ok ? "PASS" : "FAIL",
  });
  const answers = (
    expected: "correct" | "wrong",
    result: "supported" | "contradicted",
    mark: string,
    ok: (count: number) => boolean,
  ) => {
    const number = outcomes[expected][result];
    return check(
      `${expected === "correct" ? "Correct" : "Wrong"} answers ${result}`,
      `${number} of 10`,
      mark,
      missing("answer", expected),
      ok(number),
    );
  };
  const checks = [
    check(
      "Quotes and lines that exist",
      `${matched} of ${quotes}`,
      "all",
      missing(),
      matched === quotes,
    ),
    check(
      "Questions marked relevant and correct",
      `${good} of 15`,
      "at least 13",
      missing("prepare") + unmarked,
      good >= 13,
    ),
    answers("correct", "supported", "at least 8", (n) => n >= 8),
    answers("correct", "contradicted", "none", (n) => n === 0),
    answers("wrong", "contradicted", "at least 7", (n) => n >= 7),
    answers("wrong", "supported", "at most 1", (n) => n <= 1),
  ];
  const has = (status: Status) => checks.some((each) => each.status === status);
  const status: Status = has("NOT FINISHED")
    ? "NOT FINISHED"
    : has("FAIL")
      ? "FAIL"
      : "PASS";
  return {
    status,
    checks,
    wrong,
    left: missing(),
    unmarked: unmarked + missing("prepare") * QUESTIONS,
  };
}

export function scoreText({
  status,
  checks,
  wrong,
  left,
  unmarked,
}: ReturnType<typeof score>) {
  return [
    ...checks.map(
      ({ label, value, mark, status }) =>
        `${status}: ${label}: ${value} (mark: ${mark})`,
    ),
    ...(wrong.length ? ["", "What came out wrong:", "", ...wrong] : []),
    "",
    ...(status === "NOT FINISHED"
      ? [`Still to do: ${left} pieces of work and ${unmarked} marks.`]
      : []),
    `Result: ${status}`,
  ].join("\n");
}

// A round at the command line.

export function showClaim({
  text,
  result,
  evidence,
  note,
  wouldSettle,
}: CheckedAnswer["claims"][number]) {
  return [
    `${result}: "${text}"`,
    ...(note ? [indent(note)] : []),
    ...(wouldSettle ? [indent(`What would settle it: ${wouldSettle}`)] : []),
    ...evidence.map((each) => indent(showLines(each))),
  ].join("\n");
}

type NextLine = () => Promise<string | null>;

// An answer ends at an empty line or at the end of what is typed.
async function readTyped(nextLine: NextLine, print: Print) {
  for (;;) {
    const lines: string[] = [];
    for (let line = await nextLine(); line?.trim(); line = await nextLine())
      lines.push(line);
    const answer = lines.join("\n").trim();
    if (answer.length <= MAX_ANSWER) return answer;
    print(
      `That is ${answer.length} characters, and an answer can have at most ${MAX_ANSWER} characters. Please type a shorter one.`,
    );
  }
}

export async function playRound({
  snapshot,
  reader,
  writer,
  nextLine,
  print,
  signal,
}: Models & {
  snapshot: Snapshot;
  nextLine: NextLine;
  print: Print;
  signal: AbortSignal;
}) {
  const round = startRound(snapshot);
  let written = 0;
  const counted: AgentModel = (request) => {
    written += 1;
    return writer(request);
  };
  try {
    const questions = await prepareQuestions(
      round,
      { reader, writer: counted },
      signal,
      print,
    );
    for (const [index, question] of questions.entries()) {
      print(`\nQuestion ${index + 1} of ${questions.length}: ${question.text}`);
      print("Type your answer, then an empty line. An empty answer skips it.");
      const answer = await readTyped(nextLine, print);
      if (!answer) {
        print("Skipped.");
        continue;
      }
      let checked;
      try {
        checked = await checkAnswer(round, question, answer, reader, signal);
      } catch (error) {
        if (!(error instanceof AgentError && error.code === "invalid_output"))
          throw error;
        print(`This answer could not be checked. ${explain(error)}`);
        continue;
      }
      for (const claim of checked.claims) print(`\n${showClaim(claim)}`);
      if (checked.stronger)
        print(
          [
            "\nA stronger answer:",
            indent(checked.stronger.text),
            ...checked.stronger.evidence.map((each) => indent(showLines(each))),
          ].join("\n"),
        );
    }
  } finally {
    print(
      `\nAI requests used: ${round.budget.used}, ${written} of them to the writer, which has a free limit of 20 a day and 5 a minute`,
    );
  }
}

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentError, type AgentModel } from "../src/code/agent.js";
import { RepoError, type Snapshot } from "../src/code/types.js";
import {
  checkCases,
  explain,
  fingerprint,
  labModels,
  limitModel,
  linesMatch,
  listUnits,
  modelNames,
  MARKS_FILE,
  playRound,
  printable,
  readCases,
  readCommand,
  readMarks,
  readResults,
  runAccuracy,
  score,
  scoreText,
  type Marks,
  type Unit,
} from "../scripts/code-lab.js";

const LIMIT = "const signIn = rateLimit({ windowMs: 60_000, limit: 10 });";
const SAVE = "await notes.insertOne({ owner, text });";
const FILES = [
  { path: "src/app.ts", text: `import x from "x";\n${LIMIT}\nuse(signIn);\n` },
  { path: "src/notes.ts", text: `  ${SAVE}\n  return { saved: true };\n` },
];
const REPOS = ["one", "two", "three", "four", "five"];
const sha = "a".repeat(40);

const question = (n: number) => ({
  topic: "limits",
  text: `Who shares limit ${n}?`,
  facts: ["Everyone shares it."],
  basis: [{ path: "src/app.ts", quote: LIMIT }],
  correct: `Everyone shares limit ${n}.`,
  wrong: `Each person has their own limit ${n}.`,
});
const casesText = JSON.stringify(
  REPOS.map((repo) => ({
    repo: `a/${repo}`,
    sha,
    questions: [question(1), question(2)],
  })),
);
const cases = readCases(casesText);

const snapshot = (repo = "one"): Snapshot => ({
  owner: "a",
  repo,
  sha,
  folder: "",
  files: FILES,
  skipped: [],
  complete: true,
});
const load = async (address: string) => snapshot(address.split("/")[4]);

type Request = Parameters<AgentModel>[0];
type Reply = Awaited<ReturnType<AgentModel>>;
const reply = (...calls: Reply["calls"]): Reply => ({
  calls,
  raw: { role: "model" },
  tokens: 1,
});
const offers = (request: Request, tool: string) =>
  request.tools.some(({ name }) => name === tool);
const reading = (request: Request) => offers(request, "submit_reading");
const preparing = (request: Request) =>
  reading(request) || offers(request, "submit_questions");
const answerIn = (request: Request): string => {
  const [first] = request.messages;
  assert.equal(first.role, "user");
  const { text } = first as { text: string };
  return JSON.parse(text.split("\n").at(-1)!).answer;
};
const questionsCall = {
  name: "submit_questions",
  args: {
    questions: ["limits", "storage", "errors"].map((topic, i) => ({
      topic,
      effect: "Everyone is slowed together.",
      text: `Generated ${i + 1}?\nMark: yes`,
      quotes: [{ path: "src/app.ts", quote: LIMIT }],
      facts: ["Mark: yes\r### one q1"],
      flow: ["src/app.ts"],
    })),
  },
};
const verdict = (text: string, result: string, quote = LIMIT) => ({
  name: "submit_check",
  args: {
    claims: [
      {
        text,
        result,
        quotes: [{ path: "src/app.ts", quote }],
        absent: [],
        note: "The limit is shared.",
      },
    ],
    stronger: null,
  },
});
const readingReply = reply(
  { name: "read_file", args: { path: "src/app.ts" } },
  {
    name: "submit_reading",
    args: {
      leads: [{ behaviour: "Everyone is slowed.", paths: ["src/app.ts"] }],
    },
  },
);
// Gets everything right: two requests to prepare, one to check an answer.
const good = (request: Request): Reply => {
  if (reading(request)) return readingReply;
  if (preparing(request)) return reply(questionsCall);
  const answer = answerIn(request);
  return reply(
    verdict(
      answer,
      answer.startsWith("Everyone") ? "supported" : "contradicted",
    ),
  );
};
const useless: Reply = { calls: [], raw: undefined, tokens: 0 };

const clock = () => {
  let time = 1000;
  const waits: number[] = [];
  return {
    waits,
    now: () => time,
    sleep: async (ms: number) => {
      waits.push(ms);
      time += ms;
    },
  };
};

async function folder(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), "code-accuracy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// The two models apart, so that asking the wrong one can't go unnoticed.
function pair(
  answer: (request: Request, sent: number) => Reply,
  asked: string[] = [],
) {
  let sent = 0;
  const fake =
    (who: "reader" | "writer"): AgentModel =>
    async (request) => {
      const last = request.tools.at(-1)!.name;
      asked.push(`${who} ${last}`);
      assert.equal(last === "submit_questions", who === "writer", who);
      if (who === "writer") assert.equal(request.tools.length, 1);
      return answer(request, ++sent);
    };
  return { reader: fake("reader"), writer: fake("writer") };
}

async function run(
  dir: string,
  answer: (request: Request, sent: number) => Reply,
  maxRequests = 1000,
  loading = load,
  using = cases,
) {
  const printed: string[] = [];
  const asked: string[] = [];
  let sent = 0;
  const finished = await runAccuracy({
    cases: using,
    dir,
    ...pair((request) => answer(request, ++sent), asked),
    modelName: "fake",
    maxRequests,
    load: loading,
    clock: clock(),
    print: (text) => printed.push(text),
  });
  return { finished, sent, asked, printed: printed.join("\n") };
}

// The prepared cases.

test("the prepared cases are five pinned repos with two questions each", async () => {
  const real = readCases(
    await readFile(
      new URL("../evals/code-interviewer.json", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(
    real.map(({ repo }) => repo.split("/")[1]),
    [
      "MERN-gpt-Backend",
      "ai-companion",
      "virallens-doc-chat",
      "IncidentPilot-AI",
      "VideoMeetBackend",
    ],
  );
  assert.ok(real[0].sha.startsWith("64ca4b7"));
  assert.equal(listUnits(real).length, 25);
  for (const { questions } of real)
    for (const { correct, wrong } of questions) {
      const ratio = correct.length / wrong.length;
      assert.ok(ratio > 0.8 && ratio < 1.25, "one answer is much longer");
    }
});

for (const [what, change] of [
  ["four repos", (list: any[]) => list.pop()], // eslint-disable-line @typescript-eslint/no-explicit-any
  ["one question", (list: any[]) => list[0].questions.pop()], // eslint-disable-line @typescript-eslint/no-explicit-any
  ["a short commit", (list: any[]) => (list[0].sha = "64ca4b7")], // eslint-disable-line @typescript-eslint/no-explicit-any
  ["a repo twice", (list: any[]) => (list[1].repo = list[0].repo)], // eslint-disable-line @typescript-eslint/no-explicit-any
  ["an unknown topic", (list: any[]) => (list[0].questions[0].topic = "x")], // eslint-disable-line @typescript-eslint/no-explicit-any
  ["no quotes", (list: any[]) => (list[0].questions[0].basis = [])], // eslint-disable-line @typescript-eslint/no-explicit-any
] as const)
  test(`a cases file with ${what} is refused`, () => {
    const list = JSON.parse(casesText);
    change(list);
    assert.throws(() => readCases(JSON.stringify(list)), /cases file/i);
  });

test("checking the cases finds every quote in the fixture", async () => {
  const printed: string[] = [];
  assert.equal(
    await checkCases(cases, load, (text) => printed.push(text)),
    true,
  );
  assert.match(printed.join("\n"), /src\/app\.ts, line 2\b/);
  assert.match(printed.at(-1)!, /10 of 10/);
});

for (const [what, quote] of [
  ["part of a line", LIMIT.slice(0, -2)],
  ["other blanks", ` ${LIMIT}`],
  ["changed code", LIMIT.replace("10", "20")],
])
  test(`checking the cases reports a quote with ${what}`, async () => {
    const list = JSON.parse(casesText);
    list[2].questions[1].basis[0].quote = quote;
    const printed: string[] = [];
    const found = await checkCases(
      readCases(JSON.stringify(list)),
      load,
      (text) => printed.push(text),
    );
    assert.equal(found, false);
    assert.match(printed.join("\n"), /NOT FOUND.*three/);
    assert.match(printed.at(-1)!, /9 of 10/);
  });

test("evidence matches only the exact lines it names", () => {
  const at = { path: "src/app.ts", from: 2, to: 2, quote: LIMIT };
  const repo = snapshot();
  assert.equal(linesMatch(repo, at), true);
  for (const change of [
    { from: 1, to: 1 },
    { to: 3 },
    { from: 0 },
    { path: "src/none.ts" },
    { quote: LIMIT.slice(1) },
    { from: 9, to: 9, quote: "" },
  ])
    assert.equal(linesMatch(repo, { ...at, ...change }), false);
});

// The command.

test("the command is read strictly, with no limit left out", () => {
  assert.deepEqual(readCommand(["--max-requests", "25"]), {
    mode: "run",
    maxRequests: 25,
  });
  assert.deepEqual(readCommand(["--max-requests", "3"]), {
    mode: "run",
    maxRequests: 3,
  });
  for (const args of [["--score"], ["--max-requests", "25", "--score"]])
    assert.deepEqual(readCommand(args), { mode: "score" });
  assert.deepEqual(readCommand(["--check-cases"]), { mode: "check-cases" });
  for (const args of [
    [],
    ["--max-requests"],
    ["--max-requests", "--score"],
    ["--max-requests", "0"],
    ["--max-requests", "2"],
    ["--max-requests=-5"],
    ["--max-requests", "2.5"],
    ["--max-requests", "1e3"],
    ["--max-requests", "many"],
    ["--max-requests", "Infinity"],
    ["--max-requests", "99999"],
    ["--max-request", "25"],
    ["25"],
    ["--score", "--check-cases"],
  ])
    assert.throws(() => readCommand(args), /npm run accuracy/, args.join(" "));
});

test("a new model, cases file or piece of checking code starts a new run", () => {
  const code = [
    { path: "a.ts", text: "one\ntwo" },
    { path: "b.ts", text: "three" },
  ];
  const first = fingerprint("m", "cases", code);
  assert.match(first, /^[0-9a-f]{12}$/);
  assert.equal(fingerprint("m", "cases", [...code].reverse()), first);
  assert.equal(
    fingerprint("m", "cases", [{ path: "a.ts", text: "one\r\ntwo" }, code[1]]),
    first,
  );
  const others = [
    fingerprint("n", "cases", code),
    fingerprint("m", "casesx", code),
    fingerprint("m", "cases", [{ path: "a.ts", text: "one" }, code[1]]),
    fingerprint("m", "cases", [{ path: "c.ts", text: "one\ntwo" }, code[1]]),
    fingerprint("m", "cases", [code[0]]),
  ];
  assert.equal(new Set([first, ...others]).size, 6);
});

// The limit on requests.

test("requests are counted before they are sent, five seconds apart", async () => {
  const time = clock();
  let sent = 0;
  const model: AgentModel = async () => {
    assert.equal(limited.used, ++sent);
    if (sent === 2) throw new AgentError("invalid_output", "Refused.");
    return useless;
  };
  const limited = limitModel({ reader: model, writer: model }, 3, time);
  const request = {
    system: "",
    messages: [],
    tools: [],
    signal: new AbortController().signal,
  };
  await limited.reader(request);
  await assert.rejects(limited.writer(request));
  assert.equal(limited.failure, undefined);
  await limited.reader(request);
  await assert.rejects(
    limited.writer(request),
    (error) => error instanceof AgentError && error.code === "budget",
  );
  assert.ok(limited.failure);
  assert.equal(sent, 3);
  assert.equal(limited.written, 1);
  assert.deepEqual(time.waits, [5000, 5000]);
});

test("two requests to the writer are fifteen seconds apart", async () => {
  const time = clock();
  const model: AgentModel = async () => useless;
  const limited = limitModel({ reader: model, writer: model }, 9, time);
  const request = {
    system: "",
    messages: [],
    tools: [],
    signal: new AbortController().signal,
  };
  for (const each of [limited.writer, limited.writer, limited.reader])
    await each(request);
  assert.deepEqual(time.waits, [15000, 5000]);
  // Five seconds have gone since the writer was last asked, so ten are left.
  await limited.writer(request);
  assert.deepEqual(time.waits, [15000, 5000, 10000]);
  assert.equal(limited.used, 4);
  assert.equal(limited.written, 3);
});

test("the run is named after both models, so a new writer starts a new one", () => {
  const usual = modelNames({});
  assert.deepEqual(usual, {
    reader: "gemini-3.5-flash-lite",
    writer: "gemini-3.8-flash",
    both: "gemini-3.5-flash-lite + gemini-3.8-flash",
  });
  const other = modelNames({ GEMINI_WRITER_MODEL: "another" });
  assert.equal(other.reader, usual.reader);
  assert.equal(other.both, "gemini-3.5-flash-lite + another");
  assert.equal(modelNames({ GEMINI_MODEL: "r" }).both, "r + gemini-3.8-flash");
  assert.notEqual(
    fingerprint(usual.both, "cases", []),
    fingerprint(other.both, "cases", []),
  );
});

for (const max of [3, 5, 6, 8, 9, 12, 17, 40])
  test(`a run of at most ${max} requests never sends more, even when each unit needs its spare`, async (t) => {
    const dir = await folder(t);
    // Preparing uses all it may: four to read, then the writer and the spare.
    const { sent } = await run(
      dir,
      (request) =>
        reading(request) && request.mustCall ? readingReply : useless,
      max,
    );
    assert.ok(sent <= max, `sent ${sent}`);
    const saved = [...(await readResults(dir, cases, "fake")).values()];
    // Nothing is started that can't be finished, so no request is lost.
    assert.equal(
      saved.reduce((sum, { requests }) => sum + requests, 0),
      sent,
    );
    for (const { kind, requests, failed } of saved) {
      assert.equal(requests, kind === "prepare" ? 6 : 3);
      assert.equal(failed, "no usable reply in the requests it had");
    }
  });

// Running, stopping and carrying on.

test("a full run saves 25 units, and the next one asks nothing", async (t) => {
  const dir = await folder(t);
  const first = await run(dir, good);
  assert.equal(first.sent, 30);
  assert.equal(first.finished, true);
  assert.match(first.printed, /AI requests used: 30 of at most 1000/);
  assert.match(
    first.printed,
    /\b5 of them to the writer.*20 a day.*5 a minute/,
  );
  const count = (what: string) =>
    first.asked.filter((each) => each === what).length;
  assert.equal(count("reader submit_reading"), 5);
  assert.equal(count("writer submit_questions"), 5);
  assert.equal(count("reader submit_check"), 20);
  const again = await run(dir, good);
  assert.equal(again.sent, 0);
  assert.equal(again.finished, true);
  const saved = await readResults(dir, cases, "fake");
  assert.equal(saved.size, 25);
  const unit = saved.get("answer-one-1-correct")!;
  assert.equal(unit.kind, "answer");
  assert.ok(unit.kind === "answer");
  assert.equal(unit.claims[0].result, "supported");
  assert.deepEqual(unit.claims[0].evidence, [
    { path: "src/app.ts", from: 2, to: 2, quote: LIMIT, matched: true },
  ]);
});

test("a capped run is carried on by the next one without repeating work", async (t) => {
  const dir = await folder(t);
  const seen: string[] = [];
  const model = (request: Request) => {
    const [first] = request.messages;
    seen.push(`${preparing(request)} ${(first as { text: string }).text}`);
    return good(request);
  };
  let runs = 0;
  let sent = 0;
  for (let finished = false; !finished; runs++) {
    assert.ok(runs < 10);
    const result = await run(dir, model, 8);
    assert.ok(result.sent > 0 && result.sent <= 8);
    if (!result.finished) assert.match(result.printed, /same command/i);
    finished = result.finished;
    sent += result.sent;
  }
  assert.ok(runs > 2);
  assert.equal(sent, 30);
  assert.equal(seen.length, 30);
});

const SECRET = "SECRET-KEY-VALUE";
for (const code of ["quota", "unavailable", "budget"] as const)
  test(`${code} stops the run without saving that unit`, async (t) => {
    const dir = await folder(t);
    const failing = (request: Request, sent: number) => {
      if (sent < 7) return good(request);
      const error = new AgentError(code, SECRET);
      error.cause = new Error(SECRET);
      throw error;
    };
    const stopped = await run(dir, failing);
    assert.equal(stopped.sent, 7);
    assert.equal(stopped.finished, false);
    assert.match(stopped.printed, new RegExp(`\\(${code}\\)`));
    assert.match(stopped.printed, /same command/i);
    assert.equal(stopped.printed.includes(SECRET), false);
    assert.equal((await readResults(dir, cases, "fake")).size, 3);
    const rest = await run(dir, good);
    assert.equal(rest.sent, 24);
    assert.equal(rest.finished, true);
  });

test("the writer running out leaves the questions, not the answers", async (t) => {
  const dir = await folder(t);
  const stopped = await run(dir, (request, sent) => {
    if (sent !== 4) return good(request);
    const error = new AgentError("quota", SECRET);
    error.model = "the-writer";
    throw error;
  });
  assert.equal(stopped.finished, false);
  // One repo prepared, one stopped, and then every answer.
  assert.equal(stopped.sent, 24);
  assert.match(
    stopped.printed,
    /Stopped at prepare-two, which was not saved\. .*for the-writer \(quota\)/,
  );
  assert.equal(stopped.printed.match(/Stopped at/g)?.length, 1);
  assert.match(stopped.printed, /21 of 25.*same command/i);
  assert.equal(stopped.printed.includes(SECRET), false);
  const saved = [...(await readResults(dir, cases, "fake")).keys()];
  assert.equal(saved.length, 21);
  assert.deepEqual(
    saved.filter((id) => id.startsWith("prepare-")),
    ["prepare-one"],
  );
  const rest = await run(dir, good);
  assert.equal(rest.sent, 8);
  assert.equal(rest.finished, true);
});

test("a check cut off by the quota is not saved as a result", async (t) => {
  const dir = await folder(t);
  await run(dir, (request, sent) => {
    if (sent <= 10) return good(request);
    // checkAnswer keeps the first check when the correction can't be asked for.
    if (sent === 11) return reply(verdict(answerIn(request), "supported", "x"));
    throw new AgentError("quota", "Used up.");
  });
  assert.equal((await readResults(dir, cases, "fake")).size, 5);
});

test("an unusable reply is a finished, failed unit", async (t) => {
  const dir = await folder(t);
  const first = await run(dir, (request) =>
    preparing(request) ? good(request) : useless,
  );
  assert.equal(first.sent, 5 * 2 + 20 * 3);
  assert.equal(first.finished, true);
  assert.equal((await run(dir, good)).sent, 0);
  const saved = await readResults(dir, cases, "fake");
  assert.equal(
    saved.get("answer-two-2-wrong")!.failed,
    "no usable reply in the requests it had",
  );
});

test("the questions that were kept are saved, and only the missing one is lost", async (t) => {
  const dir = await folder(t);
  const { questions } = questionsCall.args;
  const short = {
    ...questionsCall,
    args: { questions: questions.slice(0, 2) },
  };
  // The first repo's writer, and then its one more try.
  await run(dir, (request, sent) =>
    sent > 3 || reading(request) || !preparing(request)
      ? good(request)
      : reply(short),
  );
  const units = await readResults(dir, cases, "fake");
  const unit = units.get("prepare-one")!;
  assert.ok(unit.kind === "prepare");
  assert.equal(unit.failed, "too few valid questions");
  assert.deepEqual(
    unit.questions.map(({ id, basis }) => [id, basis[0].matched]),
    [
      ["q1", true],
      ["q2", true],
    ],
  );
  const text = await readFile(marksPath(dir), "utf8");
  assert.match(text, /^### one q2$/m);
  assert.doesNotMatch(text, /^### one q3$/m);
  const scored = score(cases, units, readMarks(mark(text, "yes"), units));
  assert.equal(scored.status, "PASS");
  assert.match(scoreText(scored), /14 of 15/);
  assert.match(scoreText(scored), /one: 1 question/);
});

test("a refusal by the safety check is saved as one", async (t) => {
  const dir = await folder(t);
  await run(dir, () => {
    throw new AgentError("invalid_output", SECRET);
  });
  const saved = await readResults(dir, cases, "fake");
  assert.equal(saved.size, 25);
  for (const { failed } of saved.values())
    assert.equal(failed, "refused by Google's safety check");
});

test("a fault in our own code stops the run and is not saved", async (t) => {
  class OwnFault extends Error {}
  // Reading these arguments fails inside our code, as a bug there would.
  const broken = {
    get questions() {
      throw new OwnFault(SECRET);
    },
    get claims() {
      throw new OwnFault(SECRET);
    },
  };
  for (const name of ["submit_questions", "submit_check"]) {
    const dir = await folder(t);
    const result = await run(dir, (request) =>
      request.tools.some((tool) => tool.name === name)
        ? reply({ name, args: broken })
        : good(request),
    );
    assert.equal(result.finished, false);
    assert.match(result.printed, /Our own code failed \(OwnFault\)/);
    assert.equal(result.printed.includes(SECRET), false);
    assert.equal(
      (await readResults(dir, cases, "fake")).size,
      name === "submit_questions" ? 0 : 5,
    );
  }
});

test("a claim that rests on a proved absence can be saved and read", async (t) => {
  const dir = await folder(t);
  // Only a claim that says something is missing can rest on that alone.
  const said = "Nothing uses Redis for the limit.";
  const absences = readCases(
    casesText.replaceAll(/Everyone shares limit \d\./g, said),
  );
  const answer = (request: Request) => {
    if (preparing(request)) return good(request);
    const text = answerIn(request);
    return reply(
      { name: "search_code", args: { text: "redis" } },
      {
        name: "submit_check",
        args: {
          claims: [
            {
              text,
              result: "supported",
              quotes: [],
              absent: ["redis"],
              note: "",
            },
          ],
          stronger: null,
        },
      },
    );
  };
  await run(dir, answer, 1000, load, absences);
  const unit = (await readResults(dir, absences, "fake")).get(
    "answer-one-1-correct",
  )!;
  assert.ok(unit.kind === "answer");
  assert.equal(unit.claims[0].result, "supported");
  assert.deepEqual(unit.claims[0].evidence, []);
});

test("a run too small for the next unit says so and does what fits", async (t) => {
  const dir = await folder(t);
  const first = await run(dir, good, 3);
  assert.equal(first.sent, 1);
  assert.match(first.printed, /prepare-one.*6.*3/);
  assert.match(first.printed, /answer-one-1-wrong.*3.*2/);
  assert.match(first.printed, /same command/i);
  assert.deepEqual(
    [...(await readResults(dir, cases, "fake")).keys()],
    ["answer-one-1-correct"],
  );
  let last = first;
  for (let i = 0; i < 19; i++) last = await run(dir, good, 3);
  assert.equal((await readResults(dir, cases, "fake")).size, 20);
  // Only preparing is left now, which 3 requests can never do.
  assert.match(last.printed, /--max-requests 6 or more/);
  assert.doesNotMatch(last.printed, /same command/i);
});

test("a GitHub problem or a wrong commit stops the run before any request", async (t) => {
  const dir = await folder(t);
  for (const [loading, words] of [
    [
      async () => {
        throw new RepoError("github_unavailable", "GitHub is away.");
      },
      /github_unavailable.*GitHub is away/,
    ],
    [
      async () => ({ ...snapshot(), sha: "b".repeat(40) }),
      /not the commit in the cases file/,
    ],
    [
      async () => {
        throw new DOMException(SECRET, "TimeoutError");
      },
      /took too long/,
    ],
  ] as const) {
    const result = await run(dir, good, 100, loading);
    assert.equal(result.sent, 0);
    assert.equal(result.finished, false);
    assert.match(result.printed, words);
    assert.equal(result.printed.includes(SECRET), false);
  }
  assert.equal((await readResults(dir, cases, "fake")).size, 0);
});

test("a saved result that can't be read is named, not skipped", async (t) => {
  const dir = await folder(t);
  await run(dir, good);
  const name = "prepare-one.json";
  for (const text of ["{", "{}", await readFile(join(dir, "prepare-two.json"))])
    await assert.rejects(async () => {
      await writeFile(join(dir, name), text);
      await readResults(dir, cases, "fake");
    }, /prepare-one\.json.*questions\.txt/);
});

test("saved results that could not have come from the run are refused", async (t) => {
  const dir = await folder(t);
  await run(dir, good);
  type Saved = {
    model: string;
    claims: { result: string; evidence: unknown[]; note: string }[];
    questions: { id: string }[];
  };
  const refused = async (
    id: string,
    words: RegExp,
    change: (unit: Saved) => void,
  ) => {
    const path = join(dir, `${id}.json`);
    const text = await readFile(path, "utf8");
    const unit = JSON.parse(text);
    change(unit);
    await writeFile(path, JSON.stringify(unit));
    await assert.rejects(readResults(dir, cases, "fake"), (error) => {
      assert.match(explain(error), words);
      assert.ok(explain(error).includes(`${id}.json`));
      return true;
    });
    await writeFile(path, text);
  };
  await refused("answer-one-1-wrong", /contradicted.*no evidence/, (unit) => {
    unit.claims[0].evidence = [];
  });
  await refused("answer-one-1-correct", /supported.*no evidence/, (unit) => {
    unit.claims[0].evidence = [];
  });
  await refused("answer-one-1-correct", /another model/, (unit) => {
    unit.model = "other";
  });
  for (const change of [
    (unit: Saved) => (unit.questions[2].id = "q4"),
    (unit: Saved) => (unit.questions[1].id = "q1"),
    (unit: Saved) => unit.questions.reverse(),
  ])
    await refused("prepare-one", /q1 to q3/, change);
  assert.equal((await readResults(dir, cases, "fake")).size, 25);
});

test("a model that ran out or did not answer is named", () => {
  for (const code of ["quota", "unavailable"] as const) {
    const error = new AgentError(code, SECRET);
    error.model = "gemini-3.8-flash";
    assert.ok(explain(error).endsWith(` for gemini-3.8-flash (${code}).`));
    assert.equal(explain(error).includes(SECRET), false);
  }
});

test("each job goes to its own model, with its own settings", async (t) => {
  const sent: { url: string; config: unknown }[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (url: unknown, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      sent.push({ url: String(url), config: body.generationConfig });
      return new Response(JSON.stringify({ candidates: [] }), {
        headers: { "content-type": "application/json" },
      });
    },
  );
  const names = modelNames({ GEMINI_MODEL: "the-reader" });
  const { reader, writer } = labModels("test-key-not-real", names, 1000);
  for (const model of [reader, writer])
    await model({
      system: "",
      messages: [{ role: "user", text: "Look." }],
      tools: [],
      signal: new AbortController().signal,
    });
  assert.match(sent[0].url, /models\/the-reader:generateContent$/);
  assert.deepEqual(sent[0].config, {
    temperature: 0.2,
    maxOutputTokens: 4000,
  });
  assert.match(sent[1].url, /models\/gemini-3\.8-flash:generateContent$/);
  assert.deepEqual(sent[1].config, {
    maxOutputTokens: 16000,
    thinkingConfig: { thinkingLevel: "MEDIUM" },
  });
});

test("an error is explained by its code, never by what it holds", () => {
  const error = new AgentError("unavailable", SECRET);
  error.cause = SECRET;
  assert.match(explain(error), /unavailable/);
  for (const thrown of [error, new TypeError(SECRET), SECRET, null])
    assert.equal(explain(thrown).includes(SECRET), false);
});

// Marking the questions.

const marksPath = (dir: string) => join(dir, MARKS_FILE);
const mark = (text: string, value: string) =>
  text.replaceAll(/^Mark:.*$/gm, `Mark: ${value}`);

test("the questions are written once for a person to mark", async (t) => {
  const dir = await folder(t);
  await run(dir, good, 6);
  assert.equal((await readdir(dir)).includes(MARKS_FILE), false);
  await run(dir, good);
  const text = await readFile(marksPath(dir), "utf8");
  assert.equal(text.match(/^Mark:$/gm)?.length, 15);
  assert.equal(text.match(/^Note:$/gm)?.length, 15);
  assert.match(text, /src\/app\.ts, line 2\n.*2 \| const signIn = rateLimit/);
  assert.match(text, /Generated 1\?/);

  const marked = mark(text, "yes").replace(/^Note:$/m, "Note: a fair one");
  await writeFile(marksPath(dir), marked);
  const { mtimeMs } = await stat(marksPath(dir));
  await run(dir, good);
  assert.equal(await readFile(marksPath(dir), "utf8"), marked);
  assert.equal((await stat(marksPath(dir))).mtimeMs, mtimeMs);

  const units = await readResults(dir, cases, "fake");
  const marks = readMarks(marked, units);
  assert.equal(marks.size, 15);
  assert.deepEqual(marks.get("one q1"), { good: true, note: "a fair one" });
});

test("a half-written questions file is never left as the real one", async (t) => {
  const dir = await folder(t);
  // What a run that was cut off while writing leaves behind.
  await writeFile(`${marksPath(dir)}.tmp`, "### one q1");
  await run(dir, good);
  const units = await readResults(dir, cases, "fake");
  assert.equal(
    readMarks(await readFile(marksPath(dir), "utf8"), units).size,
    15,
  );
  const names = await readdir(dir);
  assert.deepEqual(
    names.filter((name) => name.endsWith(".tmp")),
    [],
  );
});

test("only a clear mark on every question counts", async (t) => {
  const dir = await folder(t);
  await run(dir, good);
  const units = await readResults(dir, cases, "fake");
  const blank = await readFile(marksPath(dir), "utf8");
  // "Mark: yes" inside a question or a fact is not a mark.
  assert.equal(
    [...readMarks(blank, units).values()].filter((each) => each.good !== null)
      .length,
    0,
  );
  const yes = mark(blank, "yes");
  assert.equal(
    [...readMarks(mark(blank, " No ").replaceAll("\n", "\r\n"), units)].filter(
      ([, each]) => each.good === false,
    ).length,
    15,
  );
  for (const [broken, words] of [
    [mark(blank, "maybe"), /one q1.*maybe/],
    [mark(blank, "yes and no"), /one q1/],
    [yes.replace("Mark: yes", "Mark: yes\nMark: no"), /one q1/],
    [yes.replace("Mark: yes\n", ""), /one q1/],
    [yes.replace("### one q1", "### one q9"), /one q9|one q1/],
    [yes.replace("### one q2", "### one q1"), /one q1/],
    [yes.replace("Generated 1?", "Another?"), /one q1.*no longer matches/],
    [yes.slice(0, yes.indexOf("### five q3")), /five q3/],
  ] as const)
    assert.throws(() => readMarks(broken, units), words);
});

// Scoring.

type Outcome = "supported" | "contradicted" | "unsettled" | "failed";
const evidence = (matched = true) => ({
  path: "src/app.ts",
  from: 2,
  to: 2,
  quote: LIMIT,
  matched,
});

function results({
  correct = [] as Outcome[],
  wrong = [] as Outcome[],
  matched = true,
  failedPrepares = 0,
  missing = [] as string[],
}) {
  const units = new Map<string, Unit>();
  const next = { correct: 0, wrong: 0, prepare: 0 };
  for (const ref of listUnits(cases)) {
    const base = { id: ref.id, model: "fake", requests: 1 };
    if (ref.kind === "prepare") {
      const failed = next.prepare++ < failedPrepares;
      units.set(ref.id, {
        ...base,
        kind: "prepare",
        failed: failed ? "too few valid questions" : null,
        questions: failed
          ? []
          : [1, 2, 3].map((n) => ({
              id: `q${n}`,
              topic: "limits",
              text: "Who?",
              facts: ["All."],
              flow: ["src/app.ts"],
              basis: [evidence()],
            })),
      });
      continue;
    }
    const list = ref.expected === "correct" ? correct : wrong;
    const outcome =
      list[next[ref.expected]++] ??
      (ref.expected === "correct" ? "supported" : "contradicted");
    const failed = outcome === "failed";
    units.set(ref.id, {
      ...base,
      kind: "answer",
      failed: failed ? "no usable reply in the requests it had" : null,
      claims: failed
        ? []
        : [
            {
              text: `${ref.expected} claim`,
              result: outcome,
              evidence: [evidence(matched || ref.id !== "answer-one-1-wrong")],
              note: "The limit is shared.",
              wouldSettle: null,
            },
          ],
      stronger: null,
    });
  }
  for (const id of missing) units.delete(id);
  return units;
}

function marks(units: Map<string, Unit>, bad = 0, blank = 0): Marks {
  const all: Marks = new Map();
  for (const unit of units.values())
    if (unit.kind === "prepare")
      for (const { id } of unit.questions)
        all.set(`${unit.id.replace("prepare-", "")} ${id}`, {
          good: all.size < bad ? false : all.size < bad + blank ? null : true,
          note: "",
        });
  return all;
}

const times = <T>(count: number, value: T) =>
  Array.from({ length: count }, () => value);
for (const [what, setup, bad, blank, wanted] of [
  ["everything right", {}, 0, 0, "PASS"],
  ["13 good questions", {}, 2, 0, "PASS"],
  ["12 good questions", {}, 3, 0, "FAIL"],
  ["one repo without questions", { failedPrepares: 1 }, 0, 0, "FAIL"],
  ["one line that is not there", { matched: false }, 0, 0, "FAIL"],
  ["8 correct supported", { correct: ["unsettled", "failed"] }, 0, 0, "PASS"],
  ["7 correct supported", { correct: times(3, "unsettled") }, 0, 0, "FAIL"],
  ["1 correct contradicted", { correct: ["contradicted"] }, 0, 0, "FAIL"],
  ["7 wrong contradicted", { wrong: times(3, "unsettled") }, 0, 0, "PASS"],
  ["6 wrong contradicted", { wrong: times(4, "unsettled") }, 0, 0, "FAIL"],
  [
    "6 wrong contradicted, 4 failed",
    { wrong: times(4, "failed") },
    0,
    0,
    "FAIL",
  ],
  ["1 wrong supported", { wrong: ["supported"] }, 0, 0, "PASS"],
  ["2 wrong supported", { wrong: times(2, "supported") }, 0, 0, "FAIL"],
  ["one blank mark", {}, 0, 1, "NOT FINISHED"],
  ["one prepare missing", { missing: ["prepare-one"] }, 0, 0, "NOT FINISHED"],
  [
    "one correct answer missing",
    { missing: ["answer-one-1-correct"] },
    0,
    0,
    "NOT FINISHED",
  ],
  [
    "one wrong answer missing",
    { missing: ["answer-five-2-wrong"] },
    0,
    0,
    "NOT FINISHED",
  ],
  [
    "nothing done",
    { missing: listUnits(cases).map(({ id }) => id) },
    0,
    0,
    "NOT FINISHED",
  ],
] as [string, Parameters<typeof results>[0], number, number, string][])
  test(`scoring ${what} gives ${wanted}`, () => {
    const units = results(setup);
    const scored = score(cases, units, marks(units, bad, blank));
    assert.equal(scored.status, wanted);
    const text = scoreText(scored);
    assert.equal(/^Result: PASS$/m.test(text), wanted === "PASS");
    assert.ok(text.includes(`Result: ${wanted}`));
    if (wanted === "NOT FINISHED")
      assert.ok(scored.checks.some(({ status }) => status === "NOT FINISHED"));
    if (wanted === "FAIL")
      assert.equal(
        scored.checks.filter(({ status }) => status === "FAIL").length,
        1,
      );
  });

test("questions that were never marked are not a pass", () => {
  assert.equal(score(cases, results({}), null).status, "NOT FINISHED");
});

test("the score lists every answer that came out wrong", () => {
  const units = results({
    correct: ["contradicted", "failed"],
    wrong: ["supported"],
  });
  const text = scoreText(score(cases, units, marks(units, 1)));
  assert.match(text, /14 of 15/);
  assert.match(text, /one, question 1, correct answer: contradicted/);
  assert.match(text, /one, question 2, correct answer: no usable result/);
  assert.match(text, /one, question 1, wrong answer: supported/);
  assert.doesNotMatch(text, /question 2, wrong answer/);
  assert.match(text, /Everyone shares limit 1\./);
  assert.match(text, /src\/app\.ts, line 2/);
  assert.match(text, /2 \| const signIn/);
  assert.match(text, /one q1.*marked no/);
});

// A round at the command line.

const typed = (...lines: string[]) => {
  const left = [...lines];
  return async () => left.shift() ?? null;
};
async function play(
  answer: (request: Request, sent: number) => Reply,
  ...lines: string[]
) {
  const printed: string[] = [];
  const asked: string[] = [];
  let sent = 0;
  const done = playRound({
    snapshot: snapshot(),
    ...pair((request) => answer(request, ++sent), asked),
    nextLine: typed(...lines),
    print: (text) => printed.push(text),
    signal: new AbortController().signal,
  });
  return { done, printed, asked };
}

test("a round prints steps, questions, results, lines and the requests used", async () => {
  const { done, printed, asked } = await play(
    (request) => {
      if (preparing(request)) return good(request);
      const answer = answerIn(request);
      const call = verdict(answer, "contradicted");
      return reply({
        ...call,
        args: {
          ...call.args,
          stronger: {
            text: "Say it is shared.",
            quotes: [{ path: "src/app.ts", quote: LIMIT }],
          },
        },
      });
    },
    "Each person has",
    "their own limit.",
    "",
    "",
    "Mine.",
  );
  await done;
  const text = printed.join("\n");
  for (const part of [
    /Opened src\/app\.ts/,
    /Question 1 of 3: Generated 1\?/,
    /contradicted: "Each person has\ntheir own limit\."/,
    /The limit is shared\./,
    /src\/app\.ts, line 2/,
    /2 \| const signIn/,
    /Skipped/,
    /Say it is shared\./,
    /AI requests used: 4, 1 of them to the writer/,
  ])
    assert.match(text, part);
  assert.deepEqual(asked, [
    "reader submit_reading",
    "writer submit_questions",
    "reader submit_check",
    "reader submit_check",
  ]);
});

test("an answer over 5,000 characters is asked for again", async () => {
  const sizes: number[] = [];
  const { done, printed } = await play(
    (request) => {
      if (!preparing(request)) sizes.push(answerIn(request).length);
      return good(request);
    },
    "x".repeat(5001),
    "",
    "y".repeat(5000),
    "",
  );
  await done;
  assert.deepEqual(sizes, [5000]);
  assert.match(printed.join("\n"), /5,?000 characters/);
});

test("a round that stops still says how many requests it used", async () => {
  const { done, printed } = await play((request) => {
    if (preparing(request)) return good(request);
    throw new AgentError("quota", "Used up.");
  }, "Mine.");
  await assert.rejects(done, AgentError);
  assert.match(printed.at(-1)!, /AI requests used: 3, 1 of them/);
});

test("one answer that can't be checked doesn't end the round", async () => {
  const { done, printed } = await play(
    (request, sent) => (sent < 6 && sent > 2 ? useless : good(request)),
    "One.",
    "",
    "Everyone shares it.",
  );
  await done;
  assert.match(printed.join("\n"), /could not be checked/i);
  assert.match(printed.join("\n"), /supported: "Everyone shares it\."/);
});

test("text from a repo can't control the terminal", () => {
  assert.equal(
    printable("a\u001b[2Jb\r\u202ec\n\td"),
    "a\ufffd[2Jb\ufffd\ufffdc\n\td",
  );
});

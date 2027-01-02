import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ApiError } from "@google/genai";
import { createApp, type Config } from "../src/app.js";
import { AgentError, type AgentModel } from "../src/code/agent.js";
import type { fetchSnapshot } from "../src/code/github.js";
import { RepoError } from "../src/code/types.js";
import { JsonStore } from "../src/store.js";
import { ANSWER_MS } from "../src/rounds/answer.js";
import { settleStale } from "../src/rounds/job.js";
import { interviewerFrom } from "../src/runtime.js";

const origin = "http://localhost:5174";
const START = Date.parse("2026-10-04T10:00:00.000Z");
const DAY = "2026-10-04";
const SHA = "a".repeat(40);
const SAVE = "await notes.insertOne({ owner, text });";
const REPO = "https://github.com/someone/thing";
const RESUME = "Built a notes service that keeps each owner apart.";
const ANSWER = "It saves the owner with each note.";

const snapshotOf = (path = "src/notes.ts", line = SAVE) => ({
  owner: "someone",
  repo: "thing",
  sha: SHA,
  folder: "",
  files: [{ path, text: `${line}\nreturn 1;\n` }],
  skipped: [],
  complete: true,
});

type Request = Parameters<AgentModel>[0];
const reply = (name: string, args: unknown, ...more: unknown[]) => ({
  calls: [...(more as { name: string; args: unknown }[]), { name, args }],
  raw: { role: "model" },
  tokens: 1,
});
const asks = (request: Request, name: string) =>
  request.tools.some((tool) => tool.name === name);
const dataIn = (request: Request) => {
  const { text } = request.messages[0] as { text: string };
  return JSON.parse(text.slice(text.lastIndexOf("\n{") + 1));
};
const busy = () => new AgentError("unavailable", "SECRET busy text");

type Words = {
  path?: string;
  line?: string;
  question?: string;
  result?: "supported" | "contradicted" | "unsettled";
};
function answers(words: Words = {}) {
  const {
    path = "src/notes.ts",
    line = SAVE,
    question = "Code question",
    result = "supported",
  } = words;
  return (request: Request) => {
    if (asks(request, "submit_reading"))
      return reply(
        "submit_reading",
        {
          leads: [{ behaviour: "A note keeps its owner.", paths: [path] }],
        },
        { name: "read_file", args: { path } },
      );
    if (asks(request, "submit_questions"))
      return reply("submit_questions", {
        questions: ["storage", "errors", "testing"].map((topic, i) => ({
          topic,
          effect: "Whoever saves a note can be told apart.",
          text: `${question} ${i + 1}?`,
          quotes: [{ path, quote: line }],
          facts: ["SECRETFACT each note has an owner."],
          flow: [path],
        })),
      });
    if (asks(request, "submit_plan")) {
      const { text } = request.messages[0] as { text: string };
      const data = dataIn(request);
      const asked = text.match(/^\d\. /gm)!.length;
      return reply("submit_plan", {
        questions: Array.from({ length: asked }, (_, i) => ({
          text: ["How do you plan work?", "What went wrong once?", "Why?"][i],
          ...((data.resume || data.job) && { quote: "notes service" }),
        })),
      });
    }
    if (asks(request, "submit_check")) {
      const { answer } = dataIn(request);
      return reply("submit_check", {
        claims: [
          {
            text: answer,
            result,
            quotes: [{ path, quote: line }],
            absent: [],
            note: "The owner is saved.",
          },
        ],
      });
    }
    const { answer } = dataIn(request);
    return reply("submit_coaching", {
      worked: [
        { quote: answer.split(" ").slice(0, 2).join(" "), why: "Clear." },
      ],
      missing: ["An example."],
    });
  };
}

type Reply = ReturnType<typeof reply>;
type Behaviour = (request: Request) => Reply | Promise<Reply>;
type Options = Partial<Config> & {
  // To put a second server on the same data.
  store?: Awaited<ReturnType<JsonStore["init"]>>;
  reader?: Behaviour;
  writer?: Behaviour;
  download?: typeof fetchSnapshot;
};

async function setup(t: TestContext, options: Options = {}) {
  const logs: string[] = [];
  for (const name of ["log", "error"] as const)
    t.mock.method(console, name, (line: string) => void logs.push(line));
  const {
    reader = answers(),
    writer = answers(),
    download,
    store: shared,
    ...overrides
  } = options;
  const store = shared ?? (await new JsonStore().init());
  // Time passes, and timers run, only when a test says so.
  const timers = new Set<{ at: number; run: () => void }>();
  const time = {
    now: START,
    advance(ms: number) {
      time.now += ms;
      for (const timer of timers)
        if (timer.at <= time.now) {
          timers.delete(timer);
          timer.run();
        }
    },
  };
  const sent: string[] = [];
  const downloads: string[] = [];
  const behaviour = { reader, writer };
  const model = (name: "reader" | "writer"): AgentModel => {
    return async (request) => {
      sent.push(name);
      return behaviour[name](request);
    };
  };
  const app = createApp(store, {
    origin,
    production: false,
    demo: false,
    mode: "live",
    dailyLimit: 10,
    globalDailyLimit: 100,
    codeDailyLimit: 100,
    writerDailyLimit: 16,
    codeQuestions: true,
    timeout: 1000,
    clock: {
      now: () => time.now,
      after(ms, run) {
        const timer = { at: time.now + ms, run };
        timers.add(timer);
        return () => void timers.delete(timer);
      },
    },
    interviewer: {
      reader: { name: "reader-model", model: model("reader") },
      writer: { name: "writer-model", model: model("writer") },
      backup: null,
      fetchSnapshot: async (url, given) => {
        downloads.push(url);
        return download ? download(url, given) : snapshotOf();
      },
    },
    ...overrides,
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  const base =
    "http://127.0.0.1:" + (server.address() as { port: number }).port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  async function call(
    client: Client | null,
    path: string,
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    const raw = Buffer.isBuffer(body);
    const response = await fetch(base + path, {
      method,
      headers: {
        Origin: origin,
        ...(!raw && { "Content-Type": "application/json" }),
        ...(client && {
          Cookie: client.cookie,
          "X-CSRF-Token": client.csrf,
        }),
        ...headers,
      },
      body:
        body === undefined
          ? undefined
          : raw
            ? new Uint8Array(body)
            : JSON.stringify(body),
    });
    const text = await response.text();
    const json = response.headers.get("content-type")?.includes("json");
    return {
      status: response.status,
      headers: response.headers,
      text,
      data: json ? JSON.parse(text) : null,
    };
  }
  type Client = { cookie: string; csrf: string; id: string };
  let users = 0;
  async function user(): Promise<Client> {
    const { headers, data } = await call(null, "/api/auth/register", "POST", {
      name: "Test Person",
      email: `person${++users}@example.com`,
      password: "correct-horse-123",
    });
    return {
      cookie: headers.get("set-cookie")!.split(";")[0],
      csrf: data.csrf,
      id: data.user.id,
    };
  }
  const settled = async () => {
    await app.locals.rounds.jobs.idle();
    await app.locals.rounds.record.idle();
  };
  const body = (more: object = {}) => ({
    requestId: randomUUID(),
    consent: true,
    role: "Backend Engineer",
    adult: true,
    ...more,
  });
  async function get(client: Client, id: string) {
    return (await call(client, `/api/code-rounds/${id}`)).data;
  }
  // Starts a round and waits for it to be prepared.
  async function ready(client: Client, more: object = {}) {
    const started = await call(client, "/api/code-rounds", "POST", body(more));
    assert.ok([201, 202].includes(started.status), started.text);
    await settled();
    return get(client, started.data.id);
  }
  const send = (
    client: Client,
    round: { id: string; version: number },
    action: string,
    more: object = {},
    headers: Record<string, string> = {},
  ) =>
    call(
      client,
      `/api/code-rounds/${round.id}/${action}`,
      "POST",
      {
        requestId: randomUUID(),
        version: round.version,
        consent: true,
        ...more,
      },
      headers,
    );
  const answer = (
    client: Client,
    round: { id: string; version: number },
    n: number,
    text = ANSWER,
  ) => send(client, round, "answers", { n, answer: text });
  const row = async (id: string) => (await store.get("code_rounds", id))!;
  const used = async (key: string, day = DAY) =>
    (await store.get("usage", `${key}:${day}`))?.count ?? 0;
  const usage = async (ownerId: string, day = DAY) => ({
    account: await used(ownerId, day),
    codeRound: await used(`__code_round:${ownerId}`, day),
    practice: await used("__provider_budget", day),
    code: await used("__code_budget", day),
    writer: await used("__writer_budget", day),
  });
  const counts = async () => (await store.countsBetween(DAY, DAY))[0]?.counts;
  return {
    app,
    store,
    time,
    logs,
    sent,
    downloads,
    behaviour,
    call,
    user,
    body,
    get,
    ready,
    send,
    answer,
    settled,
    row,
    usage,
    counts,
  };
}

// Waits for something that another request is doing.
async function until(done: () => boolean) {
  for (let i = 0; i < 400 && !done(); i++)
    await new Promise((r) => setTimeout(r, 5));
  assert.ok(done(), "it never happened");
}

const none = { account: 0, codeRound: 0, practice: 0, code: 0, writer: 0 };

test("starting returns 202 at once with status reading", async (t) => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const s = await setup(t, {
    reader: async (request) => {
      await held;
      return answers()(request);
    },
  });
  const u = await s.user();
  const started = await s.call(
    u,
    "/api/code-rounds",
    "POST",
    s.body({ repo: REPO }),
  );
  assert.equal(started.status, 202);
  assert.equal(started.data.status, "reading");
  assert.deepEqual(started.data.questions, []);
  release();
  await s.settled();
  const round = await s.get(u, started.data.id);
  assert.equal(round.status, "ready");
  assert.deepEqual(
    round.questions.map(({ kind }: { kind: string }) => kind),
    ["code", "code", "role"],
  );
  assert.equal(round.currentQuestion, 1);
  assert.equal(round.questions[0].code[0].quote, SAVE);
  assert.ok(round.steps.length);
});

test("the same requestId twice, at the same moment, makes one round and uses one allowance", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const body = s.body({ repo: REPO });
  const [first, second] = await Promise.all([
    s.call(u, "/api/code-rounds", "POST", body),
    s.call(u, "/api/code-rounds", "POST", body),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [200, 202]);
  assert.equal(first.data.id, second.data.id);
  await s.settled();
  assert.equal(
    (await s.store.find("code_rounds", { ownerId: u.id }, 10)).length,
    1,
  );
  const usage = await s.usage(u.id);
  assert.equal(usage.codeRound, 1);
  assert.equal(usage.code, 12);
});

test("when the round's limit is taken by the same request elsewhere, that round is returned", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const body = s.body({ repo: REPO });
  const first = await s.ready(u, body);
  const find = s.store.find.bind(s.store);
  let missed = false;
  // As on a second server, which looked before the round was saved.
  t.mock.method(s.store, "find", async (...args: Parameters<typeof find>) => {
    if (args[0] === "code_rounds" && "createRequestId" in args[1] && !missed) {
      missed = true;
      return [];
    }
    return find(...args);
  });
  const again = await s.call(u, "/api/code-rounds", "POST", body);
  assert.equal(again.status, 200);
  assert.equal(again.data.id, first.id);
});

test("a round that can't be saved gives its requests back, unless it may be there", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const insert = s.store.insert.bind(s.store);
  const failing = t.mock.method(
    s.store,
    "insert",
    async (...args: Parameters<typeof insert>) => {
      if (args[0] === "code_rounds") throw new Error("SECRET database");
      return insert(...args);
    },
  );
  const failed = await s.call(u, "/api/code-rounds", "POST", s.body());
  assert.equal(failed.status, 500);
  assert.doesNotMatch(failed.text, /SECRET/);
  assert.deepEqual(await s.usage(u.id), none);
  // Neither the insert nor the look up says, so the requests stay counted.
  t.mock.method(s.store, "get", async (table: string, id: string) => {
    if (table === "code_rounds") throw new Error("down");
    return JsonStore.prototype.get.call(s.store, table as "users", id);
  });
  await s.call(u, "/api/code-rounds", "POST", s.body());
  assert.equal((await s.usage(u.id)).practice, 5);
  failing.mock.restore();
});

test("bad input is refused and uses nothing", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const bad = await s.call(
    u,
    "/api/code-rounds",
    "POST",
    s.body({ repo: "https://gitlab.com/a/b" }),
  );
  assert.equal(bad.status, 400);
  assert.equal(bad.data.code, "bad_url");
  for (const more of [
    { adult: false },
    { role: "ab" },
    { job: "x".repeat(8001) },
    { resume: "x".repeat(10001) },
    { format: "hologram" },
  ]) {
    const reply = await s.call(u, "/api/code-rounds", "POST", s.body(more));
    assert.equal(reply.status, 422);
    assert.equal(reply.data.code, "invalid");
  }
  const unasked = await s.call(
    u,
    "/api/code-rounds",
    "POST",
    s.body({ consent: false }),
  );
  assert.equal(unasked.status, 422);
  assert.equal(unasked.data.code, "consent");
  assert.deepEqual(await s.usage(u.id), none);
  assert.equal(s.sent.length, 0);
});

test("a résumé is stored without its contact details", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const round = await s.ready(u, {
    resume: `${RESUME}\nWrite to someone@example.com`,
  });
  assert.equal(
    (await s.row(round.id)).input.resume,
    `${RESUME}\nWrite to [removed]`,
  );
});

test("another person's round is 404 on every call", async (t) => {
  const s = await setup(t);
  const owner = await s.user();
  const other = await s.user();
  const round = await s.ready(owner);
  const base = `/api/code-rounds/${round.id}`;
  const post = (action: string, more: object = {}) =>
    s.send(other, round, action, more);
  const replies = [
    await s.call(other, base),
    await s.call(other, `${base}/export`),
    await s.call(other, base, "DELETE"),
    await post("retry"),
    await post("answers", { n: 1, answer: ANSWER }),
    await post("reports", { n: 1, claim: 0 }),
    await post("ratings", { n: 1, good: true, share: false }),
    await s.call(other, `${base}/events`, "POST", {
      id: randomUUID(),
      type: "session_started",
      at: new Date().toISOString(),
    }),
    await s.call(other, `${base}/transcribe`, "POST", Buffer.alloc(200), {
      "Content-Type": "audio/webm",
      "X-Interview-Version": String(round.version),
      "X-Audio-Consent": "true",
    }),
  ];
  for (const reply of replies) {
    assert.equal(reply.status, 404, reply.text);
    assert.equal(reply.data.code, "not_found");
  }
  assert.deepEqual((await s.call(other, "/api/code-rounds")).data.items, []);
  assert.equal((await s.call(null, base)).status, 401);
  const mine = (await s.call(owner, "/api/code-rounds")).data;
  assert.equal(mine.items[0].id, round.id);
  assert.equal(mine.hasMore, false);
});

test("a page is given only the named fields of a round", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const round = await s.ready(u, { repo: REPO });
  await s.answer(u, round, 1);
  const row = await s.row(round.id);
  const extra = { hidden: "SECRETNEW" };
  const spread = <T extends object>(value: T) => ({ ...value, ...extra });
  const [given] = row.answers;
  await s.store.update("code_rounds", round.id, {}, {
    ...extra,
    repo: spread(row.repo!),
    steps: row.steps.map(spread),
    questions: row.questions.map((q) =>
      spread({
        ...q,
        code: q.code && spread({ ...q.code, basis: q.code.basis.map(spread) }),
      }),
    ),
    answers: [
      spread({
        ...given,
        checked: spread({
          claims: given.checked!.claims.map((claim) =>
            spread({ ...claim, evidence: claim.evidence.map(spread) }),
          ),
          stronger: spread({ text: "Better.", evidence: [] }),
        }),
      }),
    ],
    ratings: [spread({ n: 1, good: true, reason: null })],
    integrity: [
      spread({
        id: randomUUID(),
        type: "window_blur" as const,
        at: new Date().toISOString(),
      }),
    ],
  } as object);
  const { text } = await s.call(u, `/api/code-rounds/${round.id}`);
  assert.doesNotMatch(
    text,
    /SECRET|leads|ledger|facts|flow|reserved|ownerId|jobId|codeQuestions/,
  );
});

test("a code answer gets claims, a role or résumé answer gets coaching, never both", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  let round = await s.ready(u, { repo: REPO, resume: RESUME });
  for (const n of [1, 2, 3]) {
    const reply = await s.answer(u, round, n);
    assert.equal(reply.status, 200, reply.text);
    round = reply.data;
  }
  const [resume, code, connect] = round.answers;
  assert.equal(resume.checked, null);
  assert.deepEqual(resume.coaching.missing, ["An example."]);
  for (const answer of [code, connect]) {
    assert.equal(answer.coaching, null);
    assert.equal(answer.checked.claims[0].result, "supported");
    assert.equal(answer.checked.claims[0].id, 0);
    assert.equal(answer.checked.claims[0].evidence[0].path, "src/notes.ts");
  }
});

test("a connecting answer never returns contradicted, even when the model says so", async (t) => {
  const s = await setup(t, { reader: answers({ result: "contradicted" }) });
  const u = await s.user();
  let round = await s.ready(u, { repo: REPO, resume: RESUME });
  for (const n of [1, 2, 3]) round = (await s.answer(u, round, n)).data;
  assert.equal(round.answers[1].checked.claims[0].result, "contradicted");
  assert.equal(round.answers[2].checked.claims[0].result, "unsettled");
});

test("answers go in order, and answering twice with an old version is 409", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const round = await s.ready(u);
  const early = await s.answer(u, round, 2);
  assert.equal(early.status, 409);
  assert.equal(early.data.code, "out_of_order");
  const body = { n: 1, answer: ANSWER, requestId: randomUUID() };
  const first = await s.send(u, round, "answers", body);
  assert.equal(first.status, 200);
  const sent = s.sent.length;
  // The same request again is only read back.
  const replay = await s.send(u, round, "answers", body);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.answers.length, 1);
  const old = await s.answer(u, round, 2);
  assert.equal(old.status, 409);
  assert.equal(old.data.code, "changed");
  const short = await s.answer(u, first.data, 2, "Too short");
  assert.equal(short.status, 422);
  assert.equal(s.sent.length, sent);
});

test("only one answer to a round is checked at a time", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const round = await s.ready(u);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  s.behaviour.reader = async (request) => {
    await held;
    return answers()(request);
  };
  const first = s.answer(u, round, 1);
  await until(() => !(s.sent.length < 2));
  const second = await s.answer(u, round, 1);
  assert.equal(second.status, 409);
  assert.equal(second.data.code, "busy");
  const removal = await s.call(u, `/api/code-rounds/${round.id}`, "DELETE");
  assert.equal(removal.status, 409);
  release();
  assert.equal((await first).status, 200);
});

test("when the AI fails, the answer isn't saved and the round can be answered again", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const round = await s.ready(u, { repo: REPO });
  const prepared = await s.row(round.id);
  s.behaviour.reader = () => {
    throw busy();
  };
  const failed = await s.answer(u, round, 1);
  assert.equal(failed.status, 503);
  assert.equal(failed.data.code, "ai_busy");
  assert.doesNotMatch(failed.text, /SECRET/);
  const after = await s.row(round.id);
  assert.equal(after.answers.length, 0);
  // Counted for the day, and not one of the round's 12.
  assert.equal(after.reserved.sent, prepared.reserved.sent + 1);
  assert.equal(after.requestsUsed, prepared.requestsUsed);

  s.behaviour.reader = () => {
    throw new AgentError("quota", "SECRET quota text");
  };
  const quota = await s.answer(u, await s.get(u, round.id), 1);
  assert.equal(quota.status, 503);
  assert.equal(quota.data.code, "ai_quota");

  s.behaviour.reader = answers();
  const good = await s.answer(u, await s.get(u, round.id), 1);
  assert.equal(good.status, 200);
  assert.equal(good.data.answers.length, 1);
});

test("a round with few requests left uses what there is, then says there are none", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const round = await s.ready(u, { repo: REPO });
  await s.store.update("code_rounds", round.id, {}, { requestsUsed: 11 });
  s.behaviour.reader = (request) => {
    // With one request left, it must submit.
    assert.equal(request.mustCall, "submit_check");
    return answers()(request);
  };
  const first = await s.answer(u, round, 1);
  assert.equal(first.status, 200, first.text);
  assert.equal((await s.row(round.id)).requestsUsed, 12);
  const sent = s.sent.length;
  const none = await s.answer(u, first.data, 2);
  assert.equal(none.status, 409);
  assert.equal(none.data.code, "no_requests");
  assert.equal(s.sent.length, sent);
  assert.equal((await s.row(round.id)).answers.length, 1);
});

test("an answer never takes the request a later question needs", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const round = await s.ready(u, { repo: REPO });
  await s.store.update("code_rounds", round.id, {}, { requestsUsed: 9 });
  let first = true;
  s.behaviour.reader = (request) => {
    if (first) assert.equal(request.mustCall, "submit_check");
    first = false;
    return answers()(request);
  };
  assert.equal((await s.answer(u, round, 1)).status, 200);
});

test("after midnight an answer sets aside the new day's requests first", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const round = await s.ready(u, { repo: REPO });
  s.time.now += 86_400_000;
  const next = "2026-10-05";
  const reply = await s.answer(u, round, 1);
  assert.equal(reply.status, 200, reply.text);
  const { reserved } = await s.row(round.id);
  assert.equal(reserved.day, next);
  assert.equal(reserved.sent, 1);
  assert.equal(reserved.amount, 9);
  assert.equal((await s.usage(u.id, next)).code, 9);
  // Only what was sent stays counted on the old day.
  assert.equal((await s.usage(u.id)).code, 2);
});

test("the third answer completes the round and gives back unsent requests", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  let round = await s.ready(u, { repo: REPO });
  for (const n of [1, 2, 3]) round = (await s.answer(u, round, n)).data;
  assert.equal(round.status, "completed");
  assert.equal(round.currentQuestion, null);
  const { reserved, requestsUsed } = await s.row(round.id);
  assert.equal(reserved.amount, reserved.sent);
  assert.equal(reserved.writerAmount, reserved.writerSent);
  assert.equal(requestsUsed, 6);
  const usage = await s.usage(u.id);
  assert.equal(usage.code, 5);
  assert.equal(usage.writer, 1);
  const late = await s.answer(u, round, 3);
  assert.equal(late.status, 409);
  assert.equal(late.data.code, "complete");
  await s.settled();
  assert.equal((await s.counts())["rounds:completed"], 1);
});

test("a repo that can't be fetched again fails the answer and saves nothing", async (t) => {
  let gone = false;
  const s = await setup(t, {
    download: async () => {
      if (gone) throw new RepoError("not_found", "SECRET not found");
      return snapshotOf();
    },
  });
  const u = await s.user();
  const round = await s.ready(u, { repo: REPO });
  await s.store.remove("repo_snapshots", round.id, {});
  gone = true;
  const reply = await s.answer(u, round, 1);
  assert.equal(reply.status, 502);
  assert.equal(reply.data.code, "repo_unavailable");
  assert.doesNotMatch(reply.text, /SECRET/);
  gone = false;
  const again = await s.answer(u, await s.get(u, round.id), 1);
  assert.equal(again.status, 200);
  // The same commit.
  assert.equal(s.downloads.at(-1), `${REPO}/tree/${SHA}`);
});

test("a simulation answer needs full screen, the camera and the microphone", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const round = await s.ready(u, { format: "simulation" });
  assert.equal((await s.answer(u, round, 1)).data.code, "environment");
  const reply = await s.send(u, round, "answers", {
    n: 1,
    answer: ANSWER,
    environment: { fullscreen: true, camera: true, microphone: true },
  });
  assert.equal(reply.status, 200);
  const event = {
    id: randomUUID(),
    type: "fullscreen_exit",
    at: new Date().toISOString(),
  };
  const path = `/api/code-rounds/${round.id}/events`;
  for (let i = 0; i < 2; i++)
    assert.equal((await s.call(u, path, "POST", event)).status, 200);
  const saved = await s.get(u, round.id);
  assert.deepEqual(saved.integrity, [event]);
  assert.equal(saved.version, reply.data.version);
  const text = await s.ready(u);
  const refused = await s.call(
    u,
    `/api/code-rounds/${text.id}/events`,
    "POST",
    event,
  );
  assert.equal(refused.status, 422);
});

test("a reported verdict is left out of the review and the export", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const round = await s.ready(u, { repo: REPO });
  const answered = (await s.answer(u, round, 1)).data;
  const before = await s.call(u, `/api/code-rounds/${round.id}/export`);
  assert.match(before.text, /The owner is saved/);
  const reserved = (await s.row(round.id)).reserved;
  const reported = await s.send(u, answered, "reports", { n: 1, claim: 0 });
  assert.equal(reported.status, 200);
  assert.deepEqual(reported.data.answers[0].checked.claims, []);
  const after = await s.call(u, `/api/code-rounds/${round.id}/export`);
  assert.doesNotMatch(after.text, /The owner is saved/);
  assert.deepEqual((await s.row(round.id)).reserved, reserved);
  // Twice is once.
  assert.equal(
    (await s.send(u, answered, "reports", { n: 1, claim: 0 })).status,
    200,
  );
  assert.equal((await s.row(round.id)).reports.length, 1);
  const missing = await s.send(u, reported.data, "reports", {
    n: 1,
    claim: 1,
  });
  assert.equal(missing.status, 404);
  await s.settled();
  assert.equal((await s.counts()).reports, 1);
});

test("a rating can be changed, and is counted once", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const round = await s.ready(u);
  const good = await s.send(u, round, "ratings", {
    n: 1,
    good: true,
    share: false,
  });
  assert.equal(good.status, 200);
  const bad = await s.send(u, good.data, "ratings", {
    n: 1,
    good: false,
    reason: "too easy",
    share: false,
  });
  assert.deepEqual(bad.data.ratings, [
    { n: 1, good: false, reason: "too easy" },
  ]);
  const shared = await s.send(u, bad.data, "ratings", {
    n: 1,
    good: true,
    share: true,
  });
  assert.equal(shared.status, 422);
  await s.settled();
  const counts = await s.counts();
  assert.equal(counts["ratings:role:good"], 0);
  assert.equal(counts["ratings:role:bad"], 1);
  assert.equal(counts["ratings:reason:too easy"], 1);
});

for (const [name, headers] of [
  ["a blocked", { "x-lab-proxy-secret": "s3", "x-lab-country": "DE" }],
  ["an unknown", { "x-lab-proxy-secret": "s3" }],
] as const)
  test(`a visitor from ${name} country gets a no-AI round`, async (t) => {
    const s = await setup(t, { production: true, proxySecret: "s3" });
    // Production cookies are only sent over HTTPS, which the test ignores.
    const u = await s.user();
    const started = await s.call(
      u,
      "/api/code-rounds",
      "POST",
      s.body({ repo: REPO, resume: RESUME, consent: false }),
      headers,
    );
    assert.equal(started.status, 201, started.text);
    const round = started.data;
    assert.equal(round.mode, "demo");
    assert.equal(round.status, "ready");
    assert.match(round.questions[0].text, /Backend Engineer role/);
    const reply = await s.send(
      u,
      round,
      "answers",
      {
        n: 1,
        consent: false,
        answer:
          "I would measure it first, because guessing is a risk. " +
          "Then I would test the fix and watch it for a week to verify that it holds up well under load for everyone who uses it each day.",
      },
      headers,
    );
    assert.equal(reply.status, 200, reply.text);
    const [given] = reply.data.answers;
    assert.equal(given.checked, null);
    assert.equal(given.coaching.stronger, null);
    assert.ok(given.coaching.worked[0].quote);
    assert.ok(given.coaching.missing.length);
    await s.settled();
    assert.equal(s.sent.length, 0);
    assert.equal(s.downloads.length, 0);
    assert.deepEqual(await s.usage(u.id), none);
    const row = await s.row(round.id);
    assert.deepEqual([row.reserved.amount, row.reserved.writerAmount], [0, 0]);
  });

test("a live round is not answered from a blocked country", async (t) => {
  const s = await setup(t, { proxySecret: "s3" });
  const u = await s.user();
  const round = await s.ready(u);
  const sent = s.sent.length;
  const reply = await s.send(
    u,
    round,
    "answers",
    { n: 1, answer: ANSWER },
    { "x-lab-proxy-secret": "s3", "x-lab-country": "GB" },
  );
  assert.equal(reply.status, 451);
  assert.equal(reply.data.code, "region");
  assert.equal(s.sent.length, sent);
});

test("a spoken answer uses one more request from the same share as its round", async (t) => {
  let fail = false;
  const s = await setup(t, {
    transcribe: async () => {
      if (fail) throw new Error("SECRET audio");
      return { transcript: "I saved the owner.", tokens: 3 };
    },
  });
  const u = await s.user();
  const speak = (
    round: { id: string; version: number },
    headers: Record<string, string> = {},
  ) =>
    s.call(
      u,
      `/api/code-rounds/${round.id}/transcribe`,
      "POST",
      Buffer.alloc(200),
      {
        "Content-Type": "audio/webm",
        "X-Interview-Version": String(round.version),
        "X-Audio-Consent": "true",
        ...headers,
      },
    );
  for (const repo of [REPO, ""]) {
    const round = await s.ready(u, { repo });
    const before = await s.row(round.id);
    const usage = await s.usage(u.id);
    const reply = await speak(round);
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.data.transcript, "I saved the owner.");
    const after = await s.row(round.id);
    assert.equal(reply.data.version, after.version);
    assert.equal(after.reserved.sent, before.reserved.sent + 1);
    assert.equal(after.requestsUsed, before.requestsUsed);
    // A round with code holds a request its writer's one left unused, so its
    // first recording takes that. Without code, one more is set aside.
    assert.deepEqual(await s.usage(u.id), {
      ...usage,
      ...(!repo && {
        account: usage.account + 1,
        practice: usage.practice + 1,
      }),
    });
    assert.equal((await speak(round)).status, 409);
    assert.equal(
      (await speak(reply.data.version && after, { "X-Audio-Consent": "no" }))
        .status,
      422,
    );
    fail = true;
    const failed = await speak(after);
    assert.equal(failed.status, 502);
    assert.doesNotMatch(failed.text, /SECRET/);
    fail = false;
  }
});

test("limits answer 429 with which limit and when it resets", async (t) => {
  const resetsAt = "2026-10-05T00:00:00.000Z";
  for (const [options, limit, repo] of [
    [{ codeDailyLimit: 0 }, "site", REPO],
    [{ writerDailyLimit: 0 }, "writer", REPO],
    [{ dailyLimit: 4 }, "account", ""],
    [{ globalDailyLimit: 0 }, "site", ""],
  ] as const) {
    const s = await setup(t, options);
    const u = await s.user();
    const reply = await s.call(u, "/api/code-rounds", "POST", s.body({ repo }));
    assert.equal(reply.status, 429);
    assert.deepEqual(
      [reply.data.code, reply.data.limit, reply.data.resetsAt],
      ["limit", limit, resetsAt],
    );
    assert.equal(s.sent.length, 0);
  }
  const s = await setup(t, {
    codeDailyLimit: 12,
    transcribe: async () => ({ transcript: "Hello there.", tokens: 1 }),
  });
  const u = await s.user();
  const round = await s.ready(u, { repo: REPO });
  const reply = await s.call(
    u,
    `/api/code-rounds/${round.id}/transcribe`,
    "POST",
    Buffer.alloc(200),
    {
      "Content-Type": "audio/webm",
      "X-Interview-Version": String(round.version),
      "X-Audio-Consent": "true",
    },
  );
  // The first takes what the round already holds.
  assert.equal(reply.status, 200, reply.text);
  const refused = await speakTo(s, u, await s.get(u, round.id));
  assert.equal(refused.status, 429);
  assert.equal(refused.data.limit, "site");
});

test("a stopped round can be retried, three times at most, and not for a final reason", async (t) => {
  const s = await setup(t, {
    reader: () => {
      throw busy();
    },
  });
  const u = await s.user();
  let round = await s.ready(u);
  assert.equal(round.status, "stopped");
  assert.equal(round.stopReason, "ai_busy");
  for (let i = 0; i < 3; i++) {
    const reply = await s.send(u, round, "retry");
    assert.equal(reply.status, 202, reply.text);
    await s.settled();
    round = await s.get(u, round.id);
    assert.equal(round.retries, i + 1);
  }
  const more = await s.send(u, round, "retry");
  assert.equal(more.status, 409);
  assert.equal(more.data.code, "retry_limit");

  await s.store.update(
    "code_rounds",
    round.id,
    {},
    {
      retries: [],
      stopReason: "too_big",
    },
  );
  const final = await s.send(u, round, "retry");
  assert.equal(final.status, 409);
  assert.equal(final.data.code, "cannot_retry");
  assert.match(final.data.error, /too big/);

  s.behaviour.reader = answers();
  await s.store.update("code_rounds", round.id, {}, { stopReason: "error" });
  const good = await s.send(u, round, "retry");
  assert.equal(good.status, 202);
  await s.settled();
  const done = await s.get(u, round.id);
  assert.equal(done.status, "ready");
  const again = await s.send(u, done, "retry");
  assert.equal(again.status, 409);
  assert.equal(again.data.code, "not_stopped");
});

test("a retry whose last job has not ended is 409 and is not counted", async (t) => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const s = await setup(t, {
    reader: async (request) => {
      await held;
      return answers()(request);
    },
  });
  const u = await s.user();
  const { data } = await s.call(u, "/api/code-rounds", "POST", s.body());
  await until(() => !!s.sent.length);
  // No beat for longer than a live job would leave.
  s.time.now += 91_000;
  const stale = await s.get(u, data.id);
  assert.equal(stale.status, "stopped");
  assert.equal(stale.stopReason, "interrupted");
  const reply = await s.send(u, stale, "retry");
  assert.equal(reply.status, 409);
  assert.equal(reply.data.code, "busy");
  assert.deepEqual((await s.row(data.id)).retries ?? [], []);
  release();
  await s.settled();
});

test("deleting a round gives back what it never sent and leaves no text", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const round = await s.ready(u, { repo: REPO });
  assert.ok(await s.store.get("repo_snapshots", round.id));
  const reply = await s.call(u, `/api/code-rounds/${round.id}`, "DELETE");
  assert.equal(reply.status, 200);
  assert.equal(await s.store.get("code_rounds", round.id), null);
  assert.equal(await s.store.get("repo_snapshots", round.id), null);
  assert.equal((await s.usage(u.id)).code, 2);
});

test("a round deleted while it is prepared sends nothing more", async (t) => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const s = await setup(t, {
    reader: async (request) => {
      await held;
      return answers()(request);
    },
  });
  const u = await s.user();
  const { data } = await s.call(
    u,
    "/api/code-rounds",
    "POST",
    s.body({ repo: REPO }),
  );
  await until(() => !!s.sent.length);
  const reply = await s.call(u, `/api/code-rounds/${data.id}`, "DELETE");
  assert.equal(reply.status, 200, reply.text);
  release();
  await s.settled();
  assert.equal(s.sent.length, 1);
  assert.equal(await s.store.get("code_rounds", data.id), null);
  assert.equal(await s.store.get("repo_snapshots", data.id), null);
  const usage = await s.usage(u.id);
  assert.deepEqual([usage.code, usage.writer], [1, 0]);
});

test("an account keeps at most 50 rounds", async (t) => {
  const s = await setup(t, { mode: "demo", interviewer: undefined });
  const u = await s.user();
  for (let i = 0; i < 50; i++)
    assert.equal(
      (await s.call(u, "/api/code-rounds", "POST", s.body())).status,
      201,
    );
  const reply = await s.call(u, "/api/code-rounds", "POST", s.body());
  assert.equal(reply.status, 409);
  assert.equal(reply.data.code, "too_many");
});

test("without a model for live rounds, nothing is reserved", async (t) => {
  const s = await setup(t, { interviewer: undefined });
  const u = await s.user();
  const reply = await s.call(u, "/api/code-rounds", "POST", s.body());
  assert.equal(reply.status, 503);
  assert.equal(reply.data.code, "ai_unavailable");
  assert.deepEqual(await s.usage(u.id), none);
});

test("counts say what happened, and a failing count never fails a round", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const round = await s.ready(u, { repo: REPO });
  s.time.now += 500;
  await s.answer(u, round, 1);
  await s.settled();
  const counts = await s.counts();
  assert.equal(counts["rounds:started"], 1);
  assert.equal(counts["rounds:ready"], 1);
  assert.equal(counts["claims:supported"], 1);
  assert.equal(counts["requests:reader-model"], 3);
  assert.equal(counts["requests:writer-model"], 1);
  assert.equal(counts.first_questions, 1);
  assert.equal(counts["steps:answer:ok"], 1);
  assert.ok("ms:first_question" in counts && "ms:answer" in counts);

  t.mock.method(s.store, "addCounts", () => {
    throw new Error("down");
  });
  const second = await s.answer(u, await s.get(u, round.id), 2);
  assert.equal(second.status, 200);
  await s.settled();
});

test("nothing logged or counted contains the résumé, answer, question, file or repo name", async (t) => {
  const words = {
    path: "src/zebrafile.ts",
    line: "const zebraline = owner + text;",
    question: "Zebraquestion",
  };
  const s = await setup(t, {
    reader: answers(words),
    writer: answers(words),
    download: async () => snapshotOf(words.path, words.line),
    transcribe: async () => ({ transcript: "Zebraspoken words", tokens: 1 }),
  });
  const u = await s.user();
  let round = await s.ready(u, {
    role: "Zebrarole engineer",
    job: "Zebrajob work",
    resume: "Zebraresume built a notes service.",
    repo: "https://github.com/zebraowner/zebrarepo",
  });
  const said = "Zebraanswer keeps the owner of each note.";
  s.behaviour.reader = () => {
    throw new Error("Zebraerror from the model");
  };
  await s.answer(u, round, 1, said);
  s.behaviour.reader = answers(words);
  round = await s.get(u, round.id);
  for (const n of [1, 2, 3]) {
    const reply = await s.answer(u, round, n, said);
    assert.equal(reply.status, 200, reply.text);
    round = reply.data;
  }
  await s.send(u, round, "reports", { n: 2, claim: 0 });
  await s.call(u, `/api/code-rounds/${round.id}/export`);
  await s.call(u, `/api/code-rounds/${round.id}`, "DELETE");
  await s.settled();
  const seen = s.logs.join("\n") + JSON.stringify(await s.counts());
  assert.match(seen, /rounds:completed/);
  assert.doesNotMatch(seen, /zebra/i);
});

test("export escapes Markdown and HTML from the repo and the answer", async (t) => {
  const line = 'const x = "```\n<img src=x onerror=alert(1)>";'.split("\n")[1];
  const words = { line: `\`\`\` <img src=x> ${line}` };
  const s = await setup(t, {
    reader: answers(words),
    writer: answers(words),
    download: async () => snapshotOf("src/notes.ts", words.line),
  });
  const u = await s.user();
  const round = await s.ready(u, {
    role: "<script>alert(1)</script> [x](http://evil.test)",
    repo: REPO,
  });
  const reply = await s.answer(
    u,
    round,
    1,
    "<b>bold</b> **and** [a link](javascript:alert(1))\n\n    # not a heading",
  );
  assert.equal(reply.status, 200, reply.text);
  const file = await s.call(u, `/api/code-rounds/${round.id}/export`);
  assert.equal(file.status, 200);
  assert.equal(
    file.headers.get("content-disposition"),
    'attachment; filename="Interview_Lab_Review.md"',
  );
  assert.match(file.headers.get("content-type")!, /^text\/markdown/);
  // Code sits in a fence longer than any run of backticks inside it.
  assert.ok(file.text.includes(words.line));
  const prose = file.text.replace(/^(`{3,})\n[\s\S]*?\n\1$/gm, "");
  assert.doesNotMatch(prose, /<|\]\(|\*\*and|^ {4}|^# not|http:/m);
  assert.match(prose, /&lt;script&gt;/);
});

test("an answer is not added to a round that was answered while it was checked", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const round = await s.ready(u);
  s.behaviour.reader = async (request) => {
    // As on a second server.
    const row = await s.row(round.id);
    await s.store.update(
      "code_rounds",
      round.id,
      {},
      {
        version: row.version + 1,
        answers: [
          {
            n: 1,
            requestId: randomUUID(),
            answer: ANSWER,
            checked: null,
            coaching: null,
            at: new Date().toISOString(),
          },
        ],
      },
    );
    return answers()(request);
  };
  const reply = await s.answer(u, round, 1);
  assert.equal(reply.status, 409);
  assert.equal(reply.data.code, "changed");
  assert.equal((await s.row(round.id)).answers.length, 1);
});

test("only a checked answer's time is added up", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const round = await s.ready(u);
  s.behaviour.reader = () => {
    s.time.now += 700;
    throw busy();
  };
  await s.answer(u, round, 1);
  await s.settled();
  assert.equal((await s.counts())["steps:answer:ai_busy"], 1);
  assert.equal((await s.counts())["ms:answer"], undefined);
});

test("live rounds get Gemini's models, and none where no job could carry on", () => {
  const env = { AI_PROVIDER: "gemini", GEMINI_API_KEY: "test-key" };
  const given = interviewerFrom(env, 1000, false)!;
  assert.equal(given.reader.name, "gemini-3.5-flash-lite");
  assert.equal(given.writer.name, "gemini-3.8-flash");
  assert.equal(given.backup, null);
  const backed = interviewerFrom(
    { ...env, WRITER_BACKUP: "true" },
    1000,
    false,
  )!;
  assert.equal(backed.backup, backed.reader);
  // A function stops once it has replied.
  assert.equal(interviewerFrom(env, 1000, true), undefined);
  assert.equal(
    interviewerFrom({ AI_PROVIDER: "openai" }, 1000, false),
    undefined,
  );
});

// A reply to a check that is sent back, so that another request follows.
const unusable = () =>
  reply("submit_check", {
    claims: [
      {
        text: "something that was never said",
        result: "supported",
        quotes: [],
        absent: [],
        note: "",
      },
    ],
  });

test("a question takes two recordings, and a third is refused before anything is taken", async (t) => {
  let heard = 0;
  let failure: Error | null = null;
  const s = await setup(t, {
    transcribe: async () => {
      heard += 1;
      if (failure) throw failure;
      return { transcript: "I saved the owner.", tokens: 1 };
    },
  });
  const u = await s.user();
  let round = await s.ready(u, { repo: REPO });
  const speak = async () => {
    const reply = await s.call(
      u,
      `/api/code-rounds/${round.id}/transcribe`,
      "POST",
      Buffer.alloc(200),
      {
        "Content-Type": "audio/webm",
        "X-Interview-Version": String(round.version),
        "X-Audio-Consent": "true",
      },
    );
    round = await s.get(u, round.id);
    return reply;
  };
  // A busy reply counts for the day, and not against the two.
  for (const status of [500, 503]) {
    failure = new ApiError({ status, message: "SECRET busy" });
    assert.equal((await speak()).status, 502);
  }
  assert.equal((await s.usage(u.id)).code, 13);
  // One that fails after it was sent does count.
  failure = new Error("could not read the audio");
  assert.equal((await speak()).status, 502);
  failure = null;
  assert.equal((await speak()).status, 200);

  const before = await s.row(round.id);
  const usage = await s.usage(u.id);
  const refused = await speak();
  assert.equal(refused.status, 409);
  assert.equal(refused.data.code, "recording_limit");
  assert.match(refused.data.error, /[Tt]ype your answer/);
  assert.equal(heard, 4);
  assert.deepEqual(await s.row(round.id), before);
  assert.deepEqual(await s.usage(u.id), usage);

  // The next question has two of its own.
  round = (await s.answer(u, round, 1)).data;
  assert.equal((await speak()).status, 200);
});

test("a whole answer has 50 seconds, and each request its own time limit", async (t) => {
  assert.equal(ANSWER_MS, 50_000);
  const s = await setup(t, { timeout: 30_000 });
  const u = await s.user();
  const round = await s.ready(u, { repo: REPO });
  // Longer than one request may take, between the two of them.
  let asked = 0;
  s.behaviour.reader = (request) => {
    s.time.advance(24_000);
    return ++asked === 1 ? unusable() : answers()(request);
  };
  const reply = await s.answer(u, round, 1);
  assert.equal(reply.status, 200, reply.text);
  assert.equal(asked, 2);
});

test("once an answer's time is up, nothing more is sent", async (t) => {
  let slow = 0;
  const s = await setup(t, {
    timeout: 60_000,
    download: async () => {
      s.time.advance(slow);
      return snapshotOf();
    },
  });
  const u = await s.user();
  const round = await s.ready(u, { repo: REPO });
  const prepared = await s.row(round.id);
  const sent = s.sent.length;

  // All of it goes on reading the repo again.
  await s.store.remove("repo_snapshots", round.id, {});
  slow = ANSWER_MS;
  const late = await s.answer(u, round, 1);
  assert.equal(late.status, 504, late.text);
  assert.equal(late.data.code, "timeout");
  assert.equal(s.sent.length, sent);
  assert.deepEqual((await s.row(round.id)).reserved, prepared.reserved);

  // Or on a first request, after which a second would have followed.
  slow = 0;
  s.behaviour.reader = () => {
    s.time.advance(ANSWER_MS);
    return unusable();
  };
  const after = await s.answer(u, await s.get(u, round.id), 1);
  assert.equal(after.status, 504, after.text);
  assert.equal(after.data.code, "timeout");
  assert.equal(s.sent.length, sent + 1);
  assert.equal((await s.row(round.id)).answers.length, 0);
});

test("one request that takes too long times out the answer", async (t) => {
  const s = await setup(t, { timeout: 20_000 });
  const u = await s.user();
  const round = await s.ready(u);
  const sent = s.sent.length;
  s.behaviour.reader = () => new Promise<never>(() => {});
  const waiting = s.answer(u, round, 1);
  await until(() => s.sent.length > sent);
  s.time.advance(20_000);
  const reply = await waiting;
  assert.equal(reply.status, 504, reply.text);
  assert.equal(reply.data.code, "timeout");
});

test("a report takes the stronger answer out of the review and the export", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const round = await s.ready(u, { repo: REPO });
  await s.answer(u, round, 1);
  const [given] = (await s.row(round.id)).answers;
  const stronger = { text: "Zyx is a stronger answer.", evidence: [] };
  await s.store.update(
    "code_rounds",
    round.id,
    {},
    {
      answers: [{ ...given, checked: { ...given.checked!, stronger } }],
    },
  );
  const shown = await s.get(u, round.id);
  assert.equal(shown.answers[0].checked.stronger.text, stronger.text);
  const path = `/api/code-rounds/${round.id}/export`;
  assert.match((await s.call(u, path)).text, /Zyx/);
  const reported = await s.send(u, shown, "reports", { n: 1, claim: 0 });
  assert.equal(reported.data.answers[0].checked.stronger, null);
  assert.doesNotMatch((await s.call(u, path)).text, /Zyx/);
});

// Holds the first `count` matching calls until all of them have arrived, so
// that two servers act on the same copy of a round.
type Held = (...args: unknown[]) => Promise<unknown>;
function together(
  t: TestContext,
  store: Setup["store"],
  method: "update" | "reserveMany",
  count: number,
  match: (args: unknown[]) => boolean = () => true,
) {
  const target = store as unknown as Record<typeof method, Held>;
  const real = target[method].bind(store);
  const held: (() => void)[] = [];
  let arrived = 0;
  t.mock.method(target, method, async (...args: unknown[]) => {
    if (arrived < count && match(args)) {
      arrived += 1;
      await new Promise<void>((release) => {
        held.push(release);
        if (arrived === count) held.forEach((each) => each());
      });
    }
    return real(...args);
  });
}
type Setup = Awaited<ReturnType<typeof setup>>;
const counting = (args: unknown[]) =>
  args[0] === "code_rounds" && "requestsUsed" in (args[3] as object);
const speakTo = (
  s: Setup,
  client: Awaited<ReturnType<Setup["user"]>>,
  round: { id: string; version: number },
) =>
  s.call(
    client,
    `/api/code-rounds/${round.id}/transcribe`,
    "POST",
    Buffer.alloc(200),
    {
      "Content-Type": "audio/webm",
      "X-Interview-Version": String(round.version),
      "X-Audio-Consent": "true",
    },
  );
// A reply that can't be used, which costs a request and saves no answer.
const spoil = () => {
  throw new AgentError("invalid_output", "SECRET unusable");
};

test("two servers answering at once send only what the round and the day say", async (t) => {
  const a = await setup(t);
  const b = await setup(t, { store: a.store });
  const u = await a.user();
  const round = await a.ready(u);
  const before = await a.row(round.id);
  const real = () => a.sent.length + b.sent.length;
  const sent = real();
  together(t, a.store, "update", 2, counting);
  const replies = await Promise.all([
    a.answer(u, round, 1),
    b.answer(u, round, 1),
  ]);
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409]);
  assert.equal(replies.find((r) => r.status === 409)!.data.code, "changed");
  const row = await a.row(round.id);
  assert.equal(real() - sent, 1);
  assert.equal(row.requestsUsed - before.requestsUsed, 1);
  assert.equal(row.reserved.sent - before.reserved.sent, 1);
});

test("failing tries on two servers never pass the round's requests", async (t) => {
  const a = await setup(t);
  const b = await setup(t, { store: a.store });
  const u = await a.user();
  let round = await a.ready(u);
  const before = await a.row(round.id);
  const real = () => a.sent.length + b.sent.length;
  const sent = real();
  a.behaviour.reader = b.behaviour.reader = spoil;
  for (let i = 0; i < 10; i++) {
    together(t, a.store, "update", 2, counting);
    const replies = await Promise.all([
      a.answer(u, round, 1),
      b.answer(u, round, 1),
    ]);
    t.mock.restoreAll();
    round = await a.get(u, round.id);
    if (replies.every((r) => r.data.code === "no_requests")) break;
  }
  const row = await a.row(round.id);
  assert.equal(real() - sent, row.requestsUsed - before.requestsUsed);
  assert.equal(real() - sent, row.reserved.sent - before.reserved.sent);
  assert.ok(row.requestsUsed <= 5);
});

test("three recordings at once with one left send one", async (t) => {
  let heard = 0;
  const transcribe = async () => {
    heard += 1;
    return { transcript: "I saved the owner.", tokens: 1 };
  };
  const a = await setup(t, { transcribe });
  const others = [
    await setup(t, { transcribe, store: a.store }),
    await setup(t, { transcribe, store: a.store }),
  ];
  const u = await a.user();
  let round = await a.ready(u, { repo: REPO });
  assert.equal((await speakTo(a, u, round)).status, 200);
  round = await a.get(u, round.id);
  const before = await a.row(round.id);
  together(t, a.store, "reserveMany", 3);
  const replies = await Promise.all(
    [a, ...others].map((s) => speakTo(s, u, round)),
  );
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409, 409]);
  assert.equal(heard, 2);
  const row = await a.row(round.id);
  assert.deepEqual(row.recordings, [1, 1]);
  assert.equal(row.reserved.sent, before.reserved.sent + 1);
});

test("no recording is sent for a question that was just answered elsewhere", async (t) => {
  let heard = 0;
  const a = await setup(t, {
    transcribe: async () => {
      heard += 1;
      return { transcript: "I saved the owner.", tokens: 1 };
    },
  });
  const b = await setup(t, { store: a.store });
  const u = await a.user();
  const round = await a.ready(u);
  const reserve = a.store.reserveMany.bind(a.store);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let waiting = false;
  const mock = t.mock.method(
    a.store,
    "reserveMany",
    async (...args: Parameters<typeof reserve>) => {
      waiting = true;
      await held;
      return reserve(...args);
    },
  );
  const speaking = speakTo(a, u, round);
  await until(() => waiting);
  assert.equal((await b.answer(u, round, 1)).status, 200);
  release();
  const reply = await speaking;
  mock.mock.restore();
  assert.equal(reply.status, 409);
  assert.equal(reply.data.code, "changed");
  assert.equal(heard, 0);
  assert.deepEqual((await a.row(round.id)).recordings ?? [], []);
});

test("a rating made on another server does not stop an answer", async (t) => {
  const a = await setup(t);
  const b = await setup(t, { store: a.store });
  const u = await a.user();
  const round = await a.ready(u);
  const before = await a.row(round.id);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  a.behaviour.reader = async (request) => {
    await held;
    return answers()(request);
  };
  const sent = a.sent.length;
  const answering = a.answer(u, round, 1);
  await until(() => a.sent.length > sent);
  const rated = await b.send(u, await b.get(u, round.id), "ratings", {
    n: 2,
    good: true,
  });
  assert.equal(rated.status, 200, rated.text);
  release();
  const reply = await answering;
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.data.ratings.length, 1);
  const row = await a.row(round.id);
  assert.equal(row.requestsUsed - before.requestsUsed, a.sent.length - sent);
});

test("a stranger gets 404 while the owner's request runs", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const other = await s.user();
  const round = await s.ready(u);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  s.behaviour.reader = async (request) => {
    await held;
    return answers()(request);
  };
  const sent = s.sent.length;
  const first = s.answer(u, round, 1);
  await until(() => s.sent.length > sent);
  const base = `/api/code-rounds/${round.id}`;
  const replies = [
    await s.answer(other, round, 1),
    await s.call(other, base, "DELETE"),
    await s.send(other, round, "retry"),
    await s.send(other, round, "reports", { n: 1, claim: 0 }),
    await s.send(other, round, "ratings", { n: 1, good: true }),
    await s.call(other, `${base}/events`, "POST", {
      id: randomUUID(),
      type: "window_blur",
      at: new Date().toISOString(),
    }),
    await speakTo(s, other, round),
  ];
  release();
  await first;
  for (const reply of replies)
    assert.deepEqual([reply.status, reply.data.code], [404, "not_found"]);
});

test("a correction that runs out of its own time keeps the usable first check", async (t) => {
  const s = await setup(t, { timeout: 20_000 });
  const u = await s.user();
  const round = await s.ready(u, { repo: REPO });
  const before = await s.row(round.id);
  let requests = 0;
  s.behaviour.reader = (request) => {
    if (++requests > 1) return new Promise<never>(() => {});
    const first = answers()(request);
    (first.calls[0].args as { claims: object[] }).claims.push({
      text: "never said",
      result: "supported",
      quotes: [],
      absent: [],
      note: "",
    });
    return first;
  };
  const answering = s.answer(u, round, 1);
  await until(() => requests === 2);
  s.time.advance(20_000);
  const reply = await answering;
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.data.answers[0].checked.claims.length, 1);
  // Both were sent, so both count.
  assert.equal((await s.row(round.id)).requestsUsed, before.requestsUsed + 2);
});

test("a completed round whose requests were not given back is swept", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  let round = await s.ready(u, { repo: REPO });
  round = (await s.answer(u, round, 1)).data;
  round = (await s.answer(u, round, 2)).data;
  const update = s.store.update.bind(s.store);
  const mock = t.mock.method(
    s.store,
    "update",
    async (...args: Parameters<typeof update>) => {
      // Settling is the only save that changes just what is set aside.
      if ("reserved" in args[3] && !("requestsUsed" in args[3]))
        throw new Error("SECRET store down");
      return update(...args);
    },
  );
  const reply = await s.answer(u, round, 3);
  mock.mock.restore();
  assert.equal(reply.data.status, "completed");
  const { sent } = (await s.row(round.id)).reserved;
  assert.ok((await s.usage(u.id)).code > sent - 1);
  assert.equal(await settleStale(s.store, s.time.now), 1);
  const row = await s.row(round.id);
  assert.equal(row.reserved.amount, row.reserved.sent);
  assert.equal(row.status, "completed");
  assert.equal((await s.usage(u.id)).code, row.reserved.sent);
  assert.equal(await settleStale(s.store, s.time.now), 0);
});

test("a recording lost to the network or a 429 is not one of the two", async (t) => {
  let failure: Error = new Error();
  const s = await setup(t, {
    transcribe: async () => {
      throw failure;
    },
  });
  const u = await s.user();
  let round = await s.ready(u, { repo: REPO });
  for (const error of [
    new ApiError({ status: 429, message: "SECRET quota" }),
    new TypeError("fetch failed"),
    new TypeError("terminated"),
  ]) {
    failure = error;
    assert.equal((await speakTo(s, u, round)).status, 502);
    round = await s.get(u, round.id);
    assert.deepEqual((await s.row(round.id)).recordings, []);
  }
});

test("a recording is not sent once the person has left", async (t) => {
  let heard = 0;
  const s = await setup(t, {
    transcribe: async () => {
      heard += 1;
      return { transcript: "I saved the owner.", tokens: 1 };
    },
  });
  const u = await s.user();
  const round = await s.ready(u, { repo: REPO });
  const before = await s.row(round.id);
  const update = s.store.update.bind(s.store);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let waiting = false;
  let saves = 0;
  t.mock.method(
    s.store,
    "update",
    async (...args: Parameters<typeof update>) => {
      if ("recordings" in args[3] && ++saves === 1) {
        waiting = true;
        await held;
      }
      return update(...args);
    },
  );
  const leave = new AbortController();
  const real = globalThis.fetch;
  const fetching = t.mock.method(globalThis, "fetch", ((url, init) =>
    real(url, { ...init, signal: leave.signal })) as typeof fetch);
  const speaking = speakTo(s, u, round).catch(() => "left");
  await until(() => waiting);
  leave.abort();
  fetching.mock.restore();
  // Long enough for the server to see the connection close.
  await new Promise((r) => setTimeout(r, 100));
  release();
  await speaking;
  // Counted, then taken back.
  await until(() => saves === 2);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(heard, 0);
  const row = await s.row(round.id);
  assert.deepEqual(row.recordings, []);
  assert.equal(row.reserved.sent, before.reserved.sent);
});

test("an answer dropped because the person left is counted as left", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const round = await s.ready(u);
  s.behaviour.reader = () => new Promise<never>(() => {});
  const leave = new AbortController();
  const real = globalThis.fetch;
  const sent = s.sent.length;
  const fetching = t.mock.method(globalThis, "fetch", ((url, init) =>
    real(url, { ...init, signal: leave.signal })) as typeof fetch);
  const answering = s.answer(u, round, 1).catch(() => "left");
  await until(() => s.sent.length > sent);
  leave.abort();
  fetching.mock.restore();
  await answering;
  await new Promise((r) => setTimeout(r, 100));
  await s.settled();
  const counts = (await s.counts())!;
  assert.equal(counts["steps:answer:left"], 1);
  assert.equal(counts["steps:answer:timeout"], undefined);
});

test("deleting says it worked even if the repo copy stays, and it is removed later", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  const other = await s.user();
  const first = await s.ready(u, { repo: REPO });
  const remove = s.store.remove.bind(s.store);
  const broken = () =>
    t.mock.method(
      s.store,
      "remove",
      async (...args: Parameters<typeof remove>) => {
        if (args[0] === "repo_snapshots") throw new Error("SECRET store down");
        return remove(...args);
      },
    );
  let mock = broken();
  const path = `/api/code-rounds/${first.id}`;
  assert.equal((await s.call(u, path, "DELETE")).status, 200);
  mock.mock.restore();
  assert.match(s.logs.join("\n"), /snapshot_remove_failed/);
  assert.doesNotMatch(s.logs.join("\n"), /SECRET/);
  // Only its owner can have it removed.
  assert.equal((await s.call(other, path, "DELETE")).status, 404);
  assert.ok(await s.store.get("repo_snapshots", first.id));
  assert.equal((await s.call(u, path, "DELETE")).status, 200);
  assert.equal(await s.store.get("repo_snapshots", first.id), null);
  assert.equal((await s.call(u, path, "DELETE")).status, 404);

  s.time.now += 86_400_000;
  const second = await s.ready(u, { repo: REPO });
  mock = broken();
  await s.call(u, `/api/code-rounds/${second.id}`, "DELETE");
  mock.mock.restore();
  await settleStale(s.store, s.time.now);
  assert.equal(await s.store.get("repo_snapshots", second.id), null);
});

test("two servers fetching the same repo again both use it", async (t) => {
  const waiting: (() => void)[] = [];
  let hold = false;
  const download = async () => {
    if (hold) await new Promise<void>((r) => waiting.push(r));
    return snapshotOf();
  };
  const a = await setup(t, { download });
  const b = await setup(t, { download, store: a.store });
  const u = await a.user();
  const round = await a.ready(u, { repo: REPO });
  await a.store.remove("repo_snapshots", round.id, {});
  hold = true;
  const both = Promise.all([a.answer(u, round, 1), b.answer(u, round, 1)]);
  await until(() => waiting.length === 2);
  waiting.forEach((release) => release());
  const replies = await both;
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409]);
  assert.equal(replies.find((r) => r.status === 409)!.data.code, "changed");
});

test("a recording that can't be counted says so about the recording", async (t) => {
  const s = await setup(t, {
    transcribe: async () => ({ transcript: "Hello there.", tokens: 1 }),
  });
  const u = await s.user();
  const round = await s.ready(u);
  t.mock.method(s.store, "reserveMany", async () => {
    throw new Error("SECRET store down");
  });
  const reply = await speakTo(s, u, round);
  assert.equal(reply.status, 502);
  assert.equal(reply.data.code, "transcription_failed");
  assert.match(reply.data.error, /recording/);
  assert.doesNotMatch(reply.data.error, /answer was not saved|SECRET/);
});

test("a rating changed on a later day makes no day's count negative", async (t) => {
  const s = await setup(t);
  const u = await s.user();
  let round = await s.ready(u);
  round = (await s.send(u, round, "ratings", { n: 1, good: true })).data;
  await s.settled();
  s.time.now += 86_400_000;
  const changed = await s.send(u, round, "ratings", { n: 1, good: false });
  assert.equal(changed.status, 200, changed.text);
  await s.settled();
  const days = await s.store.countsBetween(DAY, "2026-10-05");
  const totals: Record<string, number> = {};
  for (const { counts } of days)
    for (const [name, count] of Object.entries(counts)) {
      assert.ok(count >= 0, name);
      totals[name] = (totals[name] ?? 0) + count;
    }
  assert.equal(totals["ratings:role:good"], 0);
  assert.equal(totals["ratings:role:bad"], 1);
});

test("at the default limits a code round has room for its six recordings, and no second round", async (t) => {
  const s = await setup(t, {
    codeDailyLimit: undefined,
    transcribe: async () => ({ transcript: "Hello there.", tokens: 1 }),
  });
  const u = await s.user();
  let round = await s.ready(u, { repo: REPO });
  const speakTwice = async () => {
    for (let i = 0; i < 2; i++) {
      const reply = await speakTo(s, u, round);
      assert.equal(reply.status, 200, reply.text);
      round = await s.get(u, round.id);
    }
  };
  await speakTwice();
  // Failed tries use up all but the one request each question needs.
  s.behaviour.reader = spoil;
  while ((await s.row(round.id)).requestsUsed < 9) {
    await s.answer(u, round, 1);
    round = await s.get(u, round.id);
  }
  s.behaviour.reader = answers();
  round = (await s.answer(u, round, 1)).data;
  await speakTwice();
  round = (await s.answer(u, round, 2)).data;
  await speakTwice();
  const last = await s.answer(u, round, 3);
  assert.equal(last.data.status, "completed", last.text);
  const row = await s.row(round.id);
  assert.equal(row.requestsUsed, 12);
  assert.equal(row.recordings!.length, 6);
  // The writer's request, one of the 12, comes from its own share.
  assert.deepEqual(
    [(await s.usage(u.id)).code, (await s.usage(u.id)).writer],
    [17, 1],
  );
  const another = await s.call(
    await s.user(),
    "/api/code-rounds",
    "POST",
    s.body({ repo: REPO }),
  );
  assert.deepEqual([another.status, another.data.limit], [429, "site"]);
});

test("recordings called off while they are counted set no more and more aside", async (t) => {
  const s = await setup(t, {
    timeout: 300,
    codeDailyLimit: undefined,
    transcribe: async () => ({ transcript: "Hello there.", tokens: 1 }),
  });
  const u = await s.user();
  let round = await s.ready(u, { repo: REPO });
  const update = s.store.update.bind(s.store);
  // Outlasts the time the request has, once its count is saved.
  let late = true;
  t.mock.method(
    s.store,
    "update",
    async (...args: Parameters<typeof update>) => {
      const saved = await update(...args);
      if (late && "recordings" in args[3] && "reserved" in args[3])
        await new Promise((r) => setTimeout(r, 400));
      return saved;
    },
  );
  for (let i = 0; i < 6; i++) {
    const reply = await speakTo(s, u, round);
    assert.equal(reply.status, 504, reply.text);
    round = await s.get(u, round.id);
  }
  const row = await s.row(round.id);
  assert.deepEqual(row.recordings, []);
  const held = (await s.usage(u.id)).code - row.reserved.sent;
  assert.ok(held <= 12 - row.requestsUsed + 1, `${held} set aside`);
  late = false;
  const seventh = await speakTo(s, u, round);
  assert.equal(seventh.status, 200, seventh.text);
});

// Without code questions, which is how the app is set unless told otherwise.
const OFF = { codeQuestions: false };
const kinds = (round: { questions: { kind: string }[] }) =>
  round.questions.map(({ kind }) => kind);
// Every kind of round, and what it asks with the setting on and off.
const ROWS = [
  ["a role", {}, "role,role,role", "role,role,role"],
  [
    "a role and a job",
    { job: "Keep the notes service running." },
    "role,role,role",
    "role,role,role",
  ],
  ["a résumé", { resume: RESUME }, "resume,resume,role", "resume,resume,role"],
  [
    "a résumé and a repo",
    { resume: RESUME, repo: REPO },
    "resume,code,connect",
    "resume,connect,role",
  ],
  ["a repo", { repo: REPO }, "code,code,role", null],
] as const;
for (const codeQuestions of [true, false])
  for (const [name, given, on, off] of ROWS) {
    const expected = codeQuestions ? on : off;
    if (!expected) continue;
    test(`code questions ${codeQuestions ? "on" : "off"}: ${name} asks ${expected}`, async (t) => {
      const s = await setup(t, { codeQuestions });
      const u = await s.user();
      const round = await s.ready(u, given);
      assert.equal(round.status, "ready");
      assert.equal(kinds(round).join(), expected);
      const row = await s.row(round.id);
      const hasRepo = "repo" in given;
      const limit = !hasRepo ? 5 : codeQuestions ? 12 : 10;
      assert.equal(row.requestLimit, limit);
      assert.equal(row.reserved.amount, limit);
      assert.equal(row.reserved.writerAmount, hasRepo && codeQuestions ? 1 : 0);
      assert.equal(s.sent.includes("writer"), hasRepo && codeQuestions);
    });
  }

test("a repo without a résumé is refused before anything is reserved or called", async (t) => {
  const s = await setup(t, OFF);
  const u = await s.user();
  for (const more of [{ repo: REPO }, { repo: REPO, resume: "   " }]) {
    const refused = await s.call(u, "/api/code-rounds", "POST", s.body(more));
    assert.equal(refused.status, 422);
    assert.equal(refused.data.code, "resume_needed");
    assert.equal(
      refused.data.message ?? refused.data.error,
      "Add your résumé too. Your code is used to check what it says.",
    );
  }
  await s.settled();
  assert.deepEqual(await s.usage(u.id), none);
  assert.equal(s.sent.length, 0);
  assert.equal(s.downloads.length, 0);
  assert.equal((await s.store.find("code_rounds", {}, 10)).length, 0);
});

test("a round without AI takes a repo without a résumé as before", async (t) => {
  const s = await setup(t, { ...OFF, mode: "demo" });
  const u = await s.user();
  const round = await s.ready(u, { repo: REPO });
  assert.equal(kinds(round).join(), "role,role,role");
});

// Searches until it has to submit, so each stage uses all it may.
const searching = () => reply("search_code", { text: "owner" });
function longest(request: Request) {
  const reads = asks(request, "submit_reading");
  const checks = asks(request, "submit_check");
  const submit = reads ? "submit_reading" : "submit_check";
  if ((reads || checks) && request.mustCall !== submit) return searching();
  return answers()(request);
}

test("a résumé and repo round without code questions: at most 10 requests, busy replies and retries included", async (t) => {
  const seen: string[] = [];
  let busyOnce: "reading" | "planning" | null = "reading";
  let refuse = true;
  const s = await setup(t, {
    ...OFF,
    codeDailyLimit: 18,
    reader: async (request) => {
      const [row] = await s.store.find("code_rounds", {}, 1);
      seen.push(row.status);
      if (busyOnce === row.status) {
        busyOnce = busyOnce === "reading" ? "planning" : null;
        throw busy();
      }
      // The first plan is refused, so the round's spare is used too.
      if (asks(request, "submit_plan") && refuse) {
        refuse = false;
        return reply("submit_plan", { questions: [] });
      }
      // The reading opens its file when it submits.
      return longest(request);
    },
  });
  const u = await s.user();
  const first = await s.ready(u, { resume: RESUME, repo: REPO });
  assert.equal(first.status, "stopped");
  assert.equal(first.stopReason, "ai_busy");
  assert.equal((await s.row(first.id)).requestsUsed, 0);

  assert.equal((await s.send(u, first, "retry")).status, 202);
  await s.settled();
  const second = await s.get(u, first.id);
  assert.equal(second.status, "stopped");
  assert.equal((await s.row(first.id)).requestsUsed, 4);

  assert.equal((await s.send(u, second, "retry")).status, 202);
  await s.settled();
  let round = await s.get(u, first.id);
  assert.equal(round.status, "ready");
  assert.equal(kinds(round).join(), "resume,connect,role");
  assert.deepEqual([...new Set(seen)], ["reading", "planning"]);
  // Reading 4, and the plan with its refused first try.
  assert.equal((await s.row(round.id)).requestsUsed, 6);
  assert.equal((await s.row(round.id)).reserved.writerAmount, 0);

  for (const n of [1, 2, 3]) {
    const answered = await s.answer(u, round, n);
    assert.equal(answered.status, 200, answered.text);
    round = answered.data;
  }
  assert.equal(round.status, "completed");
  const row = await s.row(round.id);
  assert.equal(row.requestsUsed, 10);
  // And the two busy replies, which count for the day but not for the round.
  assert.equal(s.sent.length, 12);
  assert.equal(s.sent.includes("writer"), false);
  assert.deepEqual(await s.usage(u.id), {
    ...none,
    codeRound: 1,
    code: 12,
  });
});

test("one round of 10 and a recording fit without code questions", async (t) => {
  const s = await setup(t, {
    ...OFF,
    codeDailyLimit: 11,
    transcribe: async () => ({ transcript: "Spoken words", tokens: 1 }),
  });
  const u = await s.user();
  const round = await s.ready(u, { resume: RESUME, repo: REPO });
  assert.equal((await s.usage(u.id)).code, 10);
  const heard = await s.call(
    u,
    `/api/code-rounds/${round.id}/transcribe`,
    "POST",
    Buffer.alloc(200),
    {
      "Content-Type": "audio/webm",
      "X-Interview-Version": String(round.version),
      "X-Audio-Consent": "true",
    },
  );
  assert.equal(heard.status, 200, heard.text);
  assert.equal((await s.usage(u.id)).code, 11);
});

test("a round saved with code questions finishes after the setting is turned off", async (t) => {
  let full = true;
  const on = await setup(t, {
    writer: (request) => {
      if (full) throw new AgentError("quota", "full");
      return answers()(request);
    },
  });
  const u = await on.user();
  const started = await on.call(
    u,
    "/api/code-rounds",
    "POST",
    on.body({ repo: REPO }),
  );
  await on.settled();
  // As one saved before a round carried its limit.
  await on.store.update(
    "code_rounds",
    started.data.id,
    {},
    {
      requestLimit: undefined,
    },
  );
  full = false;
  const off = await setup(t, { ...OFF, store: on.store });
  const stopped = await off.get(u, started.data.id);
  assert.equal(stopped.status, "stopped");
  assert.equal((await off.send(u, stopped, "retry")).status, 202);
  await off.settled();
  let round = await off.get(u, started.data.id);
  assert.equal(round.status, "ready");
  assert.equal(kinds(round).join(), "code,code,role");
  assert.ok(off.sent.includes("writer"));
  for (const n of [1, 2, 3]) {
    const answered = await off.answer(u, round, n);
    assert.equal(answered.status, 200, answered.text);
    round = answered.data;
  }
  assert.equal(round.status, "completed");
});

// A reading that goes on for as long as it may.
const longReading = (request: Request) =>
  asks(request, "submit_reading") && request.mustCall !== "submit_reading"
    ? searching()
    : answers()(request);

for (const [codeQuestions, limit] of [
  [false, 10],
  [true, 12],
] as const)
  for (const before of [0, 1, 2, 3, 4])
    test(`a reading retried with ${before} of ${limit} requests used ends ready within them`, async (t) => {
      let calls = 0;
      const s = await setup(t, {
        codeQuestions,
        reader: (request) => {
          calls += 1;
          // A busy reply uses none of the round's requests.
          if (!before && calls === 1) throw busy();
          if (calls === before) throw new AgentError("quota", "full");
          return longReading(request);
        },
      });
      const u = await s.user();
      const first = await s.ready(u, { resume: RESUME, repo: REPO });
      assert.equal(first.status, "stopped");
      assert.equal((await s.row(first.id)).requestsUsed, before);
      assert.equal((await s.send(u, first, "retry")).status, 202);
      await s.settled();
      const round = await s.get(u, first.id);
      assert.equal(round.status, "ready", round.stopReason);
      const { requestsUsed, reserved } = await s.row(first.id);
      assert.ok(requestsUsed + 3 <= limit, `used ${requestsUsed}`);
      // The lower limit of the reading never reaches what is set aside. The
      // writing counts on the round but is paid from the writer's share.
      const written = codeQuestions ? 1 : 0;
      assert.equal(
        reserved.amount - reserved.sent,
        limit - requestsUsed + written,
      );
    });

for (const before of [2, 3])
  test(`a tight retry at ${before} of 10 used survives a refused first plan`, async (t) => {
    let calls = 0;
    let plans = 0;
    const s = await setup(t, {
      codeQuestions: false,
      reader: (request) => {
        calls += 1;
        if (calls === before) throw new AgentError("quota", "full");
        if (asks(request, "submit_plan") && !plans++)
          return reply("submit_plan", { questions: [] });
        return longReading(request);
      },
    });
    const u = await s.user();
    const first = await s.ready(u, { resume: RESUME, repo: REPO });
    assert.equal((await s.row(first.id)).requestsUsed, before);
    assert.equal((await s.send(u, first, "retry")).status, 202);
    await s.settled();
    const round = await s.get(u, first.id);
    assert.equal(round.status, "ready", round.stopReason);
    assert.equal(plans, 2);
    assert.ok((await s.row(first.id)).requestsUsed + 3 <= 10);
  });

for (const [codeQuestions, used] of [
  [false, 5],
  [true, 6],
] as const)
  test(`a reading with no room to open a file, code questions ${codeQuestions ? "on" : "off"}, sends nothing`, async (t) => {
    const s = await setup(t, {
      codeQuestions,
      reader: () => {
        throw busy();
      },
    });
    const u = await s.user();
    const first = await s.ready(u, { resume: RESUME, repo: REPO });
    await s.store.update("code_rounds", first.id, {}, { requestsUsed: used });
    const sent = s.sent.length;
    await s.send(u, await s.get(u, first.id), "retry");
    await s.settled();
    assert.equal((await s.get(u, first.id)).stopReason, "budget");
    assert.equal(s.sent.length, sent);
  });

const NOTHING_TO_ASK = [
  "me@example.com",
  "me@example.com +91 98765 43210",
  "https://github.com/me",
  ".",
];

test("a résumé with nothing to ask about is refused before anything is reserved", async (t) => {
  for (const codeQuestions of [false, true]) {
    const s = await setup(t, { codeQuestions });
    const u = await s.user();
    for (const resume of NOTHING_TO_ASK) {
      const checked = await s.call(
        u,
        "/api/code-rounds",
        "POST",
        s.body({ resume, repo: REPO }),
      );
      assert.equal(checked.status, 422, resume);
      assert.equal(checked.data.code, "resume_needed");
      const plain = await s.call(
        u,
        "/api/code-rounds",
        "POST",
        s.body({ resume }),
      );
      assert.equal(plain.status, 422, resume);
      assert.equal(plain.data.code, "invalid");
      assert.deepEqual(plain.data.fields, [
        { path: "resume", message: "Add some text about your work." },
      ]);
    }
    await s.settled();
    assert.deepEqual(await s.usage(u.id), none);
    assert.equal(s.sent.length, 0);
    assert.equal(s.downloads.length, 0);
  }
});

test("a résumé of one word, or of one long line, has something to ask about", async (t) => {
  const s = await setup(t, { ...OFF, mode: "live", dailyLimit: 50 });
  const u = await s.user();
  for (const resume of [
    "Cashier",
    "Cashier\nBarista\nDriver",
    "me@example.com\nCashier",
    "负责门店收银和库存管理",
    `${"Ran the till. ".repeat(40)}\n.`,
  ]) {
    const started = await s.call(
      u,
      "/api/code-rounds",
      "POST",
      s.body({ resume }),
    );
    assert.equal(started.status, 202, started.text);
    await s.settled();
  }
});

test("a round without AI takes any résumé as before", async (t) => {
  const s = await setup(t, { ...OFF, mode: "demo" });
  const u = await s.user();
  const round = await s.ready(u, { resume: "me@example.com" });
  assert.equal(round.status, "ready");
});

test("a saved round keeps whether it asks about code, whatever its limit", async (t) => {
  let down = true;
  const off = await setup(t, {
    ...OFF,
    reader: (request) => {
      if (down && asks(request, "submit_plan")) throw busy();
      return answers()(request);
    },
  });
  const u = await off.user();
  const first = await off.ready(u, { resume: RESUME, repo: REPO });
  assert.equal((await off.row(first.id)).asksCode, false);
  await off.store.update("code_rounds", first.id, {}, { requestLimit: 11 });
  down = false;
  const on = await setup(t, { store: off.store });
  const stopped = await on.get(u, first.id);
  assert.equal((await on.send(u, stopped, "retry")).status, 202);
  await on.settled();
  const round = await on.get(u, first.id);
  assert.equal(round.status, "ready", round.stopReason);
  assert.equal(kinds(round).join(), "resume,connect,role");
  assert.equal(on.sent.includes("writer"), false);
});

// Another server completes the round just as this one sets aside more for it.
for (const how of ["typed", "spoken"])
  test(`a round completed elsewhere gives back what a late ${how} answer set aside`, async (t) => {
    const s = await setup(t, {
      transcribe: async () => ({ transcript: "Spoken words", tokens: 1 }),
    });
    const u = await s.user();
    const round = await s.ready(u, { repo: REPO });
    const reserve = s.store.reserveMany.bind(s.store);
    let completed = false;
    t.mock.method(
      s.store,
      "reserveMany",
      async (...args: Parameters<typeof reserve>) => {
        if (!completed) {
          completed = true;
          const row = await s.row(round.id);
          await s.store.update(
            "code_rounds",
            round.id,
            {},
            {
              status: "completed",
              answers: [1, 2, 3].map((n) => ({
                n,
                requestId: randomUUID(),
                answer: ANSWER,
                checked: null,
                coaching: null,
                at: new Date(s.time.now).toISOString(),
              })),
              version: row.version + 1,
            },
          );
        }
        return reserve(...args);
      },
    );
    // A new day, so more has to be set aside before anything is sent.
    s.time.now += 86_400_000;
    const day = new Date(s.time.now).toISOString().slice(0, 10);
    const late =
      how === "typed"
        ? await s.answer(u, round, 1)
        : await s.call(
            u,
            `/api/code-rounds/${round.id}/transcribe`,
            "POST",
            Buffer.alloc(200),
            {
              "Content-Type": "audio/webm",
              "X-Interview-Version": String(round.version),
              "X-Audio-Consent": "true",
            },
          );
    assert.equal(late.status, 409, late.text);
    assert.ok(completed);
    const { reserved } = await s.row(round.id);
    assert.equal(reserved.day, day);
    assert.equal(reserved.amount, reserved.sent);
    assert.equal((await s.usage(u.id, day)).code, 0);
  });

const NO_JOB = { path: "job", message: "Add some text from the job post." };
const NO_RESUME = {
  path: "resume",
  message: "Add some text about your work.",
};

test("a job description with nothing to quote is refused before anything is reserved", async (t) => {
  for (const codeQuestions of [false, true]) {
    const s = await setup(t, { codeQuestions });
    const u = await s.user();
    const refused = async (more: object) => {
      const reply = await s.call(u, "/api/code-rounds", "POST", s.body(more));
      assert.equal(reply.status, 422, reply.text);
      return reply.data;
    };
    for (const job of [".", "- - -", "*\n.", "*".repeat(8000)])
      for (const more of [
        { job },
        { job, resume: RESUME },
        { job, resume: RESUME, repo: REPO },
      ]) {
        const data = await refused(more);
        assert.equal(data.code, "invalid");
        assert.deepEqual(data.fields, [NO_JOB]);
      }
    const both = await refused({ job: ".", resume: "." });
    assert.equal(both.code, "invalid");
    assert.deepEqual(both.fields, [NO_RESUME, NO_JOB]);
    // With a repo the résumé is what has to be put right first.
    const withRepo = await refused({ job: ".", resume: ".", repo: REPO });
    assert.equal(withRepo.code, "resume_needed");
    await s.settled();
    assert.deepEqual(await s.usage(u.id), none);
    assert.equal(s.sent.length, 0);
    assert.equal(s.downloads.length, 0);
  }
});

test("a blank job description, or one of one word, is taken", async (t) => {
  const s = await setup(t, { ...OFF, dailyLimit: 50 });
  const u = await s.user();
  for (const job of ["", "  \n ", "Cashier", "Keep the notes service up."]) {
    const started = await s.call(
      u,
      "/api/code-rounds",
      "POST",
      s.body({ job }),
    );
    assert.equal(started.status, 202, started.text);
    await s.settled();
  }
});

test("a round without AI takes any job description as before", async (t) => {
  const s = await setup(t, { ...OFF, mode: "demo" });
  const u = await s.user();
  const round = await s.ready(u, { job: "." });
  assert.equal(round.status, "ready");
});

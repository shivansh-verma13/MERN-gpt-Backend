import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { AgentError, type AgentModel } from "../src/code/agent.js";
import { RepoError, type RepoErrorCode } from "../src/code/types.js";
import type { fetchSnapshot } from "../src/code/github.js";
import v8 from "node:v8";
import vm from "node:vm";
import { MongoMemoryServer } from "mongodb-memory-server";
import { JsonStore, MongoStore } from "../src/store.js";
import type { Store } from "../src/types.js";
import { createAllowance } from "../src/rounds/allowance.js";
import {
  BEAT_MS,
  createJobs,
  FINAL,
  MAX_JOB_MS,
  settleStale,
  settleStaleInBackground,
  shownStatus,
  STALE_MS,
  type Clock,
  type JobEvent,
} from "../src/rounds/job.js";
import { counted } from "../src/rounds/models.js";
import type { CodeRound } from "../src/rounds/types.js";

const START = Date.parse("2026-10-04T10:00:00.000Z");
const DAY = "2026-10-04";
const SHA = "a".repeat(40);
const SAVE = "await notes.insertOne({ owner, text });";
const snapshot = {
  owner: "someone",
  repo: "thing",
  sha: SHA,
  folder: "",
  files: [{ path: "src/notes.ts", text: `${SAVE}\nreturn 1;\n` }],
  skipped: [],
  complete: true,
};

// Database calls still on their way, which a fake clock has to wait for.
let pending = 0;
const flush = async () => {
  for (;;) {
    for (let i = 0; i < 25; i++)
      await new Promise((resolve) => setImmediate(resolve));
    if (!pending) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};

let server: MongoMemoryServer | undefined;
const opened: Store[] = [];
let databases = 0;
after(async () => {
  for (const store of opened) await store.close();
  await server?.stop();
});
async function mongo(): Promise<Store> {
  server ??= await MongoMemoryServer.create({
    binary: { version: "7.0.14" },
  });
  const store = await new MongoStore(
    server.getUri(),
    `jobs_${++databases}`,
  ).init();
  await store.migrate();
  opened.push(store);
  return new Proxy<Store>(store, {
    get(target, name) {
      const method = Reflect.get(target, name) as (
        ...args: unknown[]
      ) => Promise<unknown>;
      // Otherwise `await` would take the store for a promise.
      if (!method) return method;
      return (...args: unknown[]) => {
        pending += 1;
        return method.apply(target, args).finally(() => (pending -= 1));
      };
    },
  });
}
const json = async (): Promise<Store> => new JsonStore().init();
const stores = [
  ["JsonStore", json],
  ["MongoStore", mongo],
] as const;

// Time passes only when a test says so.
function fakeClock(start = START) {
  let now = start;
  const timers = new Set<{ at: number; run: () => void }>();
  const clock: Clock = {
    now: () => now,
    after(ms, run) {
      const timer = { at: now + ms, run };
      timers.add(timer);
      return () => void timers.delete(timer);
    },
  };
  return {
    clock,
    timers,
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        await flush();
        const [next] = [...timers]
          .filter(({ at }) => at <= end)
          .sort((a, b) => a.at - b.at);
        if (!next) break;
        timers.delete(next);
        now = next.at;
        next.run();
      }
      now = end;
      await flush();
    },
  };
}

type Request = Parameters<AgentModel>[0];
type Call = { name: string; args: unknown };
const reply = (...calls: Call[]) => ({
  calls,
  raw: { role: "model" },
  tokens: 1,
});
const busy = () => new AgentError("unavailable", "SECRET busy text");

const reading = () =>
  reply(
    { name: "read_file", args: { path: "src/notes.ts" } },
    {
      name: "submit_reading",
      args: {
        leads: [
          { behaviour: "A note keeps its owner.", paths: ["src/notes.ts"] },
        ],
      },
    },
  );
const writing = () =>
  reply({
    name: "submit_questions",
    args: {
      questions: ["storage", "errors", "testing"].map((topic, i) => ({
        topic,
        effect: "Whoever saves a note can be told apart.",
        text: `Code question ${i + 1}?`,
        quotes: [{ path: "src/notes.ts", quote: SAVE }],
        facts: ["Each note has an owner."],
        flow: ["src/notes.ts"],
      })),
    },
  });
const planning = (request: Request) => {
  const [first] = request.messages;
  const asked = (first as { text: string }).text.match(/^\d\. /gm)!.length;
  return reply({
    name: "submit_plan",
    args: {
      questions: Array.from({ length: asked }, (_, i) => ({
        text: ["How do you plan work?", "What went wrong once?", "Why?"][i],
      })),
    },
  });
};

type Reply = ReturnType<typeof reply>;
type Behaviour = (request: Request, call: number) => Reply | Promise<Reply>;

function fake(behaviour: Behaviour) {
  const calls: { at: number; request: Request }[] = [];
  return {
    calls,
    build:
      (now: () => number): AgentModel =>
      async (request) => {
        calls.push({ at: now() - START, request });
        return behaviour(request, calls.length);
      },
  };
}

const isPlan = ({ tools }: Request) =>
  tools.some(({ name }) => name === "submit_plan");
const readerDoes: Behaviour = (request) =>
  isPlan(request) ? planning(request) : reading();
const hang = () => new Promise<Reply>(() => {});

type Setup = {
  reader?: Behaviour;
  writer?: Behaviour;
  backup?: Behaviour;
  fetch?: typeof fetchSnapshot;
  limits?: Partial<Parameters<typeof createAllowance>[1]>;
  token?: string;
  record?: (event: JobEvent) => void;
  open?: () => Promise<Store>;
};

async function setup(t: TestContext, options: Setup = {}) {
  const logs: string[] = [];
  t.mock.method(console, "log", (line: string) => void logs.push(line));
  const store = await (options.open ?? json)();
  const allowance = createAllowance(store, {
    dailyLimit: 10,
    globalDailyLimit: 18,
    codeDailyLimit: 100,
    writerDailyLimit: 16,
    codeQuestions: true,
    ...options.limits,
  });
  const time = fakeClock();
  const reader = fake(options.reader ?? readerDoes);
  const writer = fake(options.writer ?? (() => writing()));
  const backup = options.backup && fake(options.backup);
  const fetched: { url: string; token?: string; signal: AbortSignal }[] = [];
  const events: JobEvent[] = [];
  const fetch: typeof fetchSnapshot = async (url, given) => {
    fetched.push({ url, token: given.token, signal: given.signal });
    return options.fetch
      ? options.fetch(url, given)
      : structuredClone(snapshot);
  };
  const jobsOn = (clock: Clock) =>
    createJobs({
      store,
      allowance,
      models: {
        reader: { name: "reader-model", model: reader.build(clock.now) },
        writer: { name: "writer-model", model: writer.build(clock.now) },
        backup: backup
          ? { name: "backup-model", model: backup.build(clock.now) }
          : null,
      },
      githubToken: options.token,
      fetchSnapshot: fetch,
      clock,
      onEvent: (event) => {
        events.push(event);
        options.record?.(event);
      },
    });
  const jobs = jobsOn(time.clock);

  const add = async (ownerId = "owner-1", hasCode = true) => {
    assert.equal(await allowance.startRound(ownerId, DAY, hasCode), "ok");
    const round: CodeRound = {
      id: `round-${ownerId}`,
      ownerId,
      createRequestId: `create-${ownerId}`,
      mode: "live",
      format: "text",
      input: {
        role: "Backend Engineer",
        job: "",
        resume: "",
        repo: hasCode ? "https://github.com/someone/thing" : "",
      },
      repo: hasCode
        ? { owner: "someone", name: "thing", sha: "", folder: "" }
        : null,
      status: "reading",
      stopReason: null,
      beatAt: new Date(time.clock.now()).toISOString(),
      steps: [],
      leads: null,
      ledger: { opened: [], searches: [] },
      codeQuestions: [],
      questions: [],
      answers: [],
      reports: [],
      ratings: [],
      requestsUsed: 0,
      spareLeft: 1,
      reserved: {
        day: DAY,
        amount: hasCode ? 12 : 5,
        sent: 0,
        writerAmount: hasCode ? 1 : 0,
        writerSent: 0,
      },
      integrity: [],
      jobId: null,
      startDay: DAY,
      version: 0,
      createdAt: new Date(time.clock.now()).toISOString(),
      updatedAt: new Date(time.clock.now()).toISOString(),
    };
    await store.insert("code_rounds", round);
    return round.id;
  };
  const get = async (id = "round-owner-1") =>
    (await store.get("code_rounds", id))!;
  const used = async (key: string, day = DAY) =>
    (await store.get("usage", `${key}:${day}`))?.count ?? 0;
  const totals = async (ownerId = "owner-1", day = DAY) => ({
    account: await used(ownerId, day),
    codeRound: await used(`__code_round:${ownerId}`, day),
    practice: await used("__provider_budget", day),
    code: await used("__code_budget", day),
    writer: await used("__writer_budget", day),
  });
  // Runs a job to its end, moving time on for any waits in it.
  const run = async (id: string, work = jobs.start(id), ms = 30_000) => {
    void work;
    await time.advance(ms);
    await jobs.idle();
  };
  return {
    store,
    allowance,
    time,
    jobs,
    jobsOn,
    reader,
    writer,
    backup,
    fetched,
    events,
    logs,
    add,
    get,
    totals,
    run,
  };
}

const none = { account: 0, codeRound: 0, practice: 0, code: 0, writer: 0 };
const left = ({ reserved }: CodeRound) => reserved.amount - reserved.sent;
const reasons = (events: JobEvent[]) =>
  events.flatMap((event) => (event.type === "stopped" ? [event.reason] : []));

test("the times a job works to", () => {
  assert.deepEqual([STALE_MS, BEAT_MS, MAX_JOB_MS], [90_000, 20_000, 300_000]);
});

test("a code round goes reading, writing, planning, ready, and saves after each", async (t) => {
  const seen: object[] = [];
  const note = async () => {
    const row: CodeRound = await s.get();
    seen.push({
      status: row.status,
      sent: row.reserved.sent,
      writerSent: row.reserved.writerSent,
      used: row.requestsUsed,
      leads: row.leads?.length ?? 0,
      code: row.codeQuestions.length,
    });
  };
  const s = await setup(t, {
    reader: async (request) => {
      await note();
      return readerDoes(request, 0);
    },
    writer: async () => {
      await note();
      return writing();
    },
  });
  const id = await s.add();
  await s.run(id);

  // Each request is counted on the round before it goes out.
  assert.deepEqual(seen, [
    { status: "reading", sent: 1, writerSent: 0, used: 1, leads: 0, code: 0 },
    { status: "writing", sent: 1, writerSent: 1, used: 2, leads: 1, code: 0 },
    { status: "planning", sent: 2, writerSent: 1, used: 3, leads: 1, code: 3 },
  ]);
  const row = await s.get(id);
  assert.equal(row.status, "ready");
  assert.equal(row.stopReason, null);
  assert.deepEqual(
    row.questions.map(({ kind }) => kind),
    ["code", "code", "role"],
  );
  assert.equal(row.repo?.sha, SHA);
  assert.equal(row.requestsUsed, 3);
  assert.equal(row.spareLeft, 1);
  assert.equal(row.ledger.opened.length, 1);
  assert.ok(row.steps.length >= 2 && row.steps.every(({ at }) => at));
  // What is left stays reserved for the answers.
  assert.deepEqual(row.reserved, {
    day: DAY,
    amount: 12,
    sent: 2,
    writerAmount: 1,
    writerSent: 1,
  });
  assert.deepEqual(await s.totals(), {
    ...none,
    codeRound: 1,
    code: 12,
    writer: 1,
  });
  assert.deepEqual(
    s.events.flatMap((e) => (e.type === "sent" ? [e.model] : [])),
    ["reader-model", "writer-model", "reader-model"],
  );
  assert.deepEqual(
    s.events.flatMap((e) => (e.type === "step" ? [[e.step, e.result]] : [])),
    [
      ["reading", "ok"],
      ["writing", "ok"],
      ["planning", "ok"],
    ],
  );
  assert.equal(s.events.at(-1)?.type, "ready");
  assert.equal(s.time.timers.size, 0);
});

test("a round without code goes straight to planning and never calls GitHub", async (t) => {
  let status = "";
  const s = await setup(t, {
    reader: async (request) => {
      status = (await s.get()).status;
      return planning(request);
    },
  });
  const id = await s.add("owner-1", false);
  await s.run(id);
  assert.equal(status, "planning");
  assert.equal((await s.get(id)).status, "ready");
  assert.equal(s.fetched.length, 0);
  assert.equal(s.writer.calls.length, 0);
  assert.deepEqual(await s.totals(), { ...none, account: 5, practice: 5 });
});

test("a restart while writing: after 90 seconds it shows stopped; retry writes again and does not read again", async (t) => {
  let dead = true;
  const s = await setup(t, { writer: () => (dead ? hang() : writing()) });
  const id = await s.add();
  // The first process dies here: its clock never moves again.
  s.jobs.start(id);
  await flush();
  const before = await s.get(id);
  assert.equal(before.status, "writing");
  assert.equal(shownStatus(before, START + STALE_MS), "writing");
  assert.equal(shownStatus(before, START + STALE_MS + 1), "stopped");

  dead = false;
  const later = fakeClock(START + STALE_MS + 1000);
  const next = s.jobsOn(later.clock);
  await next.retry(id);
  await later.advance(1000);
  await next.idle();

  const row = await s.get(id);
  assert.equal(row.status, "ready");
  assert.equal(row.stopReason, null);
  assert.equal(s.reader.calls.filter((c) => !isPlan(c.request)).length, 1);
  assert.equal(s.writer.calls.length, 2);
  assert.equal(s.fetched.length, 1);
  // Reading, the request that died, writing and planning.
  assert.equal(row.requestsUsed, 4);
  assert.deepEqual(await s.totals(), {
    ...none,
    codeRound: 1,
    code: 10,
    writer: 2,
  });
});

test("retry leaves alone a round that is running, ready or not there", async (t) => {
  let finish!: (value: Reply) => void;
  const s = await setup(t, {
    writer: () => new Promise<Reply>((resolve) => (finish = resolve)),
  });
  const id = await s.add();
  s.jobs.start(id);
  await flush();
  await s.jobs.retry(id);
  finish(writing());
  await s.jobs.idle();
  assert.equal(s.writer.calls.length, 1);
  const ready = await s.get(id);
  await s.jobs.retry(id);
  await s.jobs.retry("no-such-round");
  s.jobs.start("no-such-round");
  await s.jobs.idle();
  assert.deepEqual(await s.get(id), ready);
});

test("a slow model is not mistaken for a stopped job", async (t) => {
  const s = await setup(t, {
    writer: () =>
      new Promise<Reply>((resolve) => {
        s.time.clock.after(90_000, () => resolve(writing()));
      }),
  });
  const id = await s.add();
  s.jobs.start(id);
  const beats = new Set<string>();
  for (let passed = 0; passed < 85_000; passed += 5000) {
    await s.time.advance(5000);
    const row = await s.get(id);
    assert.equal(shownStatus(row, s.time.clock.now()), "writing");
    beats.add(row.beatAt);
  }
  assert.ok(beats.size >= 4);
  await s.time.advance(10_000);
  await s.jobs.idle();
  assert.equal((await s.get(id)).status, "ready");
});

test("a job that runs too long is stopped and settled", async (t) => {
  const s = await setup(t, {
    writer: ({ signal }) =>
      new Promise<Reply>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  });
  const id = await s.add();
  await s.run(id, s.jobs.start(id), MAX_JOB_MS);
  const row = await s.get(id);
  assert.equal(row.status, "stopped");
  assert.equal(row.stopReason, "too_slow");
  assert.deepEqual(await s.totals(), {
    ...none,
    codeRound: 1,
    code: 1,
    writer: 1,
  });
  assert.equal(s.time.timers.size, 0);
});

test("a busy writer is tried again after 5 and 15 seconds", async (t) => {
  const s = await setup(t, {
    writer: (_, call) => {
      if (call < 3) throw busy();
      return writing();
    },
  });
  const id = await s.add();
  await s.run(id);
  assert.deepEqual(
    s.writer.calls.map(({ at }) => at),
    [0, 5000, 20_000],
  );
  const row = await s.get(id);
  assert.equal(row.status, "ready");
  // The busy replies count for the day and not for the round.
  assert.equal(row.requestsUsed, 3);
  assert.equal((await s.totals()).writer, 3);
  assert.equal(s.events.filter((e) => e.type === "busy").length, 2);
});

test("a writer still busy hands over to the backup model", async (t) => {
  const s = await setup(t, {
    writer: () => {
      throw busy();
    },
    backup: () => writing(),
  });
  const id = await s.add();
  await s.run(id);
  assert.equal((await s.get(id)).status, "ready");
  assert.equal(s.writer.calls.length, 3);
  assert.equal(s.backup?.calls.length, 1);
  assert.equal((await s.get(id)).requestsUsed, 3);
  // The backup is not the writer's model, so it draws on the main share.
  assert.deepEqual(await s.totals(), {
    ...none,
    codeRound: 1,
    code: 12,
    writer: 3,
  });
  assert.deepEqual(
    s.events.flatMap((e) => (e.type === "backup" ? [e.model] : [])),
    ["backup-model"],
  );
});

for (const backup of [
  undefined,
  () => {
    throw busy();
  },
])
  test(`with ${backup ? "a busy backup" : "no backup"}, a busy writer stops the round with writer_busy`, async (t) => {
    const s = await setup(t, {
      writer: () => {
        throw busy();
      },
      backup,
    });
    const id = await s.add();
    await s.run(id);
    const row = await s.get(id);
    assert.equal(row.status, "stopped");
    assert.equal(row.stopReason, "writer_busy");
    assert.equal(row.requestsUsed, 1);
    assert.deepEqual(await s.totals(), {
      ...none,
      codeRound: 1,
      code: backup ? 2 : 1,
      writer: 3,
    });
  });

test("a retry the writer's share can't cover is not sent", async (t) => {
  const s = await setup(t, {
    limits: { writerDailyLimit: 1 },
    writer: () => {
      throw busy();
    },
  });
  const id = await s.add();
  await s.run(id);
  const row = await s.get(id);
  assert.equal(row.stopReason, "writer_limit");
  assert.equal(row.requestsUsed, 1);
  assert.equal(s.writer.calls.length, 1);
  assert.equal((await s.totals()).writer, 1);
});

for (const [code, reason] of [
  ["unavailable", "ai_busy"],
  ["quota", "ai_quota"],
  ["invalid_output", "ai_unusable"],
] as const)
  test(`a reader that fails with ${code} stops the round with ${reason}`, async (t) => {
    const s = await setup(t, {
      reader: () => {
        throw new AgentError(code, "SECRET text");
      },
    });
    const id = await s.add();
    await s.run(id);
    const row = await s.get(id);
    assert.equal(row.stopReason, reason);
    assert.equal(row.requestsUsed, code === "unavailable" ? 0 : 1);
    assert.equal((await s.totals()).code, 1);
    assert.deepEqual(reasons(s.events), [reason]);
  });

const REFUSED: RepoErrorCode[] = [
  "not_found",
  "too_big",
  "too_much_text",
  "too_little_code",
];
for (const code of REFUSED)
  test(`a refused repo gives the day's round back: ${code}`, async (t) => {
    const s = await setup(t, {
      fetch: async () => {
        throw new RepoError(code, "SECRET repo words");
      },
    });
    const id = await s.add();
    await s.run(id);
    const row = await s.get(id);
    assert.equal(row.status, "stopped");
    assert.equal(row.stopReason, code);
    assert.deepEqual(row.reserved, {
      day: DAY,
      amount: 0,
      sent: 0,
      writerAmount: 0,
      writerSent: 0,
    });
    assert.deepEqual(await s.totals(), none);
    // Trying again would give the day's round back twice.
    assert.equal(await s.allowance.startRound("owner-1", DAY, true), "ok");
    await s.jobs.retry(id);
    await s.jobs.idle();
    assert.equal(s.fetched.length, 1);
    assert.equal((await s.totals()).codeRound, 1);
  });

test("when GitHub can't be reached the day's round stays used, and retry goes on", async (t) => {
  let down = true;
  const s = await setup(t, {
    fetch: async () => {
      if (down) throw new RepoError("github_unavailable", "SECRET");
      return structuredClone(snapshot);
    },
  });
  const id = await s.add();
  await s.run(id);
  assert.equal((await s.get(id)).stopReason, "github_unavailable");
  assert.deepEqual(await s.totals(), { ...none, codeRound: 1 });
  down = false;
  await s.run(id, s.jobs.retry(id));
  assert.equal((await s.get(id)).status, "ready");
  assert.deepEqual(await s.totals(), {
    ...none,
    codeRound: 1,
    code: 12,
    writer: 1,
  });
});

test("GitHub gets the token and 60 seconds", async (t) => {
  const s = await setup(t, {
    token: "test-token",
    fetch: (_, { signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  });
  const id = await s.add();
  s.jobs.start(id);
  await s.time.advance(59_999);
  assert.equal(s.fetched[0].token, "test-token");
  assert.equal(s.fetched[0].signal.aborted, false);
  await s.time.advance(1);
  await s.jobs.idle();
  assert.equal((await s.get(id)).stopReason, "github_unavailable");
});

test("two starts for one round run one job, and so do two retries", async (t) => {
  let fail = true;
  const s = await setup(t, {
    writer: () => {
      if (fail) throw new AgentError("quota", "full");
      return writing();
    },
  });
  const id = await s.add();
  s.jobs.start(id);
  s.jobs.start(id);
  await s.jobs.idle();
  assert.equal(s.fetched.length, 1);
  assert.equal(s.reader.calls.length, 1);
  fail = false;
  await Promise.all([s.jobs.retry(id), s.jobs.retry(id)]);
  await s.jobs.idle();
  assert.equal(s.writer.calls.length, 2);
  assert.equal((await s.get(id)).status, "ready");
});

test("only one repo downloads at a time", async (t) => {
  let now = 0;
  let most = 0;
  const s = await setup(t, {
    fetch: () =>
      new Promise((resolve, reject) => {
        most = Math.max(most, ++now);
        s.time.clock.after(1000, () => {
          now -= 1;
          // A download that fails must still let the next one start.
          if (most === 1 && s.fetched.length === 1)
            reject(new RepoError("github_unavailable", "down"));
          else resolve(structuredClone(snapshot));
        });
      }),
  });
  const ids = [await s.add("a"), await s.add("b"), await s.add("c")];
  for (const id of ids) s.jobs.start(id);
  await s.time.advance(10_000);
  await s.jobs.idle();
  assert.equal(s.fetched.length, 3);
  assert.equal(most, 1);
});

test("snapshot text is saved compressed with an expiry 24 hours away", async (t) => {
  let fail = true;
  const s = await setup(t, {
    writer: () => {
      if (fail) throw new AgentError("quota", "full");
      return writing();
    },
  });
  const id = await s.add();
  await s.run(id, s.jobs.start(id), 0);
  const saved = (await s.store.get("repo_snapshots", id))!;
  assert.equal(saved.ownerId, "owner-1");
  assert.equal(saved.expiresAt.getTime(), START + 86_400_000);
  assert.equal(saved.data.includes("insertOne"), false);
  assert.deepEqual(
    JSON.parse(gunzipSync(Buffer.from(saved.data, "base64")).toString()),
    snapshot,
  );

  // While it is there it is used.
  await s.run(id, s.jobs.retry(id), 0);
  assert.equal(s.fetched.length, 1);
  // Past its time, though not yet swept away, the same commit is fetched again.
  await s.time.advance(86_400_000);
  fail = false;
  await s.run(id, s.jobs.retry(id), 0);
  assert.deepEqual(
    s.fetched.map(({ url }) => url),
    [
      "https://github.com/someone/thing",
      `https://github.com/someone/thing/tree/${SHA}`,
    ],
  );
  assert.equal((await s.get(id)).status, "ready");
  const renewed = (await s.store.get("repo_snapshots", id))!;
  assert.equal(renewed.expiresAt.getTime(), s.time.clock.now() + 86_400_000);
});

test("a commit in a folder is fetched again with its folder", async (t) => {
  const s = await setup(t);
  const id = await s.add();
  await s.store.update(
    "code_rounds",
    id,
    {},
    {
      repo: { owner: "someone", name: "thing", sha: SHA, folder: "a b/c#d" },
    },
  );
  await s.run(id);
  assert.equal(
    s.fetched[0].url,
    `https://github.com/someone/thing/tree/${SHA}/a%20b/c%23d`,
  );
});

test("a retry on a new day sets aside that day's requests", async (t) => {
  let fail = true;
  const s = await setup(t, {
    writer: () => {
      if (fail) throw new AgentError("quota", "full");
      return writing();
    },
  });
  const id = await s.add();
  await s.run(id);
  await s.time.advance(86_400_000);
  fail = false;
  await s.run(id, s.jobs.retry(id));
  const row = await s.get(id);
  assert.equal(row.status, "ready");
  assert.deepEqual(row.reserved, {
    day: "2026-10-05",
    amount: 9,
    sent: 1,
    writerAmount: 1,
    writerSent: 1,
  });
  assert.deepEqual(await s.totals("owner-1", "2026-10-05"), {
    ...none,
    code: 9,
    writer: 1,
  });
  assert.deepEqual(await s.totals(), {
    ...none,
    codeRound: 1,
    code: 1,
    writer: 1,
  });
});

test("a retry the day's share can't cover sends nothing", async (t) => {
  let fail = true;
  const s = await setup(t, {
    limits: { codeDailyLimit: 12 },
    writer: () => {
      if (fail) throw new AgentError("quota", "full");
      return writing();
    },
  });
  const id = await s.add();
  await s.run(id);
  // Others fill the share.
  assert.equal(await s.store.reserveMany("__code_budget", DAY, 11, 12), true);
  fail = false;
  await s.run(id, s.jobs.retry(id));
  const row = await s.get(id);
  assert.equal(row.stopReason, "site_limit");
  assert.equal(s.writer.calls.length, 1);
  assert.deepEqual(await s.totals(), {
    ...none,
    codeRound: 1,
    code: 12,
    writer: 1,
  });
});

test("a round that has used its 12 requests stops with budget", async (t) => {
  const s = await setup(t);
  const id = await s.add();
  await s.store.update("code_rounds", id, {}, { requestsUsed: 12 });
  await s.run(id);
  assert.equal((await s.get(id)).stopReason, "budget");
  assert.equal(s.reader.calls.length, 0);
  assert.equal((await s.get(id)).requestsUsed, 12);
});

test("too few code questions stop the round and nothing crashes", async (t) => {
  const s = await setup(t);
  const id = await s.add("owner-1", false);
  // Asks about code that it has none of.
  await s.store.update(
    "code_rounds",
    id,
    {},
    {
      input: { role: "Cook", job: "", resume: "", repo: "gone" },
    },
  );
  await s.run(id);
  assert.equal((await s.get(id)).stopReason, "too_few_questions");
  assert.equal(s.reader.calls.length, 0);
  assert.deepEqual(await s.totals(), none);
});

test("questions already planned are not planned again", async (t) => {
  const s = await setup(t);
  const id = await s.add("owner-1", false);
  await s.run(id);
  const { questions } = await s.get(id);
  // As a process would leave it that died just before saying it was ready.
  await s.store.update("code_rounds", id, {}, { status: "planning" });
  await s.time.advance(STALE_MS);
  await s.run(id, s.jobs.retry(id));
  assert.equal(s.reader.calls.length, 1);
  assert.equal((await s.get(id)).status, "ready");
  assert.deepEqual((await s.get(id)).questions, questions);
  // Nothing was sent, and the answers still have their requests.
  assert.equal(left(await s.get(id)), 4);
  assert.deepEqual(await s.totals(), { ...none, account: 5, practice: 5 });
});

test("a save that loses a race is made again, and the request sent", async (t) => {
  const s = await setup(t, {
    reader: async (request) => {
      if (!isPlan(request)) {
        const row = await s.get();
        await s.store.update(
          "code_rounds",
          row.id,
          {},
          { version: row.version + 1, format: "audio" },
        );
      }
      return readerDoes(request, 0);
    },
  });
  const id = await s.add();
  await s.run(id);
  const row = await s.get(id);
  assert.equal(row.status, "ready");
  assert.equal(row.format, "audio");
  assert.equal(s.writer.calls.length, 1);
});

test("a round stopped elsewhere gets no more requests", async (t) => {
  const s = await setup(t, {
    reader: async () => {
      const row = await s.get();
      await s.store.update(
        "code_rounds",
        row.id,
        {},
        {
          version: row.version + 1,
          status: "stopped",
          stopReason: "interrupted",
        },
      );
      return reading();
    },
  });
  const id = await s.add();
  await s.run(id);
  const row = await s.get(id);
  assert.equal(row.status, "stopped");
  assert.equal(row.stopReason, "interrupted");
  assert.equal(s.writer.calls.length, 0);
  assert.deepEqual(await s.totals(), { ...none, codeRound: 1, code: 1 });
  assert.equal(s.time.timers.size, 0);
});

test("a round with nothing left reserved after a lost save sends nothing", async (t) => {
  const s = await setup(t);
  const id = await s.add();
  const update = s.store.update.bind(s.store);
  let raced = false;
  t.mock.method(
    s.store,
    "update",
    async (...args: Parameters<typeof update>) => {
      const patch = args[3] as Partial<CodeRound>;
      // Just as the writer's request is being counted.
      if (!raced && patch.reserved?.writerSent === 1) {
        raced = true;
        await s.allowance.settle(await s.get(id));
      }
      return update(...args);
    },
  );
  await s.run(id);
  assert.equal(raced, true);
  assert.equal(s.writer.calls.length, 0);
  assert.deepEqual(await s.totals(), { ...none, codeRound: 1, code: 1 });
});

test("a request called off while it is counted is given back", async (t) => {
  const s = await setup(t);
  const id = await s.add();
  const update = s.store.update.bind(s.store);
  let off = false;
  t.mock.method(
    s.store,
    "update",
    async (...args: Parameters<typeof update>) => {
      const done = await update(...args);
      const patch = args[3] as Partial<CodeRound>;
      // The job's time runs out just after the writer's request is counted.
      if (!off && patch.reserved?.writerSent === 1) {
        off = true;
        await s.time.advance(MAX_JOB_MS);
      }
      return done;
    },
  );
  await s.run(id, s.jobs.start(id), 0);
  assert.equal((await s.get(id)).stopReason, "too_slow");
  assert.equal(s.writer.calls.length, 0);
  assert.equal((await s.get(id)).requestsUsed, 1);
  assert.deepEqual(await s.totals(), { ...none, codeRound: 1, code: 1 });
});

test("a deleted round gets no more requests", async (t) => {
  const s = await setup(t, {
    reader: async () => {
      await s.store.remove("code_rounds", "round-owner-1", {});
      return reading();
    },
  });
  const id = await s.add();
  await s.run(id);
  assert.equal(await s.store.get("code_rounds", id), null);
  assert.equal(s.writer.calls.length, 0);
  assert.equal(s.time.timers.size, 0);
});

test("a fault of our own stops the round and never rejects", async (t) => {
  const s = await setup(t, {
    fetch: async () => {
      throw new TypeError("SECRET fault");
    },
  });
  const id = await s.add();
  await s.run(id);
  assert.equal((await s.get(id)).stopReason, "error");
  t.mock.method(s.store, "get", async () => {
    throw new Error("store down");
  });
  s.jobs.start(id);
  await s.jobs.idle();
});

test("logs hold codes and model names only", async (t) => {
  const s = await setup(t, {
    writer: () => {
      throw Object.assign(busy(), { model: "writer-model" });
    },
  });
  const id = await s.add("SECRET-account");
  await s.run(id);
  assert.ok(s.logs.length > 0);
  assert.match(s.logs.join("\n"), /writer_busy/);
  assert.match(s.logs.join("\n"), /writer-model/);
  for (const private_ of ["SECRET", "notes.ts", "someone", "Backend", "round-"])
    assert.equal(s.logs.join("\n").includes(private_), false, private_);
});

test("a recorder that throws does not stop a round", async (t) => {
  const s = await setup(t, {
    record: () => {
      throw new Error("recorder down");
    },
  });
  const id = await s.add();
  await s.run(id);
  assert.equal((await s.get(id)).status, "ready");
});

test("settling stale rounds at startup gives back what dead ones never sent", async (t) => {
  const s = await setup(t);
  const at = (ms: number) => new Date(START + ms).toISOString();
  const later = START + STALE_MS + 1;
  const dead = await s.add("dead");
  const alive = await s.add("alive");
  await s.store.update(
    "code_rounds",
    alive,
    {},
    {
      status: "writing",
      beatAt: at(STALE_MS),
    },
  );
  const done = await s.add("done");
  await s.store.update("code_rounds", done, {}, { status: "ready" });
  const left = await s.add("left");
  await s.store.update(
    "code_rounds",
    left,
    {},
    {
      status: "stopped",
      stopReason: "ai_busy",
    },
  );

  assert.equal(await settleStale(s.store, later), 2);
  const row = await s.get(dead);
  assert.equal(row.status, "stopped");
  assert.equal(row.stopReason, "interrupted");
  assert.equal(row.reserved.amount, 0);
  assert.equal((await s.get(left)).reserved.amount, 0);
  assert.equal((await s.get(left)).stopReason, "ai_busy");
  assert.equal((await s.get(alive)).reserved.amount, 12);
  assert.equal((await s.get(done)).reserved.amount, 12);
  assert.equal((await s.totals("dead")).code, 24);
  assert.equal(await settleStale(s.store, later), 0);
});

test("one stale round that can't be settled does not keep the others", async (t) => {
  const s = await setup(t);
  const first = await s.add("a");
  const second = await s.add("b");
  const update = s.store.update.bind(s.store);
  t.mock.method(
    s.store,
    "update",
    async (...args: Parameters<typeof update>) => {
      if (args[1] === first) throw new Error("SECRET store down");
      return update(...args);
    },
  );
  await settleStale(s.store, START + STALE_MS + 1);
  assert.equal((await s.get(second)).reserved.amount, 0);
  assert.equal(s.logs.join("\n").includes("SECRET"), false);
});

test("settling in the background neither waits nor crashes", async (t) => {
  const s = await setup(t);
  t.mock.method(s.store, "find", async () => {
    throw new Error("SECRET store down");
  });
  assert.equal(settleStaleInBackground(s.store), undefined);
  await flush();
  assert.match(s.logs.join("\n"), /settle_stale_failed/);
  assert.equal(s.logs.join("\n").includes("SECRET"), false);
});

test("a request whose count fails is never sent", async () => {
  let sent = 0;
  const model = counted(
    async () => {
      sent += 1;
      return reply();
    },
    async () => {
      throw new Error("refused");
    },
  );
  await assert.rejects(
    model({
      system: "",
      messages: [],
      tools: [],
      signal: new AbortController().signal,
    }),
    /refused/,
  );
  assert.equal(sent, 0);
});

test("a retry that can't be saved says so", async (t) => {
  const s = await setup(t);
  const id = await s.add();
  await s.store.update("code_rounds", id, {}, { status: "stopped" });
  t.mock.method(s.store, "update", async () => {
    throw new Error("store down");
  });
  await assert.rejects(s.jobs.retry(id), /store down/);
  await s.jobs.idle();
  assert.equal(s.fetched.length, 0);
});

test("a round deleted after its time ran out is simply let go", async (t) => {
  const s = await setup(t, {
    writer: ({ signal }) =>
      new Promise<Reply>((_, reject) => {
        signal.addEventListener("abort", () => {
          void s.store
            .remove("code_rounds", "round-owner-1", {})
            .then(() => reject(signal.reason));
        });
      }),
  });
  const id = await s.add();
  await s.run(id, s.jobs.start(id), MAX_JOB_MS);
  assert.equal(s.logs.join("\n").includes("round_job_failed"), false);
});

for (const [when, wait] of [
  ["the same day", 0],
  ["the next day", 86_400_000],
] as const)
  test(`a round stopped while writing and retried ${when} is ready with enough for its answers`, async (t) => {
    let fail = true;
    const s = await setup(t, {
      writer: () => {
        if (fail) throw new AgentError("quota", "full");
        return writing();
      },
    });
    const id = await s.add();
    await s.run(id);
    assert.equal(left(await s.get(id)), 0);
    await s.time.advance(wait);
    fail = false;
    await s.run(id, s.jobs.retry(id));
    const row = await s.get(id);
    assert.equal(row.status, "ready");
    assert.equal(left(row), 12 - row.requestsUsed);
    assert.ok(left(row) >= row.questions.length);
  });

test("a retried round without code is ready with enough for its answers", async (t) => {
  let fail = true;
  const s = await setup(t, {
    reader: (request) => {
      if (fail) throw new AgentError("quota", "full");
      return planning(request);
    },
  });
  const id = await s.add("owner-1", false);
  await s.run(id);
  fail = false;
  await s.run(id, s.jobs.retry(id));
  const row = await s.get(id);
  assert.equal(row.status, "ready");
  assert.equal(left(row), 5 - row.requestsUsed);
  assert.ok(left(row) >= row.questions.length);
  assert.deepEqual(await s.totals(), { ...none, account: 5, practice: 5 });
});

test("a retry whose writer is backed up still has enough for its answers", async (t) => {
  let fail = true;
  const s = await setup(t, {
    writer: () => {
      if (fail) throw new AgentError("quota", "full");
      throw busy();
    },
    backup: () => writing(),
  });
  const id = await s.add();
  await s.run(id);
  fail = false;
  await s.run(id, s.jobs.retry(id));
  const row = await s.get(id);
  assert.equal(row.status, "ready");
  assert.ok(left(row) >= 12 - row.requestsUsed);
  assert.ok(left(row) >= row.questions.length);
});

test("a writer's share that is full goes to the backup", async (t) => {
  const s = await setup(t, {
    limits: { writerDailyLimit: 1 },
    writer: () => {
      throw busy();
    },
    backup: () => writing(),
  });
  const id = await s.add();
  await s.run(id);
  const row = await s.get(id);
  assert.equal(row.status, "ready");
  assert.equal(s.writer.calls.length, 1);
  assert.equal(s.backup?.calls.length, 1);
  assert.equal(row.requestsUsed, 3);
  assert.equal((await s.totals()).writer, 1);
});

test("a retried reading goes on to the backup when the writer's share is full", async (t) => {
  let down = true;
  const s = await setup(t, {
    limits: { writerDailyLimit: 1 },
    fetch: async () => {
      if (down) throw new RepoError("github_unavailable", "down");
      return structuredClone(snapshot);
    },
    backup: () => writing(),
  });
  const id = await s.add();
  await s.run(id);
  // Others fill the writer's share.
  assert.equal(await s.store.reserveMany("__writer_budget", DAY, 1, 1), true);
  down = false;
  await s.run(id, s.jobs.retry(id));
  const row = await s.get(id);
  assert.equal(row.status, "ready");
  assert.equal(s.writer.calls.length, 0);
  assert.equal(s.backup?.calls.length, 1);
  assert.ok(left(row) >= 12 - row.requestsUsed);
  assert.ok(left(row) >= row.questions.length);
});

test("a ready round is left alone by the settling of stale rounds", async (t) => {
  const s = await setup(t);
  const id = await s.add();
  await s.run(id);
  const row = await s.get(id);
  const totals = await s.totals();
  assert.ok(left(row) > 0);
  assert.equal(await settleStale(s.store, START + 86_000_000), 0);
  assert.deepEqual(await s.get(id), row);
  assert.deepEqual(await s.totals(), totals);
});

test("a job overtaken by a finished round takes nothing back from it", async (t) => {
  const s = await setup(t, {
    reader: async () => {
      const row = await s.get();
      await s.store.update(
        "code_rounds",
        row.id,
        {},
        { version: row.version + 1, status: "ready" },
      );
      return reading();
    },
  });
  const id = await s.add();
  await s.run(id);
  assert.equal(left(await s.get(id)), 11);
});

test("each quote refused in the writing is reported", async (t) => {
  const s = await setup(t, {
    writer: (_, call) => {
      if (call > 1) return writing();
      const [{ args }] = writing().calls;
      const { questions } = args as { questions: { quotes: object[] }[] };
      questions[0].quotes = [
        { path: "src/notes.ts", quote: "await notes.drop();" },
      ];
      return reply({ name: "submit_questions", args: { questions } });
    },
  });
  const id = await s.add();
  await s.run(id);
  assert.equal((await s.get(id)).status, "ready");
  assert.equal(s.events.filter((e) => e.type === "refused_quote").length, 1);
});

// Held until the test lets go, and deaf to the abort.
function held() {
  let resolve!: (value: Reply) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Reply>((ok, no) => {
    resolve = ok;
    reject = no;
  });
  return { promise, resolve, reject };
}
const quota = () => new AgentError("quota", "full");

for (const [name, open] of stores) {
  test(`${name}: two retries in two processes ask the writer once`, async (t) => {
    let fail = true;
    const s = await setup(t, {
      open,
      writer: () => {
        if (fail) throw quota();
        return writing();
      },
    });
    const id = await s.add();
    await s.run(id);
    fail = false;
    const other = fakeClock(s.time.clock.now());
    const second = s.jobsOn(other.clock);
    // Neither goes on until both have read the stopped round.
    const get = s.store.get.bind(s.store);
    let arrived = 0;
    let open_!: () => void;
    const both = new Promise<void>((resolve) => (open_ = resolve));
    t.mock.method(s.store, "get", async (...args: Parameters<typeof get>) => {
      const row = structuredClone(await get(...args));
      if (args[0] === "code_rounds" && arrived < 2) {
        if (++arrived === 2) open_();
        await both;
      }
      return row;
    });
    await Promise.all([s.jobs.retry(id), second.retry(id)]);
    await Promise.all([s.time.advance(30_000), other.advance(30_000)]);
    await s.jobs.idle();
    await second.idle();
    assert.equal(s.writer.calls.length, 2);
    assert.equal(s.reader.calls.length, 2);
    assert.equal((await s.get(id)).status, "ready");
    assert.equal((await s.totals()).writer, 2);
  });

  test(`${name}: an old job that wakes after a retry elsewhere changes and settles nothing`, async (t) => {
    const old = held();
    const next = held();
    const s = await setup(t, {
      open,
      writer: (_, call) => (call === 1 ? old.promise : next.promise),
    });
    const id = await s.add();
    s.jobs.start(id);
    await flush();
    const other = fakeClock(START + STALE_MS + 1000);
    const second = s.jobsOn(other.clock);
    await second.retry(id);
    await other.advance(1000);
    const taken = await s.get(id);
    const totals = await s.totals();
    // The old one fails, which would have it settle and save "stopped".
    old.reject(quota());
    await s.jobs.idle();
    assert.deepEqual(await s.get(id), taken);
    assert.deepEqual(await s.totals(), totals);
    assert.deepEqual(reasons(s.events), []);
    next.resolve(writing());
    await other.advance(1000);
    await second.idle();
    assert.equal((await s.get(id)).status, "ready");
  });

  test(`${name}: an old job that beats after a retry elsewhere sends nothing more`, async (t) => {
    const next = held();
    const s = await setup(t, {
      open,
      writer: ({ signal }, call) =>
        call === 1
          ? new Promise<Reply>((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason));
            })
          : next.promise,
    });
    const id = await s.add();
    s.jobs.start(id);
    await flush();
    const other = fakeClock(START + STALE_MS + 1000);
    const second = s.jobsOn(other.clock);
    await second.retry(id);
    await other.advance(1000);
    const taken = await s.get(id);
    await s.time.advance(BEAT_MS);
    await s.jobs.idle();
    assert.deepEqual(await s.get(id), taken);
    assert.equal(s.time.timers.size, 0);
    next.resolve(writing());
    await second.idle();
  });

  test(`${name}: settling stale rounds leaves one that was retried after it was read`, async (t) => {
    const next = held();
    let fail = true;
    const s = await setup(t, {
      open,
      writer: () => {
        if (fail) throw quota();
        return next.promise;
      },
    });
    const id = await s.add();
    await s.run(id);
    // As if the stop's own settling had failed.
    await s.store.update(
      "code_rounds",
      id,
      {},
      {
        reserved: { ...(await s.get(id)).reserved, amount: 5 },
      },
    );
    fail = false;
    const find = s.store.findFields.bind(s.store);
    let raced = false;
    t.mock.method(
      s.store,
      "findFields",
      async (...args: Parameters<typeof find>) => {
        const rows = await find(...args);
        if (!raced && (args[1] as Partial<CodeRound>).status === "stopped") {
          raced = true;
          await s.jobs.retry(id);
          // On until the retried job has set aside and sent its request.
          while (s.writer.calls.length < 2)
            await new Promise((resolve) => setTimeout(resolve, 2));
        }
        return rows;
      },
    );
    assert.equal(await settleStale(s.store, s.time.clock.now()), 0);
    assert.equal(raced, true);
    assert.equal((await s.get(id)).status, "writing");
    assert.ok(left(await s.get(id)) > 0);
    next.resolve(writing());
    await s.time.advance(1000);
    await s.jobs.idle();
    assert.equal((await s.get(id)).status, "ready");
  });
}

test("a start leaves a round that a job has claimed", async (t) => {
  const s = await setup(t);
  const id = await s.add();
  await s.store.update("code_rounds", id, {}, { jobId: "another" });
  await s.run(id);
  assert.equal(s.fetched.length, 0);
  assert.equal((await s.get(id)).version, 0);
});

test("a round that died just before the start is settled within 4 minutes", async (t) => {
  const s = await setup(t, { writer: hang });
  const id = await s.add();
  s.jobs.start(id);
  await flush();
  const server = fakeClock(START + 15_000);
  settleStaleInBackground(s.store, server.clock);
  await server.advance(0);
  assert.equal((await s.get(id)).status, "writing");
  await server.advance(240_000);
  assert.equal((await s.get(id)).stopReason, "interrupted");
  assert.equal(left(await s.get(id)), 0);
});

test("settling stale rounds never overlaps itself and survives an error", async (t) => {
  const s = await setup(t);
  const find = s.store.find.bind(s.store);
  let calls = 0;
  let release!: () => void;
  t.mock.method(s.store, "find", async (...args: Parameters<typeof find>) => {
    calls += 1;
    if (calls === 1) throw new Error("store down");
    if (calls === 2) await new Promise<void>((resolve) => (release = resolve));
    return find(...args);
  });
  const server = fakeClock();
  settleStaleInBackground(s.store, server.clock);
  await server.advance(120_000);
  assert.equal(calls, 2);
  await server.advance(600_000);
  assert.equal(calls, 2);
  release();
  await server.advance(0);
  const after_ = calls;
  await server.advance(120_000);
  assert.ok(calls > after_);
});

test("the timer for stale rounds does not keep the process alive", async (t) => {
  const s = await setup(t);
  let unrefs = 0;
  const waits: number[] = [];
  t.mock.method(globalThis, "setTimeout", (_: () => void, ms: number) => {
    waits.push(ms);
    return { unref: () => (unrefs += 1) };
  });
  settleStaleInBackground(s.store);
  for (let i = 0; i < 50; i++)
    await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(waits, [120_000]);
  assert.equal(unrefs, 1);
});

test("a retry without room for every answer stops with budget and sends nothing", async (t) => {
  let fail = true;
  const s = await setup(t, {
    writer: () => {
      if (fail) throw quota();
      return writing();
    },
  });
  const id = await s.add();
  await s.run(id);
  fail = false;
  // Writing and planning, and three answers, do not fit into 4.
  await s.store.update("code_rounds", id, {}, { requestsUsed: 8 });
  await s.run(id, s.jobs.retry(id));
  const row = await s.get(id);
  assert.equal(row.status, "stopped");
  assert.equal(row.stopReason, "budget");
  assert.equal(row.requestsUsed, 8);
  assert.equal(left(row), 0);
  assert.equal(s.writer.calls.length, 1);
  assert.deepEqual(await s.totals(), {
    ...none,
    codeRound: 1,
    code: 1,
    writer: 1,
  });
  await s.run(id, s.jobs.retry(id));
  assert.deepEqual(await s.get(id), row);
});

test("a round is not ready without a request for each of its answers", async (t) => {
  const s = await setup(t);
  const id = await s.add();
  await s.store.update("code_rounds", id, {}, { requestsUsed: 6 });
  await s.run(id);
  assert.equal((await s.get(id)).status, "ready");
  const other = await s.add("owner-2");
  await s.store.update("code_rounds", other, {}, { requestsUsed: 7 });
  await s.run(other);
  const row = await s.get(other);
  assert.equal(row.status, "stopped");
  assert.equal(row.stopReason, "budget");
  assert.equal(left(row), 0);
  assert.equal((await s.totals("owner-2")).codeRound, 1);
});

test("a day's round goes back to the day it was started on", async (t) => {
  let gone = false;
  const s = await setup(t, {
    fetch: async () => {
      if (gone) throw new RepoError("not_found", "gone");
      return structuredClone(snapshot);
    },
    writer: () => {
      throw quota();
    },
  });
  const id = await s.add();
  await s.run(id);
  // A retry on the next day moves what is set aside to that day.
  await s.time.advance(86_400_000);
  await s.run(id, s.jobs.retry(id));
  const next = "2026-10-05";
  assert.equal((await s.get(id)).reserved.day, next);
  assert.equal(await s.allowance.startRound("owner-1", next, true), "ok");
  // The saved text has expired, and the repo is no longer there.
  await s.time.advance(86_400_000);
  gone = true;
  await s.run(id, s.jobs.retry(id));
  assert.equal((await s.get(id)).stopReason, "not_found");
  assert.equal((await s.totals()).codeRound, 0);
  assert.equal((await s.totals("owner-1", next)).codeRound, 1);
});

test("retry says so when this process still has the round's old job", async (t) => {
  const old = held();
  const s = await setup(t, { writer: () => old.promise });
  const id = await s.add();
  s.jobs.start(id);
  await flush();
  await settleStale(s.store, START + STALE_MS + 1);
  await assert.rejects(s.jobs.retry(id), /has not ended/);
  old.resolve(writing());
  await s.jobs.idle();
});

test("a model that ignores the abort does not keep a job alive", async (t) => {
  const s = await setup(t, { writer: hang });
  const id = await s.add();
  s.jobs.start(id);
  await s.time.advance(MAX_JOB_MS);
  await s.jobs.idle();
  assert.equal((await s.get(id)).stopReason, "too_slow");
});

test("a download that ignores the abort frees the queue after 60 seconds", async (t) => {
  let downloads = 0;
  const s = await setup(t, {
    fetch: () =>
      ++downloads === 1
        ? new Promise(() => {})
        : Promise.resolve(structuredClone(snapshot)),
  });
  const first = await s.add("a");
  const second = await s.add("b");
  s.jobs.start(first);
  s.jobs.start(second);
  await s.time.advance(60_000);
  await s.jobs.idle();
  assert.equal((await s.get(first)).stopReason, "github_unavailable");
  assert.equal((await s.get(second)).status, "ready");
});

test("waiting for a download does not count towards a job's time", async (t) => {
  const late: { time?: ReturnType<typeof fakeClock> } = {};
  const s = await setup(t, {
    fetch: () =>
      new Promise((resolve) => {
        late.time!.clock.after(55_000, () =>
          resolve(structuredClone(snapshot)),
        );
      }),
  });
  late.time = s.time;
  const ids = [];
  for (const owner of ["a", "b", "c", "d", "e", "f"])
    ids.push(await s.add(owner));
  for (const id of ids) s.jobs.start(id);
  await s.time.advance(400_000);
  await s.jobs.idle();
  for (const id of ids) assert.equal((await s.get(id)).status, "ready");
});

test("a round deleted during a download leaves no repo text", async (t) => {
  const late: { time?: ReturnType<typeof fakeClock> } = {};
  const s = await setup(t, {
    fetch: () =>
      new Promise((resolve) => {
        late.time!.clock.after(5000, () => resolve(structuredClone(snapshot)));
      }),
  });
  late.time = s.time;
  const id = await s.add();
  s.jobs.start(id);
  await s.time.advance(1000);
  await s.store.remove("code_rounds", id, {});
  await s.time.advance(10_000);
  await s.jobs.idle();
  assert.equal(await s.store.get("repo_snapshots", id), null);
});

test("a round deleted while its repo text is saved leaves none of it", async (t) => {
  const s = await setup(t);
  const id = await s.add();
  const insert = s.store.insert.bind(s.store);
  t.mock.method(
    s.store,
    "insert",
    async (...args: Parameters<typeof insert>) => {
      if (args[0] === "repo_snapshots")
        await s.store.remove("code_rounds", id, {});
      return insert(...args);
    },
  );
  await s.run(id);
  assert.equal(await s.store.get("repo_snapshots", id), null);
  assert.equal(s.reader.calls.length, 0);
});

test("a job called off while requests are set aside counts none of them", async (t) => {
  let fail = true;
  const s = await setup(t, {
    writer: () => {
      if (fail) throw quota();
      return writing();
    },
  });
  const id = await s.add();
  await s.run(id);
  fail = false;
  const reserve = s.store.reserveMany.bind(s.store);
  t.mock.method(
    s.store,
    "reserveMany",
    async (...args: Parameters<typeof reserve>) => {
      const done = await reserve(...args);
      // The job's time runs out while the writer's request is set aside.
      if (args[0] === "__code_budget") await s.time.advance(MAX_JOB_MS);
      return done;
    },
  );
  const update = s.store.update.bind(s.store);
  const counted_: number[] = [];
  t.mock.method(
    s.store,
    "update",
    async (...args: Parameters<typeof update>) => {
      const sent = (args[3] as Partial<CodeRound>).reserved?.writerSent;
      if (sent !== undefined) counted_.push(sent);
      return update(...args);
    },
  );
  await s.run(id, s.jobs.retry(id), 0);
  assert.equal((await s.get(id)).stopReason, "too_slow");
  assert.equal(
    counted_.some((sent) => sent > 1),
    false,
  );
  assert.equal(s.writer.calls.length, 1);
});

test("a round stopped just as a request is counted does not send it", async (t) => {
  const s = await setup(t);
  const id = await s.add();
  const update = s.store.update.bind(s.store);
  let raced = false;
  t.mock.method(
    s.store,
    "update",
    async (...args: Parameters<typeof update>) => {
      const patch = args[3] as Partial<CodeRound>;
      if (!raced && patch.reserved?.writerSent === 1) {
        raced = true;
        const row = await s.get(id);
        await update(
          "code_rounds",
          id,
          {},
          {
            version: row.version + 1,
            status: "stopped",
          },
        );
      }
      return update(...args);
    },
  );
  await s.run(id);
  assert.equal(raced, true);
  assert.equal(s.writer.calls.length, 0);
  assert.equal((await s.get(id)).status, "stopped");
});

test("a job that is called off calls off its download", async (t) => {
  const s = await setup(t, { fetch: () => new Promise(() => {}) });
  const id = await s.add();
  s.jobs.start(id);
  await s.time.advance(1000);
  await s.store.remove("code_rounds", id, {});
  await s.time.advance(BEAT_MS);
  await s.jobs.idle();
  assert.equal(s.fetched[0].signal.aborted, true);
});

test("a job called off in the download queue leaves at once and never downloads", async (t) => {
  let release!: () => void;
  const s = await setup(t, {
    fetch: () =>
      new Promise((resolve) => {
        release = () => resolve(structuredClone(snapshot));
      }),
  });
  const first = await s.add("a");
  const second = await s.add("b");
  s.jobs.start(first);
  s.jobs.start(second);
  await s.time.advance(1000);
  await s.store.update(
    "code_rounds",
    second,
    {},
    {
      status: "stopped",
      version: 50,
    },
  );
  await s.time.advance(BEAT_MS);
  // Its job has ended, although the first download has not.
  await s.jobs.retry(second);
  await s.store.remove("code_rounds", second, {});
  await s.time.advance(BEAT_MS);
  release();
  await s.time.advance(1000);
  await s.jobs.idle();
  assert.equal(s.fetched.length, 1);
});

test("a queued job that is deleted never downloads", async (t) => {
  let release!: () => void;
  const s = await setup(t, {
    fetch: () =>
      new Promise((resolve) => {
        release = () => resolve(structuredClone(snapshot));
      }),
  });
  const first = await s.add("a");
  const second = await s.add("b");
  s.jobs.start(first);
  s.jobs.start(second);
  await s.time.advance(1000);
  await s.store.remove("code_rounds", second, {});
  await s.time.advance(BEAT_MS);
  release();
  await s.time.advance(1000);
  await s.jobs.idle();
  assert.equal(s.fetched.length, 1);
});

test("a wait for a busy writer is cut short when the job's time runs out", async (t) => {
  const late: { time?: ReturnType<typeof fakeClock> } = {};
  const s = await setup(t, {
    reader: () =>
      new Promise<Reply>((resolve) => {
        late.time!.clock.after(298_000, () => resolve(reading()));
      }),
    writer: () => {
      throw busy();
    },
  });
  late.time = s.time;
  const id = await s.add();
  s.jobs.start(id);
  await s.time.advance(MAX_JOB_MS);
  assert.equal((await s.get(id)).stopReason, "too_slow");
});

test("a save between reading and marking a stale round keeps it alive", async (t) => {
  const s = await setup(t);
  const id = await s.add();
  const find = s.store.find.bind(s.store);
  t.mock.method(s.store, "find", async (...args: Parameters<typeof find>) => {
    const rows = await find(...args);
    if (rows.length && rows[0].id === id)
      await s.store.update(
        "code_rounds",
        id,
        {},
        {
          version: 1,
          beatAt: new Date(START + STALE_MS).toISOString(),
        },
      );
    return rows;
  });
  assert.equal(await settleStale(s.store, START + STALE_MS + 1), 0);
  assert.equal((await s.get(id)).status, "reading");
  assert.equal(left(await s.get(id)), 12);
});

test("a retried round keeps its spare used up", async (t) => {
  let fail = true;
  const s = await setup(t, {
    writer: () => {
      if (fail) throw quota();
      return reply();
    },
  });
  const id = await s.add();
  await s.run(id);
  fail = false;
  await s.store.update("code_rounds", id, {}, { spareLeft: 0 });
  await s.run(id, s.jobs.retry(id));
  assert.equal((await s.get(id)).stopReason, "ai_unusable");
  assert.equal(s.writer.calls.length, 2);
});

test("nothing is set aside or given back for a round that has passed to another job", async (t) => {
  const s = await setup(t);
  const id = await s.add();
  const mine = await s.get(id);
  await s.store.update("code_rounds", id, {}, { jobId: "another" });
  const saved = await s.get(id);
  const totals = await s.totals();
  assert.equal(await s.allowance.settle(mine), false);
  await assert.rejects(
    s.allowance.reserveMore(mine, DAY, { main: 2, writer: 0 }),
    /another job/,
  );
  assert.deepEqual(await s.get(id), saved);
  assert.deepEqual(await s.totals(), totals);
});

test("settling stale rounds leaves one saved since it was read", async (t) => {
  const s = await setup(t);
  const id = await s.add();
  await s.store.update("code_rounds", id, {}, { status: "stopped" });
  const find = s.store.findFields.bind(s.store);
  t.mock.method(
    s.store,
    "findFields",
    async (...args: Parameters<typeof find>) => {
      const rows = structuredClone(await find(...args));
      if (rows.length)
        await s.store.update("code_rounds", id, {}, { version: 1 });
      return rows;
    },
  );
  assert.equal(await settleStale(s.store, START), 0);
  assert.equal(left(await s.get(id)), 12);
});

test("the download queue keeps no repo text", async (t) => {
  let held!: WeakRef<object>;
  const s = await setup(t, {
    fetch: async () => {
      const copy = structuredClone(snapshot);
      held = new WeakRef(copy);
      return copy;
    },
  });
  await s.run(await s.add());
  v8.setFlagsFromString("--expose-gc");
  const collect = vm.runInNewContext("gc") as () => void;
  await flush();
  collect();
  assert.equal(held.deref(), undefined);
});

test("a long reading stops with budget before the writer is asked", async (t) => {
  const s = await setup(t);
  const id = await s.add();
  await s.store.update("code_rounds", id, {}, { requestsUsed: 7 });
  await s.run(id);
  assert.equal((await s.get(id)).stopReason, "budget");
  assert.equal(s.writer.calls.length, 0);
});

test("a long writing stops with budget before the planner is asked", async (t) => {
  const s = await setup(t, {
    writer: (_, call) => (call === 1 ? reply() : writing()),
  });
  const id = await s.add();
  await s.store.update("code_rounds", id, {}, { requestsUsed: 6 });
  await s.run(id);
  assert.equal((await s.get(id)).stopReason, "budget");
  assert.equal(s.writer.calls.length, 2);
  assert.equal(s.reader.calls.length, 1);
});

test("settling reads only the 50 newest stopped rounds, and every one being prepared", async (t) => {
  const s = await setup(t);
  const base = await s.get(await s.add());
  await s.store.remove("code_rounds", base.id, {});
  const insert = (status: "stopped" | "reading", i: number) =>
    s.store.insert("code_rounds", {
      ...structuredClone(base),
      id: `${status}-${i}`,
      createRequestId: `${status}-${i}`,
      status,
      // Those being prepared are older, so as not to be among the newest.
      createdAt: new Date(
        START + i - (status === "reading" ? 1000 : 0),
      ).toISOString(),
    });
  for (let i = 0; i < 51; i++) {
    await insert("stopped", i);
    await insert("reading", i);
  }
  assert.equal(await settleStale(s.store, START + STALE_MS + 1000), 101);
  assert.equal(left(await s.get("stopped-0")), 12);
  assert.equal(left(await s.get("stopped-1")), 0);
  assert.equal(left(await s.get("reading-0")), 0);
});

test("a retry that loses the race for a round leaves it to the winner", async (t) => {
  let fail = true;
  const s = await setup(t, {
    writer: () => {
      if (fail) throw quota();
      return writing();
    },
  });
  const id = await s.add();
  await s.run(id);
  fail = false;
  const update = s.store.update.bind(s.store);
  let raced = false;
  t.mock.method(
    s.store,
    "update",
    async (...args: Parameters<typeof update>) => {
      if (!raced && (args[3] as Partial<CodeRound>).jobId) {
        raced = true;
        const row = await s.get(id);
        await update(
          "code_rounds",
          id,
          {},
          {
            jobId: "another",
            status: "writing",
            version: row.version + 1,
          },
        );
      }
      return update(...args);
    },
  );
  await s.run(id, s.jobs.retry(id));
  assert.equal(raced, true);
  assert.equal((await s.get(id)).jobId, "another");
  assert.equal(s.writer.calls.length, 1);
});

test("a retry whose settling fails puts the round back to stopped", async (t) => {
  const s = await setup(t, {
    writer: () => {
      throw quota();
    },
  });
  const id = await s.add();
  await s.run(id);
  t.mock.method(s.allowance, "settle", async () => {
    throw new Error("store down");
  });
  await assert.rejects(s.jobs.retry(id), /store down/);
  const row = await s.get(id);
  assert.equal(row.status, "stopped");
  assert.equal(row.stopReason, "ai_quota");
});

test("the reasons a retry can't get past are there for the routes", () => {
  assert.ok(FINAL.includes("budget"));
  assert.ok(FINAL.includes("too_big"));
  assert.ok(!FINAL.includes("ai_quota"));
});

// How often each kind of read is made.
function reads(t: TestContext, store: Store) {
  const seen: Record<string, number> = {};
  for (const method of ["find", "findFields"] as const) {
    const real = (store[method] as (...args: unknown[]) => unknown).bind(store);
    t.mock.method(store, method, (...args: unknown[]) => {
      const { status } = args[1] as { status?: string };
      const kind = status ?? (args[0] as string);
      seen[kind] = (seen[kind] ?? 0) + 1;
      return real(...args);
    });
  }
  return seen;
}

test("ended rounds and repo copies are swept at the start and then hourly", async (t) => {
  const s = await setup(t);
  const seen = reads(t, s.store);
  const server = fakeClock();
  settleStaleInBackground(s.store, server.clock);
  await server.advance(2 * 3_600_000 - 1);
  assert.deepEqual(seen, {
    reading: 60,
    writing: 60,
    planning: 60,
    stopped: 2,
    completed: 2,
    repo_snapshots: 2,
  });
});

test("repo copies that can't be read do not fail the sweep", async (t) => {
  const s = await setup(t);
  const dead = await s.add("a");
  const find = s.store.findFields.bind(s.store);
  t.mock.method(
    s.store,
    "findFields",
    async (...args: Parameters<typeof find>) => {
      if (args[0] === "repo_snapshots") throw new Error("SECRET store down");
      return find(...args);
    },
  );
  assert.equal(await settleStale(s.store, START + STALE_MS + 1), 1);
  assert.equal((await s.get(dead)).reserved.amount, 0);
  assert.match(s.logs.join("\n"), /snapshot_sweep_failed/);
  assert.doesNotMatch(s.logs.join("\n"), /SECRET/);
});

test("a first sweep that fails does not make ended rounds wait an hour", async (t) => {
  const s = await setup(t);
  const id = await s.add();
  await s.store.update("code_rounds", id, {}, { status: "stopped" });
  const findFields = s.store.findFields.bind(s.store);
  let down = true;
  t.mock.method(
    s.store,
    "findFields",
    async (...args: Parameters<typeof findFields>) => {
      if (down) throw new Error("store down");
      return findFields(...args);
    },
  );
  const server = fakeClock();
  settleStaleInBackground(s.store, server.clock);
  await server.advance(0);
  assert.equal(left(await s.get(id)), 12);
  down = false;
  await server.advance(120_000);
  assert.equal(left(await s.get(id)), 0);
});

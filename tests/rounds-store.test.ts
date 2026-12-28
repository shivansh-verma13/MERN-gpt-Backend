import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MongoMemoryServer } from "mongodb-memory-server";
import { JsonStore, MongoStore } from "../src/store.js";
import { createAllowance } from "../src/rounds/allowance.js";
import { limitsFrom } from "../src/runtime.js";
import type { CodeRound } from "../src/rounds/types.js";
import type { Store } from "../src/types.js";

const day = "2026-10-04";
const limits = {
  dailyLimit: 10,
  globalDailyLimit: 18,
  codeDailyLimit: 12,
  writerDailyLimit: 16,
};

const server = await MongoMemoryServer.create({
  binary: { version: "7.0.14" },
});
const opened: Store[] = [];
let databases = 0;
after(async () => {
  for (const store of opened) await store.close();
  await server.stop();
});
const stores: [string, () => Promise<Store>][] = [
  ["JsonStore", async () => new JsonStore().init()],
  [
    "MongoStore",
    async () => {
      const store = await new MongoStore(
        server.getUri(),
        `rounds_${++databases}`,
      ).init();
      await store.migrate();
      opened.push(store);
      return store;
    },
  ],
];

const used = async (store: Store, key: string, period = day) =>
  (await store.get("usage", `${key}:${period}`))?.count ?? 0;
const totals = async (store: Store, ownerId: string, period = day) => ({
  account: await used(store, ownerId, period),
  codeRound: await used(store, `__code_round:${ownerId}`, period),
  practice: await used(store, "__provider_budget", period),
  code: await used(store, "__code_budget", period),
  writer: await used(store, "__writer_budget", period),
});
const none = { account: 0, codeRound: 0, practice: 0, code: 0, writer: 0 };

function round(
  ownerId: string,
  hasCode: boolean,
  changes: Partial<CodeRound> = {},
): CodeRound {
  return {
    id: `round-${ownerId}`,
    ownerId,
    createRequestId: `create-${ownerId}`,
    mode: "live",
    format: "text",
    input: { role: "Backend Engineer", job: "", resume: "", repo: "" },
    repo: hasCode
      ? { owner: "someone", name: "thing", sha: "abc", folder: "" }
      : null,
    status: "reading",
    stopReason: null,
    beatAt: `${day}T00:00:00.000Z`,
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
    reserved: { day, amount: hasCode ? 12 : 5, sent: 0 },
    integrity: [],
    version: 0,
    createdAt: `${day}T00:00:00.000Z`,
    updatedAt: `${day}T00:00:00.000Z`,
    ...changes,
  };
}

for (const [name, open] of stores) {
  test(`${name}: twenty reservations of 5 at once against a limit of 12 let exactly two through`, async () => {
    const store = await open();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => store.reserveMany("k", day, 5, 12)),
    );
    assert.equal(results.filter(Boolean).length, 2);
    assert.equal(await used(store, "k"), 10);
    // One too big for the whole limit never gets in, even with nothing used.
    assert.equal(await store.reserveMany("fresh", day, 13, 12), false);
    assert.equal(await used(store, "fresh"), 0);
  });

  test(`${name}: reserveMany counts in the same row as reserve`, async () => {
    const store = await open();
    assert.equal(await store.reserve("a", day, 10), 1);
    assert.equal(await store.reserveMany("a", day, 5, 10), true);
    assert.equal(await store.reserve("a", day, 10), 7);
  });

  test(`${name}: giving back never takes a total below zero`, async () => {
    const store = await open();
    await store.reserveMany("k", day, 3, 12);
    await store.giveBack("k", day, 10);
    assert.equal(await used(store, "k"), 0);
    await store.giveBack("never-used", day, 5);
    assert.equal(await used(store, "never-used"), 0);
  });

  test(`${name}: one code round a day per account, and a second is allowed after giveRoundBack`, async () => {
    const store = await open();
    const allowance = createAllowance(store, {
      ...limits,
      codeDailyLimit: 100,
    });
    assert.equal(await allowance.startRound("a", day, true), "ok");
    assert.equal(await allowance.startRound("a", day, true), "account");
    assert.equal(await allowance.startRound("b", day, true), "ok");
    assert.equal(await allowance.startRound("a", "2026-10-05", true), "ok");
    await allowance.giveRoundBack("a", day);
    assert.equal(await allowance.startRound("a", day, true), "ok");
    assert.equal(await allowance.startRound("a", day, true), "account");
  });

  test(`${name}: practice and code have separate shares`, async () => {
    const codeFirst = createAllowance(await open(), limits);
    assert.equal(await codeFirst.startRound("a", day, true), "ok");
    assert.equal(await codeFirst.startRound("b", day, true), "site");
    for (const owner of ["b", "c", "d"])
      assert.equal(await codeFirst.startRound(owner, day, false), "ok");
    assert.equal(await codeFirst.startRound("e", day, false), "site");

    const practiceFirst = createAllowance(await open(), limits);
    for (const owner of ["a", "b", "c"])
      assert.equal(await practiceFirst.startRound(owner, day, false), "ok");
    assert.equal(await practiceFirst.startRound("d", day, false), "site");
    assert.equal(await practiceFirst.startRound("d", day, true), "ok");
  });

  test(`${name}: a start reserves the right amounts`, async () => {
    const store = await open();
    const allowance = createAllowance(store, limits);
    await allowance.startRound("a", day, true);
    assert.deepEqual(await totals(store, "a"), {
      ...none,
      codeRound: 1,
      code: 12,
      writer: 1,
    });
    await allowance.startRound("b", day, false);
    assert.deepEqual(await totals(store, "b"), {
      account: 5,
      codeRound: 0,
      practice: 5,
      code: 12,
      writer: 1,
    });
  });

  test(`${name}: a refused start leaves every total unchanged`, async () => {
    const cases = [
      { hasCode: true, over: { codeDailyLimit: 11 }, refused: "site" },
      { hasCode: true, over: { writerDailyLimit: 0 }, refused: "writer" },
      { hasCode: false, over: { globalDailyLimit: 4 }, refused: "site" },
      { hasCode: false, over: { dailyLimit: 4 }, refused: "account" },
    ] as const;
    for (const { hasCode, over, refused } of cases) {
      const store = await open();
      const allowance = createAllowance(store, { ...limits, ...over });
      assert.equal(await allowance.startRound("a", day, hasCode), refused);
      assert.deepEqual(await totals(store, "a"), none);
    }
  });

  test(`${name}: a start that fails part way gives back what it took`, async (t) => {
    const store = await open();
    const reserve = store.reserveMany.bind(store);
    t.mock.method(
      store,
      "reserveMany",
      async (key: string, period: string, amount: number, limit: number) => {
        if (key === "__writer_budget") throw new Error("store down");
        return reserve(key, period, amount, limit);
      },
    );
    await assert.rejects(
      createAllowance(store, limits).startRound("a", day, true),
      /store down/,
    );
    assert.deepEqual(await totals(store, "a"), none);
  });

  test(`${name}: settle gives back what was never sent, on its own day, only once`, async () => {
    const store = await open();
    const allowance = createAllowance(store, limits);
    await allowance.startRound("a", day, true);
    await allowance.startRound("b", "2026-10-05", true);
    const mine = round("a", true, {
      leads: [],
      reserved: { day, amount: 12, sent: 7 },
    });
    await store.insert("code_rounds", mine);
    const stale = structuredClone(mine);
    await Promise.all([allowance.settle(mine), allowance.settle(stale)]);
    await allowance.settle(stale);
    // Reading finished, so the writer may have been asked: its request stays.
    assert.deepEqual(await totals(store, "a"), {
      ...none,
      codeRound: 1,
      code: 7,
      writer: 1,
    });
    assert.equal(await used(store, "__code_budget", "2026-10-05"), 12);
    const saved = await store.get("code_rounds", mine.id);
    assert.deepEqual(saved?.reserved, { day, amount: 7, sent: 7 });
    assert.equal(saved?.version, 1);
  });

  test(`${name}: settle gives the writer's request back when reading never finished`, async () => {
    const store = await open();
    const allowance = createAllowance(store, limits);
    await allowance.startRound("a", day, true);
    const mine = round("a", true);
    await store.insert("code_rounds", mine);
    await allowance.settle(mine);
    await allowance.settle(mine);
    assert.deepEqual(await totals(store, "a"), { ...none, codeRound: 1 });
    // The caller's copy moves on with the saved one, so it can still save.
    assert.equal(mine.version, 1);
    assert.equal(mine.reserved.amount, 0);
  });

  test(`${name}: settle of a round without code gives back to the account and practice`, async () => {
    const store = await open();
    const allowance = createAllowance(store, limits);
    await allowance.startRound("a", day, false);
    // The saved count is what is trusted, not the caller's copy.
    await store.insert(
      "code_rounds",
      round("a", false, { reserved: { day, amount: 5, sent: 2 } }),
    );
    await allowance.settle(round("a", false));
    assert.deepEqual(await totals(store, "a"), {
      ...none,
      account: 2,
      practice: 2,
    });
  });

  test(`${name}: settle still counts once when the round is saved in between`, async (t) => {
    const store = await open();
    const allowance = createAllowance(store, limits);
    await allowance.startRound("a", day, false);
    const mine = round("a", false);
    await store.insert("code_rounds", mine);
    const update = store.update.bind(store);
    let raced = false;
    t.mock.method(
      store,
      "update",
      async (...args: Parameters<Store["update"]>) => {
        if (!raced) {
          raced = true;
          await update("code_rounds", mine.id, {}, {
            version: 1,
            reserved: { day, amount: 5, sent: 1 },
          } as Partial<CodeRound>);
        }
        return update(...args);
      },
    );
    await allowance.settle(mine);
    assert.deepEqual(await totals(store, "a"), {
      ...none,
      account: 1,
      practice: 1,
    });
  });

  test(`${name}: daily counts add up and come back by day`, async () => {
    const store = await open();
    await Promise.all(
      Array.from({ length: 10 }, () =>
        store.addCounts("2026-10-04", { started: 1, "ms.gemini-3.5$": 3 }),
      ),
    );
    await store.addCounts("2026-10-06", { started: 2 });
    await store.addCounts("2026-10-03", { started: 9 });
    await store.addCounts("2026-10-07", { started: 9 });
    await store.addCounts("2026-10-05", {});
    assert.deepEqual(await store.countsBetween("2026-10-04", "2026-10-06"), [
      { day: "2026-10-04", counts: { started: 10, "ms.gemini-3.5$": 30 } },
      { day: "2026-10-06", counts: { started: 2 } },
    ]);
  });

  test(`${name}: rounds and repo snapshots are saved`, async () => {
    const store = await open();
    const mine = round("a", true);
    await store.insert("code_rounds", mine);
    assert.deepEqual(await store.get("code_rounds", mine.id), mine);
    const expiresAt = new Date(Date.now() + 86400000);
    await store.insert("repo_snapshots", {
      id: mine.id,
      ownerId: "a",
      data: "H4sIAAAA",
      expiresAt,
    });
    const saved = await store.get("repo_snapshots", mine.id);
    assert.equal(new Date(saved!.expiresAt).getTime(), expiresAt.getTime());
    assert.equal(
      await store.remove("repo_snapshots", mine.id, { ownerId: "a" }),
      true,
    );
  });
}

test("a file saved by the old version still loads", async () => {
  const folder = await mkdtemp(join(tmpdir(), "rounds-store-"));
  try {
    const file = join(folder, "data.json");
    await writeFile(
      file,
      JSON.stringify({
        interviews: {},
        users: {},
        sources: {},
        threads: {},
        sessions: {},
        usage: { "a:x": { id: "a:x", ownerId: "a", day: "x", count: 3 } },
      }),
    );
    const store = await new JsonStore(file).init();
    assert.deepEqual(await store.find("code_rounds", {}, 10), []);
    assert.equal(await store.get("repo_snapshots", "none"), null);
    assert.deepEqual(await store.countsBetween("0000", "9999"), []);
    await store.addCounts(day, { started: 1 });
    await store.insert("code_rounds", round("a", false));
    const reopened = await new JsonStore(file).init();
    assert.equal(await used(reopened, "a", "x"), 3);
    assert.equal((await reopened.find("code_rounds", {}, 10)).length, 1);
    assert.deepEqual(await reopened.countsBetween(day, day), [
      { day, counts: { started: 1 } },
    ]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("daily limits default to 18, 12 and 16, and are read from the settings", () => {
  assert.deepEqual(limitsFrom({}), {
    globalDailyLimit: 18,
    codeDailyLimit: 12,
    writerDailyLimit: 16,
    writerBackup: false,
    githubToken: undefined,
  });
  // The live server has only the old name set.
  assert.equal(
    limitsFrom({ AI_GLOBAL_DAILY_LIMIT: "30" }).globalDailyLimit,
    30,
  );
  assert.deepEqual(
    limitsFrom({
      AI_PRACTICE_DAILY_LIMIT: "20",
      AI_GLOBAL_DAILY_LIMIT: "30",
      AI_CODE_DAILY_LIMIT: "24",
      AI_WRITER_DAILY_LIMIT: "9999",
      WRITER_BACKUP: "true",
      GITHUB_TOKEN: " test-token \n",
    }),
    {
      globalDailyLimit: 20,
      codeDailyLimit: 24,
      writerDailyLimit: 500,
      writerBackup: true,
      githubToken: "test-token",
    },
  );
  assert.equal(limitsFrom({ AI_CODE_DAILY_LIMIT: "-4" }).codeDailyLimit, 1);
});

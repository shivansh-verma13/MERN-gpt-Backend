import { test, after, type TestContext } from "node:test";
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
  codeQuestions: true,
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

const reserved = (
  hasCode: boolean,
  changes: Partial<CodeRound["reserved"]> = {},
): CodeRound["reserved"] => ({
  day,
  amount: hasCode ? 12 : 5,
  sent: 0,
  writerAmount: hasCode ? 1 : 0,
  writerSent: 0,
  ...changes,
});

// Makes giving back to these keys fail, and records every try.
function failing(t: TestContext, store: Store, keys: string[]) {
  const giveBack = store.giveBack.bind(store);
  const tried: string[] = [];
  t.mock.method(
    store,
    "giveBack",
    async (key: string, period: string, amount: number) => {
      tried.push(key);
      if (keys.includes(key)) throw new Error(`cannot give back ${key}`);
      return giveBack(key, period, amount);
    },
  );
  return tried;
}

// A round that was started and saved.
async function started(store: Store, ownerId: string, hasCode: boolean) {
  const allowance = createAllowance(store, limits);
  assert.equal(await allowance.startRound(ownerId, day, hasCode), "ok");
  const mine = round(ownerId, hasCode);
  await store.insert("code_rounds", mine);
  return { allowance, mine };
}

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
    reserved: reserved(hasCode),
    integrity: [],
    jobId: null,
    startDay: day,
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
      reserved: reserved(true, { sent: 7, writerSent: 1 }),
    });
    await store.insert("code_rounds", mine);
    const stale = structuredClone(mine);
    await Promise.all([allowance.settle(mine), allowance.settle(stale)]);
    await allowance.settle(stale);
    assert.deepEqual(await totals(store, "a"), {
      ...none,
      codeRound: 1,
      code: 7,
      writer: 1,
    });
    assert.equal(await used(store, "__code_budget", "2026-10-05"), 12);
    const saved = await store.get("code_rounds", mine.id);
    assert.deepEqual(
      saved?.reserved,
      reserved(true, { amount: 7, sent: 7, writerSent: 1 }),
    );
    assert.equal(saved?.version, 1);
  });

  test(`${name}: settle gives back an unsent writer request, even after reading`, async () => {
    const store = await open();
    const allowance = createAllowance(store, limits);
    await allowance.startRound("a", day, true);
    const mine = round("a", true, {
      leads: [],
      reserved: reserved(true, { sent: 12 }),
    });
    await store.insert("code_rounds", mine);
    await allowance.settle(mine);
    await allowance.settle(mine);
    assert.deepEqual(await totals(store, "a"), {
      ...none,
      codeRound: 1,
      code: 12,
    });
    // The caller's copy moves on with the saved one, so it can still save.
    assert.equal(mine.version, 1);
    assert.equal(mine.reserved.writerAmount, 0);
  });

  test(`${name}: settle of a round without code gives back to the account and practice`, async () => {
    const store = await open();
    const allowance = createAllowance(store, limits);
    await allowance.startRound("a", day, false);
    // The saved count is what is trusted, not the caller's copy.
    await store.insert(
      "code_rounds",
      round("a", false, { reserved: reserved(false, { sent: 2 }) }),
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
            reserved: reserved(false, { sent: 1 }),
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

  test(`${name}: cancelStart gives back exactly what startRound took`, async () => {
    const store = await open();
    const allowance = createAllowance(store, {
      ...limits,
      codeDailyLimit: 24,
    });
    for (const hasCode of [true, false]) {
      await allowance.startRound("other", day, hasCode);
      const before = await totals(store, "a");
      assert.equal(await allowance.startRound("a", day, hasCode), "ok");
      await allowance.cancelStart("a", day, hasCode);
      assert.deepEqual(await totals(store, "a"), before);
    }
  });

  test(`${name}: a failed give-back does not lose the rest of a start`, async (t) => {
    const store = await open();
    const allowance = createAllowance(store, {
      ...limits,
      codeDailyLimit: 11,
    });
    const tried = failing(t, store, ["__code_round:a"]);
    assert.equal(await allowance.startRound("a", day, true), "site");
    assert.deepEqual(tried, ["__code_round:a", "__writer_budget"]);
    assert.deepEqual(await totals(store, "a"), { ...none, codeRound: 1 });
  });

  test(`${name}: the first error is kept when a give-back fails too`, async (t) => {
    const store = await open();
    const reserve = store.reserveMany.bind(store);
    t.mock.method(
      store,
      "reserveMany",
      async (key: string, period: string, amount: number, limit: number) => {
        if (key === "__code_budget") throw new Error("store down");
        return reserve(key, period, amount, limit);
      },
    );
    const tried = failing(t, store, ["__code_round:a"]);
    await assert.rejects(
      createAllowance(store, limits).startRound("a", day, true),
      /store down/,
    );
    assert.deepEqual(tried, ["__code_round:a", "__writer_budget"]);
    assert.equal(await used(store, "__writer_budget"), 0);
  });

  test(`${name}: cancelStart and settle try every give-back, then throw`, async (t) => {
    const store = await open();
    const { allowance, mine } = await started(store, "a", false);
    await allowance.startRound("b", day, true);
    const tried = failing(t, store, ["a", "__code_round:b"]);
    await assert.rejects(allowance.cancelStart("b", day, true), /cannot give/);
    assert.equal(await used(store, "__writer_budget"), 0);
    assert.equal(await used(store, "__code_budget"), 0);
    await assert.rejects(allowance.settle(mine), /cannot give back a/);
    assert.equal(await used(store, "__provider_budget"), 0);
    assert.equal(tried.length, 5);
    // Already claimed, so nothing is given back a second time.
    await allowance.settle(mine);
    assert.equal(tried.length, 5);
  });

  test(`${name}: the shared code requests are reserved last`, async (t) => {
    const store = await open();
    const keys: string[] = [];
    const reserve = store.reserveMany.bind(store);
    t.mock.method(
      store,
      "reserveMany",
      async (key: string, period: string, amount: number, limit: number) => {
        keys.push(key);
        return reserve(key, period, amount, limit);
      },
    );
    const { allowance, mine } = await started(store, "a", true);
    assert.equal(keys.at(-1), "__code_budget");
    keys.length = 0;
    await allowance.reserveMore(mine, "2026-10-05", { main: 2, writer: 1 });
    assert.deepEqual(keys, ["__writer_budget", "__code_budget"]);
  });

  test(`${name}: settle throws when the round keeps changing`, async (t) => {
    const store = await open();
    const { allowance, mine } = await started(store, "a", false);
    t.mock.method(store, "update", async () => false);
    await assert.rejects(allowance.settle(mine), /kept changing/);
    assert.equal(await used(store, "a"), 5);
  });

  test(`${name}: a saved code round reserves more without taking the day's round again`, async () => {
    const store = await open();
    const { allowance, mine } = await started(store, "a", true);
    mine.status = "writing";
    const more = () => allowance.reserveMore(mine, day, { main: 0, writer: 2 });
    assert.equal(await more(), "ok");
    assert.deepEqual(await totals(store, "a"), {
      ...none,
      codeRound: 1,
      code: 12,
      writer: 3,
    });
    const saved = await store.get("code_rounds", mine.id);
    assert.deepEqual(saved?.reserved, reserved(true, { writerAmount: 3 }));
    assert.deepEqual(mine.reserved, saved?.reserved);
    assert.equal(mine.version, saved?.version);
    // What the caller had not saved yet is left alone.
    assert.equal(mine.status, "writing");
    await allowance.settle(mine);
    assert.deepEqual(await totals(store, "a"), { ...none, codeRound: 1 });
  });

  test(`${name}: reserving more for a round without code uses the account and practice`, async () => {
    const store = await open();
    const { allowance, mine } = await started(store, "a", false);
    const add = (main: number) =>
      allowance.reserveMore(mine, day, { main, writer: 0 });
    assert.equal(await add(5), "ok");
    assert.equal(await add(1), "account");
    assert.deepEqual(await totals(store, "a"), {
      ...none,
      account: 10,
      practice: 10,
    });
    assert.equal(mine.reserved.amount, 10);
  });

  test(`${name}: a refused reserveMore takes nothing`, async () => {
    const store = await open();
    const { mine } = await started(store, "a", true);
    for (const [over, refused] of [
      [{ codeDailyLimit: 12 }, "site"],
      [{ writerDailyLimit: 1 }, "writer"],
    ] as const) {
      const allowance = createAllowance(store, { ...limits, ...over });
      assert.equal(
        await allowance.reserveMore(mine, day, { main: 1, writer: 1 }),
        refused,
      );
    }
    assert.deepEqual(await totals(store, "a"), {
      ...none,
      codeRound: 1,
      code: 12,
      writer: 1,
    });
    assert.equal((await store.get("code_rounds", mine.id))?.version, 0);
  });

  test(`${name}: reserving on a new day settles the old one first`, async () => {
    const store = await open();
    const { allowance, mine } = await started(store, "a", true);
    await store.update("code_rounds", mine.id, {}, {
      reserved: reserved(true, { sent: 4 }),
    } as Partial<CodeRound>);
    const next = "2026-10-05";
    assert.equal(
      await allowance.reserveMore(mine, next, { main: 3, writer: 1 }),
      "ok",
    );
    assert.deepEqual(await totals(store, "a"), {
      ...none,
      codeRound: 1,
      code: 4,
    });
    assert.deepEqual(await totals(store, "a", next), {
      ...none,
      code: 3,
      writer: 1,
    });
    assert.deepEqual(mine.reserved, reserved(true, { day: next, amount: 3 }));
    assert.deepEqual(
      (await store.get("code_rounds", mine.id))?.reserved,
      mine.reserved,
    );
  });

  test(`${name}: two reserveMore calls at once are both saved`, async () => {
    const store = await open();
    const { allowance, mine } = await started(store, "a", true);
    const stale = structuredClone(mine);
    const add = (copy: CodeRound) =>
      allowance.reserveMore(copy, day, { main: 0, writer: 1 });
    assert.deepEqual(await Promise.all([add(mine), add(stale)]), ["ok", "ok"]);
    const saved = await store.get("code_rounds", mine.id);
    assert.equal(saved?.reserved.writerAmount, 3);
    assert.equal(saved?.version, 2);
    assert.equal(await used(store, "__writer_budget"), 3);
    // The copy that saved second has everything, the other can't overwrite it.
    const versions = [mine.version, stale.version].sort();
    assert.deepEqual(versions, [1, 2]);
  });

  test(`${name}: reserveMore gives back what it took when the round cannot be saved`, async (t) => {
    for (const update of [
      async () => false,
      async () => {
        throw new Error("store down");
      },
    ]) {
      const store = await open();
      const { mine } = await started(store, "a", true);
      const allowance = createAllowance(store, {
        ...limits,
        codeDailyLimit: 24,
      });
      const before = await totals(store, "a");
      t.mock.method(store, "update", update);
      await assert.rejects(
        allowance.reserveMore(mine, day, { main: 2, writer: 1 }),
        /kept changing|store down/,
      );
      assert.deepEqual(await totals(store, "a"), before);
      assert.deepEqual(mine.reserved, reserved(true));
    }
  });

  test(`${name}: reserveMore keeps what a save that did happen has recorded`, async (t) => {
    const store = await open();
    const { allowance, mine } = await started(store, "a", true);
    const update = store.update.bind(store);
    t.mock.method(
      store,
      "update",
      async (...args: Parameters<Store["update"]>) => {
        await update(...args);
        throw new Error("reply lost");
      },
    );
    await assert.rejects(
      allowance.reserveMore(mine, day, { main: 0, writer: 1 }),
      /reply lost/,
    );
    assert.equal(await used(store, "__writer_budget"), 2);
  });

  test(`${name}: a failed give-back in a refusal or undo is logged by share name only`, async (t) => {
    const logs: string[] = [];
    t.mock.method(console, "log", (line: string) => void logs.push(line));
    const store = await open();
    const { mine } = await started(store, "secret-account", true);
    const allowance = createAllowance(store, {
      ...limits,
      codeDailyLimit: 24,
    });
    failing(t, store, ["__code_round:other-secret", "__writer_budget"]);
    // A refused start, then a reserveMore that can't be saved.
    assert.equal(
      await createAllowance(store, {
        ...limits,
        codeDailyLimit: 11,
      }).startRound("other-secret", day, true),
      "site",
    );
    t.mock.method(store, "update", async () => false);
    await assert.rejects(
      allowance.reserveMore(mine, day, { main: 1, writer: 1 }),
      /kept changing/,
    );
    assert.deepEqual(
      logs.map((line) => JSON.parse(line)),
      ["account", "writer", "writer"].map((share) => ({
        event: "give_back_failed",
        share,
      })),
    );
  });

  test(`${name}: reserveMore brings an old copy up to date in every field`, async () => {
    const store = await open();
    const { allowance, mine } = await started(store, "a", true);
    const stale = structuredClone(mine);
    await store.update("code_rounds", mine.id, {}, {
      status: "stopped",
      stopReason: "ai_busy",
      requestsUsed: 3,
      steps: [{ text: "Opened a file", at: day }],
      version: 1,
    } as Partial<CodeRound>);
    assert.equal(
      await allowance.reserveMore(stale, day, { main: 0, writer: 1 }),
      "ok",
    );
    assert.deepEqual(stale, await store.get("code_rounds", mine.id));
  });

  test(`${name}: reserveMore settles the old day before taking from the new one`, async (t) => {
    const store = await open();
    const { allowance, mine } = await started(store, "a", true);
    const calls: string[] = [];
    const reserve = store.reserveMany.bind(store);
    const giveBack = store.giveBack.bind(store);
    t.mock.method(
      store,
      "reserveMany",
      async (...args: Parameters<Store["reserveMany"]>) => {
        calls.push(`take ${args[1]}`);
        return reserve(...args);
      },
    );
    t.mock.method(
      store,
      "giveBack",
      async (...args: Parameters<Store["giveBack"]>) => {
        calls.push(`give ${args[1]}`);
        return giveBack(...args);
      },
    );
    await allowance.reserveMore(mine, "2026-10-05", { main: 2, writer: 1 });
    assert.deepEqual(calls, [
      `give ${day}`,
      `give ${day}`,
      "take 2026-10-05",
      "take 2026-10-05",
    ]);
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

  test(`${name}: a second round for the same request is refused`, async () => {
    const store = await open();
    const mine = round("a", true);
    await store.insert("code_rounds", mine);
    await assert.rejects(store.insert("code_rounds", mine), { code: 11000 });
    await assert.rejects(
      store.insert("code_rounds", { ...mine, id: "another" }),
      { code: 11000 },
    );
    await store.insert("code_rounds", {
      ...mine,
      id: "theirs",
      ownerId: "b",
    });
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
    // Stored as a date, or MongoDB would never expire it.
    assert.ok(saved!.expiresAt instanceof Date);
    assert.equal(saved!.expiresAt.getTime(), expiresAt.getTime());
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

test("a repo snapshot's expiry is still a date after a reload", async () => {
  const folder = await mkdtemp(join(tmpdir(), "rounds-store-"));
  try {
    const file = join(folder, "data.json");
    const expiresAt = new Date(Date.now() + 86400000);
    await (
      await new JsonStore(file).init()
    ).insert("repo_snapshots", {
      id: "round-a",
      ownerId: "a",
      data: "H4sIAAAA",
      expiresAt,
    });
    const saved = await (
      await new JsonStore(file).init()
    ).get("repo_snapshots", "round-a");
    assert.deepEqual(saved?.expiresAt, expiresAt);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("a new limit of 0 turns that share off", async () => {
  const off = limitsFrom({
    AI_PRACTICE_DAILY_LIMIT: "0",
    AI_CODE_DAILY_LIMIT: "0",
    AI_WRITER_DAILY_LIMIT: "0",
  });
  assert.equal(off.globalDailyLimit, 0);
  assert.equal(off.codeDailyLimit, 0);
  assert.equal(off.writerDailyLimit, 0);
  for (const value of ["", "  ", "abc", "-4", "2.5"])
    assert.equal(limitsFrom({ AI_CODE_DAILY_LIMIT: value }).codeDailyLimit, 18);
  assert.equal(
    limitsFrom({
      AI_PRACTICE_DAILY_LIMIT: "abc",
      AI_GLOBAL_DAILY_LIMIT: "30",
    }).globalDailyLimit,
    30,
  );
  // The old name never turned anything off.
  assert.equal(limitsFrom({ AI_GLOBAL_DAILY_LIMIT: "0" }).globalDailyLimit, 18);
  const allowance = createAllowance(await new JsonStore().init(), {
    ...limits,
    ...off,
    codeQuestions: true,
  });
  assert.equal(await allowance.startRound("a", day, true), "writer");
  assert.equal(await allowance.startRound("a", day, false), "site");
});

test("daily limits default to 18, 18 and 16, and are read from the settings", () => {
  assert.deepEqual(limitsFrom({}), {
    globalDailyLimit: 18,
    codeDailyLimit: 18,
    writerDailyLimit: 16,
    writerBackup: false,
    codeQuestions: false,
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
      codeQuestions: false,
      githubToken: "test-token",
    },
  );
});

for (const [name, open] of stores)
  test(`${name}: only the named fields of the newest rows are read`, async () => {
    const store = await open();
    for (const [id, createdAt] of [
      ["old", "2026-10-03T00:00:00.000Z"],
      ["new", "2026-10-04T00:00:00.000Z"],
    ])
      await store.insert("repo_snapshots", {
        id,
        ownerId: "a",
        data: "text",
        expiresAt: new Date(Date.now() + 60_000),
        createdAt,
      } as never);
    assert.deepEqual(
      await store.findFields("repo_snapshots", { ownerId: "a" }, ["id"], 10),
      [{ id: "new" }, { id: "old" }],
    );
    assert.deepEqual(
      await store.findFields("repo_snapshots", {}, ["id", "ownerId"], 1),
      [{ id: "new", ownerId: "a" }],
    );
  });

test("code questions are off unless the setting is exactly true", () => {
  assert.equal(limitsFrom({ CODE_QUESTIONS: "true" }).codeQuestions, true);
  for (const value of ["", "TRUE", " true", "1", "yes", "false"])
    assert.equal(limitsFrom({ CODE_QUESTIONS: value }).codeQuestions, false);
});

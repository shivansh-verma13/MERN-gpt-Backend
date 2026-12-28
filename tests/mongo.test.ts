import { test } from "node:test";
import assert from "node:assert/strict";
import { MongoMemoryServer } from "mongodb-memory-server";
import { MongoClient } from "mongodb";
import { demoPlan } from "../src/interview.js";
import type { Interview, Profile } from "../src/interview.js";
import { MongoStore } from "../src/store.js";
test("MongoDB indexes, isolation, atomic quotas and restart persistence", async () => {
  const server = await MongoMemoryServer.create({
    binary: { version: "7.0.14" },
  });
  const url = server.getUri();
  let store = await new MongoStore(url, "interview_lab_test").init();
  try {
    await store.migrate();
    await store.migrate();
    await store.insert("sources", {
      id: "source-a",
      ownerId: "a",
      title: "Private plan",
      content: "Synthetic test source only.",
      createdAt: "2026-10-04",
    });
    assert.equal((await store.find("sources", { ownerId: "b" }, 50)).length, 0);
    assert.equal(
      await store.update(
        "sources",
        "source-a",
        { ownerId: "b" },
        { title: "wrong" },
      ),
      false,
    );
    assert.equal(
      await store.remove("sources", "source-a", { ownerId: "b" }),
      false,
    );
    assert.equal(
      await store.update(
        "sources",
        "source-a",
        { ownerId: "a" },
        { title: "Updated plan" },
      ),
      true,
    );
    const results = await Promise.all(
      Array.from({ length: 20 }, () => store.reserve("a", "2026-10-04", 5)),
    );
    assert.equal(results.filter((r) => r > 0).length, 5);
    await store.close();
    store = await new MongoStore(url, "interview_lab_test").init();
    assert.equal(
      (await store.get("sources", "source-a"))?.title,
      "Updated plan",
    );
    assert.equal(await store.reserve("a", "2026-10-04", 5), -1);
    const profile: Profile = {
      role: "Backend Engineer",
      level: "early-career",
      focus: "backend",
      resume: "Synthetic engineer built a MongoDB-backed API with tests.",
      job: "Build reliable backend APIs with authentication and database query optimization.",
    };
    const practice: Interview = {
      id: "interview-a",
      ownerId: "a",
      profile,
      questions: demoPlan(profile).questions,
      cursor: 0,
      pendingFollowUp: null,
      followUpUsed: false,
      turns: [],
      status: "active",
      version: 0,
      createRequestId: "create-a",
      mode: "demo",
      createdAt: "2026-10-04",
      updatedAt: "2026-10-04",
    };
    await store.insert("interviews", practice);
    assert.equal(
      (await store.find("interviews", { ownerId: "b" }, 20)).length,
      0,
    );
    assert.equal(
      await store.update(
        "interviews",
        practice.id,
        { ownerId: "b", version: 0 },
        { cursor: 1 },
      ),
      false,
    );
    const writes = await Promise.all(
      [1, 2].map((cursor) =>
        store.update(
          "interviews",
          practice.id,
          { ownerId: "a", version: 0 },
          { cursor, version: 1 },
        ),
      ),
    );
    assert.equal(writes.filter(Boolean).length, 1);
    await assert.rejects(
      store.insert("interviews", { ...practice, id: "duplicate-create" }),
    );
    await store.close();
    store = await new MongoStore(url, "interview_lab_test").init();
    assert.equal((await store.get("interviews", practice.id))?.version, 1);
    await store.insert("sessions", {
      id: "hash",
      ownerId: "a",
      csrf: "token",
      expiresAt: new Date(),
    });
    assert.ok((await store.get("sessions", "hash"))?.expiresAt instanceof Date);
  } finally {
    await store.close();
    await server.stop();
  }
});

test("production with live AI and no proxy secret says so once at start", async (t) => {
  const server = await MongoMemoryServer.create({
    binary: { version: "7.0.14" },
  });
  // Every value is set, so a local .env file cannot change the result.
  const env = {
    NODE_ENV: "production",
    STORE: "mongo",
    MONGODB_URL: server.getUri(),
    MONGODB_DB: "interview_lab_start",
    DEMO_MODE: "false",
    AI_PROVIDER: "gemini",
    GEMINI_API_KEY: "test-only-not-a-real-key",
    PROXY_SECRET: "",
  };
  const previous = Object.keys(env).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, env);
  const log = t.mock.method(console, "log", () => {});
  const blocked = () =>
    log.mock.calls
      .map((c) => String(c.arguments[0]))
      .filter((line) => line.includes("live_ai_blocked"));
  try {
    const { initializeRuntime } = await import("../src/runtime.js");
    await (await initializeRuntime()).store.close();
    assert.deepEqual(blocked(), [
      '{"event":"live_ai_blocked","reason":"no_proxy_secret"}',
    ]);
    log.mock.resetCalls();
    process.env.PROXY_SECRET = "   ";
    await (await initializeRuntime()).store.close();
    assert.equal(blocked().length, 1);
    log.mock.resetCalls();
    // fetch trims header values, so the server has to trim its copy too.
    process.env.PROXY_SECRET = "  test-secret \n";
    const { app, store } = await initializeRuntime();
    const listener = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((r) => listener.once("listening", r));
      const { port } = listener.address() as { port: number };
      const response = await fetch(`http://127.0.0.1:${port}/api/config`, {
        headers: {
          "x-lab-proxy-secret": "test-secret",
          "x-lab-country": "IN",
        },
      });
      const config = (await response.json()) as { regionBlocked: boolean };
      assert.equal(config.regionBlocked, false);
    } finally {
      listener.closeAllConnections();
      await new Promise<void>((r) => listener.close(() => r()));
      await store.close();
    }
    assert.deepEqual(blocked(), []);
  } finally {
    for (const [key, value] of previous)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    await server.stop();
  }
});

test("MongoDB adds the round collections beside existing data, safely every time", async () => {
  const server = await MongoMemoryServer.create({
    binary: { version: "7.0.14" },
  });
  const client = new MongoClient(server.getUri());
  const store = await new MongoStore(
    server.getUri(),
    "interview_lab_rounds",
  ).init();
  try {
    const db = client.db("interview_lab_rounds");
    // What the previous version leaves behind.
    await db
      .collection("usage")
      .createIndex({ ownerId: 1, day: 1 }, { unique: true });
    await db.collection("usage").insertOne({
      id: "__provider_budget:2026-10-04",
      ownerId: "__provider_budget",
      day: "2026-10-04",
      count: 28,
    });
    await store.migrate();
    await store.migrate();
    const indexes = async (name: string) =>
      (await db.collection(name).indexes())
        .filter((index) => index.name !== "_id_")
        .map(({ key, unique, expireAfterSeconds }) => ({
          key,
          unique,
          expireAfterSeconds,
        }));
    const index = (
      key: Record<string, number>,
      unique?: boolean,
      expireAfterSeconds?: number,
    ) => ({ key, unique, expireAfterSeconds });
    assert.deepEqual(await indexes("code_rounds"), [
      index({ id: 1 }, true),
      index({ ownerId: 1, createdAt: -1, id: 1 }),
      index({ ownerId: 1, createRequestId: 1 }, true),
    ]);
    assert.deepEqual(await indexes("repo_snapshots"), [
      index({ id: 1 }, true),
      index({ expiresAt: 1 }, undefined, 0),
    ]);
    assert.deepEqual(await indexes("usage_counts"), [index({ id: 1 }, true)]);
    assert.equal(
      await store.reserveMany("__provider_budget", "2026-10-04", 5, 30),
      false,
    );
    // The previous version's own call still works on the same row.
    assert.equal(
      await store.reserve("__provider_budget", "2026-10-04", 30),
      29,
    );
  } finally {
    await client.close();
    await store.close();
    await server.stop();
  }
});

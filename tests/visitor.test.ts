import { test } from "node:test";
import assert from "node:assert/strict";
import type { Request } from "express";
import { randomUUID } from "node:crypto";
import { createApp } from "../src/app.js";
import type { Config } from "../src/app.js";
import { createLimiter } from "../src/limits.js";
import { liveAllowed, visitorOf } from "../src/visitor.js";
import { demoPlan, demoReview } from "../src/interview.js";
import { JsonStore } from "../src/store.js";

const origin = "http://localhost:5174";
const password = "correct-horse-123";
const wrong = "wrong-horse-123";
const from = (ip: string, secret = "test-secret") => ({
  "x-lab-proxy-secret": secret,
  "x-lab-client-ip": ip,
});

async function fixture(overrides: Partial<Config> = {}) {
  const store = await new JsonStore().init();
  const app = createApp(store, {
    origin,
    production: false,
    demo: false,
    mode: "demo",
    dailyLimit: 20,
    timeout: 100,
    proxySecret: "test-secret",
    ...overrides,
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  const { port } = server.address() as { port: number };
  async function call(
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    const response = await fetch("http://127.0.0.1:" + port + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        ...headers,
      },
      body:
        body === undefined || body instanceof Uint8Array
          ? body
          : JSON.stringify(body),
    });
    const json = response.headers.get("content-type")?.includes("json");
    const data = json ? await response.json() : await response.text();
    return { response, data, status: response.status };
  }
  const login = (email: string, pass: string, ip: string) =>
    call("/api/auth/login", { email, password: pass }, from(ip));
  async function register(email: string) {
    const result = await call(
      "/api/auth/register",
      { name: "Test Engineer", email, password },
      from("198.51.100.200"),
    );
    assert.equal(result.status, 201);
    return {
      Cookie: result.response.headers.get("set-cookie")!.split(";")[0],
      "X-CSRF-Token": result.data.csrf as string,
    };
  }
  return {
    store,
    call,
    login,
    register,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    },
  };
}

test("12 visitors get separate sign-in limits", async () => {
  const app = await fixture();
  try {
    await Promise.all(
      Array.from({ length: 12 }, async (_, visitor) => {
        for (let i = 0; i < 10; i++) {
          const email = `v${visitor}-${i}@example.com`;
          const result = await app.login(email, wrong, "203.0.113." + visitor);
          assert.equal(result.status, 401);
        }
      }),
    );
    const extra = await app.login("extra@example.com", wrong, "203.0.113.0");
    assert.equal(extra.status, 429);
    assert.equal(extra.response.headers.get("retry-after"), "60");
    assert.equal(extra.data.error, "Too many requests. Try again in a minute.");
  } finally {
    await app.close();
  }
});

test("a forged address is ignored", async () => {
  const app = await fixture();
  try {
    const statuses = [];
    for (let i = 0; i < 11; i++) {
      const result = await app.call(
        "/api/auth/login",
        { email: `f${i}@example.com`, password: wrong },
        from("203.0.113." + i, "wrong-secret"),
      );
      statuses.push(result.status);
    }
    assert.deepEqual(statuses, [...Array(10).fill(401), 429]);
  } finally {
    await app.close();
  }
});

test("one IPv6 network counts as one visitor", async () => {
  const app = await fixture();
  try {
    const statuses = [];
    for (let i = 1; i <= 11; i++) {
      const ip = "2001:db8:1:2::" + i.toString(16);
      statuses.push((await app.login(`s${i}@example.com`, wrong, ip)).status);
    }
    assert.deepEqual(statuses, [...Array(10).fill(401), 429]);
    const other = await app.login("o@example.com", wrong, "2001:db8:1:3::1");
    assert.equal(other.status, 401);
  } finally {
    await app.close();
  }
});

test("other spellings of a sign-in path share the sign-in limit", async () => {
  const app = await fixture();
  try {
    for (let i = 0; i < 10; i++)
      await app.login(`p${i}@example.com`, wrong, "203.0.113.1");
    for (const path of ["/api/auth/LOGIN", "/api/AUTH/login/"]) {
      const result = await app.call(
        path,
        { email: "p@example.com", password: wrong },
        from("203.0.113.1"),
      );
      assert.equal(result.status, 429, path);
    }
  } finally {
    await app.close();
  }
});

test("checking who is signed in is not a sign-in try", async () => {
  const app = await fixture();
  try {
    const session = await app.register("me@example.com");
    const headers = { ...from("203.0.113.1"), ...session };
    for (let i = 0; i < 30; i++)
      assert.equal(
        (await app.call("/api/auth/me", undefined, headers)).status,
        200,
      );
    const result = await app.login("me@example.com", password, "203.0.113.1");
    assert.equal(result.status, 200);
  } finally {
    await app.close();
  }
});

test("failed tries are limited per email", async () => {
  const app = await fixture();
  try {
    await app.register("locked@example.com");
    await app.register("free@example.com");
    for (let i = 0; i < 8; i++) {
      const email = i % 2 ? "LOCKED@example.com" : "locked@example.com";
      const result = await app.login(email, wrong, "203.0.113." + i);
      assert.equal(result.status, 401);
    }
    const ninth = await app.login(
      "locked@example.com",
      password,
      "203.0.113.9",
    );
    assert.equal(ninth.status, 429);
    assert.equal(ninth.response.headers.get("retry-after"), "900");
    assert.equal(
      ninth.data.error,
      "Too many failed sign-in tries for this email. Try again in 15 minutes.",
    );
    const other = await app.login("free@example.com", password, "203.0.113.9");
    assert.equal(other.status, 200);
  } finally {
    await app.close();
  }
});

test("a successful sign-in clears the failed count", async () => {
  const app = await fixture();
  try {
    await app.register("back@example.com");
    for (let i = 0; i < 7; i++)
      await app.login("back@example.com", wrong, "203.0.113." + i);
    const good = await app.login("back@example.com", password, "203.0.113.7");
    assert.equal(good.status, 200);
    for (let i = 0; i < 8; i++) {
      const result = await app.login(
        "back@example.com",
        wrong,
        "198.51.100." + i,
      );
      assert.equal(result.status, 401);
    }
  } finally {
    await app.close();
  }
});

test("parallel guesses for an unknown email cannot pass the limit", async () => {
  const app = await fixture();
  try {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        app.login("nobody@example.com", wrong, "203.0.113." + i),
      ),
    );
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [...Array(8).fill(401), ...Array(12).fill(429)]);
  } finally {
    await app.close();
  }
});

// Makes one store call fail the way a database outage does.
function outage(store: JsonStore, method: "find" | "insert") {
  const real = store[method];
  store[method] = async () => {
    throw new Error("store down");
  };
  return () => {
    store[method] = real;
  };
}

for (const method of ["find", "insert"] as const)
  test(`a failing store ${method} is not a failed sign-in`, async (t) => {
    t.mock.method(console, "error", () => {});
    const app = await fixture();
    try {
      await app.register("outage@example.com");
      const restore = outage(app.store, method);
      for (let i = 0; i < 8; i++) {
        const result = await app.login(
          "outage@example.com",
          password,
          "203.0.113." + i,
        );
        assert.equal(result.status, 500);
      }
      restore();
      const good = await app.login(
        "outage@example.com",
        password,
        "203.0.113.8",
      );
      assert.equal(good.status, 200);
    } finally {
      await app.close();
    }
  });

test("a server failure keeps the failed tries already counted", async (t) => {
  t.mock.method(console, "error", () => {});
  const app = await fixture();
  try {
    let ip = 0;
    const attempt = async () =>
      (await app.login("kept@example.com", wrong, "203.0.113." + ip++)).status;
    for (let i = 0; i < 7; i++) assert.equal(await attempt(), 401);
    const restore = outage(app.store, "find");
    for (let i = 0; i < 3; i++) assert.equal(await attempt(), 500);
    restore();
    assert.equal(await attempt(), 401);
    assert.equal(await attempt(), 429);
  } finally {
    await app.close();
  }
});

test("giving a try back only touches the window that counted it", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const limiter = createLimiter(2, 1000);

  // Giving back the only try leaves nothing behind, never a negative count.
  limiter.hit("a");
  const only = limiter.giveBack("a");
  only();
  only();
  assert.equal(limiter.hit("a"), true);
  assert.equal(limiter.hit("a"), true);
  assert.equal(limiter.hit("a"), false);

  // The window keeps its end.
  limiter.hit("b");
  t.mock.timers.tick(900);
  limiter.hit("b");
  limiter.giveBack("b")();
  t.mock.timers.tick(101);
  limiter.hit("b");
  assert.equal(limiter.blocked("b"), false);

  // A later window holds other tries, so it is left alone.
  limiter.hit("c");
  const late = limiter.giveBack("c");
  t.mock.timers.tick(1001);
  limiter.hit("c");
  limiter.hit("c");
  late();
  assert.equal(limiter.blocked("c"), true);

  // So is a window started after a successful sign-in cleared the key.
  limiter.hit("d");
  const cleared = limiter.giveBack("d");
  limiter.clear("d");
  limiter.hit("d");
  limiter.hit("d");
  cleared();
  assert.equal(limiter.blocked("d"), true);
});

test("visitor details are only taken from the trusted proxy", () => {
  const request = (headers: Record<string, string>) =>
    ({ headers, ip: "::ffff:127.0.0.1" }) as unknown as Request;
  const sent = (ip: string, country: string, secret = "test-secret") =>
    request({ ...from(ip, secret), "x-lab-country": country });
  const local = { ip: "127.0.0.1", country: null };

  assert.deepEqual(visitorOf(sent("::ffff:1.2.3.4", "IN"), "test-secret"), {
    ip: "1.2.3.4",
    country: "IN",
  });
  assert.deepEqual(
    visitorOf(sent("2001:0DB8:0001:0002:a:b:c:d", "in"), "test-secret"),
    { ip: "2001:db8:1:2::", country: null },
  );
  assert.deepEqual(visitorOf(sent("not-an-address", "IND"), "test-secret"), {
    ip: "127.0.0.1",
    country: null,
  });
  assert.deepEqual(
    visitorOf(sent("1.2.3.4", "IN", "nope"), "test-secret"),
    local,
  );
  assert.deepEqual(visitorOf(sent("1.2.3.4", "IN", ""), ""), local);
  assert.deepEqual(visitorOf(sent("1.2.3.4", "IN", ""), undefined), local);
});

test("a limit ends when its window does", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const limiter = createLimiter(2, 1000);
  assert.equal(limiter.hit("a"), true);
  assert.equal(limiter.blocked("a"), false);
  assert.equal(limiter.hit("a"), true);
  assert.equal(limiter.blocked("a"), true);
  assert.equal(limiter.hit("a"), false);
  t.mock.timers.tick(1001);
  assert.equal(limiter.blocked("a"), false);
  assert.equal(limiter.hit("a"), true);
});

const visitor = (country?: string, secret = "test-secret") => ({
  ...from("203.0.113.1", secret),
  ...(country ? { "x-lab-country": country } : {}),
});
const blockedVisitors: [string, Record<string, string>][] = [
  ["DE", visitor("DE")],
  ["NO", visitor("NO")],
  ["GB", visitor("GB")],
  ["CH", visitor("CH")],
  ["no country", visitor()],
  ["wrong secret", visitor("IN", "wrong-secret")],
];
const profile = {
  role: "Backend Engineer",
  level: "early-career",
  focus: "backend",
  resume: "Synthetic candidate built an Express API with MongoDB and tests.",
  job: "Build reliable Node APIs and explain database query trade-offs.",
};
const answer = "I tested ownership checks before shipping the endpoint.";
const blockedMessage =
  "Live AI practice isn't available in your region. Your answer wasn't sent.";

async function liveFixture(overrides: Partial<Config> = {}) {
  const ai = { calls: 0 };
  const app = await fixture({
    production: true,
    mode: "live",
    timeout: 1000,
    interviewGenerate: async (input) => {
      ai.calls++;
      return {
        output:
          input.task === "plan"
            ? demoPlan(input.profile)
            : demoReview(input.answer!, false),
        tokens: 1,
      };
    },
    transcribe: async () => {
      ai.calls++;
      return { transcript: "A transcript.", tokens: 1 };
    },
    ...overrides,
  });
  const create = (
    headers: Record<string, string>,
    consent: boolean,
    format = "text",
  ) =>
    app.call(
      "/api/interviews",
      { ...profile, format, requestId: randomUUID(), consent },
      headers,
    );
  return { ...app, ai, create };
}

test("only listed countries and unknown ones are blocked in production", () => {
  const config = { production: true, proxySecret: "test-secret" };
  const allowed = (country?: string) =>
    liveAllowed(
      { headers: visitor(country), ip: "127.0.0.1" } as unknown as Request,
      config,
    );
  const blocked = (
    "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE " +
    "IS LI NO GB CH AX GF GP MQ RE YT MF GI GG JE IM"
  ).split(" ");
  assert.deepEqual(blocked.filter(allowed), []);
  assert.equal(allowed(), false);
  for (const country of ["IN", "US", "BR"])
    assert.equal(allowed(country), true, country);
});

test("blocked visitors practise without the AI or its shared budget", async () => {
  const app = await liveFixture({ globalDailyLimit: 1 });
  try {
    const session = await app.register("blocked@example.com");
    for (const [name, headers] of blockedVisitors) {
      const config = await app.call("/api/config", undefined, headers);
      assert.equal(config.data.mode, "demo", name);
      assert.equal(config.data.regionBlocked, true, name);
      const created = await app.create({ ...headers, ...session }, false);
      assert.equal(created.status, 201, name);
      assert.equal(created.data.mode, "demo", name);
    }
    assert.equal(app.ai.calls, 0);
    const live = await app.create({ ...visitor("IN"), ...session }, true);
    assert.equal(live.status, 201);
    assert.equal(app.ai.calls, 1);
  } finally {
    await app.close();
  }
});

test("blocked sessions still count towards the personal daily limit", async () => {
  const app = await liveFixture({ dailyLimit: 1 });
  try {
    const headers = {
      ...visitor("DE"),
      ...(await app.register("limit@example.com")),
    };
    assert.equal((await app.create(headers, false)).status, 201);
    assert.equal((await app.create(headers, false)).status, 429);
  } finally {
    await app.close();
  }
});

test("an allowed country gets live AI", async () => {
  const app = await liveFixture();
  try {
    const config = await app.call("/api/config", undefined, visitor("IN"));
    assert.equal(config.data.mode, "live");
    assert.equal(config.data.regionBlocked, false);
  } finally {
    await app.close();
  }
});

test("local development with no country keeps live AI", async () => {
  const app = await liveFixture({ production: false });
  try {
    const config = await app.call("/api/config");
    assert.equal(config.data.mode, "live");
    assert.equal(config.data.regionBlocked, false);
  } finally {
    await app.close();
  }
});

test("a demo server is never reported as region blocked", async () => {
  const app = await liveFixture({ mode: "demo" });
  try {
    const config = await app.call("/api/config", undefined, visitor("DE"));
    assert.equal(config.data.mode, "demo");
    assert.equal(config.data.regionBlocked, false);
  } finally {
    await app.close();
  }
});

test("a live session opened from a blocked country sends nothing to the AI", async () => {
  const app = await liveFixture();
  try {
    const session = await app.register("travel@example.com");
    const home = { ...visitor("IN"), ...session };
    const away = { ...visitor("DE"), ...session };
    const other = {
      ...visitor("DE"),
      ...(await app.register("stranger@example.com")),
    };
    const { data: v } = await app.create(home, true, "audio");
    const path = "/api/interviews/" + v.id;
    const answered = {
      answer,
      requestId: randomUUID(),
      version: 0,
      consent: true,
    };
    assert.equal(
      (await app.call(path + "/answers", answered, home)).status,
      200,
    );
    const saved = await app.store.get("interviews", v.id);
    const usage = await app.store.find("usage", {}, 10);
    const calls = app.ai.calls;

    assert.equal((await app.call(path, undefined, away)).status, 200);
    assert.equal(
      (await app.call(path + "/export", undefined, away)).status,
      200,
    );
    const next = { ...answered, requestId: randomUUID(), version: 1 };
    const audio = (headers: Record<string, string>) =>
      app.call(path + "/transcribe", new Uint8Array(200), {
        ...headers,
        "Content-Type": "audio/wav",
        "X-Audio-Consent": "true",
        "X-Interview-Version": "1",
      });
    for (const result of [
      await app.call(path + "/answers", next, away),
      await app.call(path + "/answers", { ...next, consent: false }, away),
      await audio(away),
    ]) {
      assert.equal(result.status, 451);
      assert.equal(result.data.error, blockedMessage);
    }
    assert.equal((await app.call(path + "/answers", next, other)).status, 404);
    assert.equal((await audio(other)).status, 404);
    const replay = await app.call(path + "/answers", answered, away);
    assert.equal(replay.status, 200);
    assert.equal(replay.data.turns.length, 1);
    assert.equal(app.ai.calls, calls);
    assert.deepEqual(await app.store.get("interviews", v.id), saved);
    assert.deepEqual(await app.store.find("usage", {}, 10), usage);
  } finally {
    await app.close();
  }
});

test("a demo session can be answered from a blocked country", async () => {
  const app = await liveFixture();
  try {
    const headers = {
      ...visitor("DE"),
      ...(await app.register("demo@example.com")),
    };
    const { data: v } = await app.create(headers, false);
    const result = await app.call(
      "/api/interviews/" + v.id + "/answers",
      { answer, requestId: randomUUID(), version: 0, consent: false },
      headers,
    );
    assert.equal(result.status, 200);
    assert.equal(result.data.turns.length, 1);
    assert.equal(app.ai.calls, 0);
  } finally {
    await app.close();
  }
});

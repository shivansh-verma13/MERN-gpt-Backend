import { test } from "node:test";
import assert from "node:assert/strict";
import type { Request } from "express";
import { createApp } from "../src/app.js";
import { createLimiter } from "../src/limits.js";
import { visitorOf } from "../src/visitor.js";
import { JsonStore } from "../src/store.js";

const origin = "http://localhost:5174";
const password = "correct-horse-123";
const wrong = "wrong-horse-123";
const from = (ip: string, secret = "test-secret") => ({
  "x-lab-proxy-secret": secret,
  "x-lab-client-ip": ip,
});

async function fixture() {
  const store = await new JsonStore().init();
  const app = createApp(store, {
    origin,
    production: false,
    demo: false,
    mode: "demo",
    dailyLimit: 20,
    timeout: 100,
    proxySecret: "test-secret",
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
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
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
    return result.response.headers.get("set-cookie")!.split(";")[0];
  }
  return {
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
    const cookie = await app.register("me@example.com");
    const headers = { ...from("203.0.113.1"), Cookie: cookie };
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

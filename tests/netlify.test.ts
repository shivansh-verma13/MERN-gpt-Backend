import { test } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createApp } from "../src/app.js";
import { JsonStore } from "../src/store.js";
// Factory tests use the supplied app; runtime initialization is lazy in the handler.
// @ts-expect-error JavaScript function adapter has no declaration file.
import * as adapter from "../netlify/functions/api.mjs";
const { default: handle, createFunction, createProxy } = adapter;
const render = "https://interview-test.onrender.com";
const visitor = { ip: "203.0.113.7", geo: { country: { code: "DE" } } };
const labHeaders = ["x-lab-proxy-secret", "x-lab-client-ip", "x-lab-country"];
const forged = { "x-lab-client-ip": "1.1.1.1", "x-lab-country": "IN", "x-lab-proxy-secret": "guess" };
async function forwarded(secret: string | undefined, context: object, headers: Record<string, string> = forged) {
  let sent = new Headers();
  const fn = createProxy(render, { secret, request: async (_url: string, options: RequestInit) => {
    sent = new Headers(options.headers);
    return new Response("{}");
  } });
  await fn(new Request("https://site.test/api/config", { headers }), context);
  return sent;
}
test("Render proxy preserves secure cookies, CSRF, audio bytes and bounded routing", async () => {
  let captured: { url: string; options: RequestInit } | undefined;
  const fn = createProxy(render, { request: async (url: string, options: RequestInit) => {
    captured = { url, options };
    return new Response('{"transcript":"synthetic answer"}', { status: 200, headers: {
      "Content-Type":"application/json", "Set-Cookie":"interview_session=synthetic; Secure; HttpOnly; SameSite=Lax; Path=/",
    }});
  } });
  const audio = Buffer.from([0, 1, 255, 3]);
  const response = await fn(new Request("https://site.test/.netlify/functions/api/interviews/synthetic/transcribe?limit=2", {
    method:"POST",
    headers:{Origin:"https://interview-test.netlify.app",Cookie:"interview_session=synthetic","X-CSRF-Token":"csrf","X-Audio-Consent":"true","Content-Type":"audio/webm",Authorization:"ignored","X-Forwarded-For":"1.1.1.1"},
    body:audio }), {});
  assert.equal(captured?.url,"https://interview-test.onrender.com/api/interviews/synthetic/transcribe?limit=2");
  assert.deepEqual(captured?.options.body,audio);
  const sent = new Headers(captured?.options.headers);
  assert.equal(sent.get("x-csrf-token"),"csrf");
  assert.equal(sent.get("authorization"),null);
  assert.equal(sent.get("x-forwarded-for"),null);
  assert.equal(response.headers.get("cache-control"),"no-store");
  assert.match(response.headers.getSetCookie()[0],/Secure; HttpOnly/);
  assert.equal((await response.json()).transcript,"synthetic answer");
  assert.equal((await fn(new Request("https://site.test//foreign.example/api"), {})).status,404);
  assert.throws(()=>createProxy("http://interview-test.onrender.com"));
  assert.throws(()=>createProxy("https://foreign.example"));
});
test("Render proxy returns a recoverable error without leaking upstream failures", async () => {
  const fn=createProxy(render,{request:async()=>{throw new Error("private upstream details");}});
  const response=await fn(new Request("https://site.test/health"),{});
  assert.equal(response.status,503);
  assert.equal(response.headers.get("retry-after"),"5");
  assert.ok(!(await response.text()).includes("private upstream details"));
});
test("proxy sends its own visitor details and drops forged ones", async () => {
  const sent = await forwarded("test-secret", visitor);
  assert.equal(sent.get("x-lab-client-ip"), "203.0.113.7");
  assert.equal(sent.get("x-lab-country"), "DE");
  assert.equal(sent.get("x-lab-proxy-secret"), "test-secret");
});
test("proxy sends no visitor details without a secret", async () => {
  const sent = await forwarded(undefined, visitor);
  for (const name of labHeaders) assert.equal(sent.get(name), null);
});
test("proxy omits a missing address or country instead of using the browser's", async () => {
  const sent = await forwarded("test-secret", { geo: {} });
  assert.equal(sent.get("x-lab-client-ip"), null);
  assert.equal(sent.get("x-lab-country"), null);
  assert.equal(sent.get("x-lab-proxy-secret"), "test-secret");
});
test("proxy keeps each cookie separate and gives no body to HEAD, 204 or 304", async () => {
  const reply = (method: string, status: number) =>
    createProxy(render, { request: async () => {
      const headers = new Headers([["set-cookie", "a=1; Path=/"], ["set-cookie", "b=2; Path=/"]]);
      return new Response(status === 200 ? "upstream" : null, { status, headers });
    } })(new Request("https://site.test/api/config", { method }), {});
  assert.deepEqual((await reply("GET", 200)).headers.getSetCookie(), ["a=1; Path=/", "b=2; Path=/"]);
  for (const [method, status] of [["HEAD", 200], ["GET", 204], ["GET", 304]] as const) {
    const response = await reply(method, status);
    assert.equal(response.status, status);
    assert.equal(response.body, null);
  }
});
test("direct adapter passes the trusted address and query, and drops forged visitor headers", async () => {
  const fn = createFunction((req: IncomingMessage & { ip?: string }, res: ServerResponse) => {
    res.setHeader("content-type", "application/json");
    res.setHeader("set-cookie", ["a=1", "b=2"]);
    res.end(JSON.stringify({ url: req.url, ip: req.ip, headers: req.headers }));
  });
  const response = await fn(
    new Request("https://site.test/api/echo?tag=a%26b&tag=c&constructor=x", { headers: forged }),
    visitor,
  );
  const seen = await response.json();
  assert.equal(seen.url, "/api/echo?tag=a%26b&tag=c&constructor=x");
  assert.equal(seen.ip, "203.0.113.7");
  for (const name of labHeaders) assert.equal(seen.headers[name], undefined);
  assert.deepEqual(response.headers.getSetCookie(), ["a=1", "b=2"]);
});
test("default export is the only handler and reports start-up failure safely", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const previous = process.env.API_ORIGIN;
  process.env.API_ORIGIN = "https://private.example";
  t.after(() => {
    if (previous === undefined) delete process.env.API_ORIGIN;
    else process.env.API_ORIGIN = previous;
  });
  const response = await handle(new Request("https://site.test/api/config"), {});
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.ok(!(await response.text()).includes("private.example"));
  assert.match(String(log.mock.calls[0].arguments[0]), /runtime_configuration/);
  assert.equal("handler" in adapter, false);
});
test("Netlify adapter preserves API routes, secure cookies, CSRF, ownership and base64 audio parsing", async () => {
  const store = await new JsonStore().init();
  const origin = "https://interview-test.netlify.app";
  const fn = createFunction(
    createApp(store, {
      origin,
      production: true,
      demo: false,
      mode: "demo",
      dailyLimit: 10,
      timeout: 100,
    }),
  );
  const call = async (
    path: string,
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = {},
    binary = false,
  ) => {
    const result = await fn(
      new Request(origin + path, {
        method,
        headers: { origin, "content-type": "application/json", ...headers },
        body: body === undefined ? null : binary ? (body as Buffer) : JSON.stringify(body),
      }),
      { ip: "127.0.0.1" },
    );
    return { status: result.status, headers: result.headers, data: await result.json() };
  };
  try {
    assert.equal(
      (await call("/.netlify/functions/api/health")).status,
      200,
    );
    const r = await call("/.netlify/functions/api/auth/register", "POST", {
      name: "Adapter Test",
      email: "adapter@example.com",
      password: "Synthetic-Test-123!",
    });
    assert.equal(r.status, 201);
    const cookie = r.headers.getSetCookie()[0];
    assert.match(cookie, /Secure/);
    assert.match(cookie, /HttpOnly/);
    const auth = { cookie: cookie.split(";")[0], "x-csrf-token": r.data.csrf };
    assert.equal(
      (await call("/api/auth/me", "GET", undefined, auth)).status,
      200,
    );
    assert.equal(
      (
        await call(
          "/.netlify/functions/api/interviews",
          "POST",
          {},
          { ...auth, "x-csrf-token": "bad" },
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await call(
          "/.netlify/functions/api/interviews/missing/transcribe",
          "POST",
          Buffer.alloc(200),
          {
            ...auth,
            "content-type": "audio/webm",
            "x-audio-consent": "true",
            "x-interview-version": "0",
          },
          true,
        )
      ).status,
      404,
    );
    const created = await call(
      "/.netlify/functions/api/interviews",
      "POST",
      {
        role: "Backend Engineer",
        level: "early-career",
        focus: "backend",
        resume:
          "Synthetic developer built Express services and tested MongoDB ownership checks.",
        job: "Build Node APIs with validation, authorization and database indexes for a synthetic role.",
        requestId: crypto.randomUUID(),
        consent: false,
        format: "audio",
      },
      auth,
    );
    assert.equal(created.status, 201);
    const audio = await call(
      "/.netlify/functions/api/interviews/" + created.data.id + "/transcribe",
      "POST",
      Buffer.alloc(200),
      {
        ...auth,
        "content-type": "audio/webm",
        "x-audio-consent": "true",
        "x-interview-version": "0",
      },
      true,
    );
    assert.equal(audio.status, 503); // Parsed binary correctly; explicitly no live provider in this fixture.
  } finally {
    await store.close();
  }
});

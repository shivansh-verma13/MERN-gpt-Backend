import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  AgentError,
  Budget,
  runAgent,
  type AgentModel,
  type Message,
} from "../src/code/agent.js";
import { geminiAgent, WRITER } from "../src/code/gemini-agent.js";
import {
  geminiInterviewProvider,
  geminiTranscriber,
} from "../src/interview-provider.js";
import {
  createTools,
  type Ledger,
  type ToolDefinition,
} from "../src/code/tools.js";

const submit: ToolDefinition = {
  name: "submit_answer",
  description: "Give the answer.",
  schema: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false,
  },
};

const makeTools = () => {
  const ledger: Ledger = { opened: [], searches: [] };
  return createTools(
    {
      owner: "a",
      repo: "b",
      sha: "abc",
      folder: "",
      files: [{ path: "src/app.ts", text: "const one = 1;\n" }],
      skipped: [],
      complete: true,
    },
    ledger,
  );
};

type Reply = Awaited<ReturnType<AgentModel>>;
type Request = Parameters<AgentModel>[0];

const reply = (...calls: Reply["calls"]): Reply => ({
  calls,
  raw: { role: "model", calls },
  tokens: 1,
});
const read = (id: string) => ({
  id,
  name: "read_file",
  args: { path: "src/app.ts" },
});
const answer = (text: string, id = "s") => ({
  id,
  name: submit.name,
  args: { text },
});

// Replies in order, repeating the last one, and keeps what each request held.
function scripted(...replies: Reply[]) {
  const requests: Request[] = [];
  const model: AgentModel = async (request) => {
    requests.push({ ...request, messages: [...request.messages] });
    return replies[Math.min(requests.length, replies.length) - 1];
  };
  return { model, requests };
}

const accept = (args: unknown) => {
  const { text } = args as { text: string };
  if (text !== "good") throw new Error(`"${text}" is not good enough.`);
  return text;
};

function run(
  model: AgentModel,
  extra: Partial<Parameters<typeof runAgent<string>>[0]> = {},
) {
  return runAgent<string>({
    model,
    budget: new Budget(12),
    maxRequests: 5,
    spare: { left: 1 },
    system: "You interview.",
    prompt: "Look at the repo.",
    tools: makeTools(),
    submit,
    accept,
    signal: new AbortController().signal,
    ...extra,
  });
}

const results = (message: Message | undefined) => {
  assert.equal(message?.role, "tool");
  return (message as Extract<Message, { role: "tool" }>).results;
};
const errorOf = (output: unknown) => (output as { error?: string }).error;

const code = (expected: AgentError["code"]) => (error: unknown) =>
  error instanceof AgentError && error.code === expected;

test("runs every call in order and sends the reply back unchanged", async () => {
  const first = reply(
    read("1"),
    { name: "search_code", args: { text: "one" } },
    { id: "3", name: "nothing", args: {} },
  );
  const { model, requests } = scripted(first, reply(answer("good")));
  const steps: string[] = [];
  const budget = new Budget(12);
  const value = await run(model, {
    budget,
    onStep: (step) => steps.push(step),
  });

  assert.equal(value, "good");
  assert.equal(budget.used, 2);
  assert.equal(requests[0].system, "You interview.");
  assert.deepEqual(requests[0].messages, [
    { role: "user", text: "Look at the repo." },
  ]);
  assert.deepEqual(
    requests[0].tools.map(({ name }) => name),
    ["list_files", "read_file", "search_code", "submit_answer"],
  );
  assert.equal(requests[0].mustCall, undefined);

  const [, model1, tool] = requests[1].messages;
  assert.equal(model1.role === "model" && model1.raw, first.raw);
  assert.deepEqual(
    results(tool).map(({ id, name }) => [id, name]),
    [
      ["1", "read_file"],
      [undefined, "search_code"],
      ["3", "nothing"],
    ],
  );
  assert.equal("id" in results(tool)[1], false);
  assert.match(errorOf(results(tool)[2].output)!, /no tool by that name/);
  assert.equal(steps.length, 3);
  assert.match(steps[0], /^Opened src\/app\.ts/);
});

test("the last request this run allows must call the submit tool", async () => {
  const { model, requests } = scripted(
    reply(read("1")),
    reply(read("2")),
    reply(answer("good")),
  );
  await run(model, { maxRequests: 3 });
  assert.deepEqual(
    requests.map(({ mustCall }) => mustCall),
    [undefined, undefined, submit.name],
  );
});

test("the last request left in the budget must call the submit tool", async () => {
  const { model, requests } = scripted(reply(read("1")), reply(read("2")));
  const budget = new Budget(12);
  budget.used = 10;
  await assert.rejects(run(model, { budget }), code("invalid_output"));
  assert.deepEqual(
    requests.map(({ mustCall }) => mustCall),
    [undefined, submit.name],
  );
  assert.equal(budget.used, 12);
});

test("a rejected submit goes back as a tool error and the run goes on", async () => {
  const { model, requests } = scripted(
    reply(answer("bad")),
    reply(answer("good")),
  );
  const steps: string[] = [];
  assert.equal(
    await run(model, { onStep: (step) => steps.push(step) }),
    "good",
  );
  assert.deepEqual(results(requests[1].messages.at(-1)), [
    {
      id: "s",
      name: submit.name,
      output: { error: '"bad" is not good enough.' },
    },
  ]);
  assert.deepEqual(steps, []);
});

test("an accepted submit ends the reply, after the calls before it", async () => {
  const { model, requests } = scripted(
    reply(read("1"), answer("bad", "2"), answer("good", "3"), {
      id: "4",
      name: "list_files",
      args: { folder: "" },
    }),
  );
  const steps: string[] = [];
  assert.equal(
    await run(model, { onStep: (step) => steps.push(step) }),
    "good",
  );
  assert.equal(requests.length, 1);
  assert.equal(steps.length, 1);
});

test("the spare gives one more try, once per round", async () => {
  const spare = { left: 1 };
  const budget = new Budget(12);
  const first = scripted(reply(answer("bad")), reply(answer("good")));
  assert.equal(
    await run(first.model, { maxRequests: 1, spare, budget }),
    "good",
  );
  assert.deepEqual(
    first.requests.map(({ mustCall }) => mustCall),
    [submit.name, submit.name],
  );
  assert.equal(spare.left, 0);
  assert.equal(budget.used, 2);

  const second = scripted(reply(answer("bad")), reply(answer("good")));
  await assert.rejects(
    run(second.model, { maxRequests: 1, spare, budget }),
    code("invalid_output"),
  );
  assert.equal(second.requests.length, 1);
  assert.equal(budget.used, 3);
});

test("a spare that is also rejected gives invalid_output", async () => {
  const { model, requests } = scripted(reply(answer("bad")));
  await assert.rejects(run(model, { maxRequests: 2 }), code("invalid_output"));
  assert.equal(requests.length, 3);
});

test("the spare never takes the total past the budget", async () => {
  const { model, requests } = scripted(reply(answer("bad")));
  const spare = { left: 1 };
  const budget = new Budget(1);
  await assert.rejects(run(model, { budget, spare }), code("invalid_output"));
  assert.equal(requests.length, 1);
  assert.equal(budget.used, 1);
  assert.equal(spare.left, 1);
});

const unusable: [string, Reply][] = [
  ["an empty reply", { calls: [], raw: undefined, tokens: 0 }],
  [
    "a reply in words only",
    { calls: [], raw: { role: "model", parts: [{ text: "Hm." }] }, tokens: 1 },
  ],
  ["another tool", reply(read("5"))],
];
for (const [what, last] of unusable)
  test(`${what} on the last request uses the spare`, async () => {
    const reads = ["1", "2", "3", "4"].map((id) => reply(read(id)));
    const { model, requests } = scripted(...reads, last, reply(answer("good")));
    const spare = { left: 1 };
    const budget = new Budget(12);
    assert.equal(await run(model, { spare, budget }), "good");
    assert.equal(requests.length, 6);
    assert.equal(requests[5].mustCall, submit.name);
    assert.equal(spare.left, 0);
    assert.equal(budget.used, 6);
  });

test("the spare is used once even when its reply is unusable too", async () => {
  const { model, requests } = scripted(reply(read("1")));
  const spare = { left: 1 };
  await assert.rejects(
    run(model, { maxRequests: 2, spare }),
    code("invalid_output"),
  );
  assert.equal(requests.length, 3);
  assert.equal(spare.left, 0);
});

test("invalid_output carries the last error from accept as its cause", async () => {
  const thrown: Error[] = [];
  const failing = () => {
    const error = new Error(`broken ${thrown.length}`);
    thrown.push(error);
    throw error;
  };
  const rejectedThenEmpty = scripted(reply(answer("bad")), {
    calls: [],
    raw: undefined,
    tokens: 0,
  });
  await assert.rejects(
    run(rejectedThenEmpty.model, { accept: failing, maxRequests: 2 }),
    (error) => {
      assert.ok(code("invalid_output")(error));
      assert.equal((error as Error).cause, thrown.at(-1));
      assert.equal((error as Error).message.includes("broken"), false);
      return true;
    },
  );

  // A model that ends the run itself, after a rejected submit.
  let requests = 0;
  const refusing: AgentModel = async () => {
    if (requests++) throw new AgentError("invalid_output", "Refused.");
    return reply(answer("bad"));
  };
  await assert.rejects(
    run(refusing, { accept: failing }),
    (error) => (error as Error).cause === thrown.at(-1),
  );

  await assert.rejects(
    run(scripted(reply(read("1"))).model, { maxRequests: 1 }),
    (error) => (error as Error).cause === undefined,
  );
});

test("a reply with no call is asked again and counts as a request", async () => {
  const words = { role: "model", parts: [{ text: "Let me think." }] };
  const { model, requests } = scripted(
    { calls: [], raw: words, tokens: 1 },
    { calls: [], raw: undefined, tokens: 0 },
    reply(answer("good")),
  );
  const budget = new Budget(12);
  assert.equal(await run(model, { budget }), "good");
  assert.equal(budget.used, 3);
  assert.deepEqual(
    requests[2].messages.map(({ role }) => role),
    ["user", "model", "user", "user"],
  );
  const [, said, nudge] = requests[2].messages;
  assert.equal(said.role === "model" && said.raw, words);
  assert.match(nudge.role === "user" ? nudge.text : "", /tool.*submit_answer/i);
});

test("runs at most 8 tool calls per reply and answers every one", async () => {
  const calls = Array.from({ length: 10 }, (_, i) => read(String(i)));
  const { model, requests } = scripted(reply(...calls), reply(answer("good")));
  const steps: string[] = [];
  await run(model, { onStep: (step) => steps.push(step) });
  const sent = results(requests[1].messages.at(-1));
  assert.equal(steps.length, 8);
  assert.deepEqual(
    sent.map(({ id }) => id),
    calls.map(({ id }) => id),
  );
  assert.equal(errorOf(sent[7].output), undefined);
  assert.match(errorOf(sent[8].output)!, /at most 8/i);
  assert.match(errorOf(sent[9].output)!, /at most 8/i);
});

test("counts a request before sending it and never sends a 13th", async () => {
  const budget = new Budget(12);
  const seen: number[] = [];
  const failing: AgentModel = async () => {
    seen.push(budget.used);
    throw new AgentError("unavailable", "No reply.");
  };
  for (let i = 0; i < 12; i++)
    await assert.rejects(run(failing, { budget }), code("unavailable"));
  await assert.rejects(run(failing, { budget }), code("budget"));
  assert.deepEqual(
    seen,
    Array.from({ length: 12 }, (_, i) => i + 1),
  );
  assert.equal(budget.used, 12);
  assert.throws(() => budget.take(), code("budget"));
});

test("an abort before a request is passed on and nothing is counted", async () => {
  const { model, requests } = scripted(reply(answer("good")));
  const budget = new Budget(12);
  const reason = new Error("left the page");
  await assert.rejects(
    run(model, { budget, signal: AbortSignal.abort(reason) }),
    (error) => error === reason,
  );
  assert.equal(requests.length, 0);
  assert.equal(budget.used, 0);
});

test("an abort during a request is passed on as itself", async () => {
  const controller = new AbortController();
  const reason = new Error("left the page");
  const budget = new Budget(12);
  const model: AgentModel = async () => {
    controller.abort(reason);
    throw new AgentError("unavailable", "No reply.");
  };
  await assert.rejects(
    run(model, { budget, signal: controller.signal }),
    (error) => error === reason,
  );
  assert.equal(budget.used, 1);
});

// The Gemini adapter, with the SDK's own request and error handling and only
// the network replaced.

const KEY = "test-key-not-real";

type Body = {
  contents: unknown[];
  systemInstruction: { parts: { text: string }[] };
  tools: { functionDeclarations: Record<string, unknown>[] }[];
  toolConfig: { functionCallingConfig: object };
  generationConfig: object;
};

function network(
  t: TestContext,
  respond: (init: RequestInit) => Response | Promise<Response>,
) {
  const sent: Body[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, init: RequestInit) => {
      sent.push(JSON.parse(init.body as string) as Body);
      return respond(init);
    },
  );
  return sent;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

// Never answers; ends only when the request is aborted.
const hang = ({ signal }: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    const guard = setTimeout(() => reject(new Error("never aborted")), 2000);
    signal!.addEventListener("abort", () => {
      clearTimeout(guard);
      reject(new DOMException("This operation was aborted", "AbortError"));
    });
  });

const ask = (signal = new AbortController().signal, timeout = 1000) =>
  geminiAgent(
    KEY,
    "test-model",
    timeout,
  )({
    system: "You interview.",
    messages: [{ role: "user", text: "Look at the repo." }],
    tools: [...makeTools().definitions, submit],
    signal,
  });

test("sends the tools and sends back Gemini's content and results", async (t) => {
  const content = {
    role: "model",
    parts: [
      {
        functionCall: {
          id: "call-1",
          name: "read_file",
          args: { path: "src/app.ts" },
        },
        thoughtSignature: "c2lnbmF0dXJl",
      },
      { functionCall: { name: "nothing" } },
    ],
  };
  const replies = [
    { candidates: [{ content }], usageMetadata: { totalTokenCount: 42 } },
    {
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              {
                functionCall: { name: submit.name, args: { text: "good" } },
              },
            ],
          },
        },
      ],
    },
  ];
  const sent = network(t, () => json(replies.shift()));
  const tokens: number[] = [];
  const adapter = geminiAgent(KEY, "test-model", 1000);
  const value = await run(
    async (request) => {
      const result = await adapter(request);
      tokens.push(result.tokens);
      return result;
    },
    { maxRequests: 2 },
  );

  assert.equal(value, "good");
  assert.deepEqual(tokens, [42, 0]);

  const [first, second] = sent;
  assert.equal(first.systemInstruction.parts[0].text, "You interview.");
  assert.deepEqual(first.generationConfig, {
    temperature: 0.2,
    maxOutputTokens: 4000,
  });
  const declarations = first.tools[0].functionDeclarations;
  assert.deepEqual(
    declarations.map(({ name }) => name),
    ["list_files", "read_file", "search_code", "submit_answer"],
  );
  const { $schema, ...parameters } = submit.schema as Record<string, unknown>;
  assert.ok($schema);
  assert.deepEqual(declarations[3], {
    name: submit.name,
    description: submit.description,
    parametersJsonSchema: parameters,
  });
  assert.equal(JSON.stringify(declarations).includes("$schema"), false);
  assert.deepEqual(first.toolConfig.functionCallingConfig, { mode: "AUTO" });
  assert.deepEqual(second.toolConfig.functionCallingConfig, {
    mode: "ANY",
    allowedFunctionNames: [submit.name],
  });

  assert.deepEqual(second.contents[1], content);
  const results = second.contents[2] as {
    role: string;
    parts: { functionResponse: Record<string, unknown> }[];
  };
  assert.equal(results.role, "user");
  const [opened, missing] = results.parts.map(
    ({ functionResponse }) => functionResponse,
  );
  assert.equal(opened.id, "call-1");
  assert.equal(opened.name, "read_file");
  assert.deepEqual(Object.keys(opened.response as object), ["output"]);
  assert.equal("id" in missing, false);
  assert.deepEqual(Object.keys(missing.response as object), ["error"]);
});

// Everything that goes to Google, so that nothing changes unnoticed.
async function sentFor(t: TestContext, ...writer: unknown[]) {
  let url = "";
  let waits: string | null = null;
  let body: unknown;
  t.mock.method(globalThis, "fetch", async (to: unknown, init: RequestInit) => {
    url = String(to);
    waits = new Headers(init.headers).get("x-server-timeout");
    body = JSON.parse(init.body as string);
    return json({ candidates: [] });
  });
  const [model = "test-model", timeout = 1000, settings] = writer;
  await geminiAgent(
    KEY,
    model as string,
    timeout as number,
    settings as Parameters<typeof geminiAgent>[3],
  )({
    system: "You interview.",
    messages: [{ role: "user", text: "Look." }],
    tools: [submit],
    mustCall: submit.name,
    signal: new AbortController().signal,
  });
  return { url, waits, body };
}

// A reply that asks to be carried on. Each request is counted, so the library
// must not send another by itself.
test("one request to Google stays one, even when the reply can be carried on", async (t) => {
  let sent = 0;
  t.mock.method(globalThis, "fetch", async () => {
    sent += 1;
    const first = sent === 1;
    return json({
      candidates: [
        {
          content: { role: "model", parts: [{ text: `{"transcript":"a"}` }] },
          finishReason: first ? "CONTINUATION" : "STOP",
          ...(first && { continuationToken: "more" }),
        },
      ],
    });
  });
  const signal = new AbortController().signal;
  for (const call of [
    () =>
      geminiAgent(
        KEY,
        "test-model",
        1000,
      )({
        system: "You interview.",
        messages: [{ role: "user", text: "Look." }],
        tools: [submit],
        signal,
      }),
    () =>
      geminiInterviewProvider(KEY, "test-model", 1000)(
        {} as never,
        z.object({ transcript: z.string() }),
        signal,
      ),
    () =>
      geminiTranscriber(KEY, "test-model", 1000)(
        Buffer.alloc(8),
        "audio/webm",
        signal,
      ),
  ]) {
    sent = 0;
    await call();
    assert.equal(sent, 1);
  }
});

const submitted: Record<string, unknown> = { ...submit.schema };
delete submitted.$schema;
const requestWith = (generationConfig: object) => ({
  contents: [{ role: "user", parts: [{ text: "Look." }] }],
  systemInstruction: { role: "user", parts: [{ text: "You interview." }] },
  tools: [
    {
      functionDeclarations: [
        {
          name: submit.name,
          description: submit.description,
          parametersJsonSchema: submitted,
        },
      ],
    },
  ],
  toolConfig: {
    functionCallingConfig: {
      mode: "ANY",
      allowedFunctionNames: [submit.name],
    },
  },
  generationConfig,
});

test("without settings the request is exactly as before", async (t) => {
  const { url, body } = await sentFor(t);
  assert.match(url, /models\/test-model:generateContent$/);
  assert.deepEqual(
    body,
    requestWith({ temperature: 0.2, maxOutputTokens: 4000 }),
  );
});

test("the writer thinks, has room for it and sends no sampling settings", async (t) => {
  assert.equal(WRITER.model, "gemini-3.8-flash");
  assert.equal(WRITER.timeout, 90_000);
  const { url, waits, body } = await sentFor(
    t,
    WRITER.model,
    WRITER.timeout,
    WRITER.settings,
  );
  assert.match(url, /models\/gemini-3\.8-flash:generateContent$/);
  assert.equal(waits, "90");
  assert.deepEqual(
    body,
    requestWith({
      maxOutputTokens: 16000,
      thinkingConfig: { thinkingLevel: "MEDIUM" },
    }),
  );
});

test("an empty reply has no content to send back", async (t) => {
  const replies = [
    { candidates: [{ content: { role: "model" }, finishReason: "STOP" }] },
    { candidates: [{ content: { role: "model", parts: [] } }] },
  ];
  network(t, () => json(replies.shift()));
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await ask(), { calls: [], raw: undefined, tokens: 0 });
});

// Runs one round against a network that always fails.
async function failure(
  t: TestContext,
  respond: Parameters<typeof network>[1],
  expected: AgentError["code"],
  timeout = 1000,
) {
  const sent = network(t, respond);
  const budget = new Budget(12);
  let message = "";
  await assert.rejects(
    run(geminiAgent(KEY, "test-model", timeout), { budget }),
    (error) => {
      assert.ok(code(expected)(error), String(error));
      message = (error as Error).message;
      return true;
    },
  );
  assert.equal(sent.length, 1);
  assert.equal(budget.used, 1);
  for (const secret of [KEY, "SECRET REPLY", "Look at the repo"])
    assert.equal(message.includes(secret), false);
  return message;
}

const refusal = (status: number) => () =>
  json({ error: { code: status, message: "SECRET REPLY" } }, status);

test("a 429 is quota and is not retried", async (t) => {
  assert.match(await failure(t, refusal(429), "quota"), /for test-model .*429/);
});

const failures: [string, Parameters<typeof network>[1]][] = [
  ["a 429", refusal(429)],
  ["a server error", refusal(503)],
  ["a network failure", () => Promise.reject(new TypeError("fetch failed"))],
  [
    "a blocked request",
    () => json({ promptFeedback: { blockReason: "SAFETY" } }),
  ],
];
for (const [what, respond] of failures)
  test(`${what} carries the name of the model`, async (t) => {
    network(t, respond);
    await assert.rejects(
      ask(),
      (error) => error instanceof AgentError && error.model === "test-model",
    );
  });

test("a server error is unavailable and is not retried", async (t) => {
  assert.match(await failure(t, refusal(503), "unavailable"), /503/);
});

test("a timeout is unavailable and is not retried", async (t) => {
  await failure(t, hang, "unavailable", 30);
});

test("a network failure is unavailable", async (t) => {
  await failure(
    t,
    () => Promise.reject(new TypeError("fetch failed")),
    "unavailable",
  );
});

test("an unreadable reply is unavailable", async (t) => {
  await failure(t, () => new Response("SECRET REPLY"), "unavailable");
});

test("a blocked request ends the run without spending more", async (t) => {
  const message = await failure(
    t,
    () =>
      json({
        promptFeedback: {
          blockReason: "PROHIBITED_CONTENT",
          blockReasonMessage: "SECRET REPLY",
        },
      }),
    "invalid_output",
  );
  assert.match(message, /safety check refused/i);
  assert.equal(message.includes("PROHIBITED_CONTENT"), false);
});

test("the caller's abort is passed on, not reported as unavailable", async (t) => {
  const controller = new AbortController();
  const reason = new Error("left the page");
  network(t, (init) => {
    setTimeout(() => controller.abort(reason), 5);
    return hang(init);
  });
  await assert.rejects(ask(controller.signal), (error) => error === reason);
});

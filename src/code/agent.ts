import type { createTools, ToolDefinition } from "./tools.js";

export type ToolCall = { id?: string; name: string; args: unknown };

export type Message =
  | { role: "user"; text: string }
  | { role: "model"; raw: unknown; calls: ToolCall[] }
  | {
      role: "tool";
      results: { id?: string; name: string; output: unknown }[];
    };

export type AgentModel = (request: {
  system: string;
  messages: Message[];
  tools: ToolDefinition[];
  mustCall?: string;
  signal: AbortSignal;
}) => Promise<{ calls: ToolCall[]; raw: unknown; tokens: number }>;

export class AgentError extends Error {
  // Set when a model has run out of requests, to say which one.
  model?: string;
  constructor(
    public code: "budget" | "quota" | "unavailable" | "invalid_output",
    message: string,
  ) {
    super(message);
  }
}

// The AI requests one round may send. Each is counted before it is sent.
export class Budget {
  used = 0;
  constructor(public limit: number) {}
  take() {
    if (this.used >= this.limit)
      throw new AgentError(
        "budget",
        `This round has used all ${this.limit} of its AI requests.`,
      );
    this.used += 1;
  }
}

const MAX_CALLS_PER_REPLY = 8;

// Lets the model use the tools until `accept` takes what it submits.
export async function runAgent<T>({
  model,
  budget,
  maxRequests,
  spare,
  system,
  prompt,
  tools,
  submit,
  accept,
  onStep,
  signal,
}: {
  model: AgentModel;
  budget: Budget;
  maxRequests: number;
  spare: { left: number };
  system: string;
  prompt: string;
  tools: ReturnType<typeof createTools>;
  submit: ToolDefinition;
  accept: (args: unknown) => T;
  onStep?: (step: string) => void;
  signal: AbortSignal;
}): Promise<T> {
  const messages: Message[] = [{ role: "user", text: prompt }];
  const offered = [...tools.definitions, submit];
  let sent = 0;
  let refusal: unknown;

  for (;;) {
    signal.throwIfAborted();
    const room = budget.limit - budget.used;
    const own = maxRequests - sent;
    let mustCall: string | undefined;
    // With nothing sent yet and no room, take() below reports the budget.
    if (own > 0 && (room > 0 || !sent)) {
      if (Math.min(own, room) === 1) mustCall = submit.name;
    } else if (room > 0 && spare.left > 0) {
      // One more try for the round, whatever was wrong with the last reply.
      spare.left -= 1;
      mustCall = submit.name;
    } else break;
    budget.take();
    sent += 1;

    let reply;
    try {
      reply = await model({
        system,
        messages,
        tools: offered,
        mustCall,
        signal,
      });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof AgentError && error.code === "invalid_output")
        error.cause ??= refusal;
      throw error;
    }
    signal.throwIfAborted();

    const { calls, raw } = reply;
    if (raw !== undefined) messages.push({ role: "model", raw, calls });
    if (!calls.length) {
      messages.push({
        role: "user",
        text: `Use one of the tools, or call ${submit.name}.`,
      });
      continue;
    }

    const results: Extract<Message, { role: "tool" }>["results"] = [];
    let ran = 0;
    for (const { id, name, args } of calls) {
      let output: unknown;
      if (name === submit.name) {
        try {
          return accept(args);
        } catch (error) {
          refusal = error;
          output = {
            error: error instanceof Error ? error.message : String(error),
          };
        }
      } else if (ran < MAX_CALLS_PER_REPLY) {
        ran += 1;
        const result = tools.run(name, args);
        onStep?.(result.step);
        output = result.output;
      } else
        output = {
          error: `Not run: at most ${MAX_CALLS_PER_REPLY} tool calls run per reply.`,
        };
      results.push({ ...(id !== undefined && { id }), name, output });
    }
    messages.push({ role: "tool", results });
  }

  const failed = new AgentError(
    "invalid_output",
    "The AI did not give a usable answer in the requests it had.",
  );
  // What `accept` last threw, so that a fault in it can be traced.
  failed.cause = refusal;
  throw failed;
}

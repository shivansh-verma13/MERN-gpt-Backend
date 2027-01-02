import {
  ApiError,
  FunctionCallingConfigMode,
  GoogleGenAI,
  ThinkingLevel,
  type Content,
} from "@google/genai";
import { AgentError, type AgentModel, type Message } from "./agent.js";
import type { ToolDefinition } from "./tools.js";

function toContent(message: Message): Content {
  // Gemini's own content, which carries signatures it requires back.
  if (message.role === "model") return message.raw as Content;
  if (message.role === "user")
    return { role: "user", parts: [{ text: message.text }] };
  return {
    role: "user",
    parts: message.results.map(({ id, name, output }) => ({
      functionResponse: {
        ...(id !== undefined && { id }),
        name,
        response:
          typeof output === "object" && output !== null && "error" in output
            ? { error: output.error }
            : { output },
      },
    })),
  };
}

function declare({ name, description, schema }: ToolDefinition) {
  const parameters: Record<string, unknown> = { ...schema };
  delete parameters.$schema;
  return { name, description, parametersJsonSchema: parameters };
}

type Settings = { thinkingLevel: ThinkingLevel; maxOutputTokens: number };

// The stronger model that writes the questions. It takes no temperature, topP
// or topK, and its thinking counts towards the output.
export const WRITER = {
  model: "gemini-3.8-flash",
  timeout: 90_000,
  settings: {
    thinkingLevel: ThinkingLevel.MEDIUM,
    maxOutputTokens: 16_000,
  } satisfies Settings,
};

// The SDK's messages can hold Google's reply, so none of them is passed on.
function failure(error: unknown, model: string) {
  if (!(error instanceof ApiError))
    return new AgentError(
      "unavailable",
      "The AI service did not answer. Try again shortly.",
    );
  return error.status === 429
    ? new AgentError(
        "quota",
        `The AI request limit for ${model} has been reached (429).`,
      )
    : new AgentError(
        "unavailable",
        `The AI service returned an error (${error.status}).`,
      );
}

const named = (error: AgentError, model: string) =>
  Object.assign(error, { model });

export function geminiAgent(
  key: string,
  model: string,
  timeout: number,
  settings?: Settings,
): AgentModel {
  const client = new GoogleGenAI({
    apiKey: key,
    httpOptions: { timeout, retryOptions: { attempts: 1 } },
  });
  return async ({ system, messages, tools, mustCall, signal }) => {
    const request = {
      model,
      contents: messages.map(toContent),
      config: {
        systemInstruction: system,
        tools: [{ functionDeclarations: tools.map(declare) }],
        toolConfig: {
          functionCallingConfig: mustCall
            ? {
                mode: FunctionCallingConfigMode.ANY,
                allowedFunctionNames: [mustCall],
              }
            : { mode: FunctionCallingConfigMode.AUTO },
        },
        ...(settings
          ? {
              thinkingConfig: { thinkingLevel: settings.thinkingLevel },
              maxOutputTokens: settings.maxOutputTokens,
            }
          : { temperature: 0.2, maxOutputTokens: 4000 }),
        abortSignal: signal,
        // Each request is counted, so the library must not send more itself.
        automaticContinuation: false,
      },
    };
    let response;
    try {
      response = await client.models.generateContent(request);
    } catch (error) {
      signal.throwIfAborted();
      throw named(failure(error, model), model);
    }
    // The same request would be blocked every time, so the run ends here.
    if (response.promptFeedback?.blockReason)
      throw named(
        new AgentError(
          "invalid_output",
          "Google's safety check refused this request.",
        ),
        model,
      );
    const content = response.candidates?.[0]?.content;
    const parts = content?.parts ?? [];
    return {
      calls: parts.flatMap(({ functionCall }) =>
        functionCall
          ? [
              {
                ...(functionCall.id !== undefined && { id: functionCall.id }),
                name: functionCall.name ?? "",
                args: functionCall.args ?? {},
              },
            ]
          : [],
      ),
      raw: parts.length ? content : undefined,
      tokens: response.usageMetadata?.totalTokenCount ?? 0,
    };
  };
}

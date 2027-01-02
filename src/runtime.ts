import "dotenv/config";
import { resolve } from "node:path";
import { JsonStore, MongoStore } from "./store.js";
import { createApp } from "./app.js";
import {
  geminiInterviewProvider,
  geminiTranscriber,
  openAIInterviewProvider,
} from "./interview-provider.js";
import { geminiAgent, WRITER } from "./code/gemini-agent.js";

export function limitsFrom(env: NodeJS.ProcessEnv) {
  const share = (value: string | undefined, fallback: number) =>
    Math.min(500, Math.max(1, Number(value) || fallback));
  // For the new names, 0 closes the share.
  const newShare = (value: string | undefined, fallback: number) => {
    const given = value?.trim() ? Number(value) : NaN;
    return Number.isInteger(given) && given >= 0
      ? Math.min(500, given)
      : fallback;
  };
  return {
    // The live server still has the old name set.
    globalDailyLimit: newShare(
      env.AI_PRACTICE_DAILY_LIMIT,
      share(env.AI_GLOBAL_DAILY_LIMIT, 18),
    ),
    // One round with code and its 6 recordings.
    codeDailyLimit: newShare(env.AI_CODE_DAILY_LIMIT, 18),
    writerDailyLimit: newShare(env.AI_WRITER_DAILY_LIMIT, 16),
    writerBackup: env.WRITER_BACKUP === "true",
    codeQuestions: env.CODE_QUESTIONS === "true",
    githubToken: env.GITHUB_TOKEN?.trim() || undefined,
  };
}

// What runs live practice rounds. A round is prepared after its reply is sent,
// so there is none where a function stops at the reply.
export function interviewerFrom(
  env: NodeJS.ProcessEnv,
  timeout: number,
  serverless: boolean,
) {
  const key = env.GEMINI_API_KEY;
  if (serverless || env.AI_PROVIDER !== "gemini" || !key) return undefined;
  const readerName = env.GEMINI_MODEL ?? "gemini-3.5-flash-lite";
  const writerName = env.GEMINI_WRITER_MODEL || WRITER.model;
  const reader = {
    name: readerName,
    model: geminiAgent(key, readerName, timeout),
  };
  const writer = {
    name: writerName,
    model: geminiAgent(key, writerName, WRITER.timeout, WRITER.settings),
  };
  return {
    reader,
    writer,
    backup: limitsFrom(env).writerBackup ? reader : null,
  };
}

export async function initializeRuntime(serverless = false) {
  if (serverless && process.env.STORE !== "mongo")
    throw new Error("Serverless deployment requires MongoDB storage.");
  const production = process.env.NODE_ENV === "production" || serverless;
  const demo = process.env.DEMO_MODE === "true";
  const useMongo = process.env.STORE === "mongo";
  if (!useMongo && !demo)
    throw new Error("MongoDB is required outside explicit demo mode.");
  if (demo && ["openai", "gemini"].includes(process.env.AI_PROVIDER ?? "demo"))
    throw new Error(
      "Public synthetic demo mode cannot spend provider credits.",
    );
  if (useMongo && !process.env.MONGODB_URL)
    throw new Error("MONGODB_URL required");
  const store = useMongo
    ? await new MongoStore(
        process.env.MONGODB_URL!,
        process.env.MONGODB_DB ?? "interview_lab_v1",
      ).init()
    : await new JsonStore(
        process.env.DEMO_FILE ?? ".data/interview-demo.json",
      ).init();
  if (store instanceof MongoStore) await store.migrate();
  const provider = process.env.AI_PROVIDER ?? "demo";
  if (!["demo", "gemini", "openai"].includes(provider))
    throw new Error("AI_PROVIDER must be demo, gemini, or openai.");
  const live = provider !== "demo";
  if (provider === "gemini" && !process.env.GEMINI_API_KEY)
    throw new Error("GEMINI_API_KEY required");
  if (provider === "openai" && !process.env.OPENAI_API_KEY)
    throw new Error("OPENAI_API_KEY required");
  // fetch trims header values, so a padded secret would never match.
  const proxySecret = process.env.PROXY_SECRET?.trim() || undefined;
  // Without the secret no visitor's country is known, so nobody gets live AI.
  if (production && live && !proxySecret)
    console.log(
      JSON.stringify({ event: "live_ai_blocked", reason: "no_proxy_secret" }),
    );
  const timeout = Math.min(
    30000,
    Math.max(1000, Number(process.env.AI_TIMEOUT_MS) || 25000),
  );
  const app = createApp(store, {
    ...limitsFrom(process.env),
    webRoot:
      !serverless && process.env.WEB_DIST
        ? resolve(process.env.WEB_DIST)
        : undefined,
    origin:
      process.env.APP_ORIGIN ?? process.env.URL ?? "http://localhost:5174",
    production,
    demo,
    mode: live ? "live" : "demo",
    dailyLimit: Math.min(
      50,
      Math.max(1, Number(process.env.AI_DAILY_LIMIT) || 10),
    ),
    timeout,
    proxySecret,
    interviewer: interviewerFrom(process.env, timeout, serverless),
    provider:
      provider === "gemini"
        ? "Gemini"
        : provider === "openai"
          ? "OpenAI"
          : "Local demo",
    transcribe:
      provider === "gemini"
        ? geminiTranscriber(
            process.env.GEMINI_API_KEY!,
            process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite",
            timeout,
          )
        : undefined,
    interviewGenerate:
      provider === "gemini"
        ? geminiInterviewProvider(
            process.env.GEMINI_API_KEY!,
            process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite",
            timeout,
          )
        : provider === "openai"
          ? openAIInterviewProvider(
              process.env.OPENAI_API_KEY!,
              process.env.OPENAI_MODEL ?? "gpt-4o-mini",
              timeout,
            )
          : undefined,
  });

  return { app, store, live, useMongo };
}

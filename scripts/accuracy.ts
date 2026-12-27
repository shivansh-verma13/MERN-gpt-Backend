import "dotenv/config";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { geminiAgent } from "../src/code/gemini-agent.js";
import { fetchSnapshot } from "../src/code/github.js";
import {
  checkCases,
  explain,
  fingerprint,
  LabError,
  loadMarks,
  printable,
  readCases,
  readCommand,
  readResults,
  runAccuracy,
  score,
  scoreText,
} from "./code-lab.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const print = (text: string) => console.log(printable(text));
const load = (address: string) =>
  fetchSnapshot(address, { signal: AbortSignal.timeout(120_000) });

async function main(): Promise<boolean> {
  const command = readCommand(process.argv.slice(2));
  const casesText = await readFile(
    join(root, "evals/code-interviewer.json"),
    "utf8",
  );
  const cases = readCases(casesText);
  if (command.mode === "check-cases") return checkCases(cases, load, print);

  const modelName = process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite";
  const source = join(root, "src/code");
  const code = await Promise.all(
    (await readdir(source)).map(async (path) => ({
      path,
      text: await readFile(join(source, path), "utf8"),
    })),
  );
  const run = fingerprint(modelName, casesText, code);
  const dir = join(root, "evals/results", run);
  print(`Run ${run} with ${modelName}`);

  if (command.mode === "score") {
    const units = await readResults(dir, cases, modelName);
    const scored = score(cases, units, await loadMarks(dir, units));
    print(scoreText(scored));
    return scored.status === "PASS";
  }

  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new LabError("Set GEMINI_API_KEY first, as for the app.");
  const timeout = Math.min(
    30000,
    Math.max(1000, Number(process.env.AI_TIMEOUT_MS) || 25000),
  );
  return runAccuracy({
    cases,
    dir,
    model: geminiAgent(key, modelName, timeout),
    modelName,
    maxRequests: command.maxRequests,
    load,
    clock: { now: Date.now, sleep },
    print,
  });
}

try {
  if (!(await main())) process.exitCode = 1;
} catch (error) {
  print(explain(error));
  process.exitCode = 1;
}

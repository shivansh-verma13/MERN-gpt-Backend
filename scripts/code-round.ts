import "dotenv/config";
import { createInterface } from "node:readline";
import { geminiAgent } from "../src/code/gemini-agent.js";
import { fetchSnapshot } from "../src/code/github.js";
import { explain, LabError, playRound, printable } from "./code-lab.js";

const print = (text: string) => console.log(printable(text));

async function main() {
  const [address, ...more] = process.argv.slice(2);
  if (!address || more.length)
    throw new LabError(
      "Use: npm run code-round -- https://github.com/owner/repo",
    );
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new LabError("Set GEMINI_API_KEY first, as for the app.");
  const timeout = Math.min(
    30000,
    Math.max(1000, Number(process.env.AI_TIMEOUT_MS) || 25000),
  );

  print("Reading the repo from GitHub");
  const snapshot = await fetchSnapshot(address, {
    signal: AbortSignal.timeout(120_000),
  });
  const input = createInterface({ input: process.stdin });
  const lines = input[Symbol.asyncIterator]();
  try {
    await playRound({
      snapshot,
      model: geminiAgent(
        key,
        process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite",
        timeout,
      ),
      nextLine: async () => {
        const { done, value } = await lines.next();
        return done ? null : value;
      },
      print,
      signal: new AbortController().signal,
    });
  } finally {
    input.close();
  }
}

try {
  await main();
} catch (error) {
  print(explain(error));
  process.exitCode = 1;
}

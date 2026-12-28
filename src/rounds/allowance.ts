import type { Config } from "../app.js";
import type { Store } from "../types.js";
import type { CodeRound } from "./types.js";

// What one round sets aside before it starts.
export const CODE_ROUND_REQUESTS = 12;
export const PLAIN_ROUND_REQUESTS = 5;

export type Limits = Pick<
  Config,
  "dailyLimit" | "globalDailyLimit" | "codeDailyLimit" | "writerDailyLimit"
>;

// The same name the older practice calls count under.
const PRACTICE = "__provider_budget";
const CODE = "__code_budget";
const WRITER = "__writer_budget";
const codeRound = (ownerId: string) => `__code_round:${ownerId}`;

export function createAllowance(store: Store, limits: Limits) {
  const {
    dailyLimit,
    globalDailyLimit = 18,
    codeDailyLimit = 12,
    writerDailyLimit = 16,
  } = limits;
  return {
    // Takes everything a round needs, or nothing, and says which limit is full.
    async startRound(
      ownerId: string,
      day: string,
      hasCode: boolean,
    ): Promise<"ok" | "account" | "site" | "writer"> {
      const steps = hasCode
        ? ([
            ["account", codeRound(ownerId), 1, 1],
            ["site", CODE, CODE_ROUND_REQUESTS, codeDailyLimit],
            ["writer", WRITER, 1, writerDailyLimit],
          ] as const)
        : ([
            ["account", ownerId, PLAIN_ROUND_REQUESTS, dailyLimit],
            ["site", PRACTICE, PLAIN_ROUND_REQUESTS, globalDailyLimit],
          ] as const);
      const taken: { key: string; amount: number }[] = [];
      const undo = async () => {
        for (const { key, amount } of taken)
          await store.giveBack(key, day, amount);
      };
      try {
        for (const [name, key, amount, limit] of steps) {
          if (!(await store.reserveMany(key, day, amount, limit))) {
            await undo();
            return name;
          }
          taken.push({ key, amount });
        }
      } catch (error) {
        await undo();
        throw error;
      }
      return "ok";
    },
    // Gives back what was set aside and never sent. Lowering the saved amount
    // to what was sent, only if nobody else has saved the round since, is what
    // makes this happen once.
    async settle(round: CodeRound) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const saved = await store.get("code_rounds", round.id);
        if (!saved) return;
        const { day, amount, sent } = saved.reserved;
        const unused = amount - sent;
        if (unused <= 0) return;
        const patch = {
          reserved: { day, amount: sent, sent },
          version: saved.version + 1,
        };
        if (
          !(await store.update(
            "code_rounds",
            saved.id,
            { version: saved.version },
            patch,
          ))
        )
          continue;
        // A caller holding the latest copy can go on saving with it.
        if (round.version === saved.version) Object.assign(round, patch);
        if (saved.repo) {
          await store.giveBack(CODE, day, unused);
          // The writer is only asked once the leads from reading are saved.
          if (saved.leads === null) await store.giveBack(WRITER, day, 1);
        } else {
          await store.giveBack(saved.ownerId, day, unused);
          await store.giveBack(PRACTICE, day, unused);
        }
        return;
      }
    },
    // Lets the account start another code round that day.
    async giveRoundBack(ownerId: string, day: string) {
      await store.giveBack(codeRound(ownerId), day, 1);
    },
  };
}

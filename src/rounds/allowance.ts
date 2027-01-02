import type { Config } from "../app.js";
import type { Store } from "../types.js";
import type { CodeRound } from "./types.js";

// What one round sets aside before it starts: with code questions, with a repo
// only used to check the résumé, and without a repo. Only a round with code
// questions has a writer's request.
export const CODE_ROUND_REQUESTS = 12;
export const CHECKED_ROUND_REQUESTS = 10;
export const PLAIN_ROUND_REQUESTS = 5;
export const WRITER_REQUESTS = 1;

export const roundLimit = (hasRepo: boolean, codeQuestions: boolean) =>
  !hasRepo
    ? PLAIN_ROUND_REQUESTS
    : codeQuestions
      ? CODE_ROUND_REQUESTS
      : CHECKED_ROUND_REQUESTS;

// A saved round keeps the size it was made with, whatever the setting is now.
// One saved before that was kept has code questions if it has a repo.
export const limitOf = ({
  repo,
  requestLimit,
}: Pick<CodeRound, "repo" | "requestLimit">) =>
  requestLimit ?? roundLimit(repo !== null, true);
// False only for a round made to check a résumé against a repo.
export const asksCode = (row: Pick<CodeRound, "repo" | "requestLimit">) =>
  limitOf(row) !== CHECKED_ROUND_REQUESTS;

export type Limits = Pick<
  Config,
  | "dailyLimit"
  | "globalDailyLimit"
  | "codeDailyLimit"
  | "writerDailyLimit"
  | "codeQuestions"
>;
export type Reservation = "ok" | "account" | "site" | "writer";

// The same name the older practice calls count under.
const PRACTICE = "__provider_budget";
const CODE = "__code_budget";
const WRITER = "__writer_budget";
const codeRound = (ownerId: string) => `__code_round:${ownerId}`;

// One total to take from: which limit it is, its key, how much, and the limit.
type Step = readonly [Exclude<Reservation, "ok">, string, number, number];
type Entry = { key: string; amount: number };

export function createAllowance(store: Store, limits: Limits) {
  const {
    dailyLimit,
    globalDailyLimit = 18,
    // One round with code and its 6 recordings.
    codeDailyLimit = 18,
    writerDailyLimit = 16,
    codeQuestions = false,
  } = limits;

  // The share everyone draws on comes last, so nothing can fail once it is taken.
  const startSteps = (ownerId: string, hasCode: boolean): Step[] =>
    hasCode
      ? [
          ["account", codeRound(ownerId), 1, 1],
          [
            "writer",
            WRITER,
            codeQuestions ? WRITER_REQUESTS : 0,
            writerDailyLimit,
          ],
          ["site", CODE, roundLimit(true, codeQuestions), codeDailyLimit],
        ]
      : [
          ["account", ownerId, PLAIN_ROUND_REQUESTS, dailyLimit],
          ["site", PRACTICE, PLAIN_ROUND_REQUESTS, globalDailyLimit],
        ];
  // The account's one code round a day is not taken again.
  const moreSteps = (
    ownerId: string,
    hasCode: boolean,
    { main, writer }: { main: number; writer: number },
  ): Step[] => {
    const forWriter: Step = ["writer", WRITER, writer, writerDailyLimit];
    return hasCode
      ? [forWriter, ["site", CODE, main, codeDailyLimit]]
      : [
          ["account", ownerId, main, dailyLimit],
          forWriter,
          ["site", PRACTICE, main, globalDailyLimit],
        ];
  };

  // Tries every entry on its own, once, so one failure cannot lose the others.
  const giveAll = (day: string, entries: Entry[]) =>
    Promise.allSettled(
      entries
        .filter(({ amount }) => amount > 0)
        .map(({ key, amount }) => store.giveBack(key, day, amount)),
    );
  async function giveAllOrThrow(day: string, entries: Entry[]) {
    for (const result of await giveAll(day, entries))
      if (result.status === "rejected") throw result.reason;
  }
  const entriesOf = (steps: Step[]) =>
    steps.map(([, key, amount]) => ({ key, amount }));

  // Undoes what a refusal or a fault leaves behind. A key can hold an account
  // id, so only the share is named.
  async function undo(day: string, steps: Step[]) {
    const given = steps.filter(([, , amount]) => amount > 0);
    const results = await giveAll(day, entriesOf(given));
    for (const [index, { status }] of results.entries())
      if (status === "rejected")
        console.log(
          JSON.stringify({
            event: "give_back_failed",
            share: given[index][0],
          }),
        );
  }

  // Takes every step or none of them.
  async function take(day: string, steps: Step[]): Promise<Reservation> {
    const taken: Step[] = [];
    let refused: Reservation = "ok";
    try {
      for (const step of steps) {
        const [name, key, amount, limit] = step;
        if (!amount) continue;
        if (!(await store.reserveMany(key, day, amount, limit))) {
          refused = name;
          break;
        }
        taken.push(step);
      }
    } catch (error) {
      await undo(day, taken);
      throw error;
    }
    if (refused !== "ok") await undo(day, taken);
    return refused;
  }

  const unsent = ({
    amount,
    sent,
    writerAmount,
    writerSent,
  }: CodeRound["reserved"]) => ({
    main: Math.max(0, amount - sent),
    writer: Math.max(0, writerAmount - writerSent),
  });

  // Gives back what was set aside and never sent. Lowering the saved amounts to
  // what was sent, only if nobody else has saved the round since, is what makes
  // this happen once. Nothing is done for a round that has passed to another
  // job or, with `unchanged`, was saved since the caller read it. False then,
  // and when the round is gone.
  async function settle(
    round: Pick<CodeRound, "id" | "jobId" | "version">,
    { unchanged = false } = {},
  ) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const saved = await store.get("code_rounds", round.id);
      if (
        !saved ||
        saved.jobId !== round.jobId ||
        (unchanged && saved.version !== round.version)
      )
        return false;
      const { main, writer } = unsent(saved.reserved);
      if (!main && !writer) return true;
      const patch = {
        reserved: {
          ...saved.reserved,
          amount: saved.reserved.amount - main,
          writerAmount: saved.reserved.writerAmount - writer,
        },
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
      await giveAllOrThrow(saved.reserved.day, [
        ...(saved.repo
          ? [{ key: CODE, amount: main }]
          : [
              { key: saved.ownerId, amount: main },
              { key: PRACTICE, amount: main },
            ]),
        { key: WRITER, amount: writer },
      ]);
      return true;
    }
    throw new Error(
      "The round kept changing, so its unused AI requests were not given back.",
    );
  }

  return {
    // Takes everything a round needs, or nothing, and says which limit is full.
    startRound(ownerId: string, day: string, hasCode: boolean) {
      return take(day, startSteps(ownerId, hasCode));
    },
    // Undoes a start whose round could not be saved. Call it once.
    cancelStart(ownerId: string, day: string, hasCode: boolean) {
      return giveAllOrThrow(day, entriesOf(startSteps(ownerId, hasCode)));
    },
    // Sets aside more for a saved round and records it there. On a new day the
    // old day is settled first.
    async reserveMore(
      round: CodeRound,
      day: string,
      more: { main: number; writer: number },
    ): Promise<Reservation> {
      const owner = round.jobId;
      const load = async () => {
        const saved = await store.get("code_rounds", round.id);
        if (!saved) throw new Error("The round is not saved.");
        if (saved.jobId !== owner)
          throw new Error("The round has passed to another job.");
        return saved;
      };
      const first = await load();
      if (first.reserved.day !== day) await settle(round);
      const steps = moreSteps(first.ownerId, first.repo !== null, more);
      const refused = await take(day, steps);
      if (refused !== "ok") return refused;
      // Stays false once the round may have recorded what was taken.
      let giveBack = true;
      try {
        for (let attempt = 0; attempt < 5; attempt++) {
          const saved = await load();
          const sameDay = saved.reserved.day === day;
          const left = unsent(saved.reserved);
          if (!sameDay && (left.main || left.writer)) {
            await settle(round);
            continue;
          }
          const before = sameDay
            ? saved.reserved
            : { day, amount: 0, sent: 0, writerAmount: 0, writerSent: 0 };
          const patch = {
            reserved: {
              ...before,
              amount: before.amount + more.main,
              writerAmount: before.writerAmount + more.writer,
            },
            version: saved.version + 1,
          };
          let written;
          try {
            written = await store.update(
              "code_rounds",
              saved.id,
              { version: saved.version },
              patch,
            );
          } catch (error) {
            // Only an unchanged round shows for certain that nothing was saved.
            const now = await store
              .get("code_rounds", saved.id)
              .catch(() => null);
            giveBack = now?.version === saved.version;
            throw error;
          }
          if (!written) continue;
          // A caller holding an older copy is brought fully up to date.
          if (round.version !== saved.version) Object.assign(round, saved);
          Object.assign(round, patch);
          return "ok";
        }
        throw new Error(
          "The round kept changing, so no more AI requests were set aside.",
        );
      } catch (error) {
        if (giveBack) await undo(day, steps);
        throw error;
      }
    },
    settle,
    // Lets the account start another code round that day.
    async giveRoundBack(ownerId: string, day: string) {
      await store.giveBack(codeRound(ownerId), day, 1);
    },
  };
}

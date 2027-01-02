import type { Response } from "express";
import { HttpError, type Config } from "../app.js";
import { AgentError, Budget, type AgentModel } from "../code/agent.js";
import {
  checkAnswer,
  type CheckedAnswer,
  type Round,
} from "../code/interviewer.js";
import { RepoError } from "../code/types.js";
import { demoReview } from "../interview.js";
import type { Store } from "../types.js";
import { limitOf, type createAllowance } from "./allowance.js";
import { checkClaim } from "./claims.js";
import { coachAnswer } from "./coach.js";
import type { Recorder } from "./record.js";
import type { Clock, createRepos } from "./repos.js";
import {
  countSend,
  metered,
  setAside,
  Stop,
  Superseded,
  unlessAborted,
  type Share,
} from "./sending.js";
import type { CodeRound, Coaching, Kind } from "./types.js";

// The most requests an answer of each kind may use.
const MOST: Record<Kind, number> = { code: 2, connect: 3, resume: 1, role: 1 };
// A whole answer. The website's proxy waits 55 seconds.
export const ANSWER_MS = 50_000;
// The recordings that each question of a live round may have written out.
const MAX_RECORDINGS = 2;
const ATTEMPTS = 5;

export const changed = () =>
  new HttpError(409, "This round changed. Reload and try again.", "changed");

export function limitReached(
  limit: "account" | "site" | "writer",
  now: number,
) {
  const what = {
    account: "You have used your AI practice for today.",
    site: "Today's shared AI requests are used up.",
    writer: "Today's shared AI requests for writing questions are used up.",
  }[limit];
  const midnight = new Date(now);
  midnight.setUTCHours(24, 0, 0, 0);
  return new HttpError(429, `${what} Try again after the reset.`, "limit", {
    limit,
    resetsAt: midnight.toISOString(),
  });
}

// Feedback without AI, from the same simple rubric as the older practice.
export function plainCoaching(answer: string): Coaching {
  const { evidence, improvements } = demoReview(answer, false);
  return {
    worked: evidence.map(({ quote, observation }) => ({
      quote,
      why: observation,
    })),
    missing: improvements,
    stronger: null,
  };
}

// One request ran out of its own time. It was sent, so unlike a busy reply it
// counts, and a check already received is still used.
class TimedOut extends AgentError {
  constructor() {
    super("invalid_output", "The request took too long.");
  }
}

// What the requests and recordings of a round come to. Only another call's
// sending, or another answer, changes these while this one holds the round.
const counts = (row: CodeRound) => ({
  used: row.requestsUsed,
  answers: row.answers.length,
  recordings: String(row.recordings ?? []),
  day: row.reserved.day,
  sent: row.reserved.sent,
});

// Throws once another call has sent or saved since `keep` was last called. A
// report, a rating or an event changes none of this.
function holding(row: CodeRound) {
  let seen = counts(row);
  return {
    keep() {
      seen = counts(row);
    },
    check() {
      const now = counts(row);
      if (
        now.used !== seen.used ||
        now.answers !== seen.answers ||
        now.recordings !== seen.recordings ||
        // What was sent starts again on a new day.
        (now.day === seen.day && now.sent !== seen.sent)
      )
        throw changed();
    },
  };
}

// Every message is our own: none of an error's words are passed on.
function replyFor(error: unknown, aborted: boolean, now: number) {
  if (error instanceof HttpError) return error;
  const lost = "Your answer was not saved.";
  if (error instanceof Superseded) return changed();
  if (error instanceof Stop && error.reason.endsWith("_limit")) {
    const limit = error.reason.slice(0, -"_limit".length);
    return limitReached(limit as "account" | "site" | "writer", now);
  }
  if (aborted || error instanceof TimedOut)
    return new HttpError(504, `The check took too long. ${lost}`, "timeout");
  if (error instanceof RepoError || error instanceof Stop)
    return new HttpError(
      502,
      `The repo could not be read again just now. ${lost}`,
      "repo_unavailable",
    );
  const [status, message, code] =
    error instanceof AgentError
      ? {
          unavailable: [503, "The AI is busy just now.", "ai_busy"] as const,
          quota: [503, "The AI's limit has been reached.", "ai_quota"] as const,
          invalid_output: [
            502,
            "The AI could not give usable feedback.",
            "ai_unusable",
          ] as const,
          budget: [
            409,
            "This round has no AI requests left.",
            "no_requests",
          ] as const,
        }[error.code]
      : ([502, "The answer could not be checked.", "ai_failed"] as const);
  return new HttpError(status, `${message} ${lost}`, code);
}

// The same, for a recording that was never sent.
function recordingReplyFor(error: unknown, aborted: boolean, now: number) {
  const reply = replyFor(error, aborted, now);
  // These already say what happened.
  if (error instanceof HttpError || ["limit", "changed"].includes(reply.code!))
    return reply;
  return new HttpError(
    aborted ? 504 : 502,
    "Your recording could not be counted, so it was not written out. Record it again or type your answer.",
    aborted ? "timeout" : "transcription_failed",
  );
}

export function createAnswering({
  store,
  config,
  allowance,
  repos,
  record,
  clock,
}: {
  store: Store;
  config: Config;
  allowance: ReturnType<typeof createAllowance>;
  repos: ReturnType<typeof createRepos>;
  record: Recorder;
  clock: Clock;
}) {
  const today = () => new Date(clock.now()).toISOString().slice(0, 10);

  // Saves over the latest copy only, and keeps `row` up to date.
  async function tryWrite(row: CodeRound, patch: Partial<CodeRound>) {
    const changes = {
      ...structuredClone(patch),
      updatedAt: new Date(clock.now()).toISOString(),
      version: row.version + 1,
    };
    const { id, ownerId, version } = row;
    if (await store.update("code_rounds", id, { ownerId, version }, changes)) {
      Object.assign(row, changes);
      return true;
    }
    const latest = await store.get("code_rounds", id);
    if (!latest) throw new Superseded();
    Object.assign(row, latest);
    return false;
  }
  async function write(row: CodeRound, patch: () => Partial<CodeRound>) {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++)
      if (await tryWrite(row, patch())) return;
    throw changed();
  }

  // A round that stopped or was completed meanwhile gives back what was just set
  // aside for it.
  async function settleIfEnded(row: CodeRound) {
    if (row.status === "stopped" || row.status === "completed")
      await allowance.settle(row);
  }

  // Each single request has its own time, within the time of the whole answer.
  const timed =
    (model: AgentModel): AgentModel =>
    async (request) => {
      const limit = new AbortController();
      const cancel = clock.after(config.timeout, () =>
        limit.abort(new TimedOut()),
      );
      const signal = AbortSignal.any([request.signal, limit.signal]);
      try {
        return await unlessAborted(model({ ...request, signal }), signal);
      } finally {
        cancel();
      }
    };

  // A spoken answer takes one more from the same share as its round. It is not
  // one of the round's own requests. Returns a way to stop it counting against
  // the question's recordings.
  async function countSpoken(row: CodeRound, signal: AbortSignal) {
    const n = row.answers.length + 1;
    const held = holding(row);
    const recordings = () => row.recordings ?? [];
    const capped = () => {
      if (recordings().filter((each) => each === n).length >= MAX_RECORDINGS)
        throw new HttpError(
          409,
          "This question has had its recordings. Type your answer instead.",
          "recording_limit",
        );
    };
    capped();
    let counted = false;
    const giveBack = async () => {
      if (!counted) return;
      counted = false;
      await write(row, () => {
        const at = recordings().indexOf(n);
        return { recordings: recordings().filter((_, i) => i !== at) };
      });
    };
    // What the round may still send, and this recording. What an earlier one
    // set aside and never sent is used again.
    const more = () =>
      setAside(
        allowance,
        row,
        today(),
        { main: limitOf(row) - row.requestsUsed + 1, writer: 0 },
        false,
      );
    // Asked of every fresh copy, before anything more is counted on it.
    const open = () => {
      if (row.status !== "ready") throw new Superseded();
      held.check();
      capped();
    };
    try {
      open();
      await more();
      await countSend({
        share: "main",
        row,
        signal,
        check: open,
        short: (left, { day }) => day !== today() || left <= 0,
        reserve: more,
        state: () => ({ recordings: [...recordings(), n] }),
        write: async (patch) => {
          const saved = await tryWrite(row, patch);
          if (saved) held.keep();
          if (saved && patch.recordings) counted = true;
          return saved;
        },
        drop: () => new Superseded(),
      });
    } catch (error) {
      // It was never sent.
      await giveBack().catch(() => {});
      await settleIfEnded(row).catch(() =>
        console.log(JSON.stringify({ event: "settle_failed" })),
      );
      throw recordingReplyFor(error, signal.aborted, clock.now());
    }
    record.count("requests:transcribe");
    return giveBack;
  }

  // Checks or coaches the answer to question `n` of a ready round.
  async function check(
    res: Response,
    row: CodeRound,
    n: number,
    answer: string,
  ): Promise<{ checked: CheckedAnswer | null; coaching: Coaching | null }> {
    const models = config.interviewer;
    if (!models)
      throw new HttpError(
        503,
        "Live AI practice is unavailable just now.",
        "ai_unavailable",
      );
    const question = row.questions[n - 1];
    const limit = limitOf(row);
    const left = limit - row.requestsUsed;
    // Each later question keeps a request of its own.
    const later = row.questions.length - n;
    const room = Math.min(MOST[question.kind], left, Math.max(left - later, 1));
    if (room <= 0)
      throw new HttpError(
        409,
        "This round has no AI requests left, so this answer can't be checked.",
        "no_requests",
      );

    const budget = new Budget(row.requestsUsed + room);
    budget.used = row.requestsUsed;
    const spare = { left: row.spareLeft };
    const ledger = structuredClone(row.ledger);
    const state = () => ({
      requestsUsed: budget.used,
      spareLeft: spare.left,
      ledger,
    });

    const held = holding(row);
    // Saves what this answer has used, over its own counts only.
    async function count() {
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        held.check();
        if (await tryWrite(row, state())) return held.keep();
      }
      throw changed();
    }

    const controller = new AbortController();
    const { signal } = controller;
    let gone = false;
    const closed = () => {
      if (res.writableEnded || signal.aborted) return;
      gone = true;
      controller.abort();
    };
    res.on("close", closed);
    const cancel = clock.after(ANSWER_MS, () => controller.abort());
    const started = clock.now();
    let result = "ok";

    const meter = metered(budget, {
      onSend: (share: Share) =>
        countSend({
          share,
          row,
          signal,
          check() {
            if (row.status !== "ready" || row.answers.length !== n - 1)
              throw new Superseded();
            held.check();
          },
          short: (spare, { day }) => day !== today() || spare <= 0,
          // Everything the round may still send, this request included.
          reserve: () =>
            setAside(
              allowance,
              row,
              today(),
              { main: limit - budget.used + 1, writer: 0 },
              false,
            ),
          state,
          write: async (patch) => {
            const saved = await tryWrite(row, patch);
            if (saved) held.keep();
            return saved;
          },
          drop: () => new Superseded(),
        }),
      onSent: (model) => record.count(`requests:${model}`),
      onBusy: (model) => record.count(`busy:${model}`),
    });
    const model = meter.perRequest(
      meter.sending(
        { ...models.reader, model: timed(models.reader.model) },
        "main",
      ),
    );

    // Set when another call sent or saved meanwhile. This one then saves nothing.
    let lost = false;
    async function assess() {
      if (!question.code)
        return {
          checked: null,
          coaching: await coachAnswer(question, answer, {
            model,
            budget,
            spare,
            signal,
          }),
        };
      const round: Round = {
        snapshot: await repos(row, signal),
        ledger,
        budget,
        spare,
      };
      const run = question.kind === "connect" ? checkClaim : checkAnswer;
      return {
        checked: await run(round, question.code, answer, model, signal),
        coaching: null,
      };
    }

    let assessed;
    try {
      assessed = await assess();
    } catch (error) {
      const reply = replyFor(error, signal.aborted, clock.now());
      result = gone ? "left" : reply.code!;
      if (reply.code === "ai_failed")
        console.log(
          JSON.stringify({
            event: "answer_failed",
            type: (error as Error)?.name,
          }),
        );
      throw reply;
    } finally {
      cancel();
      res.off("close", closed);
      record.step(row.id, {
        step: "answer",
        model: models.reader.name,
        ms: clock.now() - started,
        result,
      });
      // What was used stays used, whether or not the answer is saved.
      const failed = (error: unknown) => {
        if (error instanceof HttpError) lost = true;
        else console.log(JSON.stringify({ event: "answer_count_failed" }));
      };
      // Settled even when another call has made this one's count out of date.
      await count().catch(failed);
      await settleIfEnded(row).catch(failed);
    }
    if (lost) throw changed();
    return assessed;
  }

  return { check, countSpoken };
}

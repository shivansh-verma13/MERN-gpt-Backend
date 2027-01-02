import { randomUUID } from "node:crypto";
import { AgentError } from "../code/agent.js";
import type { fetchSnapshot } from "../code/github.js";
import {
  readRepo,
  startRound,
  writeQuestions,
  type Round,
} from "../code/interviewer.js";
import { RepoError, type Snapshot } from "../code/types.js";
import type { Store } from "../types.js";
import { asksCode, createAllowance, limitOf } from "./allowance.js";
import { patient } from "./models.js";
import { planQuestions } from "./plan.js";
import { createRepos, realClock, type Clock, type Timer } from "./repos.js";
import {
  countSend,
  metered,
  setAside,
  Stop,
  Superseded,
  unlessAborted,
  type NamedModel,
  type Share,
} from "./sending.js";
import { kindsFor, type CodeRound, type RoundStatus } from "./types.js";

export type { Clock, NamedModel };

export const STALE_MS = 90_000,
  BEAT_MS = 20_000,
  MAX_JOB_MS = 300_000;
const BUSY_WAITS = [5000, 15_000];
const SWEEP_MS = 120_000;
const ENDED_SWEEP_MS = 3_600_000;
// Of the rounds that have ended, only the newest. The rest are older and have
// mostly been settled already.
const ENDED_SWEPT = 50;
const ATTEMPTS = 5;
const ACTIVE: RoundStatus[] = ["reading", "writing", "planning"];
type Stage = "reading" | "writing" | "planning";

// The repo itself is the trouble, so the round is not used up and a retry would
// only fail again.
const REFUSED = [
  "bad_url",
  "not_found",
  "branch_not_found",
  "folder_not_found",
  "too_big",
  "too_much_text",
  "too_little_code",
];
// And a round with no requests left for its answers can't get any back.
export const FINAL: readonly string[] = [...REFUSED, "budget"];

export type JobEvent = { roundId: string } & (
  | { type: "sent" | "busy" | "backup"; model: string }
  | { type: "step"; step: Stage; ms: number; result: string }
  | { type: "ready" | "refused_quote" }
  | { type: "stopped"; reason: string }
);
export type JobDeps = {
  store: Store;
  allowance: ReturnType<typeof createAllowance>;
  models: {
    // Reads the repo and plans the questions.
    reader: NamedModel;
    writer: NamedModel;
    // Writes when the writer stays busy. It counts in the main share.
    backup: NamedModel | null;
  };
  githubToken?: string;
  fetchSnapshot?: typeof fetchSnapshot;
  // Given when the answers download through it too.
  repos?: ReturnType<typeof createRepos>;
  clock?: Clock;
  onEvent?: (event: JobEvent) => void;
};

// A retry that came while the round's last job was still here.
export class StillRunning extends Error {}

export function shownStatus(round: CodeRound, now: number): RoundStatus {
  return ACTIVE.includes(round.status) &&
    now - Date.parse(round.beatAt) > STALE_MS
    ? "stopped"
    : round.status;
}

const log = (event: string, fields: object) =>
  console.log(JSON.stringify({ event, ...fields }));

function reasonFor(error: unknown, writing: boolean) {
  if (error instanceof Stop) return error.reason;
  if (error instanceof RepoError) return error.code;
  if (!(error instanceof AgentError)) return "error";
  return {
    unavailable: writing ? "writer_busy" : "ai_busy",
    quota: "ai_quota",
    invalid_output: "ai_unusable",
    budget: "budget",
  }[error.code];
}

export function createJobs(deps: JobDeps) {
  const {
    store,
    allowance,
    models,
    githubToken,
    clock = realClock,
    onEvent,
  } = deps;
  const snapshotFor =
    deps.repos ??
    createRepos({
      store,
      githubToken,
      fetchSnapshot: deps.fetchSnapshot,
      clock,
    });
  // `retry` is set while a retry has not yet saved the round.
  type Job = { done: Promise<void>; retry: Promise<void> | null };
  const running = new Map<string, Job>();

  const emit = (event: JobEvent) => {
    try {
      onEvent?.(event);
    } catch {
      log("job_event_failed", { type: event.type });
    }
  };
  const at = () => new Date(clock.now()).toISOString();

  async function work(id: string, again: boolean, saved: () => void) {
    const found = await store.get("code_rounds", id);
    if (!found) return;
    // The latest saved copy, as far as this job knows.
    const row = found;
    // Written on the round, which is how a job knows that it is still its own.
    const jobId = randomUUID();
    let claimed = false;

    const controller = new AbortController();
    const { signal } = controller;
    // Calls off whatever is in flight.
    const drop = () => {
      const gone = new Superseded();
      controller.abort(gone);
      return gone;
    };
    const reload = async () => {
      const latest = await store.get("code_rounds", id);
      if (!latest || (claimed && latest.jobId !== jobId)) throw drop();
      Object.assign(row, latest);
    };
    // False when someone else saved first. The round is then read again.
    const tryWrite = async (patch: Partial<CodeRound>) => {
      const changes = {
        ...structuredClone(patch),
        beatAt: at(),
        updatedAt: at(),
        version: row.version + 1,
      };
      if (
        await store.update("code_rounds", id, { version: row.version }, changes)
      ) {
        Object.assign(row, changes);
        return true;
      }
      await reload();
      return false;
    };

    // As the round was made, whatever the setting is now.
    const asks = asksCode(row);
    // Whether it has a writing stage.
    const writes = row.repo !== null && asks;
    // Where to take the round up from what it already holds.
    const needed = () =>
      kindsFor(row.input, asks).filter((kind) => kind === "code").length;
    const nextStage = (): Stage => {
      if (!row.repo) return "planning";
      if (!writes) return row.leads ? "planning" : "reading";
      if (needed() && row.codeQuestions.length >= needed()) return "planning";
      return row.leads ? "writing" : "reading";
    };
    // Asked again after each reread, so that the loser of a race stops.
    const claimable = () =>
      again
        ? shownStatus(row, clock.now()) === "stopped" &&
          !(row.status === "stopped" && FINAL.includes(row.stopReason ?? ""))
        : ACTIVE.includes(row.status) && row.jobId === null;
    let first: Stage = "planning";
    let before: Partial<CodeRound> = {};
    for (let attempt = 0; !claimed; attempt++) {
      if (!claimable()) return;
      if (attempt === ATTEMPTS) throw new Error("The round kept changing.");
      first = nextStage();
      before = { status: "stopped", stopReason: row.stopReason };
      claimed = await tryWrite({ jobId, status: first, stopReason: null });
    }

    // The round as the interviewer works on it. Its snapshot comes when needed.
    const round: Round = startRound(null as unknown as Snapshot);
    round.ledger = structuredClone(row.ledger);
    round.budget.limit = limitOf(row);
    round.budget.used = row.requestsUsed;
    round.spare.left = row.spareLeft;
    const steps = [...row.steps];
    let leads = row.leads;
    let codeQuestions = row.codeQuestions;
    let questions = row.questions;
    let stage: Stage = "planning";
    const writing = () => stage === "writing";
    // One write at a time, or the job would race against itself.
    let tail: Promise<unknown> = Promise.resolve();
    const inTurn = <T>(step: () => Promise<T>) => {
      const next = tail.then(step);
      tail = next.catch(() => {});
      return next;
    };
    const state = () => ({
      requestsUsed: round.budget.used,
      spareLeft: round.spare.left,
      ledger: round.ledger,
      steps,
      leads,
      codeQuestions,
      questions,
    });
    const stillOurs = () => {
      if (!ACTIVE.includes(row.status) || row.jobId !== jobId) throw drop();
    };
    const save = (patch: () => Partial<CodeRound>) =>
      inTurn(async () => {
        for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
          stillOurs();
          if (await tryWrite(patch())) return;
        }
        throw new Error("The round kept changing.");
      });

    // Sets aside all that the round may still send, its answers included, so that
    // a person is not cut off between questions. `next` is the share of the
    // request about to go.
    function reserve(next: Share | null) {
      // The request about to go is in budget.used already. A writer's one needs
      // a main request too if the backup has to stand in for it.
      const coming =
        next === "main" || (next === "writer" && models.backup) ? 1 : 0;
      // The round's own limit, which the reading holds below for a while.
      const main = limitOf(row) - round.budget.used + coming;
      const writer =
        next === "writer" || (writes && stage === "reading") ? 1 : 0;
      // The reading can go on: the backup will do the writing.
      return setAside(
        allowance,
        row,
        at().slice(0, 10),
        { main, writer },
        next === "main" && models.backup !== null,
      );
    }

    const meter = metered(round.budget, {
      onSend: (share) =>
        inTurn(() =>
          countSend({
            share,
            row,
            signal,
            check: stillOurs,
            short: (left) => left <= 0,
            reserve,
            state,
            write: tryWrite,
            drop,
          }),
        ),
      onSent(model, backup) {
        emit({ roundId: id, type: "sent", model });
        if (backup) emit({ roundId: id, type: "backup", model });
      },
      onBusy: (model) => emit({ roundId: id, type: "busy", model }),
    });
    const { sending, perRequest } = meter;

    const sleep = (ms: number) => {
      let cancel = () => {};
      const slept = new Promise<void>((resolve) => {
        cancel = clock.after(ms, resolve);
      });
      return unlessAborted(slept, signal).finally(() => cancel());
    };
    const reader = perRequest(sending(models.reader, "main"));
    const backup = models.backup && sending(models.backup, "main", true);
    const primary = patient(sending(models.writer, "writer"), {
      waits: BUSY_WAITS,
      backup,
      sleep,
    });
    // A writer's share that is full is no different from a writer that is busy.
    const writer = perRequest(async (request) => {
      try {
        return await primary(request);
      } catch (error) {
        const full = error instanceof Stop && error.reason === "writer_limit";
        if (!full || !backup) throw error;
        return backup(request);
      }
    });
    const onStep = (text: string) => void steps.push({ text, at: at() });

    // Does one stage and saves what it made, with the status that comes next.
    async function step(name: Stage, run: () => Promise<Partial<CodeRound>>) {
      stage = name;
      const started = clock.now();
      const report = (result: string) =>
        emit({
          roundId: id,
          type: "step",
          step: name,
          ms: clock.now() - started,
          result,
        });
      try {
        const next = await run();
        await save(() => ({ ...state(), ...next }));
      } catch (error) {
        if (!(error instanceof Superseded)) report(reasonFor(error, writing()));
        throw error;
      }
      report("ok");
    }

    let remaining = MAX_JOB_MS;
    let since = 0;
    let stopTimer = () => {};
    const timer: Timer = {
      pause() {
        stopTimer();
        remaining -= clock.now() - since;
      },
      resume() {
        since = clock.now();
        stopTimer = clock.after(remaining, () =>
          controller.abort(new Stop("too_slow")),
        );
      },
    };
    timer.resume();
    let cancelBeat = () => {};
    const beat = () => {
      cancelBeat = clock.after(BEAT_MS, () => {
        // A save that fails only leaves the last beat in place.
        save(() => ({})).catch(() => {});
        beat();
      });
    };

    // A round is never ready without a request for each of its answers.
    const room = (stages: number) => {
      const answers = questions.length || kindsFor(row.input, asks).length;
      if (round.budget.limit - round.budget.used < stages + answers)
        throw new Stop("budget");
    };
    // Outside the handling below, so that a retry that fails says so.
    if (again) {
      try {
        // Whatever the last job set aside and never sent.
        await allowance.settle(row);
      } catch (error) {
        await tryWrite(before).catch(() => {});
        stopTimer();
        throw error;
      }
      saved();
    }

    try {
      beat();
      // A retry sends nothing unless the stages ahead of it and the answers fit.
      if (again) {
        // A reading takes at least two requests: to open a file, and to submit.
        const stages = { reading: writes ? 4 : 3, writing: 2, planning: 1 };
        room(questions.length ? 0 : stages[first]);
      }

      if (!questions.length) {
        if (first !== "planning") {
          round.snapshot = await snapshotFor(row, signal, timer);
          const { owner, repo, sha, folder } = round.snapshot;
          await save(() => ({
            repo: { owner, name: repo, sha, folder },
          }));
        }
        if (first === "reading")
          await step("reading", async () => {
            // It is not offered what must follow: the writing and planning,
            // and the answers.
            const { limit } = round.budget;
            const after = (writes ? 2 : 1) + kindsFor(row.input, asks).length;
            round.budget.limit = limit - after;
            // Nor the round's spare try, which a refused plan needs, as long as
            // the reading keeps room to open a file and submit.
            const { left } = round.spare;
            if (round.budget.limit - round.budget.used - left >= 2)
              round.budget.limit -= left;
            try {
              leads = await readRepo(round, reader, signal, onStep);
            } finally {
              round.budget.limit = limit;
            }
            return { status: writes ? "writing" : "planning" };
          });
        // Checked before each send that a long stage could have left no room for.
        const toWrite = writes && first !== "planning";
        if (toWrite) room(2);
        if (toWrite)
          await step("writing", async () => {
            codeQuestions = await writeQuestions(
              round,
              leads!,
              writer,
              signal,
              onStep,
              () => emit({ roundId: id, type: "refused_quote" }),
            );
            return { status: "planning" };
          });
        room(1);
        await step("planning", async () => {
          if (codeQuestions.length < needed())
            throw new Stop("too_few_questions");
          questions = await planQuestions(
            row.input,
            codeQuestions,
            {
              model: reader,
              budget: round.budget,
              spare: round.spare,
              signal,
            },
            // Without code questions the reading's leads stand in for them.
            asks ? undefined : (leads ?? []),
          );
          return {};
        });
      }
      cancelBeat();
      room(0);
      // A retry that had nothing left to send still has its answers to come.
      if (again && row.reserved.sent >= row.reserved.amount)
        await inTurn(() => reserve(null));
      // What is left stays reserved for the answers.
      await save(() => ({ ...state(), status: "ready" }));
      emit({ roundId: id, type: "ready" });
    } catch (error) {
      cancelBeat();
      await inTurn(async () => {}).catch(() => {});
      let superseded =
        error instanceof Superseded || signal.reason instanceof Superseded;
      // Another job may have taken the round without this one noticing yet.
      if (!superseded)
        await reload().catch(
          (gone) => (superseded = gone instanceof Superseded),
        );
      if (superseded) {
        // reserveMore may have added to a round that had been stopped.
        const latest = await store.get("code_rounds", id);
        if (latest?.status === "stopped" && latest.jobId === jobId)
          await settleQuietly(latest);
        return;
      }
      const failure = signal.reason instanceof Stop ? signal.reason : error;
      const reason = reasonFor(failure, writing());
      log("round_stopped", {
        reason,
        ...(error instanceof AgentError && { model: error.model }),
        ...(reason === "error" && { type: (error as Error)?.name }),
      });
      await settleQuietly(row);
      try {
        await save(() => ({
          ...state(),
          status: "stopped",
          stopReason: reason,
        }));
      } catch (lost) {
        if (lost instanceof Superseded) return;
        throw lost;
      }
      emit({ roundId: id, type: "stopped", reason });
      if (REFUSED.includes(reason))
        await allowance.giveRoundBack(row.ownerId, row.startDay);
    } finally {
      cancelBeat();
      stopTimer();
    }
  }

  // A stopped round left unsettled is settled when it is retried or the server starts.
  async function settleQuietly(row: CodeRound) {
    try {
      await allowance.settle(row);
    } catch {
      log("settle_failed", {});
    }
  }

  // Resolves once a retry has saved the round as being prepared again.
  function launch(id: string, again: boolean) {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const saved = new Promise<void>((ok, no) => {
      resolve = ok;
      reject = no;
    });
    const done = work(id, again, resolve)
      .then(resolve, (error: unknown) => {
        log("round_job_failed", { type: (error as Error)?.name });
        reject(error);
      })
      .finally(() => running.delete(id));
    const job: Job = { done, retry: again ? saved : null };
    running.set(id, job);
    const settled = () => void (job.retry = null);
    saved.then(settled, settled);
    return saved;
  }

  return {
    // One job for a round at a time.
    start(roundId: string): void {
      // The failure is already logged, and the round goes stale.
      if (!running.has(roundId)) launch(roundId, false).catch(() => {});
    },
    // Rejects rather than claim to have restarted a round whose last job is
    // still here.
    async retry(roundId: string): Promise<void> {
      const job = running.get(roundId);
      if (!job) return launch(roundId, true);
      if (job.retry) return job.retry;
      const round = await store.get("code_rounds", roundId);
      if (round && shownStatus(round, clock.now()) === "stopped")
        throw new StillRunning("The round's last job has not ended yet.");
    },
    async idle(): Promise<void> {
      while (running.size)
        await Promise.all([...running.values()].map(({ done }) => done));
    },
  };
}

// Stops the rounds whose process died and gives back what they never sent.
// With `ended`, also settles what finished and stopped rounds still hold, and
// removes repo copies whose round is gone. Returns how many rounds it settled.
export async function settleStale(
  store: Store,
  now = Date.now(),
  { ended = true } = {},
) {
  // Settling takes nothing, so no limit matters here.
  const allowance = createAllowance(store, { dailyLimit: 0 });
  let settled = 0;
  type Held = Pick<CodeRound, "id" | "jobId" | "version">;
  // Retried since it was read, so its requests are wanted again.
  async function settle(round: Held) {
    if (await allowance.settle(round, { unchanged: true })) settled += 1;
  }
  const unsent = ({ reserved }: Pick<CodeRound, "reserved">) =>
    reserved.amount > reserved.sent ||
    reserved.writerAmount > reserved.writerSent;

  for (const status of ACTIVE)
    for (const round of await store.find("code_rounds", { status }, 1000)) {
      if (shownStatus(round, now) !== "stopped") continue;
      try {
        const patch = {
          status: "stopped" as const,
          stopReason: "interrupted",
          version: round.version + 1,
        };
        const { id, version } = round;
        // Saved by someone else just now, so it is not dead after all.
        if (!(await store.update("code_rounds", id, { version }, patch)))
          continue;
        await settle(Object.assign(round, patch));
      } catch {
        log("settle_failed", {});
      }
    }
  if (!ended) return settled;

  // A round whose own settling failed is left for the next of these hourly
  // sweeps, on purpose: ended rounds are too costly to read more often.
  for (const status of ["stopped", "completed"] as const)
    for (const round of await store.findFields(
      "code_rounds",
      { status },
      ["id", "jobId", "version", "reserved"],
      ENDED_SWEPT,
    )) {
      if (!unsent(round)) continue;
      try {
        await settle(round);
      } catch {
        log("settle_failed", {});
      }
    }
  // They expire within a day, so there are never many.
  try {
    for (const { id } of await store.findFields(
      "repo_snapshots",
      {},
      ["id"],
      100,
    ))
      try {
        if (!(await store.get("code_rounds", id)))
          await store.remove("repo_snapshots", id, {});
      } catch {
        log("snapshot_remove_failed", {});
      }
  } catch {
    log("snapshot_sweep_failed", {});
  }
  return settled;
}

// A timer that does not keep the process alive.
const idleClock: Clock = {
  now: Date.now,
  after(ms, run) {
    const timer = setTimeout(run, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

// Settles at once and then again and again, because a round that died just
// before a restart is not stale yet. Neither delays nor crashes the server.
export function settleStaleInBackground(
  store: Store,
  clock: Clock = idleClock,
): void {
  // Ended rounds are read at the start and then once an hour, as reading them
  // so often would use much of the database's transfer.
  let endedAt = -Infinity;
  const sweep = () => {
    const now = clock.now();
    const ended = now - endedAt >= ENDED_SWEEP_MS;
    void settleStale(store, now, { ended })
      // A sweep that failed may not have read them, so the next one does.
      .then(() => void (ended && (endedAt = now)))
      .catch(() => log("settle_stale_failed", {}))
      // Only now, so that one sweep never overlaps the next.
      .finally(() => clock.after(SWEEP_MS, sweep));
  };
  sweep();
}

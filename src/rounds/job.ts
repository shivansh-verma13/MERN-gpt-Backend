import { gunzipSync, gzipSync } from "node:zlib";
import { AgentError, type AgentModel } from "../code/agent.js";
import { fetchSnapshot } from "../code/github.js";
import {
  readRepo,
  startRound,
  writeQuestions,
  type Round,
} from "../code/interviewer.js";
import { RepoError, type Snapshot } from "../code/types.js";
import type { Store } from "../types.js";
import { createAllowance } from "./allowance.js";
import { counted, isBusy, patient } from "./models.js";
import { planQuestions } from "./plan.js";
import { kindsFor, type CodeRound, type RoundStatus } from "./types.js";

export const STALE_MS = 90_000,
  BEAT_MS = 20_000,
  MAX_JOB_MS = 300_000;
const GITHUB_MS = 60_000;
const BUSY_WAITS = [5000, 15_000];
const SNAPSHOT_MS = 86_400_000;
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

export type Clock = {
  now(): number;
  // Returns a way to call it off.
  after(ms: number, run: () => void): () => void;
};
const realClock: Clock = {
  now: Date.now,
  after(ms, run) {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

export type NamedModel = { name: string; model: AgentModel };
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
  clock?: Clock;
  onEvent?: (event: JobEvent) => void;
};

// Why a job ends early, as the round records it.
class Stop extends Error {
  constructor(public reason: string) {
    super(reason);
  }
}
// The round is gone, or is no longer this job's to work on.
class Superseded extends Error {}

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

// Resolves or rejects with the promise, or rejects as soon as the signal does.
function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    if (signal.aborted) return aborted();
    signal.addEventListener("abort", aborted, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", aborted));
  });
}

export function createJobs(deps: JobDeps) {
  const {
    store,
    allowance,
    models,
    githubToken,
    fetchSnapshot: download = fetchSnapshot,
    clock = realClock,
    onEvent,
  } = deps;
  const running = new Map<string, Promise<void>>();
  // Settles when the last download asked for has ended.
  let downloads: Promise<unknown> = Promise.resolve();

  const emit = (event: JobEvent) => {
    try {
      onEvent?.(event);
    } catch {
      log("job_event_failed", { type: event.type });
    }
  };
  const at = () => new Date(clock.now()).toISOString();

  async function oneDownload<T>(signal: AbortSignal, step: () => Promise<T>) {
    const before = downloads;
    const mine = (async () => {
      await before;
      signal.throwIfAborted();
      return step();
    })();
    downloads = mine.catch(() => {});
    return unlessAborted(mine, signal);
  }

  // The saved text of the round's repo, or the same commit fetched again.
  async function snapshotFor(
    row: CodeRound,
    signal: AbortSignal,
  ): Promise<Snapshot> {
    const saved = await store.get("repo_snapshots", row.id);
    // An expired one may not have been swept away yet.
    if (saved && new Date(saved.expiresAt).getTime() > clock.now())
      return JSON.parse(
        gunzipSync(Buffer.from(saved.data, "base64")).toString(),
      );
    const { owner, name, sha, folder } = row.repo!;
    const address = sha
      ? [
          `https://github.com/${owner}/${name}/tree/${sha}`,
          ...(folder ? folder.split("/").map(encodeURIComponent) : []),
        ].join("/")
      : row.input.repo;
    const snapshot = await oneDownload(signal, async () => {
      const limit = new AbortController();
      const cancel = clock.after(GITHUB_MS, () =>
        limit.abort(new Stop("github_unavailable")),
      );
      try {
        return await download(address, {
          token: githubToken,
          signal: AbortSignal.any([signal, limit.signal]),
        });
      } finally {
        cancel();
      }
    });
    const value = {
      ownerId: row.ownerId,
      data: gzipSync(JSON.stringify(snapshot)).toString("base64"),
      expiresAt: new Date(clock.now() + SNAPSHOT_MS),
    };
    // Update first: an expired row still there would refuse an insert.
    if (!(await store.update("repo_snapshots", row.id, {}, value)))
      await store.insert("repo_snapshots", { id: row.id, ...value });
    return snapshot;
  }

  async function work(id: string, again: boolean, saved: () => void) {
    const found = await store.get("code_rounds", id);
    if (!found) return;
    // The latest saved copy, as far as this job knows.
    const row = found;
    if (again) {
      if (shownStatus(row, clock.now()) !== "stopped") return;
      if (row.status === "stopped" && REFUSED.includes(row.stopReason ?? ""))
        return;
    } else if (!ACTIVE.includes(row.status)) return;

    const controller = new AbortController();
    const { signal } = controller;
    // Calls off whatever is in flight.
    const drop = () => {
      const gone = new Superseded();
      controller.abort(gone);
      return gone;
    };
    // The round as the interviewer works on it. Its snapshot comes when needed.
    const round: Round = startRound(null as unknown as Snapshot);
    round.ledger = structuredClone(row.ledger);
    round.budget.limit = row.repo ? 12 : 5;
    round.budget.used = row.requestsUsed;
    round.spare.left = row.spareLeft;
    const steps = [...row.steps];
    let leads = row.leads;
    let codeQuestions = row.codeQuestions;
    let questions = row.questions;
    let stage: Stage = "planning";
    const writing = () => stage === "writing";
    // Set by a reply that uses up a request, which a busy one does not.
    let answered = false;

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
    const reload = async () => {
      const latest = await store.get("code_rounds", id);
      if (!latest) throw drop();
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
    const stillOurs = () => {
      if (!ACTIVE.includes(row.status)) throw drop();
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
    // a person is not cut off between questions. On a new day what was left of
    // the old one is replaced. `next` is the share of the request about to go.
    async function reserve(next: "main" | "writer" | null) {
      const day = at().slice(0, 10);
      const { amount, sent, writerAmount, writerSent, ...held } = row.reserved;
      // The request about to go is in budget.used already. A writer's one needs
      // a main request too if the backup has to stand in for it.
      const coming =
        next === "main" || (next === "writer" && models.backup) ? 1 : 0;
      const main = round.budget.limit - round.budget.used + coming;
      const writer = next === "writer" || stage === "reading" ? 1 : 0;
      const same = held.day === day;
      const more = (need: number, left: number) =>
        Math.max(0, same ? need - left : need);
      const asked = {
        main: more(main, amount - sent),
        writer: more(writer, writerAmount - writerSent),
      };
      let result = await allowance.reserveMore(row, day, asked);
      // The reading can go on: the backup will do the writing.
      if (result === "writer" && next === "main" && models.backup)
        result = await allowance.reserveMore(row, day, {
          ...asked,
          writer: 0,
        });
      if (result !== "ok") throw new Stop(`${result}_limit`);
    }

    // Counts one request on the round before it goes out, and never lets one go
    // that is not set aside.
    const countSend = (share: "main" | "writer") =>
      inTurn(async () => {
        const [amountKey, sentKey] =
          share === "main"
            ? (["amount", "sent"] as const)
            : (["writerAmount", "writerSent"] as const);
        let lost = false;
        for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
          signal.throwIfAborted();
          stillOurs();
          const { reserved } = row;
          if (reserved[sentKey] >= reserved[amountKey]) {
            // Someone else took it back, so it is not this job's to renew.
            if (lost) throw drop();
            await reserve(share);
            continue;
          }
          const counting = {
            ...state(),
            reserved: { ...reserved, [sentKey]: reserved[sentKey] + 1 },
          };
          if (!(await tryWrite(counting))) {
            lost = true;
            continue;
          }
          if (!signal.aborted) return;
          // Called off while it was being saved, so it will not go out.
          await tryWrite({
            reserved: { ...row.reserved, [sentKey]: reserved[sentKey] },
          });
          signal.throwIfAborted();
        }
        throw new Error("The round kept changing.");
      });

    const sending = (
      { name, model }: NamedModel,
      share: "main" | "writer",
      backup = false,
    ): AgentModel => {
      const noted: AgentModel = async (request) => {
        try {
          const reply = await model(request);
          answered = true;
          return reply;
        } catch (error) {
          if (isBusy(error)) {
            (error as AgentError).model ??= name;
            emit({ roundId: id, type: "busy", model: name });
          } else answered = true;
          throw error;
        }
      };
      return counted(noted, async () => {
        await countSend(share);
        emit({ roundId: id, type: "sent", model: name });
        if (backup) emit({ roundId: id, type: "backup", model: name });
      });
    };
    // A request that was never sent, or met only busy replies, is not one of
    // the round's 12.
    const perRequest =
      (model: AgentModel): AgentModel =>
      async (request) => {
        answered = false;
        try {
          return await model(request);
        } catch (error) {
          if (!answered) round.budget.used -= 1;
          throw error;
        }
      };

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

    const stopTimer = clock.after(MAX_JOB_MS, () =>
      controller.abort(new Stop("too_slow")),
    );
    let cancelBeat = () => {};
    const beat = () => {
      cancelBeat = clock.after(BEAT_MS, () => {
        // A save that fails only leaves the last beat in place.
        save(() => ({})).catch(() => {});
        beat();
      });
    };

    const needed = kindsFor(row.input).filter((k) => k === "code").length;
    const first: Stage = !row.repo
      ? "planning"
      : needed && codeQuestions.length >= needed
        ? "planning"
        : leads
          ? "writing"
          : "reading";
    // Outside the handling below, so that a retry that fails says so.
    if (again) {
      try {
        // Whatever the last job set aside and never sent.
        await allowance.settle(row);
        let taken = false;
        for (let attempt = 0; attempt < ATTEMPTS && !taken; attempt++)
          taken = await tryWrite({ status: first, stopReason: null });
        if (!taken) throw new Error("The round kept changing.");
      } catch (error) {
        stopTimer();
        throw error;
      }
      saved();
    }

    try {
      if (!again && row.status !== first) await save(() => ({ status: first }));
      beat();

      if (!questions.length) {
        if (first !== "planning") {
          round.snapshot = await snapshotFor(row, signal);
          const { owner, repo, sha, folder } = round.snapshot;
          await save(() => ({
            repo: { owner, name: repo, sha, folder },
          }));
        }
        if (first === "reading")
          await step("reading", async () => {
            leads = await readRepo(round, reader, signal, onStep);
            return { status: "writing" };
          });
        if (first !== "planning")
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
        await step("planning", async () => {
          if (codeQuestions.length < needed)
            throw new Stop("too_few_questions");
          questions = await planQuestions(row.input, codeQuestions, {
            model: reader,
            budget: round.budget,
            spare: round.spare,
            signal,
          });
          return {};
        });
      }
      cancelBeat();
      // A retry that had nothing left to send still has its answers to come.
      if (again && row.reserved.sent >= row.reserved.amount)
        await inTurn(() => reserve(null));
      // What is left stays reserved for the answers.
      await save(() => ({ ...state(), status: "ready" }));
      emit({ roundId: id, type: "ready" });
    } catch (error) {
      cancelBeat();
      await inTurn(async () => {}).catch(() => {});
      const superseded =
        error instanceof Superseded || signal.reason instanceof Superseded;
      if (superseded) {
        // reserveMore may have added to a round that had been stopped.
        const latest = await store.get("code_rounds", id);
        if (latest?.status === "stopped") await settleQuietly(latest);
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
        await allowance.giveRoundBack(row.ownerId, row.reserved.day);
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

  // One job for a round at a time. Resolves once a retry has saved the round as
  // being prepared again.
  function launch(id: string, again: boolean) {
    if (running.has(id)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const job = work(id, again, resolve)
        .then(resolve, (error: unknown) => {
          log("round_job_failed", { type: (error as Error)?.name });
          reject(error);
        })
        .finally(() => running.delete(id));
      running.set(id, job);
    });
  }

  return {
    start(roundId: string): void {
      // The failure is already logged, and the round goes stale.
      launch(roundId, false).catch(() => {});
    },
    retry(roundId: string): Promise<void> {
      return launch(roundId, true);
    },
    async idle(): Promise<void> {
      while (running.size) await Promise.all(running.values());
    },
  };
}

// Stops the rounds whose process died and gives back what they never sent.
// Returns how many it settled.
export async function settleStale(store: Store, now = Date.now()) {
  // Settling takes nothing, so no limit matters here.
  const allowance = createAllowance(store, { dailyLimit: 0 });
  let settled = 0;
  for (const status of [...ACTIVE, "stopped"] as const)
    for (const round of await store.find("code_rounds", { status }, 1000)) {
      const { amount, sent, writerAmount, writerSent } = round.reserved;
      if (shownStatus(round, now) !== "stopped") continue;
      const unsent = amount > sent || writerAmount > writerSent;
      if (status === "stopped" && !unsent) continue;
      try {
        if (status !== "stopped") {
          const patch = {
            status: "stopped" as const,
            stopReason: "interrupted",
            version: round.version + 1,
          };
          const { id, version } = round;
          // Saved by someone else just now, so it is not dead after all.
          if (!(await store.update("code_rounds", id, { version }, patch)))
            continue;
          Object.assign(round, patch);
        }
        await allowance.settle(round);
        settled += 1;
      } catch {
        log("settle_failed", {});
      }
    }
  return settled;
}

// For the server's start, which this must neither delay nor crash.
export function settleStaleInBackground(store: Store): void {
  settleStale(store).catch(() => log("settle_stale_failed", {}));
}

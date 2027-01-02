import { randomUUID } from "node:crypto";
import { ApiError } from "@google/genai";
import type { Express, Request, RequestHandler, Response } from "express";
import { z } from "zod";
import { HttpError, type Config } from "../app.js";
import { parseRepoUrl } from "../code/repo-url.js";
import { RepoError, type Evidence } from "../code/types.js";
import {
  audioBody,
  recordEvent,
  regionMessage,
  transcribeClip,
} from "../interview-routes.js";
import { FormatInput, IntegrityInput } from "../interview.js";
import type { Store } from "../types.js";
import { liveAllowed } from "../visitor.js";
import { createAllowance, roundLimit, WRITER_REQUESTS } from "./allowance.js";
import {
  changed,
  createAnswering,
  limitReached,
  plainCoaching,
} from "./answer.js";
import { exportRound } from "./export.js";
import { createJobs, FINAL, shownStatus, StillRunning } from "./job.js";
import { isBusy } from "./models.js";
import { hasQuote, plainQuestions } from "./plan.js";
import { createRecorder } from "./record.js";
import { removeContacts } from "./redact.js";
import { createRepos, realClock } from "./repos.js";
import type { CodeRound } from "./types.js";

const MAX_ROUNDS = 50;
const MAX_RETRIES = 3;
const ATTEMPTS = 5;

const REASONS = ["too easy", "not relevant", "confusing", "wrong"] as const;
// Why a round that stopped for good can't be tried again.
const FINAL_BECAUSE: Record<string, string> = {
  bad_url: "The repo's address could not be read.",
  not_found: "The repo could not be found, or it is private.",
  branch_not_found: "That branch could not be found in the repo.",
  folder_not_found: "That folder could not be found in the repo.",
  too_big: "The repo is too big to read.",
  too_much_text: "There is too much code in the repo to read at once.",
  too_little_code: "There is not enough code in the repo for an interview.",
  budget: "The round has too few AI requests left.",
};

const seen = {
  requestId: z.uuid(),
  version: z.number().int().min(0),
};
const StartInput = z.object({
  requestId: z.uuid(),
  consent: z.boolean(),
  role: z.string().trim().min(3).max(100),
  job: z.string().trim().max(8000).default(""),
  resume: z.string().trim().max(10000).default(""),
  repo: z.string().trim().max(2000).default(""),
  format: FormatInput.default("text"),
  adult: z.literal(true),
});
const RetryInput = z.object({ ...seen, consent: z.boolean() });
const AnswerInput = z.object({
  ...seen,
  consent: z.boolean(),
  n: z.number().int().min(1).max(3),
  answer: z.string().trim().min(10).max(5000),
  environment: z
    .object({
      fullscreen: z.boolean(),
      camera: z.boolean(),
      microphone: z.boolean(),
    })
    .optional(),
});
const ReportInput = z.object({
  ...seen,
  n: z.number().int().min(1).max(3),
  claim: z.number().int().min(0),
});
const RatingInput = z.object({
  ...seen,
  n: z.number().int().min(1).max(3),
  good: z.boolean(),
  reason: z.enum(REASONS).nullable().default(null),
  // Sending the question along with a rating is not offered yet.
  share: z.literal(false).default(false),
});

// The transcriber passes on the SDK's own errors. A clip that the service
// turned away, or that never reached it, was not heard.
const isBusyClip = (error: unknown, signal: AbortSignal) =>
  isBusy(error) ||
  (error instanceof ApiError &&
    (error.status === 429 || error.status >= 500)) ||
  (!signal.aborted &&
    error instanceof TypeError &&
    /^(fetch failed|terminated)$/.test(error.message));

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  throw new HttpError(422, "Please check the supplied fields.", "invalid", {
    fields: parsed.error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    })),
  });
}
const fail = (status: number, message: string, code: string) =>
  new HttpError(status, message, code);
const busy = () =>
  fail(409, "A request for this round is already running.", "busy");

const lines = ({ path, from, to, quote }: Evidence) => ({
  path,
  from,
  to,
  quote,
});

// What a page is given. Each field is named, so that nothing added to a round
// later, and none of the expected answers, can get out by itself.
export function present(round: CodeRound, now: number) {
  const status = shownStatus(round, now);
  const { repo } = round;
  const reported = (n: number, claim: number) =>
    round.reports.some((each) => each.n === n && each.claim === claim);
  return {
    id: round.id,
    version: round.version,
    mode: round.mode,
    format: round.format,
    status,
    stopReason:
      status === "stopped" ? (round.stopReason ?? "interrupted") : null,
    retries: round.retries?.length ?? 0,
    role: round.input.role,
    repo: repo && {
      owner: repo.owner,
      name: repo.name,
      sha: repo.sha,
      folder: repo.folder,
    },
    steps: round.steps.map(({ text, at }) => ({ text, at })),
    currentQuestion: status === "ready" ? round.answers.length + 1 : null,
    questions: round.questions.map(({ n, kind, text, about, code }) => ({
      n,
      kind,
      text,
      about: about && { from: about.from, quote: about.quote },
      topic: code?.topic ?? null,
      code: code?.basis.map(lines) ?? [],
    })),
    answers: round.answers.map(({ n, answer, checked, coaching, at }) => ({
      n,
      answer,
      at,
      checked: checked && {
        claims: checked.claims
          .map((claim, id) => ({
            id,
            text: claim.text,
            result: claim.result,
            evidence: claim.evidence.map(lines),
            note: claim.note,
            wouldSettle: claim.wouldSettle,
          }))
          .filter(({ id }) => !reported(n, id)),
        // It may repeat what was reported as wrong.
        stronger:
          checked.stronger && !round.reports.some((each) => each.n === n)
            ? {
                text: checked.stronger.text,
                evidence: checked.stronger.evidence.map(lines),
              }
            : null,
      },
      coaching: coaching && {
        worked: coaching.worked.map(({ quote, why }) => ({ quote, why })),
        missing: [...coaching.missing],
        stronger: coaching.stronger,
      },
    })),
    ratings: round.ratings.map(({ n, good, reason }) => ({ n, good, reason })),
    integrity: round.integrity.map(({ id, type, at }) => ({ id, type, at })),
    createdAt: round.createdAt,
    updatedAt: round.updatedAt,
  };
}

export function registerCodeRounds(
  app: Express,
  store: Store,
  config: Config,
  protect: RequestHandler,
  wrap: (
    fn: (req: Request, res: Response) => Promise<unknown>,
  ) => RequestHandler,
) {
  const clock = config.clock ?? realClock;
  const allowance = createAllowance(store, config);
  const record = createRecorder(store, clock);
  const models = config.interviewer;
  const repos = createRepos({
    store,
    githubToken: config.githubToken,
    fetchSnapshot: models?.fetchSnapshot,
    clock,
  });
  const jobs =
    models &&
    createJobs({
      store,
      allowance,
      models,
      repos,
      clock,
      onEvent: record.onEvent,
    });
  const answering = createAnswering({
    store,
    config,
    allowance,
    repos,
    record,
    clock,
  });
  // So that tests can wait for what carries on after a reply.
  app.locals.rounds = { jobs: jobs ?? { idle: async () => {} }, record };

  const now = () => clock.now();
  const at = () => new Date(now()).toISOString();
  const show = (round: CodeRound) => present(round, now());
  const blocked = (req: Request) =>
    config.mode === "live" && !liveAllowed(req, config);
  const unavailable = () =>
    fail(503, "Live AI practice is unavailable just now.", "ai_unavailable");

  async function own(id: string, ownerId: string) {
    const round = await store.get("code_rounds", id);
    if (!round || round.ownerId !== ownerId)
      throw fail(404, "Practice round not found.", "not_found");
    return round;
  }

  // Held by owner and round, so that nobody else learns that one is running.
  const locks = new Set<string>();
  const lockOf = (req: Request, res: Response) =>
    `${res.locals.user.id}:${req.params.id}`;
  async function locked<T>(key: string, run: () => Promise<T>) {
    if (locks.has(key)) throw busy();
    locks.add(key);
    try {
      return await run();
    } finally {
      locks.delete(key);
    }
  }
  // Starts of one account take turns, so a second press finds the first round.
  const starting = new Map<string, Promise<unknown>>();
  async function inTurn(ownerId: string, run: () => Promise<unknown>) {
    const next = (starting.get(ownerId) ?? Promise.resolve()).then(run);
    const tail = next.catch(() => {});
    starting.set(ownerId, tail);
    try {
      await next;
    } finally {
      if (starting.get(ownerId) === tail) starting.delete(ownerId);
    }
  }

  // Saves over the copy that was read, and no other.
  async function save(round: CodeRound, patch: Partial<CodeRound>) {
    const changes = {
      ...patch,
      updatedAt: at(),
      version: round.version + 1,
    };
    const { id, ownerId, version } = round;
    if (!(await store.update("code_rounds", id, { ownerId, version }, changes)))
      throw changed();
    return Object.assign(round, changes);
  }

  app.get(
    "/api/code-rounds",
    protect,
    wrap(async (req, res) => {
      const limit = Math.min(
        20,
        Math.max(1, Math.trunc(Number(req.query.limit)) || 10),
      );
      const offset = Math.min(
        100,
        Math.max(0, Math.trunc(Number(req.query.offset)) || 0),
      );
      const rows = await store.find(
        "code_rounds",
        { ownerId: res.locals.user.id },
        limit + 1,
        offset,
      );
      res.json({
        items: rows.slice(0, limit).map((round) => ({
          id: round.id,
          role: round.input.role,
          status: shownStatus(round, now()),
          mode: round.mode,
          format: round.format,
          answered: round.answers.length,
          createdAt: round.createdAt,
          updatedAt: round.updatedAt,
        })),
        hasMore: rows.length > limit,
      });
    }),
  );

  app.post(
    "/api/code-rounds",
    protect,
    wrap(async (req, res) => {
      const input = parse(StartInput, req.body);
      const ownerId: string = res.locals.user.id;
      const { requestId: createRequestId, repo: address } = input;
      const first = async () =>
        (await store.find("code_rounds", { ownerId, createRequestId }, 1))[0];

      await inTurn(ownerId, async () => {
        const old = await first();
        if (old) return res.json(show(old));
        const mode =
          res.locals.user.demo || blocked(req) ? "demo" : config.mode;
        const live = mode === "live";
        if (live && !input.consent)
          throw fail(
            422,
            "Please consent to the AI provider before starting.",
            "consent",
          );
        // Read before anything is reserved.
        let named: { owner: string; repo: string } | null = null;
        if (address)
          try {
            named = parseRepoUrl(address);
          } catch (error) {
            if (!(error instanceof RepoError)) throw error;
            throw fail(400, error.message, error.code);
          }
        const kept = await store.find(
          "code_rounds",
          { ownerId },
          MAX_ROUNDS + 1,
        );
        if (kept.length >= MAX_ROUNDS)
          throw fail(
            409,
            `Keep up to ${MAX_ROUNDS} rounds. Delete an old one first.`,
            "too_many",
          );
        if (live && !jobs) throw unavailable();

        const created = at();
        const day = created.slice(0, 10);
        const hasCode = live && named !== null;
        const codeQuestions = config.codeQuestions === true;
        const resume = removeContacts(input.resume);
        // A text with nothing to quote can never be planned. Each is checked as
        // the planner will quote from it.
        const unusable = (given: string) =>
          live && given !== "" && !hasQuote(given);
        const empty = input.resume !== "" && unusable(resume);
        if (hasCode && (empty || (!codeQuestions && !input.resume)))
          throw fail(
            422,
            "Add your résumé too. Your code is used to check what it says.",
            "resume_needed",
          );
        const fields = [
          ...(empty
            ? [{ path: "resume", message: "Add some text about your work." }]
            : []),
          ...(unusable(input.job)
            ? [{ path: "job", message: "Add some text from the job post." }]
            : []),
        ];
        if (fields.length)
          throw new HttpError(
            422,
            fields.length > 1
              ? "Please check the supplied fields."
              : fields[0].message,
            "invalid",
            { fields },
          );
        const limit = roundLimit(hasCode, codeQuestions);
        if (live) {
          const result = await allowance.startRound(ownerId, day, hasCode);
          if (result !== "ok") {
            // The same request, sent elsewhere, may have taken it.
            const made = await first();
            if (made) return res.json(show(made));
            throw limitReached(result, now());
          }
        }
        const round: CodeRound = {
          id: randomUUID(),
          ownerId,
          createRequestId,
          mode,
          format: input.format,
          input: {
            role: input.role,
            job: input.job,
            resume,
            repo: address,
          },
          repo:
            hasCode && named
              ? { owner: named.owner, name: named.repo, sha: "", folder: "" }
              : null,
          status: live ? "reading" : "ready",
          stopReason: null,
          beatAt: created,
          jobId: null,
          startDay: day,
          steps: [],
          leads: null,
          ledger: { opened: [], searches: [] },
          codeQuestions: [],
          questions: live ? [] : plainQuestions(input.role),
          answers: [],
          reports: [],
          ratings: [],
          requestsUsed: 0,
          spareLeft: 1,
          requestLimit: limit,
          asksCode: hasCode && codeQuestions,
          reserved: {
            day,
            amount: live ? limit : 0,
            sent: 0,
            writerAmount: hasCode && codeQuestions ? WRITER_REQUESTS : 0,
            writerSent: 0,
          },
          integrity: [],
          version: 0,
          createdAt: created,
          updatedAt: created,
        };
        try {
          await store.insert("code_rounds", round);
        } catch (error) {
          // Only when it is certainly not there are its requests given back.
          // If this look up fails too, they stay counted.
          if (!(await store.get("code_rounds", round.id))) {
            if (live)
              await allowance
                .cancelStart(ownerId, day, hasCode)
                .catch(() =>
                  console.log(JSON.stringify({ event: "cancel_failed" })),
                );
            const made = await first();
            if (made) return res.json(show(made));
            throw error;
          }
        }
        record.count("rounds:started");
        // Only now that the round is saved.
        if (live) jobs!.start(round.id);
        else record.count("rounds:ready");
        res.status(live ? 202 : 201).json(show(round));
      });
    }),
  );

  app.get(
    "/api/code-rounds/:id/export",
    protect,
    wrap(async (req, res) => {
      const round = await own(String(req.params.id), res.locals.user.id);
      res.setHeader("Content-Type", "text/markdown; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="Interview_Lab_Review.md"',
      );
      res.send(exportRound(show(round)));
    }),
  );
  app.get(
    "/api/code-rounds/:id",
    protect,
    wrap(async (req, res) =>
      res.json(show(await own(String(req.params.id), res.locals.user.id))),
    ),
  );

  app.delete(
    "/api/code-rounds/:id",
    protect,
    wrap(async (req, res) => {
      const id = String(req.params.id);
      const ownerId = res.locals.user.id;
      await locked(lockOf(req, res), async () => {
        // A repo copy whose round is gone, left by a removal that failed.
        if (
          !(await store.get("code_rounds", id)) &&
          (await store.remove("repo_snapshots", id, { ownerId }))
        )
          return res.json({ ok: true });
        for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
          let round = await own(id, ownerId);
          // Stopped first, so that a job still running sends nothing more.
          if (round.status !== "stopped" && round.status !== "completed") {
            const stopped = await store.update(
              "code_rounds",
              id,
              { ownerId, version: round.version },
              {
                status: "stopped",
                stopReason: "deleted",
                version: round.version + 1,
              },
            );
            if (!stopped) continue;
            round = await own(id, ownerId);
          }
          if (!(await allowance.settle(round))) continue;
          const { reserved, version } = await own(id, ownerId);
          if (
            reserved.amount > reserved.sent ||
            reserved.writerAmount > reserved.writerSent ||
            !(await store.remove("code_rounds", id, { ownerId, version }))
          )
            continue;
          // The round is gone, so a copy left now is removed later.
          await store
            .remove("repo_snapshots", id, {})
            .catch(() =>
              console.log(JSON.stringify({ event: "snapshot_remove_failed" })),
            );
          return res.json({ ok: true });
        }
        throw busy();
      });
    }),
  );

  app.post(
    "/api/code-rounds/:id/retry",
    protect,
    wrap(async (req, res) => {
      const input = parse(RetryInput, req.body);
      const id = String(req.params.id);
      const ownerId = res.locals.user.id;
      await locked(lockOf(req, res), async () => {
        const round = await own(id, ownerId);
        const retries = round.retries ?? [];
        if (shownStatus(round, now()) !== "stopped") {
          if (retries.includes(input.requestId)) return res.json(show(round));
          throw fail(409, "This round has not stopped.", "not_stopped");
        }
        if (round.version !== input.version) throw changed();
        const reason = round.stopReason ?? "";
        if (round.status === "stopped" && FINAL.includes(reason))
          throw fail(
            409,
            `${FINAL_BECAUSE[reason]} Start a new round.`,
            "cannot_retry",
          );
        if (retries.length >= MAX_RETRIES)
          throw fail(
            409,
            `A round can be retried ${MAX_RETRIES} times. Start a new one.`,
            "retry_limit",
          );
        if (blocked(req)) throw fail(451, regionMessage, "region");
        if (!input.consent)
          throw fail(
            422,
            "Please consent to the AI provider before retrying.",
            "consent",
          );
        if (!jobs) throw unavailable();
        await save(round, { retries: [...retries, input.requestId] });
        try {
          await jobs.retry(id);
        } catch (error) {
          // Nothing was retried, so it is not counted.
          const latest = await own(id, ownerId);
          await save(latest, { retries });
          throw error instanceof StillRunning ? busy() : error;
        }
        res.status(202).json(show(await own(id, ownerId)));
      });
    }),
  );

  app.post(
    "/api/code-rounds/:id/answers",
    protect,
    wrap(async (req, res) => {
      const input = parse(AnswerInput, req.body);
      const id = String(req.params.id);
      const ownerId = res.locals.user.id;
      await locked(lockOf(req, res), async () => {
        const round = await own(id, ownerId);
        if (round.answers.some((a) => a.requestId === input.requestId))
          return res.json(show(round));
        const status = shownStatus(round, now());
        if (status === "completed")
          throw fail(409, "This round is complete.", "complete");
        if (status !== "ready")
          throw fail(409, "This round is not ready yet.", "not_ready");
        if (round.version !== input.version) throw changed();
        if (input.n !== round.answers.length + 1)
          throw fail(409, "Answer the questions in order.", "out_of_order");
        const live = round.mode === "live";
        if (live && blocked(req)) throw fail(451, regionMessage, "region");
        if (live && !input.consent)
          throw fail(
            422,
            "Please consent before requesting AI feedback.",
            "consent",
          );
        const { environment } = input;
        if (
          round.format === "simulation" &&
          (!environment?.fullscreen ||
            !environment.camera ||
            !environment.microphone)
        )
          throw fail(
            409,
            "Resume fullscreen with your camera and microphone before answering.",
            "environment",
          );

        const { checked, coaching } = live
          ? await answering.check(res, round, input.n, input.answer)
          : { checked: null, coaching: plainCoaching(input.answer) };
        // Checking takes a while, and saving the count read the round again.
        if (round.status !== "ready" || round.answers.length !== input.n - 1)
          throw changed();
        const answers = [
          ...round.answers,
          {
            n: input.n,
            requestId: input.requestId,
            answer: input.answer,
            checked,
            coaching,
            at: at(),
          },
        ];
        const done = answers.length === round.questions.length;
        await save(round, {
          answers,
          status: done ? "completed" : "ready",
        });
        for (const { result } of checked?.claims ?? [])
          record.count(`claims:${result}`);
        if (done) {
          record.count("rounds:completed");
          // Saved first, as settling replaces what the round has set aside.
          await allowance
            .settle(round)
            .catch(() =>
              console.log(JSON.stringify({ event: "settle_failed" })),
            );
        }
        res.json(show(round));
      });
    }),
  );

  app.post(
    "/api/code-rounds/:id/reports",
    protect,
    wrap(async (req, res) => {
      const input = parse(ReportInput, req.body);
      const id = String(req.params.id);
      await locked(lockOf(req, res), async () => {
        const round = await own(id, res.locals.user.id);
        const { n, claim } = input;
        if (round.reports.some((r) => r.n === n && r.claim === claim))
          return res.json(show(round));
        if (round.version !== input.version) throw changed();
        const answer = round.answers.find((a) => a.n === n);
        if (!answer?.checked?.claims[claim])
          throw fail(404, "That verdict was not found.", "not_found");
        await save(round, {
          reports: [...round.reports, { n, claim, at: at() }],
        });
        record.count("reports");
        res.json(show(round));
      });
    }),
  );

  app.post(
    "/api/code-rounds/:id/ratings",
    protect,
    wrap(async (req, res) => {
      const input = parse(RatingInput, req.body);
      const id = String(req.params.id);
      await locked(lockOf(req, res), async () => {
        const round = await own(id, res.locals.user.id);
        const { n, good, reason } = input;
        const old = round.ratings.find((r) => r.n === n);
        if (old && old.good === good && old.reason === reason)
          return res.json(show(round));
        if (round.version !== input.version) throw changed();
        const question = round.questions.find((q) => q.n === n);
        if (!question)
          throw fail(404, "That question was not found.", "not_found");
        const day = at().slice(0, 10);
        await save(round, {
          ratings: [
            ...round.ratings.filter((r) => r.n !== n),
            { n, good, reason, day },
          ],
        });
        // A changed rating moves its count, so each question counts once.
        // It is taken off the day it was counted on, so none goes below zero.
        const count = (
          rating: Pick<
            (typeof round.ratings)[number],
            "good" | "reason" | "day"
          >,
          by: number,
        ) => {
          const kind = rating.good ? "good" : "bad";
          record.count(`ratings:${question.kind}:${kind}`, by, rating.day);
          if (rating.reason)
            record.count(`ratings:reason:${rating.reason}`, by, rating.day);
        };
        if (old?.day) count(old, -1);
        count({ good, reason, day }, 1);
        res.json(show(round));
      });
    }),
  );

  app.post(
    "/api/code-rounds/:id/events",
    protect,
    wrap(async (req, res) => {
      const input = parse(IntegrityInput, req.body);
      const id = String(req.params.id);
      const load = () => own(id, res.locals.user.id);
      await recordEvent(res, input, {
        locks,
        id: lockOf(req, res),
        fail,
        load,
        // A job may save in between, so try the latest copy. The version
        // stays, so that an event never makes an answer out of date.
        save: async (integrity) => {
          for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
            const { ownerId, version } = await load();
            if (
              await store.update(
                "code_rounds",
                id,
                { ownerId, version },
                { integrity },
              )
            )
              return;
          }
          throw changed();
        },
      });
    }),
  );

  app.post(
    "/api/code-rounds/:id/transcribe",
    protect,
    audioBody,
    wrap(async (req, res) => {
      const id = String(req.params.id);
      const ownerId = res.locals.user.id;
      const round = await own(id, ownerId);
      let latest = round;
      let notCounted = async () => {};
      const { transcribe } = config;
      await transcribeClip(req, res, {
        config: {
          ...config,
          // A busy service gave no result, so that try is not one of the
          // question's recordings.
          transcribe:
            transcribe &&
            (async (...clip) => {
              try {
                return await transcribe(...clip);
              } catch (error) {
                if (isBusyClip(error, clip[2]))
                  await notCounted().catch(() => {});
                throw error;
              }
            }),
        },
        blocked: blocked(req),
        locks,
        id: lockOf(req, res),
        session: {
          version: round.version,
          open: shownStatus(round, now()) === "ready",
          mode: round.mode,
        },
        fail,
        count: async (signal) => {
          latest = await own(id, ownerId);
          if (latest.version !== round.version) throw changed();
          // Called off if the person leaves before it is sent.
          notCounted = await answering.countSpoken(latest, signal);
        },
        // Counting the request changed the round.
        reply: (output) => res.json({ ...output, version: latest.version }),
      });
    }),
  );
}

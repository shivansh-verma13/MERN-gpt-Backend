import { AgentError, type AgentModel, type Budget } from "../code/agent.js";
import { counted, isBusy } from "./models.js";
import type { createAllowance } from "./allowance.js";
import type { CodeRound } from "./types.js";

// How the job and the answers count what they send, in one copy.

const ATTEMPTS = 5;

export type Share = "main" | "writer";
export type NamedModel = { name: string; model: AgentModel };

// Why the work ends early, as the round records it.
export class Stop extends Error {
  constructor(public reason: string) {
    super(reason);
  }
}
// The round is gone, or is no longer the caller's to work on.
export class Superseded extends Error {}

// Resolves or rejects with the promise, or rejects as soon as the signal does.
export function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    // The promise is always followed, so that a late failure is not unhandled.
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", aborted));
    if (signal.aborted) return aborted();
    signal.addEventListener("abort", aborted, { once: true });
  });
}

// Tops up what is set aside until it covers what is still needed. On a new day
// what was left of the old one is replaced.
export async function setAside(
  allowance: ReturnType<typeof createAllowance>,
  row: CodeRound,
  day: string,
  need: { main: number; writer: number },
  // Whether to go on without the writer's request if only its share is full.
  withoutWriter: boolean,
) {
  const { amount, sent, writerAmount, writerSent, ...held } = row.reserved;
  const same = held.day === day;
  const more = (wanted: number, left: number) =>
    Math.max(0, same ? wanted - left : wanted);
  const asked = {
    main: more(need.main, amount - sent),
    writer: more(need.writer, writerAmount - writerSent),
  };
  let result = await allowance.reserveMore(row, day, asked);
  if (result === "writer" && withoutWriter)
    result = await allowance.reserveMore(row, day, { ...asked, writer: 0 });
  if (result !== "ok") throw new Stop(`${result}_limit`);
}

// Counts one request on the round before it goes out, and never lets one go
// that is not set aside.
export async function countSend({
  share,
  row,
  signal,
  check,
  short,
  reserve,
  state,
  write,
  drop,
}: {
  share: Share;
  // The latest saved copy, which `write` keeps up to date.
  row: CodeRound;
  signal: AbortSignal;
  // Throws if the request is no longer wanted.
  check(): void;
  // Whether more must be set aside before this one.
  short(left: number, reserved: CodeRound["reserved"]): boolean;
  reserve(share: Share): Promise<void>;
  // What else is saved with the count.
  state(): Partial<CodeRound>;
  // False when someone else saved first. The round is then read again.
  write(patch: Partial<CodeRound>): Promise<boolean>;
  drop(): Error;
}) {
  const [amountKey, sentKey] =
    share === "main"
      ? (["amount", "sent"] as const)
      : (["writerAmount", "writerSent"] as const);
  let lost = false;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    signal.throwIfAborted();
    check();
    const { reserved } = row;
    if (short(reserved[amountKey] - reserved[sentKey], reserved)) {
      // Someone else took it back, so it is not the caller's to renew.
      if (lost) throw drop();
      await reserve(share);
      continue;
    }
    const counting = {
      ...state(),
      reserved: { ...reserved, [sentKey]: reserved[sentKey] + 1 },
    };
    if (!(await write(counting))) {
      lost = true;
      continue;
    }
    if (!signal.aborted) return;
    // Called off while it was being saved, so it will not go out.
    await write({
      reserved: { ...row.reserved, [sentKey]: reserved[sentKey] },
    });
    signal.throwIfAborted();
  }
  throw new Error("The round kept changing.");
}

// The models of one job or one answer, with their requests counted.
export function metered(
  budget: Budget,
  {
    onSend,
    onSent,
    onBusy,
  }: {
    onSend(share: Share): Promise<void>;
    onSent(model: string, backup: boolean): void;
    onBusy(model: string): void;
  },
) {
  // Set by a reply that uses up a request, which a busy one does not.
  let answered = false;
  return {
    sending(
      { name, model }: NamedModel,
      share: Share,
      backup = false,
    ): AgentModel {
      const noted: AgentModel = async (request) => {
        try {
          // The work ends even if the model ignores being called off.
          const reply = await unlessAborted(model(request), request.signal);
          answered = true;
          return reply;
        } catch (error) {
          if (isBusy(error)) {
            (error as AgentError).model ??= name;
            onBusy(name);
          } else answered = true;
          throw error;
        }
      };
      return counted(noted, async () => {
        await onSend(share);
        onSent(name, backup);
      });
    },
    // A request that was never sent, or met only busy replies, is not one of
    // the round's own.
    perRequest(model: AgentModel): AgentModel {
      return async (request) => {
        answered = false;
        try {
          return await model(request);
        } catch (error) {
          if (!answered) budget.used -= 1;
          throw error;
        }
      };
    },
  };
}

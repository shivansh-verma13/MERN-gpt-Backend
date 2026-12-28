import type { Claim } from "../code/interviewer.js";
import type { Store } from "../types.js";
import type { JobEvent } from "./job.js";
import type { Clock } from "./repos.js";
import type { Kind } from "./types.js";

// Daily counts, to see whether the interviewer is doing well. A name holds only
// our own words: never anything from a repo, a model or a person.
export type CountName =
  | `rounds:${"started" | "ready" | "completed"}`
  | `rounds:stopped:${string}`
  | "quotes:refused"
  | `claims:${Claim["result"]}`
  | "reports"
  | `ratings:${Kind}:${"good" | "bad"}`
  | `ratings:reason:${string}`
  | `${"requests" | "busy" | "backup"}:${string}`
  | `steps:${string}`
  | `ms:${string}`
  | "first_questions";

export type Recorder = {
  // Today's counts, unless another day is named.
  count(name: CountName, by?: number, day?: string): void;
  step(
    round: string,
    info: { step: string; model?: string; ms: number; result: string },
  ): void;
};

// A count is never waited for, and one that fails fails nothing else.
export function createRecorder(store: Store, clock: Clock) {
  const pending = new Set<Promise<void>>();
  function run(work: () => Promise<unknown>) {
    const done: Promise<void> = work()
      .then(
        () => {},
        () => console.log(JSON.stringify({ event: "count_failed" })),
      )
      .finally(() => pending.delete(done));
    pending.add(done);
  }
  const recorder: Recorder = {
    count(
      name,
      by = 1,
      day = new Date(clock.now()).toISOString().slice(0, 10),
    ) {
      run(async () => store.addCounts(day, { [name]: by }));
    },
    // The times are sums, to be divided by how many steps went "ok".
    step(_round, { step, ms, result }) {
      recorder.count(`steps:${step}:${result}`);
      if (result === "ok") recorder.count(`ms:${step}`, Math.round(ms));
    },
  };

  return {
    ...recorder,
    onEvent(event: JobEvent) {
      const { count } = recorder;
      if (event.type === "sent") count(`requests:${event.model}`);
      else if (event.type === "busy") count(`busy:${event.model}`);
      else if (event.type === "backup") count(`backup:${event.model}`);
      else if (event.type === "refused_quote") count("quotes:refused");
      else if (event.type === "step") recorder.step(event.roundId, event);
      else if (event.type === "stopped")
        count(`rounds:stopped:${event.reason}`);
      else {
        count("rounds:ready");
        run(async () => {
          const round = await store.get("code_rounds", event.roundId);
          // A retried round's wait says nothing about ours.
          if (!round || round.retries?.length) return;
          count("first_questions");
          count("ms:first_question", clock.now() - Date.parse(round.createdAt));
        });
      }
    },
    async idle() {
      while (pending.size) await Promise.all(pending);
    },
  };
}

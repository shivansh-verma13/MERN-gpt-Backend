import { gunzipSync, gzipSync } from "node:zlib";
import { fetchSnapshot } from "../code/github.js";
import type { Snapshot } from "../code/types.js";
import type { Store } from "../types.js";
import { Stop, Superseded, unlessAborted } from "./sending.js";
import type { CodeRound } from "./types.js";

const GITHUB_MS = 60_000;
const SNAPSHOT_MS = 86_400_000;

export type Clock = {
  now(): number;
  // Returns a way to call it off.
  after(ms: number, run: () => void): () => void;
};
export const realClock: Clock = {
  now: Date.now,
  after(ms, run) {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};
// A caller's own time, which stands still while it waits its turn to download.
export type Timer = { pause(): void; resume(): void };

// The text of rounds' repos. One of these is shared by all who download.
export function createRepos({
  store,
  githubToken,
  fetchSnapshot: download = fetchSnapshot,
  clock = realClock,
}: {
  store: Store;
  githubToken?: string;
  fetchSnapshot?: typeof fetchSnapshot;
  clock?: Clock;
}) {
  // Settles when the last download asked for has ended.
  let downloads: Promise<unknown> = Promise.resolve();

  async function oneDownload<T>(
    signal: AbortSignal,
    timer: Timer | undefined,
    step: () => Promise<T>,
  ) {
    const before = downloads;
    const mine = (async () => {
      timer?.pause();
      try {
        await unlessAborted(before, signal);
      } finally {
        timer?.resume();
      }
      return step();
    })();
    // One that leaves the queue early must not let the next one past.
    // Its results are dropped, or each link would keep every repo before it.
    downloads = Promise.allSettled([before, mine]).then(() => {});
    return mine;
  }

  // The saved text of the round's repo, or the same commit fetched again.
  return async function snapshotFor(
    row: CodeRound,
    signal: AbortSignal,
    timer?: Timer,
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
    const snapshot = await oneDownload(signal, timer, async () => {
      const limit = new AbortController();
      const cancel = clock.after(GITHUB_MS, () =>
        limit.abort(new Stop("github_unavailable")),
      );
      try {
        const either = AbortSignal.any([signal, limit.signal]);
        // The queue is freed even by a download that ignores this.
        return await unlessAborted(
          download(address, { token: githubToken, signal: either }),
          either,
        );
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
      await store
        .insert("repo_snapshots", { id: row.id, ...value })
        // Another server saved the same repo first.
        .catch((error) => {
          if (error?.code !== 11000) throw error;
        });
    // Deleted while this was on its way, so none of its text is kept.
    if (!(await store.get("code_rounds", row.id))) {
      await store.remove("repo_snapshots", row.id, {});
      throw new Superseded();
    }
    return snapshot;
  };
}

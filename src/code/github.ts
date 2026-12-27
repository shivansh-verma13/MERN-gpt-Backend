import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { createGunzip } from "node:zlib";
import tar from "tar-stream";
import { parseRepoUrl } from "./repo-url.js";
import { createSelector, MAX_FILE_BYTES } from "./snapshot.js";
import { RepoError, type Snapshot } from "./types.js";

const API = "https://api.github.com";
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 200 * 1024 * 1024;
const MAX_ENTRIES = 50_000;
const MIN_CODE_FILES = 3;
const MIN_CODE_CHARACTERS = 2000;
const codeFile =
  /\.([cm]?[jt]sx?|py|rb|go|rs|java|kts?|scala|c|h|cc|cpp|hpp|cs|php|swift|mm?|sh|sql|vue|svelte|astro|dart|exs?|erl|hs|clj|lua|r|pl|sol|zig)$/i;

const unavailable = () =>
  new RepoError(
    "github_unavailable",
    "GitHub could not be reached just now, so please try again in a few minutes.",
  );
const notFound = () =>
  new RepoError(
    "not_found",
    "That repo could not be found, so check the address and that it is public.",
  );
const tooBig = () =>
  new RepoError(
    "too_big",
    "That repo is too big to read, so please try a smaller one.",
  );
const tooLittle = () =>
  new RepoError(
    "too_little_code",
    "There is not enough code here for an interview, so try another repo or folder.",
  );

type Options = {
  token?: string;
  request?: typeof fetch;
  signal: AbortSignal;
};

// For the steps that can fail on GitHub's side. The error itself is dropped,
// as one from fetch can quote the token. An abort is the caller's doing.
async function fromGitHub<T>(signal: AbortSignal, step: () => T | Promise<T>) {
  try {
    return await step();
  } catch {
    signal.throwIfAborted();
    throw unavailable();
  }
}

// Redirects are followed by hand so the token never leaves api.github.com.
async function callApi(
  path: string,
  accept: string,
  { token, request = fetch, signal }: Options,
) {
  let url = API + path;
  for (let redirects = 0; ; redirects++) {
    const response = await fromGitHub(signal, () =>
      request(url, {
        headers: {
          accept,
          "user-agent": "interview-lab",
          "x-github-api-version": "2022-11-28",
          ...(token && { authorization: `Bearer ${token}` }),
        },
        redirect: "manual",
        signal,
      }),
    );
    const { status } = response;
    if (response.ok) return response;
    await fromGitHub(signal, () => response.body?.cancel());
    if ([401, 403, 429].includes(status) || status >= 500) throw unavailable();
    if (status < 300 || status >= 400) return response;
    const location = response.headers.get("location");
    if (redirects === 3 || !location) throw unavailable();
    const next = await fromGitHub(signal, () => new URL(location, url));
    if (next.origin !== API) throw unavailable();
    url = next.href;
  }
}

async function findRepo(owner: string, repo: string, options: Options) {
  const response = await callApi(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    "application/vnd.github+json",
    options,
  );
  if ([404, 451].includes(response.status)) throw notFound();
  if (!response.ok) throw unavailable();
  const found = (await fromGitHub(options.signal, () => response.json())) as {
    name?: unknown;
    owner?: { login?: unknown };
    private?: unknown;
    default_branch?: unknown;
  } | null;
  if (!found) throw unavailable();
  if (found.private === true) throw notFound();
  const { name, default_branch: branch } = found;
  const login = found.owner?.login;
  if (
    typeof name !== "string" ||
    typeof login !== "string" ||
    typeof branch !== "string"
  )
    throw unavailable();
  return { owner: login, repo: name, branch };
}

// A branch name may hold slashes, so try ever longer starts of the address.
async function findCommit(
  repoPath: string,
  tree: string[],
  branch: string,
  options: Options,
) {
  const tries = tree.length
    ? tree.slice(0, 4).map((_, index) => ({
        ref: tree.slice(0, index + 1).join("/"),
        folder: tree.slice(index + 1).join("/"),
      }))
    : [{ ref: branch, folder: "" }];
  for (const { ref, folder } of tries) {
    const response = await callApi(
      `/repos/${repoPath}/commits/${encodeURIComponent(ref)}`,
      "application/vnd.github.sha",
      options,
    );
    if ([404, 422].includes(response.status)) continue;
    if (response.status === 409) throw tooLittle();
    if (!response.ok) throw unavailable();
    const sha = (
      await fromGitHub(options.signal, () => response.text())
    ).trim();
    if (!/^[0-9a-f]{40}$/i.test(sha)) throw unavailable();
    return { sha, folder };
  }
  throw new RepoError(
    "branch_not_found",
    "That branch could not be found in the repo, so check the address.",
  );
}

function limit(bytes: number) {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.length;
      if (total > bytes) done(tooBig());
      else done(null, chunk);
    },
  });
}

// Reads the archive as it arrives; nothing is written to disk.
async function readArchive(
  url: string,
  folder: string,
  { request = fetch, signal }: Options,
) {
  const response = await fromGitHub(signal, () =>
    request(url, {
      headers: { "user-agent": "interview-lab" },
      redirect: "manual",
      signal,
    }),
  );
  if (response.status !== 200 || !response.body) {
    await fromGitHub(signal, () => response.body?.cancel());
    throw unavailable();
  }

  const selector = createSelector(folder);
  let found = !folder;
  const extract = tar.extract();
  let entries = 0;
  // A throw from our own code would otherwise escape the pipeline, so it is
  // held here, stops the download and is rethrown unchanged.
  let bug: { error: unknown } | undefined;
  const guard = (step: () => void) => {
    try {
      step();
    } catch (error) {
      bug ??= { error };
      extract.destroy(new Error("stopped"));
    }
  };
  extract.on("entry", (header, stream, next) =>
    guard(() => {
      if (++entries > MAX_ENTRIES) return void extract.destroy(tooBig());
      // GitHub puts everything under one top folder.
      const path = header.name.slice(header.name.indexOf("/") + 1);
      const link = header.type === "symlink" || header.type === "link";
      const file = header.type === "file" || header.type === "contiguous-file";
      const usable =
        (file || link) &&
        header.name.includes("/") &&
        !path.split("/").some((part) => ["", ".", ".."].includes(part));
      if (usable && path.startsWith(`${folder}/`)) found = true;

      const chunks: Buffer[] = [];
      // One byte past the limit is enough to show that a file is too big.
      let room =
        usable && file && selector.wants(path) ? MAX_FILE_BYTES + 1 : 0;
      stream.on("data", (data) => {
        if (!room) return;
        const part = (data as Buffer).subarray(0, room);
        room -= part.length;
        chunks.push(part);
      });
      stream.on("end", () =>
        guard(() => {
          if (usable) selector.add(path, Buffer.concat(chunks), link);
          next();
        }),
      );
    }),
  );

  try {
    await pipeline(
      Readable.fromWeb(response.body as ReadableStream),
      limit(MAX_DOWNLOAD_BYTES),
      createGunzip(),
      limit(MAX_UNPACKED_BYTES),
      extract,
      { signal },
    );
  } catch (error) {
    signal.throwIfAborted();
    if (bug) throw bug.error;
    // Our own limits, or else a broken download or archive.
    throw error instanceof RepoError ? error : unavailable();
  }
  if (!found)
    throw new RepoError(
      "folder_not_found",
      "That folder could not be found or has no files, so check the address.",
    );
  return selector.finish();
}

export async function fetchSnapshot(
  input: string,
  options: Options,
): Promise<Snapshot> {
  const address = parseRepoUrl(input);
  options.signal.throwIfAborted();
  const { owner, repo, branch } = await findRepo(
    address.owner,
    address.repo,
    options,
  );
  const repoPath = `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const { sha, folder } = await findCommit(
    repoPath,
    address.tree,
    branch,
    options,
  );
  const picked = await readArchive(
    `https://codeload.github.com/${repoPath}/tar.gz/${sha}`,
    folder,
    options,
  );
  const code = picked.files.filter((file) => codeFile.test(file.path));
  const characters = code.reduce((sum, file) => sum + file.text.length, 0);
  if (code.length < MIN_CODE_FILES || characters < MIN_CODE_CHARACTERS)
    throw tooLittle();
  return { owner, repo, sha, folder, ...picked };
}

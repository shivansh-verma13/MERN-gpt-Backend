import { RepoError, type Snapshot } from "./types.js";

export const MAX_FILE_BYTES = 200 * 1024;
const MAX_FILES = 400;
const MAX_TEXT_BYTES = 3 * 1024 * 1024;
// A hostile archive can name millions of things, so these bound what is kept.
const MAX_PATH_LENGTH = 1000;
const MAX_SKIPPED = 1000;
const MAX_FOLDERS = 1000;
const MAX_LISTED_FOLDERS = 50;

const skippedFolders = /^(node_modules|dist|build|vendor|\.git)$/i;
const skippedNames: [RegExp, string][] = [
  [/\.env$/i, "environment file"],
  [/\.(pem|key)$/i, "key file"],
  [
    /\.lock$|^(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|bun\.lockb|go\.sum)$/i,
    "lock file",
  ],
  [/[.-]min\.(js|mjs|cjs|css)(\.map)?$/i, "minified file"],
  [/\.(png|jpe?g|gif|webp|avif|bmp|ico|svg|tiff?|heic|psd)$/i, "image"],
];

const secrets = [
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/,
  // GitHub
  /gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{50}/,
  // Google
  /AIza[\w-]{35}(?![\w-])|GOCSPX-[\w-]{28}/,
  // AWS, also after %XX. ASIA starts ordinary words, so that one needs a digit.
  /(?:(?<![A-Z0-9])|(?<=%[0-9A-Fa-f]{2}))(?:AKIA|ASIA(?=[A-Z]*\d))[A-Z0-9]{16}(?![A-Z0-9])/,
  // OpenAI style. Not inside a word such as "task-", but after _, \n or %XX.
  /(?:(?<![A-Za-z0-9-])|(?<=\\[nrt]|%[0-9A-Fa-f]{2}))sk-(?:(?:proj|svcacct|admin|ant)-[\w-]{32}|[A-Za-z0-9]{32})/,
];

// Why a path is left out whatever is in it, and what to record it as.
function skipByName(path: string) {
  const parts = path.split("/");
  const name = parts.at(-1)!;
  for (const [index, part] of parts.entries()) {
    if (index < parts.length - 1 && skippedFolders.test(part))
      return {
        path: parts.slice(0, index + 1).join("/"),
        reason: "dependency or build folder",
      };
    if (/^\.env/i.test(part)) return { path, reason: "environment file" };
  }
  const match = skippedNames.find(([pattern]) => pattern.test(name));
  return match && { path, reason: match[1] };
}

function decode(bytes: Buffer) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

const isAttributes = (path: string) =>
  path === ".gitattributes" || path.endsWith("/.gitattributes");

// GitHub leaves export-ignore files out of its archives without saying so.
// A file too long to check in full counts, as it cannot be ruled out.
const leavesFilesOut = (bytes: Buffer) =>
  bytes.length > MAX_FILE_BYTES ||
  bytes
    .toString()
    .split("\n")
    .some((line) => !/^\s*#/.test(line) && /\sexport-ignore(\s|$)/.test(line));

const order = (a: { path: string }, b: { path: string }) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

// Takes one file at a time, so a big repo is never all held in memory.
export function createSelector(folder: string) {
  const prefix = folder ? `${folder}/` : "";
  let files: Snapshot["files"] = [];
  const skipped = new Map<string, string>();
  const folders = new Map<string, { files: number; bytes: number }>();
  let count = 0;
  let size = 0;
  let complete = !folder;
  let attributes: string | undefined;

  const full = () => count > MAX_FILES || size > MAX_TEXT_BYTES;
  const skip = (path: string, reason: string) => {
    if (skipped.size < MAX_SKIPPED)
      skipped.set(path.slice(0, MAX_PATH_LENGTH), reason);
  };

  return {
    // True when add() needs the file's contents.
    wants: (path: string) =>
      isAttributes(path) ||
      (path.startsWith(prefix) &&
        path.length <= MAX_PATH_LENGTH &&
        !skipByName(path)),

    add(path: string, bytes: Buffer, link = false) {
      // Looked at wherever it is, even outside the chosen folder.
      if (!link && isAttributes(path) && leavesFilesOut(bytes))
        attributes ??= path.slice(0, MAX_PATH_LENGTH);
      if (!path.startsWith(prefix)) return;
      if (path.length > MAX_PATH_LENGTH) {
        complete = false;
        return skip(path, "path is too long");
      }
      const named = skipByName(path);
      if (named) return skip(named.path, named.reason);
      if (link) return skip(path, "symbolic link");
      // Checked before size: a large binary file is left out for what it is.
      if (bytes.includes(0)) return skip(path, "binary file");
      if (bytes.length > MAX_FILE_BYTES) {
        complete = false;
        return skip(path, "larger than 200 KB");
      }
      const text = decode(bytes);
      if (text === undefined) {
        complete = false;
        return skip(path, "not UTF-8 text");
      }
      if (secrets.some((pattern) => pattern.test(text))) {
        complete = false;
        return skip(path, "looks like it contains a key");
      }

      count += 1;
      size += bytes.length;
      const rest = path.slice(prefix.length);
      if (rest.includes("/")) {
        const child = prefix + rest.slice(0, rest.indexOf("/"));
        let total = folders.get(child);
        if (!total && folders.size < MAX_FOLDERS)
          folders.set(child, (total = { files: 0, bytes: 0 }));
        if (total) {
          total.files += 1;
          total.bytes += bytes.length;
        }
      }
      if (full()) files = [];
      else files.push({ path, text: text.replaceAll("\r\n", "\n") });
    },

    finish(): Pick<Snapshot, "files" | "skipped" | "complete"> {
      if (full())
        throw new RepoError(
          "too_much_text",
          "There is too much code here to read at once, so choose a smaller folder.",
          [...folders]
            .map(([path, total]) => ({ path, ...total }))
            .sort((a, b) => b.bytes - a.bytes || order(a, b))
            .slice(0, MAX_LISTED_FOLDERS),
        );
      if (attributes) {
        complete = false;
        skipped.set(
          attributes,
          "may keep some files out of the download from GitHub",
        );
      }
      return {
        files: files.sort(order),
        skipped: [...skipped]
          .map(([path, reason]) => ({ path, reason }))
          .sort(order),
        complete,
      };
    },
  };
}

export function selectFiles(
  entries: { path: string; bytes: Buffer }[],
  folder: string,
) {
  const selector = createSelector(folder);
  for (const { path, bytes } of entries) selector.add(path, bytes);
  return selector.finish();
}

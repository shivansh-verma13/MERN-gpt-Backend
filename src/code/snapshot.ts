import { RepoError, type Snapshot } from "./types.js";

export const MAX_FILE_BYTES = 200 * 1024;
const MAX_FILES = 400;
const MAX_TEXT_BYTES = 3 * 1024 * 1024;
// A hostile archive can name millions of things, so these bound what is kept.
const MAX_PATH_LENGTH = 1000;
const MAX_SKIPPED = 1000;

const skippedFolders = /^(node_modules|dist|build|vendor|\.git)$/i;
const skippedNames: [RegExp, string][] = [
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
  /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{50})/,
  // Google
  /(?<![\w-])(?:AIza[\w-]{35}(?![\w-])|GOCSPX-[\w-]{28})/,
  // AWS. ASIA also starts ordinary words, so that one needs a digit.
  /(?<![A-Z0-9])(?:AKIA|ASIA(?=[A-Z]*\d))[A-Z0-9]{16}(?![A-Z0-9])/,
  // OpenAI style
  /(?<![\w-])sk-(?:(?:proj|svcacct|admin|ant)-[\w-]{32}|[A-Za-z0-9]{32})/,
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

  const full = () => count > MAX_FILES || size > MAX_TEXT_BYTES;
  const skip = (path: string, reason: string) => {
    if (skipped.size < MAX_SKIPPED)
      skipped.set(path.slice(0, MAX_PATH_LENGTH), reason);
  };

  return {
    // True when add() needs the file's contents.
    wants: (path: string) =>
      path.startsWith(prefix) &&
      path.length <= MAX_PATH_LENGTH &&
      !skipByName(path),

    add(path: string, bytes: Buffer, link = false) {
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
      if (text === undefined) return skip(path, "binary file");
      if (secrets.some((pattern) => pattern.test(text))) {
        complete = false;
        return skip(path, "looks like it contains a key");
      }

      count += 1;
      size += bytes.length;
      const rest = path.slice(prefix.length);
      if (rest.includes("/")) {
        const child = prefix + rest.slice(0, rest.indexOf("/"));
        const total = folders.get(child) ?? { files: 0, bytes: 0 };
        total.files += 1;
        total.bytes += bytes.length;
        folders.set(child, total);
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
            .sort((a, b) => b.bytes - a.bytes || order(a, b)),
        );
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

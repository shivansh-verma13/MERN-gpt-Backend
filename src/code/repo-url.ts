import { RepoError } from "./types.js";

const badUrl = () =>
  new RepoError(
    "bad_url",
    "Paste a public GitHub address that looks like https://github.com/owner/repo.",
  );

function decodePart(part: string) {
  let text: string;
  try {
    text = decodeURIComponent(part);
  } catch {
    throw badUrl();
  }
  if (["", ".", ".."].includes(text) || /[/\\\p{Cc}\p{Cs}]/u.test(text))
    throw badUrl();
  return text;
}

// People paste this, and GitHub API addresses are built from what comes back.
export function parseRepoUrl(input: string) {
  if (typeof input !== "string") throw badUrl();
  const address = input.trim();
  if (address.length > 2000 || !URL.canParse(address)) throw badUrl();
  const url = new URL(address);
  if (
    url.protocol !== "https:" ||
    url.host !== "github.com" ||
    url.username ||
    url.password
  )
    throw badUrl();

  // URL quietly rewrites "..", backslashes and tabs, so read the path as typed.
  const typed = /^https:\/\/github\.com(\/[^?#]*)?(?:[?#]|$)/i.exec(address);
  if (!typed) throw badUrl();
  const parts = (typed[1] ?? "").split("/").slice(1);
  while (parts.at(-1) === "") parts.pop();

  const [owner = "", name = "", marker, ...tree] = parts.map(decodePart);
  const repo = name.replace(/\.git$/i, "");
  if (
    !/^[a-z\d](?:[a-z\d-]{0,38})$/i.test(owner) ||
    !/^[\w.-]{1,100}$/.test(repo) ||
    repo === "." ||
    repo.includes("..") ||
    (marker !== undefined && marker !== "tree")
  )
    throw badUrl();
  return { owner, repo, tree };
}

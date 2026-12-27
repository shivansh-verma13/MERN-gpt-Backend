export type RepoErrorCode =
  | "bad_url"
  | "not_found"
  | "branch_not_found"
  | "folder_not_found"
  | "too_big"
  | "too_much_text"
  | "too_little_code"
  | "github_unavailable";

export class RepoError extends Error {
  constructor(
    public code: RepoErrorCode,
    message: string,
    public folders: { path: string; files: number; bytes: number }[] = [],
  ) {
    super(message);
  }
}

export type Snapshot = {
  owner: string;
  repo: string;
  sha: string;
  folder: string;
  files: { path: string; text: string }[];
  skipped: { path: string; reason: string }[];
  complete: boolean;
};

export type Evidence = {
  path: string;
  from: number;
  to: number;
  quote: string;
};

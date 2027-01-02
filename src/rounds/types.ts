import type { AgentModel, Budget } from "../code/agent.js";
import type { CheckedAnswer, CodeQuestion, Lead } from "../code/interviewer.js";
import type { Ledger } from "../code/tools.js";
import type { IntegrityEvent } from "../interview.js";

export type Kind = "role" | "resume" | "code" | "connect";
// The text of each is "" when not given.
export type RoundInput = {
  role: string;
  job: string;
  resume: string;
  repo: string;
};
export type RoundQuestion = {
  n: number;
  kind: Kind;
  text: string;
  about: { from: "resume" | "job"; quote: string } | null;
  // Set for "code" and "connect".
  code: CodeQuestion | null;
};
export type Coaching = {
  worked: { quote: string; why: string }[];
  missing: string[];
  stronger: string | null;
};
export type Spend = {
  model: AgentModel;
  budget: Budget;
  spare: { left: number };
  signal: AbortSignal;
};

export type RoundStatus =
  "reading" | "writing" | "planning" | "ready" | "completed" | "stopped";
export type CodeRound = {
  id: string;
  ownerId: string;
  createRequestId: string;
  mode: "demo" | "live";
  format: "text" | "audio" | "video" | "simulation";
  input: RoundInput; // The résumé is already cleaned.
  repo: { owner: string; name: string; sha: string; folder: string } | null;
  status: RoundStatus;
  stopReason: string | null;
  beatAt: string;
  // The job that is preparing the round, or prepared it last.
  jobId: string | null;
  // The day the round was taken from the account's one a day.
  startDay: string;
  steps: { text: string; at: string }[];
  leads: Lead[] | null;
  ledger: Ledger;
  codeQuestions: CodeQuestion[];
  questions: RoundQuestion[];
  answers: {
    n: number;
    requestId: string;
    answer: string;
    checked: CheckedAnswer | null;
    coaching: Coaching | null;
    at: string;
  }[];
  reports: { n: number; claim: number; at: string }[];
  // `day` is the one whose counts hold the rating.
  ratings: { n: number; good: boolean; reason: string | null; day?: string }[];
  requestsUsed: number;
  spareLeft: number;
  // The most requests the round may send. Rounds saved before this was kept
  // don't have it.
  requestLimit?: number;
  // Whether it was made to ask about code. Missing means it was.
  asksCode?: boolean;
  // What was set aside from the day's shares and how much of it was sent. The
  // writer's requests have a share of their own.
  reserved: {
    day: string;
    amount: number;
    sent: number;
    writerAmount: number;
    writerSent: number;
  };
  integrity: IntegrityEvent[];
  // The requestId of each retry.
  retries?: string[];
  // The question of each recording that counts against its limit.
  recordings?: number[];
  version: number;
  createdAt: string;
  updatedAt: string;
};
// A repo's text while its round needs it: the id is the round's, the data is
// gzip as base64.
export type RepoSnapshot = {
  id: string;
  ownerId: string;
  data: string;
  expiresAt: Date;
};

// The three questions of a round. A job description changes what is asked, not this.
// Without code questions, a repo is only used to check what the résumé says.
export function kindsFor(
  { resume, repo }: RoundInput,
  codeQuestions: boolean,
): Kind[] {
  if (resume.trim()) {
    if (!repo.trim()) return ["resume", "resume", "role"];
    return codeQuestions
      ? ["resume", "code", "connect"]
      : ["resume", "connect", "role"];
  }
  return repo.trim() && codeQuestions
    ? ["code", "code", "role"]
    : ["role", "role", "role"];
}

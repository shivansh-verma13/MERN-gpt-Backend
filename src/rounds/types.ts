import type { AgentModel, Budget } from "../code/agent.js";
import type { CodeQuestion } from "../code/interviewer.js";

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

// The three questions of a round. A job description changes what is asked, not this.
export function kindsFor({ resume, repo }: RoundInput): Kind[] {
  if (resume.trim())
    return repo.trim()
      ? ["resume", "code", "connect"]
      : ["resume", "resume", "role"];
  return repo.trim() ? ["code", "code", "role"] : ["role", "role", "role"];
}

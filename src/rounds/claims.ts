import type { AgentModel } from "../code/agent.js";
import {
  checkAnswer,
  type CheckedAnswer,
  type CodeQuestion,
  type Round,
} from "../code/interviewer.js";

// A résumé claim is never called false: the repo may not be all of the work.
export function neverFalse(checked: CheckedAnswer): CheckedAnswer {
  if (!checked.claims.some(({ result }) => result === "contradicted"))
    return checked;
  return {
    claims: checked.claims.map((claim) =>
      claim.result === "contradicted"
        ? {
            text: claim.text,
            result: "unsettled",
            evidence: [],
            note: "I couldn't find this in the repo.",
            wouldSettle: "The lines of code that show this.",
          }
        : claim,
    ),
    // A better answer written from the code could say the claim is false.
    stronger: null,
  };
}

export async function checkClaim(
  round: Round,
  question: CodeQuestion,
  answer: string,
  model: AgentModel,
  signal: AbortSignal,
): Promise<CheckedAnswer> {
  return neverFalse(await checkAnswer(round, question, answer, model, signal));
}

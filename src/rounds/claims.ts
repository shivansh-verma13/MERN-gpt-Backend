import type { AgentModel } from "../code/agent.js";
import {
  checkAnswer,
  type CheckedAnswer,
  type CodeQuestion,
  type Round,
} from "../code/interviewer.js";

// A résumé claim is never called false: the repo may not be all of the work. So a
// doubt says nothing of the model's own, in its note or anywhere else.
export function neverFalse(checked: CheckedAnswer): CheckedAnswer {
  const backed = checked.claims.every(({ result }) => result === "supported");
  return {
    claims: checked.claims.map((claim) =>
      claim.result === "supported"
        ? claim
        : {
            text: claim.text,
            result: "unsettled",
            evidence: [],
            note: "I couldn't find this in the repo.",
            wouldSettle: "The lines of code that show this.",
          },
    ),
    // A better answer written from the code could say a doubted claim is false.
    stronger: backed ? checked.stronger : null,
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

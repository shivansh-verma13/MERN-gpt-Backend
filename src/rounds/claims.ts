import type { AgentModel } from "../code/agent.js";
import {
  checkAnswer,
  DOCUMENT,
  type CheckedAnswer,
  type CodeQuestion,
  type Round,
} from "../code/interviewer.js";
import { CLAIM_REQUESTS } from "../code/interviewer-prompts.js";

// A résumé claim is never called false: the repo may not be all of the work. So a
// doubt says nothing of the model's own, in its note or anywhere else. And it is
// about something built, so only lines of code back it up: a search that found
// nothing never does, and nor does a document: it says, and does not show.
// checkAnswer holds comments to the same, as only it has the files.
export function neverFalse(checked: CheckedAnswer): CheckedAnswer {
  const isBacked = ({ result, evidence }: CheckedAnswer["claims"][number]) =>
    result === "supported" && evidence.some(({ path }) => !DOCUMENT.test(path));
  const backed = checked.claims.every(isBacked);
  return {
    claims: checked.claims.map((claim) =>
      isBacked(claim)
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
  const options = { requests: CLAIM_REQUESTS, resume: true };
  return neverFalse(
    await checkAnswer(round, question, answer, model, signal, options),
  );
}

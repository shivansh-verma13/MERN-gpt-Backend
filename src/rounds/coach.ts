import { z } from "zod";
import type { ToolDefinition } from "../code/tools.js";
import { Rejected } from "../code/interviewer.js";
import { ask, parse } from "./ask.js";
import { quantities } from "./numbers.js";
import type { Coaching, RoundQuestion, Spend } from "./types.js";

const MOST = 3;
// An answer this short has too little in it to praise.
const TOO_SHORT_TO_PRAISE = 10;

const SYSTEM = `You are an experienced interviewer, coaching someone on an answer they gave. The job can be any kind of work. You can't know whether what they say happened, so never call it true or false. Submit your coaching with submit_coaching.

What to send:
- worked: up to ${MOST} things that worked. Each has a quote of two words or more, copied character for character from the answer, and why it helps. Send none if nothing worked, such as when the answer does not address the question. Never invent praise.
- missing: one to ${MOST} things the answer left out, each a short, plain sentence.
- stronger: a better version of their answer in two to four sentences, using only what they said. Add no facts, names or results. Write numbers as they did, and add none. Use null if there is too little to work with.

Never give a score or a grade.`;

const coachInput = z.object({
  worked: z.array(
    z.object({
      quote: z.string().describe("Copied word for word from the answer."),
      why: z.string().describe("Why it helps."),
    }),
  ),
  missing: z.array(z.string()).describe("What the answer left out."),
  stronger: z
    .string()
    .nullish()
    .describe("A better answer, using only what the person said."),
});

const submitCoaching: ToolDefinition = {
  name: "submit_coaching",
  description: "Submit the coaching on this answer.",
  schema: z.toJSONSchema(coachInput),
};

// Whether these words are in the answer as whole words, so that "did" is not
// found in "didn't".
function quotes(answer: string, quote: string) {
  if ((quote.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)?.length ?? 0) < 2)
    return false;
  const opens = /^['’]?[\p{L}\p{N}\p{M}]/u;
  const closes = /[\p{L}\p{N}\p{M}]['’]?$/u;
  for (
    let at = answer.indexOf(quote);
    at !== -1;
    at = answer.indexOf(quote, at + 1)
  ) {
    const before = answer.slice(Math.max(0, at - 3), at);
    const after = answer.slice(at + quote.length, at + quote.length + 3);
    if (
      !(closes.test(before) && opens.test(quote)) &&
      !(closes.test(quote) && opens.test(after))
    )
      return true;
  }
  return false;
}

export async function coachAnswer(
  question: RoundQuestion,
  answer: string,
  spend: Spend,
): Promise<Coaching> {
  const said = new Set(quantities(answer));
  const short = answer.trim().split(/\s+/).length <= TOO_SHORT_TO_PRAISE;

  return ask({
    spend,
    system: SYSTEM,
    what: "Coach this answer. Below are the question, what it was about and the answer.",
    data: {
      question: question.text,
      ...(question.about && { about: question.about }),
      answer,
    },
    submit: submitCoaching,
    accept(args) {
      const { worked, missing, stronger } = parse(coachInput, args);
      const left = missing.map((text) => text.trim()).filter(Boolean);
      if (!left.length)
        throw new Rejected(
          "missing is empty: name at least one thing the answer left out.",
        );
      const better = stronger?.trim();
      return {
        // Praise that does not quote the answer is left out.
        worked: short
          ? []
          : worked
              .filter(({ quote, why }) => why.trim() && quotes(answer, quote))
              .slice(0, MOST),
        missing: left.slice(0, MOST),
        stronger:
          better && quantities(better).every((each) => said.has(each))
            ? better
            : null,
      };
    },
  });
}

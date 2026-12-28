import { z } from "zod";
import type { ToolDefinition } from "../code/tools.js";
import { Rejected } from "../code/interviewer.js";
import { ask, parse } from "./ask.js";
import type { Coaching, RoundQuestion, Spend } from "./types.js";

const MOST = 3;
// An answer this short has too little in it to praise.
const TOO_SHORT_TO_PRAISE = 10;

const SYSTEM = `You are an experienced interviewer, coaching someone on an answer they gave. The job can be any kind of work. You can't know whether what they say happened, so never call it true or false. Submit your coaching with submit_coaching.

What to send:
- worked: up to ${MOST} things that worked. Each has a quote, copied character for character from the answer, and why it helps. Send none if nothing worked, such as when the answer does not address the question. Never invent praise.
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

// "one" is left out, as it is seldom a count: "one of them".
const WORDS: Record<string, number> = Object.fromEntries([
  ..."two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen"
    .split(" ")
    .map((word, i) => [word, i + 2]),
  ..."twenty thirty forty fifty sixty seventy eighty ninety"
    .split(" ")
    .map((word, i) => [word, (i + 2) * 10]),
  ["hundred", 100],
  ["thousand", 1000],
  ["lakh", 100_000],
  ["million", 1_000_000],
  ["crore", 10_000_000],
  ["billion", 1_000_000_000],
]);

// The numbers in a text, so that 2,400 and 2400 are the same one.
function numbers(text: string) {
  const bare = text.replace(/(?<=\d),(?=\d{2,3}(?!\d))/g, "");
  const digits = (bare.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
  const words = (bare.toLowerCase().match(/\p{L}+/gu) ?? []).flatMap((word) =>
    Object.hasOwn(WORDS, word) ? [WORDS[word]] : [],
  );
  return [...digits, ...words];
}

export async function coachAnswer(
  question: RoundQuestion,
  answer: string,
  spend: Spend,
): Promise<Coaching> {
  const said = new Set(numbers(answer));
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
              .filter(
                ({ quote, why }) =>
                  quote.trim() && why.trim() && answer.includes(quote),
              )
              .slice(0, MOST),
        missing: left.slice(0, MOST),
        stronger:
          better && numbers(better).every((each) => said.has(each))
            ? better
            : null,
      };
    },
  });
}

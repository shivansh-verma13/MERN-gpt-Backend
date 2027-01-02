import { z } from "zod";
import { Rejected, type CodeQuestion, type Lead } from "../code/interviewer.js";
import type { ToolDefinition } from "../code/tools.js";
import { ask, parse } from "./ask.js";
import { removeContacts } from "./redact.js";
import {
  kindsFor,
  type Kind,
  type RoundInput,
  type RoundQuestion,
  type Spend,
} from "./types.js";

export type { Spend };

// Short enough to be read aloud.
const MAX_QUESTION = 300;
const MAX_QUOTE = 200;

type Written = Exclude<Kind, "code">;

// A round of role questions asks one of each. A single one is about judgement.
const ROLE_STYLES = [
  "one technical or practical question about doing the work of the role",
  "one question on judgement: a realistic situation in the role where there is a choice to make",
  "one question on past behaviour: something the person did, and what came of it",
];
const BRIEFS = {
  resume:
    "one question about work the résumé says the person did: what they did, decided or learned",
  connect:
    "one question that connects something the résumé says to the code described here: ask how the code does it, without suggesting that the résumé is wrong",
};
const LEADS_BRIEF =
  "The leads are notes from a reading of the code and may be wrong, so ask about what they describe and don't state any of it as fact.";

const SYSTEM = `You are an experienced interviewer, preparing to interview someone for a job. The job can be any kind of work. Write the questions you are asked for, in that order, and submit them with submit_plan.

Rules:
- Each question is at most ${MAX_QUESTION} characters, in plain English, and asks one thing.
- All questions are different, from each other and from any already asked.
- Write each question as you would say it to the person, in natural spoken English that is correct when read aloud.
- Refer to what the job description or résumé says in your own words. Never paste its wording into a question: exact words go only in the quote field. Names of tools, skills and products are fine.
- Fit the questions to the role. Don't assume what field it is in.
- Never suggest that something the person says about themselves is untrue.
- A quote is copied character for character from the résumé or job description, from two words to ${MAX_QUOTE} characters of one line, or all of a text that is a single word. "[removed]" is not one of the words.`;

const submitPlan: ToolDefinition = {
  name: "submit_plan",
  description: "Submit the interview questions, in the order asked for.",
  schema: z.toJSONSchema(
    z.object({
      questions: z.array(
        z.object({
          text: z.string().describe("The question."),
          quote: z
            .string()
            .nullish()
            .describe(
              "Exact words from the résumé or job description, where one is asked for.",
            ),
        }),
      ),
    }),
  ),
};

const planInput = z.object({
  questions: z.array(
    z.object({ text: z.string(), quote: z.string().nullish() }),
  ),
});

// What a question must quote from.
function sourceFor(kind: Written, job: string) {
  if (kind !== "role") return "resume" as const;
  return job.trim() ? ("job" as const) : null;
}

const NAMES = { resume: "résumé", job: "job description" };

const same = (text: string) =>
  text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

const countWords = (text: string) =>
  text
    .replaceAll("[removed]", " ")
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word)).length;

// A few words from one line, which says what a question is about. A source of
// one word, such as "Cashier", is quoted whole.
function isQuote(quote: string, source: string) {
  const words = countWords(quote);
  return (
    (words >= 2 || (words === 1 && quote === source.trim())) &&
    quote.length <= MAX_QUOTE &&
    !/[\r\n\u2028\u2029]/.test(quote)
  );
}

// Whether any words of the text would do as a quote: two next to each other on a
// line, or the whole of a text that is one word.
export function hasQuote(source: string) {
  if (isQuote(source.trim(), source)) return true;
  return source.split(/[\r\n\u2028\u2029]/).some((line) => {
    const words = [...line.matchAll(/\S+/g)].filter(([word]) =>
      countWords(word),
    );
    return words.slice(1).some((next, i) => {
      const end = next.index + next[0].length;
      return isQuote(line.slice(words[i].index, end), source);
    });
  });
}

const notes = ({ text, facts, basis }: CodeQuestion) => ({
  question: text,
  facts,
  quotes: basis.map(({ path, quote }) => ({ path, quote })),
});

export async function planQuestions(
  input: RoundInput,
  code: CodeQuestion[],
  spend: Spend,
  // Given for a round with no code questions: what its reading of the repo found.
  leads?: Lead[],
): Promise<RoundQuestion[]> {
  const kinds = kindsFor(input, !leads);
  // Here, so that no caller can forget.
  const resume = removeContacts(input.resume);
  const { role, job } = input;

  const needed = kinds.filter((kind) => kind === "code").length;
  if (code.length < needed)
    throw new Error(`This round needs ${needed} code questions.`);
  const used = code.slice(0, needed);

  const wanted = kinds.filter((kind) => kind !== "code");
  const allRole = kinds.every((kind) => kind === "role");
  const connects = kinds.includes("connect");
  const briefs = wanted.map((kind, i) => {
    const what = kind === "role" ? ROLE_STYLES[allRole ? i : 1] : BRIEFS[kind];
    const from = sourceFor(kind, job);
    const quote =
      from === "job"
        ? " Ask about something the job description asks for, and give its exact words in the quote field."
        : from === "resume"
          ? " Give the words of the résumé it is about in the quote field."
          : " No quote.";
    const notes = kind === "connect" && leads ? ` ${LEADS_BRIEF}` : "";
    return `${i + 1}. Write ${what}.${quote}${notes}`;
  });

  const written = await ask({
    spend,
    system: SYSTEM,
    what: `Write these questions:\n${briefs.join("\n")}\nBelow is the material to write them from.`,
    data: {
      role,
      ...(job.trim() && { job }),
      ...(resume.trim() && { resume }),
      ...(used.length && { alreadyAsked: used.map(({ text }) => text) }),
      // A connecting question is about the code, so it is shown all there is.
      ...(connects && (leads ? { leads } : { code: code.map(notes) })),
      ...(!connects &&
        code.length > needed && {
          otherCode: code.slice(needed).map(notes),
        }),
    },
    submit: submitPlan,
    accept(args) {
      const { questions } = parse(planInput, args);
      const reasons: string[] = [];
      const seen = new Set(used.map(({ text }) => same(text)));
      const read = wanted.map((kind, i) => {
        const fail = (reason: string) =>
          reasons.push(`Question ${i + 1}: ${reason}`);
        const text = questions[i]?.text.trim() ?? "";
        const from = sourceFor(kind, job);
        const quote = questions[i]?.quote ?? "";
        if (!same(text)) fail("it is missing");
        else if (text.length > MAX_QUESTION)
          fail(`it is longer than ${MAX_QUESTION} characters`);
        else if (seen.has(same(text))) fail("it repeats another question");
        seen.add(same(text));
        if (from) {
          const source = from === "job" ? job : resume;
          if (!isQuote(quote, source))
            fail(
              `it needs a quote from the ${NAMES[from]}, two words to ${MAX_QUOTE} characters of one line`,
            );
          else if (!source.includes(quote))
            fail(`its quote is not exact words from the ${NAMES[from]}`);
        }
        return { kind, text, about: from && { from, quote } };
      });
      if (reasons.length)
        throw new Rejected(
          ["Fix these and send every question again.", ...reasons].join("\n"),
        );
      return read;
    },
  });

  let nextCode = 0;
  let nextWritten = 0;
  return kinds.map((kind, i) => {
    const n = i + 1;
    if (kind === "code") {
      const question = used[nextCode++];
      return { n, kind, text: question.text, about: null, code: question };
    }
    const { text, about } = written[nextWritten++];
    return {
      n,
      kind,
      text,
      about,
      // Its answer is checked against the code, with no lines chosen beforehand.
      code:
        kind === "connect"
          ? {
              id: "connect",
              topic: "other",
              text,
              basis: [],
              facts: [],
              flow: [],
            }
          : null,
    };
  });
}

// For a round with no AI. These have to suit any job.
export function plainQuestions(role: string): RoundQuestion[] {
  const name = role.trim();
  return [
    `Walk me through a task that is central to the ${name} role. How would you do it, and how would you know it went well?`,
    `In the ${name} role, two urgent things need you at once. How do you decide what comes first, and whom do you tell?`,
    `Tell me about a time something went wrong in work that matters for the ${name} role. What did you do, and what came of it?`,
  ].map((text, i) => ({
    n: i + 1,
    kind: "role",
    text,
    about: null,
    code: null,
  }));
}

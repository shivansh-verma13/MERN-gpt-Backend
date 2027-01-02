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
- A quote is copied character for character from the résumé or job description: a whole line of it, or at least two words of one line, in at most ${MAX_QUOTE} characters. "[removed]" is not a word.`;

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

const NEWLINE = /[\r\n\u2028\u2029]/;
const LETTER = /[\p{L}\p{N}]/u;
const LETTERS = /[\p{L}\p{N}]/gu;
// Scripts written without spaces between words.
const UNSPACED =
  /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]/u;
const segmenter = new Intl.Segmenter("en", { granularity: "word" });

// Contacts that were taken out are no words, and nor are pieces of the marker.
const blank = (line: string) =>
  line.replaceAll("[removed]", (marker) => " ".repeat(marker.length));

// Where each word of a line starts and ends, from its first letter or number to
// its last, and how long those two characters are.
function* wordsOf(line: string) {
  for (const token of blank(line).matchAll(/\S+/g)) {
    const [text] = token;
    const parts = UNSPACED.test(text)
      ? segmenter.segment(text)
      : [{ segment: text, index: 0 }];
    for (const { segment, index } of parts) {
      const letters = segment.match(LETTERS);
      if (!letters) continue;
      const [head, tail] = [letters[0], letters[letters.length - 1]];
      const from = token.index + index;
      yield {
        start: from + segment.indexOf(head),
        end: from + segment.lastIndexOf(tail) + tail.length,
        head: head.length,
        tail: tail.length,
      };
    }
  }
}

// What a line is made of, besides marks such as a bullet or a full stop. An
// accent or a vowel sign belongs to the character before it, and what stands for
// a removed contact is no mark.
const KEPT = /\[removed\]|[\p{L}\p{N}]\p{M}*/gu;

// A line from the first of these to the last, found in one pass: a pattern tied
// to the end of the line is slow on a long run of marks.
function bare(line: string) {
  let from: number | undefined;
  let to = 0;
  for (const found of line.matchAll(KEPT)) {
    from ??= found.index;
    to = found.index + found[0].length;
  }
  return line.slice(from ?? 0, to);
}

const isWholeLine = (quote: string, line: string) =>
  line.includes(quote) &&
  bare(quote) === bare(line) &&
  LETTER.test(blank(line));

// A whole line, such as "Cashier", or a few words from one line, which says what
// a question is about.
function isQuote(quote: string, source: string) {
  // Half of a character could be found inside a whole one.
  if (!LETTER.test(quote) || /\p{Cs}/u.test(quote)) return false;
  if (quote.length > MAX_QUOTE || NEWLINE.test(quote)) return false;
  return source.split(NEWLINE).some((line) => {
    if (isWholeLine(quote, line)) return true;
    let at = line.indexOf(quote);
    if (at < 0) return false;
    const words = [...wordsOf(line)];
    // It holds two words if it reaches past the first word it touches.
    for (let i = 0; at >= 0; at = line.indexOf(quote, at + 1)) {
      while (words[i] && words[i].end <= at) i++;
      if (words[i + 1]?.start < at + quote.length) return true;
    }
    return false;
  });
}

// Whether the text holds anything that would do as a quote.
export function hasQuote(source: string) {
  return source.split(NEWLINE).some((line) => {
    const whole = bare(line);
    if (whole.length <= MAX_QUOTE) return isWholeLine(whole, line);
    // A longer line needs two words close enough, if only by their near ends.
    let last;
    for (const word of wordsOf(line)) {
      if (last) {
        const shortest = word.start + word.head - (last.end - last.tail);
        if (shortest <= MAX_QUOTE) return true;
      }
      last = word;
    }
    return false;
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
          if (!source.includes(quote))
            fail(`its quote is not exact words from the ${NAMES[from]}`);
          else if (!isQuote(quote, source))
            fail(
              `it needs a quote from the ${NAMES[from]}: a whole line, or at least two words of one line, in at most ${MAX_QUOTE} characters`,
            );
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

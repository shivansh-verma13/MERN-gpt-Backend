import type { present } from "./routes.js";

type Shown = ReturnType<typeof present>;
type Lines = { path: string; from: number; to: number; quote: string };

const NEWLINES = /\r\n?|[\u2028\u2029]/g;

// Text from a repo, a model or a person, so that none of it is read as HTML or
// Markdown. An indented line would be read as code, so indents go.
const literal = (text: string) =>
  text
    .replace(NEWLINES, "\n")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\\`*_{}[\]()#+.!|~=:@-]/g, "\\$&")
    .replace(/^[ \t]+/gm, "");

// Code is shown as it is, inside a fence longer than any run of backticks in it.
function code({ path, from, to, quote }: Lines) {
  const runs = quote.match(/`+/g) ?? [];
  const fence = "`".repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
  return [
    `${literal(path)}, lines ${from} to ${to}`,
    `${fence}\n${quote.replace(NEWLINES, "\n")}\n${fence}`,
  ];
}

const VERDICTS = {
  supported: "The code backs this up",
  contradicted: "The code disagrees here",
  unsettled: "The code can't settle this",
};

function answered({ checked, coaching }: Shown["answers"][number]) {
  const claims = checked?.claims.flatMap((claim) => [
    `### ${VERDICTS[claim.result]}`,
    literal(claim.text),
    literal(claim.note),
    ...(claim.wouldSettle
      ? [`What would settle it: ${literal(claim.wouldSettle)}`]
      : []),
    ...claim.evidence.flatMap(code),
  ]);
  const stronger = checked?.stronger;
  return [
    ...(claims ?? []),
    ...(stronger
      ? [
          "### A stronger answer",
          literal(stronger.text),
          ...stronger.evidence.flatMap(code),
        ]
      : []),
    ...(coaching
      ? [
          "### What worked",
          ...coaching.worked.map(
            ({ quote, why }) => `- "${literal(quote)}": ${literal(why)}`,
          ),
          "### What was missing",
          ...coaching.missing.map((text) => `- ${literal(text)}`),
          ...(coaching.stronger
            ? ["### A stronger answer", literal(coaching.stronger)]
            : []),
        ]
      : []),
  ];
}

export function exportRound(round: Shown) {
  return (
    [
      "# Interview Lab — practice review",
      literal(round.role),
      round.mode === "demo"
        ? "Practice without AI: set questions and feedback from a simple rubric."
        : "AI-assisted practice; feedback may be mistaken.",
      "Practice feedback only. This is not a hiring decision, validated score, or verification of your qualifications.",
      ...(round.format === "simulation"
        ? [
            "## Browser session events — client reported, not proof of cheating",
            ...round.integrity.map((e) => literal(`${e.type} · ${e.at}`)),
          ]
        : []),
      ...round.questions.flatMap((question) => {
        const answer = round.answers.find(({ n }) => n === question.n);
        return [
          `## ${question.n}. ${literal(question.text)}`,
          ...(question.about
            ? [`About: ${literal(question.about.quote)}`]
            : []),
          ...question.code.flatMap(code),
          ...(answer
            ? [literal(answer.answer), ...answered(answer)]
            : ["Not answered."]),
        ];
      }),
    ].join("\n\n") + "\n"
  );
}

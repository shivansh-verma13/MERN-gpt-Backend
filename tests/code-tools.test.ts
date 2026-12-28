import { test } from "node:test";
import assert from "node:assert/strict";
import { locate, provedAbsent } from "../src/code/evidence.js";
import { createTools, type Ledger } from "../src/code/tools.js";
import type { Snapshot } from "../src/code/types.js";

const numbered = (count: number) =>
  Array.from({ length: count }, (_, i) => `const value${i + 1} = ${i + 1};`);

type Line = { line: number; text: string; cut?: boolean; path: string };

// Whichever of these fields the tool being tested returns.
type Output = {
  error: string;
  files: { path: string; lines: number }[];
  skipped: { path: string; reason: string }[];
  complete: boolean;
  lines: Line[];
  to: number;
  totalLines: number;
  results: Line[];
  hits: number;
  more: boolean;
  searched: string;
};

type Schema = { type: string; required?: string[]; properties: object };

function setup(extra: Partial<Snapshot> = {}) {
  const repeated = numbered(100);
  repeated[9] = repeated[89] = "return await save(item);";
  const snapshot: Snapshot = {
    owner: "a",
    repo: "b",
    sha: "abc",
    folder: "",
    files: [
      {
        path: "src/app.ts",
        text: "const A.B = call();\nif (a.b(1)) {\n  stop();\n}\n",
      },
      { path: "src/big.ts", text: `${numbered(500).join("\n")}\n` },
      { path: "src/empty.ts", text: "" },
      { path: "src/repeat.ts", text: repeated.join("\n") },
    ],
    skipped: [
      { path: "node_modules", reason: "dependency or build folder" },
      { path: "src/logo.png", reason: "image" },
    ],
    complete: true,
    ...extra,
  };
  const ledger: Ledger = { opened: [], searches: [] };
  const tools = createTools(snapshot, ledger);
  const run = (name: string, args: unknown) => {
    const result = tools.run(name, args);
    return { output: result.output as Output, step: result.step };
  };
  return { snapshot, ledger, tools, run };
}

test("describes three tools with schemas made from their arguments", () => {
  const { definitions } = setup().tools;
  assert.deepEqual(
    definitions.map((tool) => tool.name),
    ["list_files", "read_file", "search_code"],
  );
  for (const { description, schema } of definitions) {
    assert.ok(description.length > 20);
    assert.equal((schema as Schema).type, "object");
  }
  assert.deepEqual((definitions[1].schema as Schema).required, ["path"]);
  assert.deepEqual(Object.keys((definitions[1].schema as Schema).properties), [
    "path",
    "from",
    "to",
  ]);
});

test("list_files gives line counts, skipped entries and completeness", () => {
  const { run } = setup();
  const all = run("list_files", { folder: "" });
  assert.deepEqual(
    all.output.files.map((file) => [file.path, file.lines]),
    [
      ["src/app.ts", 4],
      ["src/big.ts", 500],
      ["src/empty.ts", 0],
      ["src/repeat.ts", 100],
    ],
  );
  assert.equal(all.output.skipped.length, 2);
  assert.equal(all.output.complete, true);
  assert.equal(all.step, "Listed the files in the whole repo");

  const src = run("list_files", { folder: "src" });
  assert.equal(src.output.files.length, 4);
  assert.deepEqual(src.output.skipped, [
    { path: "src/logo.png", reason: "image" },
  ]);
  assert.equal(src.step, "Listed the files in src");

  const left = run("list_files", { folder: "node_modules" });
  assert.deepEqual(left.output.files, []);
  assert.equal(left.output.skipped.length, 1);

  for (const folder of ["sr", "src/", "src/app.ts", "src/logo.png", "lib"])
    assert.ok(run("list_files", { folder }).output.error, folder);
});

test("read_file returns numbered lines, at most 200 of them", () => {
  const { run, ledger } = setup();
  const some = run("read_file", { path: "src/big.ts", from: 60, to: 95 });
  assert.equal(some.output.lines.length, 36);
  assert.deepEqual(some.output.lines[0], {
    line: 60,
    text: "const value60 = 60;",
  });
  assert.equal(some.output.totalLines, 500);
  assert.equal(some.step, "Opened src/big.ts, lines 60 to 95");

  assert.equal(run("read_file", { path: "src/big.ts" }).output.to, 200);
  const long = run("read_file", { path: "src/big.ts", from: 2, to: 400 });
  assert.equal(long.output.lines.length, 200);
  assert.equal(long.output.to, 201);

  const end = run("read_file", { path: "src/big.ts", from: 490, to: 600 });
  assert.equal(end.output.lines.length, 11);
  assert.equal(end.output.to, 500);
  assert.deepEqual(ledger.opened, [
    { path: "src/big.ts", from: 60, to: 95 },
    { path: "src/big.ts", from: 1, to: 200 },
    { path: "src/big.ts", from: 2, to: 201 },
    { path: "src/big.ts", from: 490, to: 500 },
  ]);

  for (const [path, total] of [
    ["src/big.ts", 500],
    ["src/empty.ts", 0],
  ] as const) {
    const past = run("read_file", { path, from: 501 });
    assert.deepEqual(past.output.lines, []);
    assert.equal(past.output.totalLines, total);
  }
  assert.equal(ledger.opened.length, 4);
});

test("read_file cuts a very long line and says so beside the code", () => {
  const files = [{ path: "a.ts", text: `${"x".repeat(1001)}\nshort` }];
  const { lines } = setup({ files }).run("read_file", {
    path: "a.ts",
  }).output;
  assert.deepEqual(lines, [
    { line: 1, text: "x".repeat(1000), cut: true },
    { line: 2, text: "short" },
  ]);
});

test("search_code matches plain text, ignoring letter case", () => {
  const { run, ledger } = setup();
  const found = run("search_code", { text: "a.b(" });
  assert.equal(found.output.hits, 1);
  assert.deepEqual(found.output.results, [
    { path: "src/app.ts", line: 2, text: "if (a.b(1)) {" },
  ]);
  assert.equal(found.output.more, false);
  assert.equal(found.step, 'Searched the code for "a.b(", 1 matching line');
  assert.equal(run("search_code", { text: "a.b" }).output.hits, 2);

  const many = run("search_code", { text: "CONST VALUE" });
  assert.equal(many.output.results.length, 30);
  assert.equal(many.output.hits, 598);
  assert.equal(many.output.more, true);
  assert.deepEqual(ledger.searches, [
    { text: "a.b(", hits: 1 },
    { text: "a.b", hits: 2 },
    { text: "CONST VALUE", hits: 598 },
  ]);
});

test("search_code keeps the match visible when it cuts a line", () => {
  for (const [before, after] of [
    [500, 500],
    [0, 500],
    [500, 0],
  ]) {
    const text = "x".repeat(before) + "needle" + "y".repeat(after);
    const { run } = setup({ files: [{ path: "a.ts", text }] });
    const [result] = run("search_code", { text: "needle" }).output.results;
    assert.equal(result.text.length, 300);
    assert.ok(result.text.includes("needle"));
    assert.ok(text.includes(result.text));
    assert.equal(result.cut, true);
  }
});

test("search_code refuses text that could wrongly prove absence", () => {
  const { run, ledger } = setup();
  for (const text of ["stop();\n}", "a\rb", "", "a", "  x  "]) {
    const result = run("search_code", { text });
    assert.ok(result.output.error, JSON.stringify(text));
    assert.ok(result.step);
  }
  assert.deepEqual(ledger.searches, []);
});

test("bad calls give an error and a step, and never throw", () => {
  const { run, ledger } = setup();
  const read = "read_file";
  for (const [name, args] of [
    [read, { path: "../package.json" }],
    [read, { path: "/etc/passwd" }],
    [read, { path: "./src/app.ts" }],
    [read, { path: "src/none.ts" }],
    [read, { path: "src/app.ts", from: 5, to: 4 }],
    [read, { path: "src/app.ts", from: 0 }],
    [read, { path: "src/app.ts", from: 1.5 }],
    [read, { path: "src/app.ts", from: "1" }],
    [read, { path: "src/app.ts", start: 2 }],
    [read, { path: 7 }],
    [read, null],
    ["list_files", {}],
    ["list_files", "src"],
    ["search_code", { text: ["ab"] }],
    ["delete_file", { path: "src/app.ts" }],
    ["toString", {}],
  ] as const) {
    const result = run(name, args);
    assert.equal(typeof result.output.error, "string", JSON.stringify(args));
    assert.ok(result.step);
    assert.doesNotMatch(result.step, /[{}_]/);
  }
  assert.deepEqual(ledger, { opened: [], searches: [] });

  const long = "z".repeat(5000);
  for (const result of [
    run(long, {}),
    run(read, { path: long }),
    run("list_files", { folder: long }),
    run("search_code", { text: long }),
  ])
    assert.ok(result.step.length < 150);
});

test("locate finds an exact quote and works out its lines", () => {
  const { snapshot, ledger } = setup();
  const find = (quote: string, path = "src/app.ts") =>
    locate(snapshot, ledger, path, quote);
  const expected = {
    path: "src/app.ts",
    from: 2,
    to: 3,
    quote: "if (a.b(1)) {\n  stop();",
  };
  assert.deepEqual(find("if (a.b(1)) {\n  stop();"), expected);
  assert.deepEqual(find("\r\n  if (a.b(1)) {\r\n  stop();  \n\n"), expected);
  assert.equal(find("if (a.b(2)) {\n  stop();"), null);
  assert.equal(find("if (a.b(1)) {\n stop();"), null);
  assert.equal(find("IF (a.b(1)) {"), null);
  assert.equal(find("if (a.b(1)) {", "src/big.ts"), null);
  assert.equal(find("if (a.b(1)) {", "./src/app.ts"), null);
  // Seven and eight characters that are not spaces.
  assert.equal(find("  stop();  "), null);
  assert.equal(find("stop();\n}")?.from, 3);
});

test("locate prefers the occurrence the interviewer opened", () => {
  const { snapshot, ledger, run } = setup();
  const line = () =>
    locate(snapshot, ledger, "src/repeat.ts", "return await save(item);")?.from;
  assert.equal(line(), 10);
  run("read_file", { path: "src/repeat.ts", from: 80, to: 100 });
  assert.equal(line(), 90);
  run("read_file", { path: "src/big.ts", from: 1, to: 20 });
  assert.equal(line(), 90);
  run("read_file", { path: "src/repeat.ts", from: 1, to: 20 });
  assert.equal(line(), 10);
});

test("provedAbsent needs a complete snapshot and a search with no hits", () => {
  const { snapshot, ledger, run } = setup();
  assert.equal(provedAbsent(snapshot, ledger, "rateLimit"), false);
  run("search_code", { text: "rateLimit" });
  run("search_code", { text: "stop" });
  assert.equal(provedAbsent(snapshot, ledger, "rateLimit"), true);
  assert.equal(provedAbsent(snapshot, ledger, "RATELIMIT"), true);
  assert.equal(provedAbsent(snapshot, ledger, "rate"), false);
  assert.equal(provedAbsent(snapshot, ledger, "rateLimit("), false);
  assert.equal(provedAbsent(snapshot, ledger, "rate.imit"), false);
  assert.equal(provedAbsent(snapshot, ledger, "stop"), false);
  assert.equal(
    provedAbsent({ ...snapshot, complete: false }, ledger, "rateLimit"),
    false,
  );
});

const inFile = (text: string, quote: string) => {
  const { snapshot, ledger } = setup({ files: [{ path: "a.ts", text }] });
  return locate(snapshot, ledger, "a.ts", quote);
};

test("locate refuses a quote that leaves out part of a line", () => {
  const code = [
    "// await verifySignature(req);",
    "if (!isAdmin(user)) return deny();",
    "if (isAdmin(user)) return allow();",
    "const blocked = isAdmin(user) === false;",
  ].join("\n");
  for (const quote of [
    "await verifySignature(req);",
    "isAdmin(user)) return deny();",
    "isAdmin(user)) return",
    "Admin(user)) return deny();",
    "const blocked = isAdmin(user)",
    "return allow();\nconst blocked = isAdmin(user) === false;",
    "if (isAdmin(user)) return allow();\nconst blocked",
  ])
    assert.equal(inFile(code, quote), null, quote);
});

test("locate returns whole lines, forgiving only the ends", () => {
  const code = "  if (user.isReady) {  \n    start(user.id),\n  }\n";
  assert.deepEqual(inFile(code, "if (user.isReady)"), {
    path: "a.ts",
    from: 1,
    to: 1,
    quote: "  if (user.isReady) {  ",
  });
  assert.deepEqual(inFile(code, "if (user.isReady) {  \n    start(user.id)"), {
    path: "a.ts",
    from: 1,
    to: 2,
    quote: "  if (user.isReady) {  \n    start(user.id),",
  });
  assert.equal(inFile("return allow();", "return allow()")?.from, 1);
});

test("locate passes over a partial occurrence for a whole-line one", () => {
  const code = "// await save(item);\nawait save(item);";
  assert.deepEqual(inFile(code, "await save(item);"), {
    path: "a.ts",
    from: 2,
    to: 2,
    quote: "await save(item);",
  });
  assert.equal(inFile(code, "// await save(item);")?.from, 1);
});

test("search_code trims the text, so padding proves nothing absent", () => {
  const { snapshot, ledger, run } = setup({
    files: [{ path: "a.ts", text: "rateLimit(app)\n" }],
  });
  const found = run("search_code", { text: "  rateLimit \n" });
  assert.equal(found.output.searched, "rateLimit");
  assert.equal(found.output.hits, 1);
  assert.equal(
    found.step,
    'Searched the code for "rateLimit", 1 matching line',
  );
  assert.deepEqual(ledger.searches, [{ text: "rateLimit", hits: 1 }]);
  assert.equal(provedAbsent(snapshot, ledger, " rateLimit "), false);

  run("search_code", { text: " cors " });
  assert.equal(provedAbsent(snapshot, ledger, "cors"), true);
  assert.equal(provedAbsent(snapshot, ledger, " CORS\t"), true);
});

// The file's own lines, one of which holds a real backslash and "n".
const ESCAPABLE = [
  'const key = (isAuth ? "auth:" : "api:") + (req.ip ?? "unknown");',
  'const body = lines.join("\n");',
  "\tsend(key, body);",
].join("\n");
const [KEY, JOIN, SEND] = ESCAPABLE.split("\n");
// As Gemini sends them: escaped once more than they should be.
const twice = (text: string) => JSON.stringify(text).slice(1, -1);

const escaped: [string, string, number, number][] = [
  ["escaped line breaks", `${JOIN}\\n${SEND}`, 2, 3],
  ["escaped Windows line breaks", `${JOIN}\\r\\n${SEND}`, 2, 3],
  ["escaped double quotes", KEY.replaceAll('"', '\\"'), 1, 1],
  ["escaped quotes and line breaks", twice(`${KEY}\n${JOIN}`), 1, 2],
  ["an escaped tab and backslash", twice(`${JOIN}\n${SEND}`), 2, 3],
  ["an escaped line break at the end", `${KEY}\\n`, 1, 1],
  ["a real backslash, quoted exactly", JOIN, 2, 2],
  ["a real backslash in an escaped quote", twice(`${KEY}\n${JOIN}`), 1, 2],
];
for (const [what, quote, from, to] of escaped)
  test(`locate reads ${what}`, () => {
    assert.deepEqual(inFile(ESCAPABLE, quote), {
      path: "a.ts",
      from,
      to,
      quote: ESCAPABLE.split("\n")
        .slice(from - 1, to)
        .join("\n"),
    });
  });

test("locate tries a quote as given before undoing any escaping", () => {
  const code = 'log("a\\tb");\nlog("a\tb");';
  assert.equal(inFile(code, String.raw`log("a\tb");`)?.from, 1);
});

test("locate still refuses a wrong quote that is escaped", () => {
  for (const quote of [
    twice(`${KEY}\nconst other = "x";`),
    twice(`${SEND}\n${KEY}`),
    twice('(isAuth ? "auth:" : "api:")'),
    twice('a: "b"'),
    // Only one level is undone.
    twice(twice(`${KEY}\n${JOIN}`)),
  ])
    assert.equal(inFile(ESCAPABLE, quote), null, quote);
});

const lookalikes: [string, string, string][] = [
  ["string", String.raw`text.split("\\n")`, String.raw`text.split("\n")`],
  ["regex", String.raw`text.split(/\\d+/)`, String.raw`text.split(/\d+/)`],
];
for (const [what, first, third] of lookalikes)
  test(`locate does not turn part of a ${what} line into another line`, () => {
    const code = [
      `const rows = ${first}; // keeps them apart`,
      "keep(rows);",
      `const rows = ${third};`,
    ].join("\n");
    assert.equal(inFile(code, `const rows = ${first};`), null);
    assert.equal(inFile(code, `const rows = ${third};`)?.from, 3);
  });

test("locate refuses a quote whose start is blank only once unescaped", () => {
  const code = "ot_allowed(user);\n\nsend(user.id);";
  for (const quote of [
    String.raw`\not_allowed(user);`,
    String.raw`\nsend(user.id);`,
  ])
    assert.equal(inFile(code, quote), null, quote);
});

test("locate does not let a stray escaped break swap one line for another", () => {
  const first = String.raw`const rows = text.split("\\n");`;
  const code = [
    `${first} // c`,
    "keep(rows);",
    String.raw`const rows = text.split("\n");`,
  ].join("\n");
  for (const end of [
    String.raw`\n`,
    String.raw`\r\n`,
    String.raw`\n\n`,
    String.raw` \n`,
  ])
    assert.equal(inFile(code, first + end), null, end);
  assert.equal(inFile(code, String.raw`keep(rows);\n`)?.from, 2);
  assert.equal(inFile(code, String.raw`\n\n\n\n\n\n`), null);
});

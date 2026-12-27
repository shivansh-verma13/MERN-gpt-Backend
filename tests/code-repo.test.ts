import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { buffer } from "node:stream/consumers";
import { createGzip, gzipSync } from "node:zlib";
import tar from "tar-stream";
import { fetchSnapshot } from "../src/code/github.js";
import { parseRepoUrl } from "../src/code/repo-url.js";
import { selectFiles } from "../src/code/snapshot.js";
import { RepoError, type RepoErrorCode } from "../src/code/types.js";

const badUrl = (input: unknown) => {
  assert.throws(
    () => parseRepoUrl(input as string),
    (error) => {
      assert.ok(error instanceof RepoError, `not a RepoError: ${error}`);
      assert.equal(error.code, "bad_url");
      assert.deepEqual(error.folders, []);
      assert.match(error.message, /GitHub/);
      if (typeof input === "string" && input.includes("secret"))
        assert.doesNotMatch(error.message, /secret/);
      return true;
    },
    `accepted: ${JSON.stringify(input)?.slice(0, 80)}`,
  );
};

test("reads the owner, repo and tree parts of a GitHub address", () => {
  const plain = { owner: "a", repo: "b", tree: [] };
  for (const input of [
    "https://github.com/a/b",
    "https://github.com/a/b/",
    "https://github.com/a/b.git",
    "https://github.com/a/b.git/",
    "https://github.com/a/b//",
    "https://github.com/a/b?tab=readme",
    "https://github.com/a/b#readme",
    "https://GitHub.COM/a/b",
    "HTTPS://github.com/a/b",
    "  https://github.com/a/b\n",
    "https://github.com/a/b/tree",
    "https://github.com/a/b/tree/",
  ])
    assert.deepEqual(parseRepoUrl(input), plain, input);

  assert.deepEqual(
    parseRepoUrl("https://github.com/a/b/tree/feature/login/src/"),
    { ...plain, tree: ["feature", "login", "src"] },
  );
  assert.deepEqual(
    parseRepoUrl("https://github.com/a/b/tree/main/my%20docs?x=../y#%2f"),
    { ...plain, tree: ["main", "my docs"] },
  );
  assert.deepEqual(parseRepoUrl("https://github.com/My-Org/.github.io_x"), {
    owner: "My-Org",
    repo: ".github.io_x",
    tree: [],
  });
});

test("refuses anything that is not an https github.com address", () => {
  for (const input of [
    "",
    "secret",
    "github.com/a/b",
    "http://github.com/a/b",
    "ftp://github.com/a/b",
    "git@github.com:a/b",
    "https:github.com/a/b",
    "https:///github.com/a/b",
    "https://github.com.evil.test/a/b",
    "https://www.github.com/a/b",
    "https://gist.github.com/a/b",
    "https://github.com./a/b",
    "https://127.0.0.1/a/b",
    "https://gith%75b.com/a/b",
    "https://ｇｉｔｈｕｂ.com/a/b",
    "https://user:secret@github.com/a/b",
    "https://@github.com/a/b",
    "https://github.com@evil.test/a/b",
    "https://github.com:8443/a/b",
    "https://github.com:443/a/b",
    "https://github.com\\@evil.test/a/b",
    "https://git\thub.com/a/b",
    `https://github.com/a/b?${"x".repeat(2000)}`,
    undefined,
    null,
    42,
    ["https://github.com/a/b"],
  ])
    badUrl(input);
});

test("refuses paths that are not a repo or a folder in one", () => {
  for (const input of [
    "https://github.com",
    "https://github.com/a",
    "https://github.com/a/",
    "https://github.com//a/b",
    "https://github.com/a//b",
    "https://github.com/a/b/blob/main/x.ts",
    "https://github.com/a/b/issues",
    "https://github.com/a/b/tree/main//src",
    "https://github.com/-a/b",
    "https://github.com/a_c/b",
    `https://github.com/${"a".repeat(40)}/b`,
    `https://github.com/a/${"b".repeat(101)}`,
    "https://github.com/a/b%20c",
    "https://github.com/a/.git",
    "https://github.com/a/..git",
    "https://github.com/a/...git",
    "https://github.com/a/b..c",
  ])
    badUrl(input);
});

test("refuses path tricks in the owner, repo and tree", () => {
  const tricks = [
    ".",
    "..",
    "%2e",
    "%2E%2e",
    ".%2e",
    "x%2fy",
    "x%2Fy",
    "x%5cy",
    "x\\y",
    "x%00y",
    "x%0ay",
    "x%7fy",
    "x%c2%85y",
    "x\ny",
    "x%",
    "x%zz",
    "x%c0%af",
    "x\ud800",
  ];
  for (const trick of tricks) {
    badUrl(`https://github.com/${trick}/b`);
    badUrl(`https://github.com/a/${trick}`);
    badUrl(`https://github.com/a/b/tree/main/${trick}`);
    badUrl(`https://github.com/a/b/tree/${trick}/src`);
  }
  badUrl("https://github.com/x/../a/b");
  badUrl("https://github.com/a/b/tree/main/../../../c/d");
});

const KB = 1024;
const MB = 1024 * KB;
const SHA = "0123456789abcdef0123456789abcdef01234567";

const code = (length = 1000) => "const a = 1;\n".repeat(length / 13 + 1);
const project = {
  "src/a.ts": code(),
  "src/b.ts": code(),
  "src/c.ts": code(),
};
const entries = (files: Record<string, string | Buffer>) =>
  Object.entries(files).map(([path, text]) => ({
    path,
    bytes: Buffer.from(text),
  }));

async function archive(
  files: Record<string, string | Buffer>,
  links: string[] = [],
) {
  const pack = tar.pack();
  pack.entry({ name: "repo-main/", type: "directory" });
  for (const [path, text] of Object.entries(files))
    pack.entry({ name: `repo-main/${path}` }, Buffer.from(text));
  for (const path of links)
    pack.entry({
      name: `repo-main/${path}`,
      type: "symlink",
      linkname: "/etc/passwd",
    });
  pack.finalize();
  return gzipSync(await buffer(pack));
}

type Reply = () => Response;
const json =
  (body: unknown, status = 200): Reply =>
  () =>
    Response.json(body, { status });
const status =
  (code: number, headers: Record<string, string> = {}): Reply =>
  () =>
    new Response(code === 304 ? null : "no", { status: code, headers });
const moved = (location: string) => status(301, { location });
const sha: Reply = () => new Response(SHA);
const download =
  (body: Uint8Array | ReadableStream): Reply =>
  () =>
    new Response(body as BodyInit);

const API = "https://api.github.com";
const LOAD = `https://codeload.github.com/a/b/tar.gz/${SHA}`;

// A fake GitHub: unknown addresses answer 404.
async function github(
  routes: Record<string, Reply> = {},
  files: Record<string, string | Buffer> = project,
) {
  const calls: { url: string; init: RequestInit }[] = [];
  const all: Record<string, Reply> = {
    [`${API}/repos/a/b`]: json({
      name: "b",
      owner: { login: "a" },
      private: false,
      default_branch: "main",
    }),
    [`${API}/repos/a/b/commits/main`]: sha,
    [LOAD]: download(await archive(files)),
    ...routes,
  };
  const request = (async (url: string | URL, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return (all[String(url)] ?? status(404))();
  }) as typeof fetch;
  return { request, calls };
}

const open = async (
  server: { request: typeof fetch },
  path = "",
  token?: string,
) =>
  fetchSnapshot(`https://github.com/a/b${path}`, {
    request: server.request,
    token,
    signal: new AbortController().signal,
  });

const fails = async (promise: Promise<unknown>, code: RepoErrorCode) => {
  let found: RepoError | undefined;
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof RepoError, `not a RepoError: ${error}`);
    assert.equal(error.code, code);
    found = error;
    return true;
  });
  return found!;
};

const paths = (list: { path: string }[]) => list.map((item) => item.path);

test("downloads the default branch and gives files in path order", async () => {
  const server = await github(
    {},
    { "z.ts": code(), "src/b.ts": code(), "src/a.ts": code() },
  );
  const snapshot = await open(server);
  assert.deepEqual(
    { ...snapshot, files: paths(snapshot.files) },
    {
      owner: "a",
      repo: "b",
      sha: SHA,
      folder: "",
      files: ["src/a.ts", "src/b.ts", "z.ts"],
      skipped: [],
      complete: true,
    },
  );
});

test("finds a branch with a slash and the folder after it", async () => {
  const server = await github(
    { [`${API}/repos/a/b/commits/feature%2Flogin`]: sha },
    {
      ...Object.fromEntries(
        Object.entries(project).map(([path, text]) => [`web/${path}`, text]),
      ),
      "other.ts": code(),
    },
  );
  const snapshot = await open(server, "/tree/feature/login/web/src");
  assert.equal(snapshot.folder, "web/src");
  assert.deepEqual(paths(snapshot.files), [
    "web/src/a.ts",
    "web/src/b.ts",
    "web/src/c.ts",
  ]);
  assert.equal(snapshot.complete, false);
});

test("encodes what it puts in an address", async () => {
  const server = await github({
    [`${API}/repos/a/b/commits/a%3Fb%23c%20d%25`]: sha,
  });
  await open(server, "/tree/a%3Fb%23c%20d%25");
});

test("gives up on a branch after four parts", async () => {
  const server = await github();
  await fails(open(server, "/tree/1/2/3/4/5/6"), "branch_not_found");
  assert.equal(server.calls.length, 5);
  const unprocessable = await github({
    [`${API}/repos/a/b/commits/x`]: status(422),
  });
  await fails(open(unprocessable, "/tree/x"), "branch_not_found");
});

test("says when a folder has no files", async () => {
  await fails(open(await github(), "/tree/main/nothing"), "folder_not_found");
  await fails(open(await github(), "/tree/main/src/a.ts"), "folder_not_found");
});

test("follows a renamed repo and only ever asks GitHub", async () => {
  const server = await github({
    [`${API}/repos/old/name`]: moved(`${API}/repositories/7`),
    [`${API}/repositories/7`]: json({
      name: "b",
      owner: { login: "a" },
      default_branch: "main",
    }),
  });
  const snapshot = await fetchSnapshot("https://github.com/old/name", {
    request: server.request,
    token: "test-token",
    signal: new AbortController().signal,
  });
  assert.equal(`${snapshot.owner}/${snapshot.repo}`, "a/b");
  assert.equal(server.calls.length, 4);
  for (const { url, init } of server.calls) {
    assert.match(url, /^https:\/\/(api|codeload)\.github\.com\//);
    assert.equal(init.redirect, "manual");
    assert.ok(init.signal);
    assert.equal(
      new Headers(init.headers).get("authorization"),
      url.startsWith(`${API}/`) ? "Bearer test-token" : null,
    );
  }
});

test("refuses redirects that leave GitHub's API or never end", async () => {
  for (const location of [
    "https://evil.test/repos/a/b",
    "http://api.github.com/repos/a/b",
    "https://api.github.com.evil.test/repos/a/b",
    "https://api.github.com:8443/repos/a/b",
    "",
  ]) {
    const server = await github({
      [`${API}/repos/a/b`]: moved(location),
    });
    await fails(open(server, "", "test-token"), "github_unavailable");
    assert.equal(server.calls.length, 1, location);
  }
  const loop = await github({
    [`${API}/repos/a/b`]: moved(`${API}/repos/a/b`),
  });
  await fails(open(loop), "github_unavailable");
  assert.equal(loop.calls.length, 4);

  const codeload = await github({ [LOAD]: moved("https://evil.test/x") });
  await fails(open(codeload), "github_unavailable");
  assert.equal(codeload.calls.length, 3);
});

test("turns GitHub's answers into plain errors", async () => {
  const repo = `${API}/repos/a/b`;
  const commit = `${API}/repos/a/b/commits/main`;
  const cases: [Record<string, Reply>, RepoErrorCode][] = [
    [{ [repo]: status(404) }, "not_found"],
    [
      {
        [repo]: json({
          name: "b",
          owner: { login: "a" },
          private: true,
          default_branch: "main",
        }),
      },
      "not_found",
    ],
    [{ [commit]: status(409) }, "too_little_code"],
    [{ [commit]: () => new Response("not a sha") }, "github_unavailable"],
    [{ [repo]: () => new Response("<html>") }, "github_unavailable"],
    [{ [repo]: json({}) }, "github_unavailable"],
    [{ [LOAD]: status(404) }, "github_unavailable"],
    [{ [LOAD]: download(Buffer.from("not gzip")) }, "github_unavailable"],
    [
      { [LOAD]: download(gzipSync(Buffer.alloc(2048, 7))) },
      "github_unavailable",
    ],
    [
      {
        [LOAD]: () => {
          throw new TypeError("fetch failed");
        },
      },
      "github_unavailable",
    ],
  ];
  for (const address of [repo, commit, LOAD])
    for (const code of [401, 403, 429, 500, 503])
      cases.push([{ [address]: status(code) }, "github_unavailable"]);
  for (const [routes, code] of cases) {
    const error = await fails(
      open(await github(routes), "", "test-token"),
      code,
    );
    assert.doesNotMatch(error.message, /test-token|fetch failed|\d{3}/);
  }
});

test("needs three code files and 2,000 characters of code", async () => {
  const docs = { "README.md": code(5000) };
  await fails(
    open(await github({}, { ...docs, "a.ts": code(), "b.ts": code() })),
    "too_little_code",
  );
  await fails(
    open(await github({}, { "a.ts": "1", "b.ts": "2", "c.ts": "3", ...docs })),
    "too_little_code",
  );
});

// An archive with one huge file of zeros, built as it is read.
function hugeArchive(size: number, level: number) {
  const pack = tar.pack();
  const gzip = createGzip({ level });
  pack.pipe(gzip);
  const entry = pack.entry({ name: "repo-main/big.bin", size });
  const chunk = Buffer.alloc(64 * KB);
  void (async () => {
    for (let sent = 0; sent < size; sent += chunk.length)
      if (!entry.write(chunk.subarray(0, size - sent)))
        await once(entry, "drain");
    entry.end();
    pack.finalize();
  })().catch(() => {});
  return gzip;
}

for (const [name, size, level] of [
  ["a download over 25 MB", 40 * MB, 0],
  ["an archive that unpacks to over 200 MB", 400 * MB, 1],
] as const)
  test(`stops early on ${name}`, async () => {
    const source = hugeArchive(size, level)[Symbol.asyncIterator]();
    let sent = 0;
    let cancelled = false;
    const body = new ReadableStream({
      async pull(controller) {
        const { value, done } = await source.next();
        if (done) return controller.close();
        sent += value.length;
        controller.enqueue(new Uint8Array(value));
      },
      cancel() {
        cancelled = true;
      },
    });
    const server = await github({ [LOAD]: () => new Response(body) });
    await fails(open(server), "too_big");
    assert.equal(cancelled, true);
    assert.ok(sent < (level ? 1.5 * MB : 27 * MB), `read ${sent} bytes`);
  });

test("lets the caller's abort through and cancels the download", async () => {
  const controller = new AbortController();
  const reason = new Error("stop");
  let cancelled = false;
  const server = await github({
    [LOAD]: () => {
      setImmediate(() => controller.abort(reason));
      return new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
      );
    },
  });
  const options = { request: server.request, signal: controller.signal };
  await assert.rejects(
    fetchSnapshot("https://github.com/a/b", options),
    (error) => error === reason,
  );
  assert.equal(cancelled, true);
  await assert.rejects(
    fetchSnapshot("https://github.com/a/b", options),
    (error) => error === reason,
  );
});

test("refuses too much text and lists the folders to choose from", async () => {
  const many: Record<string, string> = { "top.ts": "x" };
  for (let i = 0; i < 250; i++) many[`api/f${i}.ts`] = code();
  for (let i = 0; i < 150; i++) many[`web/deep/f${i}.ts`] = "x";
  many["web/logo.png"] = "x";
  const server = await github({}, many);
  const error = await fails(open(server), "too_much_text");
  assert.deepEqual(error.folders, [
    { path: "api", files: 250, bytes: 250 * code().length },
    { path: "web", files: 150, bytes: 150 },
  ]);
  const snapshot = await open(await github({}, many), "/tree/main/api");
  assert.equal(snapshot.files.length, 250);

  const big: Record<string, string> = {};
  for (let i = 0; i < 16; i++) big[`p/one/${i}.ts`] = "x".repeat(200 * KB);
  for (let i = 0; i < 2; i++) big[`p/two/${i}.ts`] = "x".repeat(10);
  const wide = await fails(
    open(await github({}, big), "/tree/main/p"),
    "too_much_text",
  );
  assert.deepEqual(wide.folders, [
    { path: "p/one", files: 16, bytes: 16 * 200 * KB },
    { path: "p/two", files: 2, bytes: 20 },
  ]);
});

test("allows exactly 400 files and 3 MB", () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 400; i++) files[`f${i}.ts`] = "x";
  assert.equal(selectFiles(entries(files), "").files.length, 400);
  files["one-more.ts"] = "x";
  assert.throws(() => selectFiles(entries(files), ""), {
    code: "too_much_text",
  });

  const text: Record<string, string> = {};
  for (let i = 0; i < 15; i++) text[`f${i}.ts`] = "x".repeat(200 * KB);
  text["rest.ts"] = "x".repeat(3 * MB - 15 * 200 * KB);
  assert.equal(selectFiles(entries(text), "").files.length, 16);
  text["one-more.ts"] = "x";
  assert.throws(() => selectFiles(entries(text), ""), {
    code: "too_much_text",
  });
});

test("skips a file over 200 KB and says the snapshot is not complete", async () => {
  const server = await github(
    {},
    { ...project, "big.ts": "x".repeat(201 * KB) },
  );
  const snapshot = await open(server);
  assert.deepEqual(paths(snapshot.skipped), ["big.ts"]);
  assert.match(snapshot.skipped[0]!.reason, /200 KB/);
  assert.equal(snapshot.files.length, 3);
  assert.equal(snapshot.complete, false);
  assert.equal(
    selectFiles(entries({ "a.ts": "x".repeat(200 * KB) }), "").files.length,
    1,
  );
  const binary = selectFiles(entries({ "a.bin": Buffer.alloc(201 * KB) }), "");
  assert.equal(binary.complete, true);
});

test("skips files by name or type without losing completeness", async () => {
  const skipped = [
    ".env",
    ".env.local",
    ".ENV.production",
    "a/.envrc",
    "cert.pem",
    "a/id.KEY",
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "app.min.js",
    "app.min.css",
    "logo.png",
    "a/photo.JPG",
    "icon.svg",
  ];
  const folders = ["node_modules", "dist", "a/build", "vendor", ".git"];
  const files: Record<string, string> = { ...project };
  for (const path of skipped) files[path] = "x";
  for (const folder of folders) {
    files[`${folder}/one.js`] = "x";
    files[`${folder}/deep/two.js`] = "x";
  }
  files["binary.dat"] = "a\0b";
  const gz = await archive(files, ["link.ts", "node_modules/link"]);
  const snapshot = await open(await github({ [LOAD]: download(gz) }));
  assert.deepEqual(paths(snapshot.files), Object.keys(project));
  assert.deepEqual(
    paths(snapshot.skipped),
    [...skipped, ...folders, "binary.dat", "link.ts"].sort(),
  );
  assert.equal(snapshot.complete, true);
});

test("keeps ordinary names that only look like skipped ones", () => {
  const names = ["build.ts", "src/distance.ts", "env.ts", "admin.js", "key.ts"];
  const picked = selectFiles(
    entries(Object.fromEntries(names.map((name) => [name, "x"]))),
    "",
  );
  assert.equal(picked.files.length, names.length);
});

test("skips files with keys in them and never repeats the key", () => {
  // Built from pieces so that no key-shaped text sits in this repo.
  const fill = (length: number) => "A1b2".repeat(50).slice(0, length);
  const keys = [
    ["-----BEGIN ", "PRIVATE KEY-----"],
    ["-----BEGIN RSA ", "PRIVATE KEY-----"],
    ["-----BEGIN OPENSSH ", "PRIVATE KEY-----"],
    ["ghp", `_${fill(36)}`],
    ["ghs", `_${fill(36)}`],
    ["github", `_pat_${fill(82)}`],
    ["AI", `za${fill(35)}`],
    ["AK", `IA${"A2B3".repeat(4)}`],
    ["AS", `IA${"A2B3".repeat(4)}`],
    ["sk", `-${fill(48)}`],
    ["sk", `-proj-${fill(80)}`],
  ].map((parts) => parts.join(""));
  // Real keys often follow an escape or a name, with nothing in between.
  const [github, pat, google, secret, aws, temporary, openai] = [
    ["ghp", `_${fill(36)}`],
    ["github", `_pat_${fill(82)}`],
    ["AI", `za${fill(35)}`],
    ["GOC", `SPX-${fill(28)}`],
    ["AK", `IA${"A2B3".repeat(4)}`],
    ["AS", `IA${"A2B3".repeat(4)}`],
    ["sk", `-${fill(48)}`],
  ].map((parts) => parts.join("")) as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  keys.push(
    `x\\n${github}`,
    `t%3D${github}`,
    `x\\n${pat}`,
    `x_${google}`,
    `x\\n${google}`,
    `id${secret}`,
    `x\\n${aws}`,
    `t%3D${aws}`,
    `t%20${temporary}`,
    `x\\n${openai}`,
    `x\\r${openai}`,
    `x\\t${openai}`,
    `t%3d${openai}`,
    `key_${openai}`,
  );
  for (const key of keys) {
    const picked = selectFiles(
      entries({ "config.ts": `const k = "${key}";\n` }),
      "",
    );
    assert.deepEqual(picked.files, [], key.slice(0, 6));
    assert.deepEqual(paths(picked.skipped), ["config.ts"]);
    assert.equal(picked.complete, false);
    assert.ok(!picked.skipped[0]!.reason.includes(key));
  }

  const ordinary = [
    // Split, so that secret scanners don't take a region name for a key.
    `const region = '${"ASIA" + "PACIFICSOUTHEAST"}';`,
    ".sk-circle .task-list-item-with-a-very-long-class-name-here {}",
    "const token = process.env.GITHUB_TOKEN; // ghp_... or github_pat_...",
    "const AIzaPrefix = 'AIza'; const prefix = 'AKIA';",
    "-----BEGIN PUBLIC KEY-----",
    `task-${fill(40)} risk-${fill(40)} desk-proj-${fill(40)}`,
    "if (key.startsWith('sk-')) return maskApiKeyForDisplayInTheSettingsPage;",
  ].join("\n");
  assert.equal(selectFiles(entries({ "a.ts": ordinary }), "").files.length, 1);
});

test("stores text with plain line endings and no byte-order mark", () => {
  const picked = selectFiles(entries({ "a.ts": "\ufeffone\r\ntwo\r\n" }), "");
  assert.equal(picked.files[0]!.text, "one\ntwo\n");
  assert.equal(picked.complete, true);
});

test("takes only the chosen folder", () => {
  const picked = selectFiles(
    entries({ "src/a.ts": "x", "src-old/b.ts": "x", ".env": "x" }),
    "src",
  );
  assert.deepEqual(paths(picked.files), ["src/a.ts"]);
  assert.deepEqual(picked.skipped, []);
  assert.equal(picked.complete, false);
});

test("says when source is not UTF-8 rather than calling it binary", () => {
  const latin1 = Buffer.from("<?php // caf\xe9", "latin1");
  const picked = selectFiles(entries({ "login.php": latin1 }), "");
  assert.deepEqual(picked.skipped, [
    { path: "login.php", reason: "not UTF-8 text" },
  ]);
  assert.equal(picked.complete, false);

  const binary = selectFiles(entries({ "a.dat": Buffer.from([0xe9, 0]) }), "");
  assert.equal(binary.skipped[0]!.reason, "binary file");
  assert.equal(binary.complete, true);
});

test("skips files whose names end in .env", () => {
  const picked = selectFiles(
    entries({ "prod.env": "A=1", "a/Dev.ENV": "A=1", "a.env.ts": "x" }),
    "",
  );
  assert.deepEqual(paths(picked.files), ["a.env.ts"]);
  assert.deepEqual(paths(picked.skipped), ["a/Dev.ENV", "prod.env"]);
  assert.equal(picked.complete, true);
});

test("tracks at most 1,000 folders and lists the 50 largest", () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 1000; i++) files[`d${i}/a.ts`] = "x".repeat(1 + (i % 7));
  files["late/a.ts"] = "x".repeat(100 * KB);
  files["d0/b.ts"] = "x".repeat(50 * KB);
  assert.throws(
    () => selectFiles(entries(files), ""),
    (error) => {
      assert.ok(error instanceof RepoError);
      assert.equal(error.code, "too_much_text");
      assert.equal(error.folders.length, 50);
      assert.equal(error.folders[0]!.path, "d0");
      assert.ok(!paths(error.folders).includes("late"));
      return true;
    },
  );
});

test("refuses an archive with more than 50,000 entries", async () => {
  // One directory header over and over, built without packing each one.
  const directory = tar.pack();
  directory.entry({ name: "repo-main/d/", type: "directory" });
  directory.finalize();
  const header = (await buffer(directory)).subarray(0, 512);
  const padded = async (count: number) => {
    const pack = tar.pack();
    for (const [path, text] of Object.entries(project))
      pack.entry({ name: `repo-main/${path}` }, text);
    pack.finalize();
    const padding = Array<Buffer>(count - 3).fill(header);
    return gzipSync(Buffer.concat([...padding, await buffer(pack)]));
  };
  const routes = async (count: number) =>
    github({ [LOAD]: download(await padded(count)) });

  assert.equal((await open(await routes(50_000))).files.length, 3);
  await fails(open(await routes(50_001)), "too_big");
});

test("does not blame GitHub for a bug, and still cancels the download", async (t) => {
  const bug = new TypeError("bug");
  const original = String.prototype.replaceAll;
  t.mock.method(
    String.prototype,
    "replaceAll",
    function (this: string, search: string, replacement: string) {
      if (this.includes("BOOM")) throw bug;
      return original.call(this, search, replacement);
    },
  );
  const gz = await archive({ "a.ts": "BOOM" });
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(gz));
    },
    cancel() {
      cancelled = true;
    },
  });
  const server = await github({ [LOAD]: () => new Response(body) });
  await assert.rejects(open(server), (error) => error === bug);
  assert.equal(cancelled, true);
});

test("still reports a broken reply from GitHub as a GitHub problem", async () => {
  const repo = `${API}/repos/a/b`;
  const broken: Reply = () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(new Error("secret detail"));
        },
      }),
    );
  for (const routes of [
    { [repo]: json(null) },
    { [repo]: broken },
    { [`${repo}/commits/main`]: broken },
    { [repo]: moved("http://[") },
    { [LOAD]: broken },
    { [LOAD]: download(gzipSync(Buffer.alloc(100, 7))) },
  ])
    await fails(open(await github(routes)), "github_unavailable");
});

test("says when .gitattributes keeps files out of the download", async () => {
  for (const [path, folder] of [
    [".gitattributes", ""],
    ["src/.gitattributes", ""],
    ["docs/.gitattributes", "/tree/main/src"],
    ["vendor/x/.gitattributes", ""],
  ] as const) {
    const server = await github(
      {},
      { ...project, [path]: "# note\r\n/tests export-ignore\r\n" },
    );
    const snapshot = await open(server, folder);
    const notes = snapshot.skipped.filter((item) =>
      /download/.test(item.reason),
    );
    assert.deepEqual(paths(notes), [path]);
    assert.equal(snapshot.complete, false);
  }

  const two = selectFiles(
    entries({
      ".gitattributes": "a export-ignore",
      "b/.gitattributes": "b export-ignore",
    }),
    "",
  );
  assert.equal(two.skipped.length, 1);

  const harmless = [
    "# /tests export-ignore",
    "  # export-ignore",
    "*.ts text eol=lf",
    "*.md -export-ignore",
    "export-ignore text",
    "a export-ignored",
  ].join("\n");
  const picked = selectFiles(entries({ ".gitattributes": harmless }), "");
  assert.deepEqual(picked.skipped, []);
  assert.equal(picked.complete, true);

  // Too long to check all of it, so it cannot be ruled out.
  const long = selectFiles(
    entries({ ".gitattributes": "#".repeat(201 * KB) }),
    "",
  );
  assert.equal(long.complete, false);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRepoUrl } from "../src/code/repo-url.js";
import { RepoError } from "../src/code/types.js";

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

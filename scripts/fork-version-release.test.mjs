// Tests for the fork's version release. Node built-ins only; gh is a function the test passes.
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { isLatest, publish, releaseNotes, versionOf } from "./fork-version-release.mjs";

const repo = "allrested/paseo";
const tag = "fork-android-0.21.4-1";
const sha = "f9b189f30d0c2a5a3f7e3d9a2f0a5c1e8b7d6c54";
const changelog = [
  "# Changelog",
  "",
  "## 0.21.4 - 2026-12-14",
  "",
  "A release with a highlight.",
  "",
  "### Fixed",
  "",
  "- Fixed a thing ([#1](https://github.com/getpaseo/paseo/pull/1) by [@someone](https://github.com/someone))",
  "",
  "## 0.21.3 - 2026-12-10",
  "",
  "### Improved",
  "",
  "- Improved a thing",
  "",
].join("\n");

function missing(message) {
  return Object.assign(new Error(message), { stderr: message });
}

// A gh that answers from `state` and records every call. Files it is handed are read at call
// time, because publish removes them when it is done.
function fakeGh(state = {}) {
  const calls = [];
  const gh = (args) => {
    const call = { args, files: {} };
    for (const arg of args) {
      if (path.isAbsolute(arg) && existsSync(arg) && statSync(arg).isFile()) {
        call.files[path.basename(arg)] = readFileSync(arg, "utf8");
      }
    }
    calls.push(call);
    const [first, second] = args;
    if (first === "api") {
      const target = args.find((arg) => arg.startsWith("repos/"));
      if (target === `repos/${repo}/contents/package.json?ref=${tag}`) {
        return JSON.stringify({ version: state.packageVersion ?? "0.21.4" });
      }
      if (target === `repos/${repo}/contents/CHANGELOG.md?ref=${tag}`) return changelog;
      if (target === `repos/${repo}/git/ref/tags/v0.21.4`) {
        if (state.untagged) throw missing("gh: Not Found (HTTP 404)");
        return `${sha}\n`;
      }
      if (target === `repos/${repo}/releases/latest`) {
        if (state.latest === undefined) throw missing("gh: Not Found (HTTP 404)");
        if (state.latest instanceof Error) throw state.latest;
        return `${state.latest}\n`;
      }
      throw new Error(`unexpected gh api ${target}`);
    }
    if (first === "release" && second === "view") {
      if (!state.exists) throw missing("release not found");
      return '{"tagName":"v0.21.4"}\n';
    }
    return "";
  };
  return { gh, calls };
}

function run(state) {
  const { gh, calls } = fakeGh(state);
  const lines = [];
  const result = publish({ tag, repo, gh, log: (line) => lines.push(line) });
  const writes = calls.filter(
    ({ args }) => args[0] === "release" && args[1] !== "view" && args[1] !== "download",
  );
  return { result, calls, writes, lines };
}

test("only a build tag of a stable release names a version", () => {
  assert.equal(versionOf("fork-android-0.21.4-1"), "0.21.4");
  assert.equal(versionOf("fork-android-0.21.4-12"), "0.21.4");
  assert.equal(versionOf("fork-android-0.17.0-beta.1-2"), null);
  assert.equal(versionOf("fork-android-0.21.4"), null);
  assert.equal(versionOf("v0.21.4"), null);
});

test("the notes are the version's changelog entry, highlights first and sections folded", () => {
  assert.equal(
    releaseNotes(changelog, "0.21.4"),
    [
      "## 0.21.4 - 2026-12-14",
      "",
      "A release with a highlight.",
      "",
      "<details>",
      "<summary>All changes</summary>",
      "",
      "### Fixed",
      "",
      "- Fixed a thing ([#1](https://github.com/getpaseo/paseo/pull/1) by [@someone](https://github.com/someone))",
      "",
      "</details>",
      "",
    ].join("\n"),
  );
  assert.equal(
    releaseNotes(changelog, "0.21.3"),
    "## 0.21.3 - 2026-12-10\n\n### Improved\n\n- Improved a thing\n",
    "an entry without highlights keeps its sections in view",
  );
});

test("the notes keep contributor links as links, so nobody upstream is mentioned", () => {
  const notes = releaseNotes(changelog, "0.21.4");
  assert.match(notes, /\[@someone\]\(https:\/\/github\.com\/someone\)/);
  assert.doesNotMatch(notes, /(^|[^[])@someone/);
});

test("a version without a changelog entry, or with an empty one, is an error", () => {
  assert.throws(() => releaseNotes(changelog, "0.22.0"), /no entry for 0\.22\.0/);
  assert.throws(
    () => releaseNotes("## 0.22.0 - 2026-12-20\n\n## 0.21.4 - 2026-12-14\n\n- x\n", "0.22.0"),
    /entry for 0\.22\.0 is empty/,
  );
});

test("a version is latest unless a newer version's release already is", () => {
  assert.equal(isLatest("0.21.4", "v0.16.1"), true);
  assert.equal(isLatest("0.21.4", "v0.21.4"), true);
  assert.equal(isLatest("0.21.4", "v0.22.0"), false);
  assert.equal(isLatest("0.9.0", "v0.10.0"), false, "compared as numbers");
  assert.equal(isLatest("0.21.4", undefined), true);
  assert.equal(isLatest("0.21.4", "fork-android-0.21.4-1"), true);
});

test("a new version is released on its tag, with the notes and the APK in one create", () => {
  const { result, writes, calls, lines } = run({ latest: "v0.16.1" });
  assert.deepEqual(result, { name: "v0.21.4", created: true });
  assert.equal(writes.length, 1);
  const [{ args, files }] = writes;
  assert.deepEqual(args.slice(0, 3), ["release", "create", "v0.21.4"]);
  assert.equal(path.basename(args[3]), "paseo-fork-arm64.apk");
  // --verify-tag: the release goes on the tag the sync made and never makes one itself.
  assert.deepEqual(args.slice(4, 9), ["--repo", repo, "--verify-tag", "--title", "Paseo v0.21.4"]);
  assert.equal(args[9], "--notes-file");
  assert.equal(args[11], "--latest=true");
  assert.equal(args.length, 12);
  assert.ok(!args.includes("--target"));
  assert.equal(files["notes.md"], releaseNotes(changelog, "0.21.4"));
  assert.ok(!args.includes("--draft") && !args.includes("--prerelease"));

  const download = calls.find(({ args: a }) => a[1] === "download").args;
  assert.deepEqual(download.slice(0, 7), [
    "release",
    "download",
    tag,
    "--repo",
    repo,
    "--pattern",
    "paseo-fork-arm64.apk",
  ]);
  assert.equal(path.dirname(args[3]), download[download.indexOf("--dir") + 1]);
  assert.ok(!existsSync(path.dirname(args[3])), "the scratch directory is removed");
  assert.match(lines.at(-1), /^Published v0\.21\.4 with the APK of fork-android-0\.21\.4-1 /);
});

test("a version the fork has not tagged publishes nothing and says how to get the tag", () => {
  const { gh, calls } = fakeGh({ untagged: true });
  assert.throws(
    () => publish({ tag, repo, gh, log: () => {} }),
    /no tag v0\.21\.4\. The Fork Upstream Sync workflow makes it.*release_only.*Do not push v0\.21\.4 by hand/,
  );
  assert.deepEqual(
    calls.filter(({ args }) => args[0] === "release"),
    [],
  );
});

test("a release that exists keeps its tag and gets the APK and the notes again", () => {
  const { result, writes } = run({ latest: "v0.21.4", exists: true });
  assert.equal(result.created, false);
  assert.deepEqual(
    writes.map(({ args }) => args.slice(0, 3)),
    [
      ["release", "upload", "v0.21.4"],
      ["release", "edit", "v0.21.4"],
    ],
  );
  const [upload, edit] = writes.map(({ args }) => args);
  assert.equal(path.basename(upload[3]), "paseo-fork-arm64.apk");
  assert.deepEqual(upload.slice(4), ["--repo", repo, "--clobber"]);
  assert.ok(!edit.includes("--target"), "the tag stays where it is");
  assert.deepEqual(edit.slice(3, 8), ["--repo", repo, "--draft=false", "--title", "Paseo v0.21.4"]);
  assert.equal(edit.at(-1), "--latest=true");
  assert.equal(writes[1].files["notes.md"], releaseNotes(changelog, "0.21.4"));
});

test("an older version's build does not take the latest mark", () => {
  assert.equal(run({ latest: "v0.22.0" }).writes[0].args.at(-1), "--latest=false");
  assert.equal(run({}).writes[0].args.at(-1), "--latest=true", "no latest release yet");
});

test("a beta's build gets no version release and makes no call", () => {
  const { gh, calls } = fakeGh();
  const lines = [];
  const result = publish({
    tag: "fork-android-0.17.0-beta.1-2",
    repo,
    gh,
    log: (line) => lines.push(line),
  });
  assert.equal(result, null);
  assert.deepEqual(calls, []);
  assert.match(lines[0], /^::notice::.*not a build of a stable release/);
});

test("a tag whose source is on another version publishes nothing", () => {
  const { gh, calls } = fakeGh({ packageVersion: "0.21.3" });
  assert.throws(() => publish({ tag, repo, gh, log: () => {} }), /names 0\.21\.4.*on 0\.21\.3/);
  assert.deepEqual(
    calls.filter(({ args }) => args[0] === "release"),
    [],
  );
});

test("a gh failure that is not a missing release stops the run before any write", () => {
  const { gh, calls } = fakeGh({ latest: missing("gh: Bad credentials (HTTP 401)") });
  assert.throws(() => publish({ tag, repo, gh, log: () => {} }), /Bad credentials/);
  assert.deepEqual(
    calls.filter(({ args }) => args[0] === "release"),
    [],
  );
});

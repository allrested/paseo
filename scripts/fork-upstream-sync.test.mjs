// Tests for the fork's upstream sync. Node built-ins and git only: the replay runs against
// two throwaway repositories, one standing in for upstream and one for the fork.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  apkTag,
  compareVersions,
  decide,
  newestStable,
  plan,
  rebase,
} from "./fork-upstream-sync.mjs";

const workflow = readFileSync(
  new URL("../.github/workflows/fork-upstream-sync.yml", import.meta.url),
  "utf8",
);

const release = (tag_name, extra = {}) => ({ tag_name, draft: false, prerelease: false, ...extra });

// Fixed identities and dates, so a commit made here has the same ID on every run.
const IDENTITY = {
  GIT_AUTHOR_NAME: "Fork Owner",
  GIT_AUTHOR_EMAIL: "owner@example.test",
  GIT_COMMITTER_NAME: "Fork Owner",
  GIT_COMMITTER_EMAIL: "owner@example.test",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

function git(cwd, args, date = "2026-01-01T00:00:00Z") {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...IDENTITY, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function commit(cwd, files, message, date) {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), content);
  }
  git(cwd, ["add", "-A"], date);
  git(cwd, ["commit", "--quiet", "-m", message], date);
  return git(cwd, ["rev-parse", "HEAD"]);
}

const pkg = (version) => `${JSON.stringify({ name: "paseo", version }, null, 2)}\n`;

// Upstream with releases 0.20.1, 0.21.3 and 0.21.4, and a fork whose main is 0.20.1 plus two
// commits. `forkFiles` are the files those two commits add or change.
function scene(t, { forkFiles } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "fork-sync-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const upstream = path.join(root, "upstream");
  const fork = path.join(root, "fork");
  mkdirSync(upstream);
  git(upstream, ["init", "--quiet", "-b", "main"]);
  commit(upstream, { "package.json": pkg("0.20.1"), "app.txt": "one\n" }, "release 0.20.1");
  git(upstream, ["tag", "v0.20.1"]);
  commit(upstream, { "package.json": pkg("0.21.3"), "app.txt": "one\ntwo\n" }, "release 0.21.3");
  git(upstream, ["tag", "v0.21.3"]);
  commit(
    upstream,
    { "package.json": pkg("0.21.4"), "server.txt": "new upstream file\n" },
    "release 0.21.4",
  );
  git(upstream, ["tag", "v0.21.4"]);

  git(root, ["clone", "--quiet", upstream, fork]);
  git(fork, ["checkout", "--quiet", "--detach", "v0.20.1"]);
  // The fork does not carry upstream's tags under their own names.
  for (const tag of ["v0.20.1", "v0.21.3", "v0.21.4"]) git(fork, ["tag", "-d", tag]);
  const [first, second] = forkFiles ?? [
    { "frame.txt": "script frame\n" },
    { "icon.txt": "logo\n" },
  ];
  commit(fork, first, "feat: script frame", "2026-02-01T00:00:00Z");
  const head = commit(fork, second, "Build the fork APK", "2026-02-02T00:00:00Z");
  return { upstream, fork, head };
}

test("versions compare by number, not by text", () => {
  assert.equal(compareVersions("0.21.10", "0.21.9"), 1);
  assert.equal(compareVersions("0.9.0", "0.10.0"), -1);
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  assert.throws(() => compareVersions("0.21.4-beta.1", "0.21.4"), /not a release version/);
});

test("the newest stable release ignores nightlies, betas, drafts and desktop tags", () => {
  assert.equal(
    newestStable([
      release("0.0.0-nightly", { prerelease: true }),
      release("v0.22.0-beta.1", { prerelease: true }),
      release("v0.22.0", { draft: true }),
      release("desktop-macos-v0.21.9"),
      release("v0.20.4"),
      release("v0.21.4"),
    ]),
    "0.21.4",
  );
});

test("a sync is needed only for a release newer than the one main is on", () => {
  assert.deepEqual(decide({ base: "0.20.1", newest: "0.21.4" }), {
    needed: true,
    version: "0.21.4",
  });
  assert.deepEqual(decide({ base: "0.21.4", newest: "0.21.4" }), {
    needed: false,
    version: "0.21.4",
  });
  assert.deepEqual(decide({ base: "0.21.4", newest: "0.20.4" }), {
    needed: false,
    version: "0.21.4",
  });
});

test("a tag asked for by hand is taken as given, older ones included", () => {
  assert.deepEqual(decide({ base: "0.21.4", wanted: "v0.21.3" }), {
    needed: true,
    version: "0.21.3",
  });
  assert.deepEqual(decide({ base: "0.21.4", wanted: "v0.21.4" }), {
    needed: false,
    version: "0.21.4",
  });
  assert.throws(() => decide({ base: "0.21.4", wanted: "main" }), /not a release version/);
});

test("the APK tag is the first build of the release", () => {
  assert.equal(apkTag("0.21.4"), "fork-android-0.21.4-1");
});

test("the plan names the release main is on, the one to move to and the commits to carry", async (t) => {
  const { upstream, fork, head } = scene(t);
  assert.deepEqual(await plan({ cwd: fork, upstreamUrl: upstream, newest: "0.21.4" }), {
    needed: true,
    base: "v0.20.1",
    target: "v0.21.4",
    version: "0.21.4",
    main: head,
    commits: 2,
    apk_tag: "fork-android-0.21.4-1",
    apk_tag_missing: true,
    // The scene's fork was cloned from its upstream, so upstream's tag is on its origin.
    version_tag_missing: false,
  });
});

test("the plan sees whether the release main is on has its APK tag", async (t) => {
  const { upstream, fork } = scene(t);
  const before = await plan({ cwd: fork, upstreamUrl: upstream, newest: "0.20.1" });
  assert.deepEqual(
    [before.needed, before.apk_tag, before.apk_tag_missing],
    [false, "fork-android-0.20.1-1", true],
  );
  // The scene's fork was cloned from its upstream, so that is where its tags are pushed.
  git(fork, ["push", "--quiet", "origin", "HEAD:refs/tags/fork-android-0.20.1-1"]);
  const after = await plan({ cwd: fork, upstreamUrl: upstream, newest: "0.20.1" });
  assert.equal(after.apk_tag_missing, false);
});

test("the plan sees whether the fork has its own tag of the version", async (t) => {
  const { upstream, fork } = scene(t);
  // A fork remote of its own: upstream's tags are not on it.
  const origin = path.join(path.dirname(fork), "origin.git");
  git(path.dirname(fork), ["init", "--quiet", "--bare", origin]);
  git(fork, ["remote", "set-url", "origin", origin]);
  const planned = () => plan({ cwd: fork, upstreamUrl: upstream, newest: "0.20.1" });
  const before = await planned();
  assert.deepEqual(
    [before.needed, before.target, before.version_tag_missing],
    [false, "v0.20.1", true],
    "upstream's tag in refs/upstream-release/ does not count",
  );
  git(fork, ["push", "--quiet", "origin", "HEAD:refs/tags/v0.20.1"]);
  assert.equal((await planned()).version_tag_missing, false);
});

test("the plan needs nothing while main is on the newest release", async (t) => {
  const { upstream, fork } = scene(t);
  const result = await plan({ cwd: fork, upstreamUrl: upstream, newest: "0.20.1" });
  assert.equal(result.needed, false);
  assert.equal(result.target, "v0.20.1");
});

test("the plan refuses a main that does not sit on the release its package.json names", async (t) => {
  const { upstream, fork } = scene(t);
  commit(fork, { "package.json": pkg("0.21.4") }, "claim a release main is not on");
  await assert.rejects(
    plan({ cwd: fork, upstreamUrl: upstream, newest: "0.21.4" }),
    /upstream's v0\.21\.4 is not an ancestor/,
  );
});

test("the plan refuses a tag upstream does not have", async (t) => {
  const { upstream, fork } = scene(t);
  await assert.rejects(
    plan({ cwd: fork, upstreamUrl: upstream, wanted: "v9.9.9" }),
    /Upstream has no tag v9\.9\.9/,
  );
});

test("the replay carries the fork's commits onto the new release, authors and dates kept", (t) => {
  const { upstream, fork } = scene(t);
  const result = rebase({ cwd: fork, upstreamUrl: upstream, base: "v0.20.1", target: "v0.21.4" });
  assert.equal(result.commits, 2);
  assert.equal(git(fork, ["rev-parse", "HEAD"]), result.sha);
  assert.equal(git(fork, ["rev-parse", "HEAD~2"]), git(upstream, ["rev-parse", "v0.21.4"]));
  assert.equal(
    git(fork, ["log", "-2", "--format=%s|%an|%at"]),
    [
      `Build the fork APK|Fork Owner|${Date.parse("2026-02-02T00:00:00Z") / 1000}`,
      `feat: script frame|Fork Owner|${Date.parse("2026-02-01T00:00:00Z") / 1000}`,
    ].join("\n"),
  );
  // Upstream's new file and the fork's files are all there, on upstream's version.
  for (const file of ["server.txt", "frame.txt", "icon.txt"])
    git(fork, ["cat-file", "-e", `HEAD:${file}`]);
  assert.equal(JSON.parse(git(fork, ["show", "HEAD:package.json"])).version, "0.21.4");
});

test("two replays of the same commits give the same commit ID", (t) => {
  // The publishing job replays again and pushes only if it gets the commit the checks ran on.
  const first = scene(t);
  const second = scene(t);
  const a = rebase({
    cwd: first.fork,
    upstreamUrl: first.upstream,
    base: "v0.20.1",
    target: "v0.21.4",
  });
  const b = rebase({
    cwd: second.fork,
    upstreamUrl: second.upstream,
    base: "v0.20.1",
    target: "v0.21.4",
  });
  assert.equal(a.sha, b.sha);
});

test("a conflict stops the replay, names the file and leaves the checkout as it was", (t) => {
  const { upstream, fork, head } = scene(t, {
    forkFiles: [{ "app.txt": "the fork's line\n" }, { "icon.txt": "logo\n" }],
  });
  assert.throws(
    () => rebase({ cwd: fork, upstreamUrl: upstream, base: "v0.20.1", target: "v0.21.4" }),
    (error) => {
      assert.match(error.message, /do not replay on v0\.21\.4/);
      assert.match(error.message, /Stopped at: [0-9a-f]+ feat: script frame/);
      assert.match(error.message, /Conflicts in:\n {2}app\.txt/);
      assert.ok(
        error.message.includes(
          "git rebase --onto refs/upstream-release/v0.21.4 refs/upstream-release/v0.20.1",
        ),
      );
      return true;
    },
  );
  assert.equal(git(fork, ["rev-parse", "HEAD"]), head);
  assert.equal(git(fork, ["status", "--porcelain"]), "");
});

test("a fork commit upstream has taken is dropped from the replay", (t) => {
  const { upstream, fork } = scene(t, {
    forkFiles: [{ "server.txt": "new upstream file\n" }, { "icon.txt": "logo\n" }],
  });
  const result = rebase({ cwd: fork, upstreamUrl: upstream, base: "v0.20.1", target: "v0.21.4" });
  assert.equal(result.commits, 1);
  assert.equal(git(fork, ["log", "-1", "--format=%s"]), "Build the fork APK");
});

// The workflow's jobs, split on their two-space keys.
function jobs(source) {
  const blocks = new Map();
  let current;
  for (const line of source.slice(source.indexOf("\njobs:\n")).split("\n")) {
    const match = /^ {2}([a-z-]+):\s*$/.exec(line);
    if (match) {
      current = match[1];
      blocks.set(current, []);
    } else if (current) blocks.get(current).push(line);
  }
  return new Map([...blocks].map(([name, lines]) => [name, lines.join("\n")]));
}

const withoutComments = (text) =>
  text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");

test("the workflow looks for a release on a schedule and can be started by hand", () => {
  assert.match(workflow, /\n {2}schedule:\n {4}- cron: "/);
  assert.match(workflow, /\n {2}workflow_dispatch:\n {4}inputs:\n {6}tag:/);
  assert.deepEqual([...jobs(workflow).keys()], ["plan", "verify", "publish", "tag"]);
});

test("a pushed sync branch is checked and never published", () => {
  assert.match(workflow, /\n {2}push:\n {4}branches:\n {6}- "sync\/\*\*"\n/);
  const all = jobs(workflow);
  assert.match(all.get("plan"), /^ {4}if: github\.event_name != 'push'$/m);
  assert.match(
    all.get("verify"),
    /if: \$\{\{ !cancelled\(\) && \(github\.event_name == 'push' \|\| needs\.plan\.outputs\.needed == 'true'\) \}\}/,
  );
  // Without status functions in its `if`, a job needs every job before it to have succeeded;
  // on a push `plan` is skipped, so `publish` is too.
  assert.match(
    all.get("publish"),
    /^ {4}needs: \[plan, verify\]\n {4}if: needs\.plan\.outputs\.needed == 'true'$/m,
  );
});

test("the checks run on the replayed commits without the key that can push", () => {
  const verify = withoutComments(jobs(workflow).get("verify"));
  assert.doesNotMatch(verify, /secrets\./);
  assert.match(verify, /persist-credentials: false/);
  for (const command of [
    "node --test scripts/fork-android-apk.test.mjs scripts/fork-upstream-sync.test.mjs scripts/fork-version-release.test.mjs",
    "node scripts/npm-retry.mjs ci",
    "npm run build:server",
    "npm run typecheck --workspace=@getpaseo/plugin --workspace=@getpaseo/app",
    "npx vitest run",
    "src/components/icons/paseo-logo.test.ts",
    "src/html-frame/bootstrap-native.test.tsx",
    "src/html-frame/messages.test.ts",
    "src/screens/startup-splash-logo/shimmer.test.ts",
  ]) {
    assert.ok(verify.includes(command), `verify does not run: ${command}`);
  }
  assert.ok(
    verify.indexOf("fork-upstream-sync.mjs rebase") < verify.indexOf("npm-retry.mjs ci"),
    "the checks must run after the replay, on its result",
  );
});

test("publishing installs nothing and pushes only the commit that was checked", () => {
  const publish = withoutComments(jobs(workflow).get("publish"));
  // The deploy key is in this job, so no third-party code may run in it.
  assert.doesNotMatch(publish, /npm |npx |setup-node/);
  assert.match(publish, /ssh-key: \$\{\{ secrets\.FORK_SYNC_DEPLOY_KEY \}\}/);
  assert.match(publish, /\[\[ "\$\(git rev-parse HEAD\)" == "\$MAIN" \]\]/);
  assert.match(publish, /\[\[ "\$\(git rev-parse HEAD\)" == "\$VERIFIED" \]\]/);
  // main moves only if it is still the commit the plan read.
  assert.match(
    publish,
    /git push --force-with-lease="main:\$MAIN" origin "\$VERIFIED:refs\/heads\/main"/,
  );
  // The old main is kept before main moves, then the version is tagged, and the APK tag, which
  // starts the build that releases on the version's tag, goes out last.
  const order = [
    "refs/heads/snapshot/pre-sync-main",
    'refs/heads/main"',
    '-f "ref=refs/tags/$TARGET" -f "sha=$VERIFIED"',
    "refs/tags/$APK_TAG",
  ].map((needle) => publish.indexOf(needle));
  assert.ok(
    order.every((at) => at !== -1),
    "a push is missing",
  );
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
  );
});

test("a release main is on already gets its missing tags, on main as it is", () => {
  const tag = withoutComments(jobs(workflow).get("tag"));
  assert.match(
    tag,
    /^ {4}if: needs\.plan\.outputs\.needed == 'false' && \(needs\.plan\.outputs\.apk_tag_missing == 'true' \|\| needs\.plan\.outputs\.version_tag_missing == 'true'\)$/m,
  );
  // Each tag is made only when it is the missing one, after main is seen not to have moved.
  const steps = [...tag.matchAll(/^ {6}- name: (.*)\n(?: {8}if: (.*)\n)?/gm)].map((match) => [
    match[1],
    match[2],
  ]);
  assert.deepEqual(steps, [
    ["Refuse a main that moved since the plan", undefined],
    ["Tag the version on main", "needs.plan.outputs.version_tag_missing == 'true'"],
    ["Tag main for the release's APK build", "needs.plan.outputs.apk_tag_missing == 'true'"],
  ]);
  assert.doesNotMatch(tag, /npm |npx |setup-node/);
  assert.match(tag, /ssh-key: \$\{\{ secrets\.FORK_SYNC_DEPLOY_KEY \}\}/);
  assert.match(tag, /\[\[ "\$\(git rev-parse HEAD\)" == "\$MAIN" \]\]/);
  // The APK tag is the only thing it pushes.
  assert.deepEqual(
    tag
      .split("\n")
      .filter((line) => /git push/.test(line))
      .map((line) => line.trim().replace(/^run: /, "")),
    ['git push origin "$MAIN:refs/tags/$APK_TAG"'],
  );
  assert.match(tag, /-f "ref=refs\/tags\/\$TARGET" -f "sha=\$MAIN"/);
});

test("the version's tag is made with the workflow's token, never pushed with the key", () => {
  // A v* tag pushed with the key would start upstream's Docker, npm and release notes
  // workflows on the fork. A tag made with the workflow's token starts none.
  for (const name of ["publish", "tag"]) {
    const job = withoutComments(jobs(workflow).get(name));
    assert.doesNotMatch(job, /git push[^\n]*refs\/tags\/(\$TARGET|v)/, `${name} pushes a v* tag`);
    const step = job.slice(job.indexOf("- name: Tag the version"));
    assert.match(
      step,
      /^ {8}env:\n {10}GH_TOKEN: \$\{\{ github\.token \}\}\n {8}run: \|\n(?: {10}.*\n)*? {10}gh api --silent -X POST "repos\/\$GITHUB_REPOSITORY\/git\/refs" \\$/m,
      `${name} makes the tag through the API`,
    );
  }
});

test("only the jobs that push hold the deploy key or a write token", () => {
  for (const [name, job] of jobs(workflow)) {
    assert.equal(
      /secrets\./.test(withoutComments(job)),
      name === "publish" || name === "tag",
      `${name} and the deploy key`,
    );
  }
  assert.match(workflow, /\npermissions:\n {2}contents: read\n/);
  for (const [name, job] of jobs(workflow)) {
    assert.equal(
      /contents: write/.test(job),
      name === "publish" || name === "tag",
      `${name} and a write token`,
    );
  }
});

test("every action is pinned to a full commit SHA", () => {
  // A moved tag on an action would run new code in the job that holds the deploy key.
  const uses = [...workflow.matchAll(/^\s+(?:- )?uses: (\S+)/gm)].map((match) => match[1]);
  assert.ok(uses.length >= 4);
  for (const action of uses) assert.match(action, /@[0-9a-f]{40}$/, action);
});

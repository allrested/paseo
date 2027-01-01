#!/usr/bin/env node
// Keeps the allrested fork on the newest upstream release.
//
// The fork's main is one upstream release tag with the fork's own commits on top. A sync
// replays those commits on a newer release tag. .github/workflows/fork-upstream-sync.yml runs
// this script in two places: once to check the result, once to publish it. The replay gives
// the same commit ID both times (the committer is fixed and takes the author's date), so the
// publishing job can refuse anything but the commit that was checked.
//
//   node scripts/fork-upstream-sync.mjs plan [--tag vX.Y.Z]
//       Compare main with upstream's newest stable release, or with the named one.
//   node scripts/fork-upstream-sync.mjs rebase --base vA.B.C --target vX.Y.Z
//       Replay the fork's commits (base..HEAD) on the target, leaving HEAD detached there.
//
// Both write their result to $GITHUB_OUTPUT when it is set. Node built-ins and git only, so
// the publishing job runs it without installing a dependency.
// Tests: node --test scripts/fork-upstream-sync.test.mjs. docs/android.md, "Following upstream".

import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const UPSTREAM_REPO = "getpaseo/paseo";
const COMMITTER = {
  GIT_COMMITTER_NAME: "github-actions[bot]",
  GIT_COMMITTER_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
};
// More fork commits than this on one release tag means main is not in the shape a sync expects.
const MAX_FORK_COMMITS = 50;
const VERSION = /^\d+\.\d+\.\d+$/;

function parts(version) {
  if (!VERSION.test(version)) throw new Error(`"${version}" is not a release version (X.Y.Z).`);
  return version.split(".").map(Number);
}

export function compareVersions(a, b) {
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

// Upstream also publishes a rolling nightly, beta prereleases and separately tagged desktop
// builds; only a plain vX.Y.Z release counts. The highest version wins, not the newest date,
// so a patch for an older line does not move the fork backwards.
export function newestStable(releases) {
  let newest = null;
  for (const release of releases) {
    if (release.draft || release.prerelease) continue;
    const match = /^v(\d+\.\d+\.\d+)$/.exec(release.tag_name ?? "");
    if (!match) continue;
    if (newest === null || compareVersions(match[1], newest) > 0) newest = match[1];
  }
  return newest;
}

// `wanted` is a tag someone asked for by hand; it may be older than the base, to go back.
export function decide({ base, newest, wanted }) {
  parts(base);
  if (wanted !== undefined && wanted !== "") {
    const version = wanted.replace(/^v/, "");
    parts(version);
    return { needed: version !== base, version };
  }
  parts(newest);
  return compareVersions(newest, base) > 0
    ? { needed: true, version: newest }
    : { needed: false, version: base };
}

export const apkTag = (version) => `fork-android-${version}-1`;

async function fetchNewestStable({ fetchImpl = fetch, token } = {}) {
  const headers = { accept: "application/vnd.github+json", "user-agent": "paseo-fork-sync" };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetchImpl(
    `https://api.github.com/repos/${UPSTREAM_REPO}/releases?per_page=30`,
    { headers },
  );
  if (!response.ok) {
    throw new Error(`GitHub answered ${response.status} for the ${UPSTREAM_REPO} releases.`);
  }
  const version = newestStable(await response.json());
  if (!version) throw new Error(`${UPSTREAM_REPO} lists no stable vX.Y.Z release.`);
  return version;
}

function git(cwd, args, { allowFailure = false, env } = {}) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`git ${args.join(" ")} failed:\n${result.stderr.trim()}`);
  }
  return { ok: result.status === 0, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

// Upstream's tags are kept apart from the fork's: the fork has old tags of its own under
// upstream's names (v0.16.x), and a plain tag fetch would stop on them.
const upstreamRef = (tag) => `refs/upstream-release/${tag}`;

function fetchUpstreamTag(cwd, upstreamUrl, tag) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`"${tag}" is not a release tag (vX.Y.Z).`);
  const fetched = git(
    cwd,
    ["fetch", "--quiet", "--no-tags", upstreamUrl, `+refs/tags/${tag}:${upstreamRef(tag)}`],
    { allowFailure: true },
  );
  if (!fetched.ok) {
    throw new Error(`Upstream has no tag ${tag} (or it could not be fetched):\n${fetched.stderr}`);
  }
  return git(cwd, ["rev-parse", `${upstreamRef(tag)}^{commit}`]).stdout;
}

// What main is made of: the upstream release named by package.json, and the commits on top.
export function readFork(cwd, upstreamUrl) {
  const version = JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8")).version;
  parts(version);
  const base = `v${version}`;
  fetchUpstreamTag(cwd, upstreamUrl, base);
  const ancestor = git(cwd, ["merge-base", "--is-ancestor", upstreamRef(base), "HEAD"], {
    allowFailure: true,
  });
  if (!ancestor.ok) {
    throw new Error(
      `package.json says ${version}, but upstream's ${base} is not an ancestor of this commit. Rebase the fork's commits onto an upstream release tag by hand.`,
    );
  }
  const range = `${upstreamRef(base)}..HEAD`;
  const commits = Number(git(cwd, ["rev-list", "--count", range]).stdout);
  const merges = Number(git(cwd, ["rev-list", "--count", "--merges", range]).stdout);
  if (merges > 0) {
    throw new Error(
      `There is a merge commit on top of ${base}. A sync replays single commits; flatten it by hand first.`,
    );
  }
  if (commits > MAX_FORK_COMMITS) {
    throw new Error(`${commits} commits on top of ${base} is more than a sync replays by itself.`);
  }
  return { version, base, commits, head: git(cwd, ["rev-parse", "HEAD"]).stdout };
}

export async function plan({ cwd, upstreamUrl, wanted, newest, token, fetchImpl }) {
  const fork = readFork(cwd, upstreamUrl);
  // A named tag needs no release list; `newest` is passed in by the tests.
  let latest = newest;
  if (!wanted && latest === undefined) latest = await fetchNewestStable({ fetchImpl, token });
  const { needed, version } = decide({ base: fork.version, newest: latest, wanted });
  const target = `v${version}`;
  if (needed) fetchUpstreamTag(cwd, upstreamUrl, target);
  const tag = apkTag(version);
  return {
    needed,
    base: fork.base,
    target,
    version,
    main: fork.head,
    commits: fork.commits,
    apk_tag: tag,
    // A release main is on already can still lack its APK: main was moved by hand, or the
    // fork's workflows were paused when the tag was pushed. The workflow then tags main.
    apk_tag_missing: git(cwd, ["ls-remote", "--tags", "origin", `refs/tags/${tag}`]).stdout === "",
    // The fork's own v<version> tag, which the version's release is made on. Upstream's tags
    // are not on the fork (they live in refs/upstream-release/ here), so it is missing until
    // the workflow makes it.
    version_tag_missing:
      git(cwd, ["ls-remote", "--tags", "origin", `refs/tags/${target}`]).stdout === "",
  };
}

// Replays base..HEAD on the target and leaves HEAD detached on the result. On a conflict it
// puts the checkout back where it was and names the files, so the run says what to resolve.
export function rebase({ cwd, upstreamUrl, base, target }) {
  fetchUpstreamTag(cwd, upstreamUrl, base);
  fetchUpstreamTag(cwd, upstreamUrl, target);
  git(cwd, ["checkout", "--quiet", "--detach", "HEAD"]);
  const replay = git(
    cwd,
    [
      "rebase",
      "--quiet",
      "--committer-date-is-author-date",
      "--onto",
      upstreamRef(target),
      upstreamRef(base),
    ],
    { allowFailure: true, env: COMMITTER },
  );
  if (!replay.ok) {
    const conflicted = git(cwd, ["diff", "--name-only", "--diff-filter=U"], {
      allowFailure: true,
    }).stdout;
    const stopped = git(cwd, ["log", "-1", "--format=%h %s", "REBASE_HEAD"], {
      allowFailure: true,
    }).stdout;
    git(cwd, ["rebase", "--abort"], { allowFailure: true });
    const files = conflicted ? conflicted.split("\n").map((file) => `  ${file}`) : [];
    throw new Error(
      [
        `The fork's commits do not replay on ${target}.`,
        stopped ? `Stopped at: ${stopped}` : replay.stderr,
        ...(files.length ? ["Conflicts in:", ...files] : []),
        "Fetch the upstream tags as shown in docs/android.md under Following upstream.",
        `Run git rebase --onto ${upstreamRef(target)} ${upstreamRef(base)} and push the result to a sync/ branch for checks before moving main.`,
      ].join("\n"),
    );
  }
  return {
    sha: git(cwd, ["rev-parse", "HEAD"]).stdout,
    commits: Number(git(cwd, ["rev-list", "--count", `${upstreamRef(target)}..HEAD`]).stdout),
  };
}

function output(values) {
  for (const [key, value] of Object.entries(values)) console.log(`${key}=${value}`);
  if (!process.env.GITHUB_OUTPUT) return;
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);
  appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
}

function option(argv, name) {
  const at = argv.indexOf(name);
  if (at === -1) return undefined;
  if (argv[at + 1] === undefined) throw new Error(`${name} needs a value.`);
  return argv[at + 1];
}

async function main([command, ...argv]) {
  const cwd = process.cwd();
  const upstreamUrl =
    process.env.FORK_SYNC_UPSTREAM_URL ?? `https://github.com/${UPSTREAM_REPO}.git`;
  if (command === "plan") {
    output(
      await plan({
        cwd,
        upstreamUrl,
        wanted: option(argv, "--tag"),
        token: process.env.GITHUB_TOKEN,
      }),
    );
    return;
  }
  if (command === "rebase") {
    const base = option(argv, "--base");
    const target = option(argv, "--target");
    if (!base || !target) throw new Error("rebase needs --base vA.B.C and --target vX.Y.Z.");
    output(rebase({ cwd, upstreamUrl, base, target }));
    return;
  }
  throw new Error("Usage: fork-upstream-sync.mjs plan [--tag vX.Y.Z] | rebase --base v --target v");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    for (const line of error.message.split("\n")) console.error(`::error::${line}`);
    process.exit(1);
  });
}

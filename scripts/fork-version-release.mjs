#!/usr/bin/env node
// Publishes the fork's release of an upstream version.
//
// fork-android-<version>-<n> is one APK build, published as a prerelease. This script gives
// the version itself a release: "Paseo v<version>" on the fork's tag v<version>, with the
// version's CHANGELOG.md entry as its notes and the build's APK attached. It is marked latest
// unless a newer version's release already is.
// .github/workflows/fork-android-apk.yml runs it after the APK is published.
//
//   node scripts/fork-version-release.mjs --tag fork-android-X.Y.Z-N [--repo owner/repo]
//
// The tag v<version> has to exist: the sync workflow makes it when it puts main on the version
// (.github/workflows/fork-upstream-sync.yml says why it is made there). A release that exists
// gets the notes and the APK again, which is how a later build of the same version replaces
// the APK. A tag that is not a build of a stable release (a beta, for one) gets no version
// release.
//
// Everything is read from the tag through the GitHub API, so the script works from any
// checkout. Node built-ins and gh only. Tests: node --test scripts/fork-version-release.test.mjs.
// docs/android.md, "Releasing it".

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseChangelogEntries, splitChangelogHighlights } from "./changelog-utils.mjs";
import { compareVersions } from "./fork-upstream-sync.mjs";

const APK = "paseo-fork-arm64.apk";
const BUILD_TAG = /^fork-android-(\d+\.\d+\.\d+)-\d+$/;
const VERSION_TAG = /^v(\d+\.\d+\.\d+)$/;

// The stable version a build tag is of, or null.
export function versionOf(tag) {
  return tag.match(BUILD_TAG)?.[1] ?? null;
}

// The release body, in the shape upstream gives its own releases: the entry's highlights, then
// its sections folded into one block. Contributor links stay links, so the fork's release does
// not mention upstream's contributors.
export function releaseNotes(changelog, version) {
  const entry = parseChangelogEntries(changelog).find((candidate) => candidate.version === version);
  if (!entry) throw new Error(`CHANGELOG.md has no entry for ${version}.`);
  const { highlightLines, sectionLines } = splitChangelogHighlights(entry.bodyLines);
  const body =
    highlightLines.length > 0 && sectionLines.length > 0
      ? [
          ...highlightLines,
          "",
          "<details>",
          "<summary>All changes</summary>",
          "",
          ...sectionLines,
          "",
          "</details>",
        ]
      : entry.bodyLines;
  if (body.length === 0) throw new Error(`The CHANGELOG.md entry for ${version} is empty.`);
  return `${[`## ${entry.version} - ${entry.date}`, "", ...body].join("\n").trim()}\n`;
}

// Whether this version takes the latest mark from the release that has it now.
export function isLatest(version, currentLatestTag) {
  const current = currentLatestTag?.match(VERSION_TAG)?.[1];
  return !current || compareVersions(version, current) >= 0;
}

function runGh(args) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// gh's output, or null when gh failed with a message that says the thing is not there.
function unlessMissing(gh, args, missing) {
  try {
    return gh(args);
  } catch (error) {
    if (missing.test(String(error.stderr ?? ""))) return null;
    throw error;
  }
}

export function publish({ tag, repo, gh = runGh, log = console.log }) {
  const version = versionOf(tag);
  if (!version) {
    log(`::notice::${tag} is not a build of a stable release. No version release.`);
    return null;
  }
  const name = `v${version}`;
  const file = (filePath) =>
    gh([
      "api",
      "-H",
      "Accept: application/vnd.github.raw",
      `repos/${repo}/contents/${filePath}?ref=${tag}`,
    ]);

  const built = JSON.parse(file("package.json")).version;
  if (built !== version) {
    throw new Error(`${tag} names ${version}, but its package.json is on ${built}.`);
  }
  const notes = releaseNotes(file("CHANGELOG.md"), version);
  const tagged = unlessMissing(
    gh,
    ["api", `repos/${repo}/git/ref/tags/${name}`, "--jq", ".object.sha"],
    /HTTP 404/,
  );
  if (tagged === null) {
    throw new Error(
      `The fork has no tag ${name}. The Fork Upstream Sync workflow makes it while main is on ` +
        `${version}: run that, then run this workflow again for ${tag} with release_only. ` +
        `Do not push ${name} by hand, which starts upstream's release workflows on the fork.`,
    );
  }
  const current = unlessMissing(
    gh,
    ["api", `repos/${repo}/releases/latest`, "--jq", ".tag_name"],
    /HTTP 404/,
  );
  const latest = `--latest=${isLatest(version, current?.trim())}`;
  const exists =
    unlessMissing(
      gh,
      ["release", "view", name, "--repo", repo, "--json", "tagName"],
      /release not found/i,
    ) !== null;

  const dir = mkdtempSync(path.join(tmpdir(), "fork-version-release-"));
  try {
    const notesFile = path.join(dir, "notes.md");
    const apk = path.join(dir, APK);
    writeFileSync(notesFile, notes);
    gh(["release", "download", tag, "--repo", repo, "--pattern", APK, "--dir", dir]);
    const describe = ["--title", `Paseo ${name}`, "--notes-file", notesFile, latest];
    if (exists) {
      gh(["release", "upload", name, apk, "--repo", repo, "--clobber"]);
      gh(["release", "edit", name, "--repo", repo, "--draft=false", ...describe]);
    } else {
      // gh keeps the release a draft until the APK is on it.
      gh(["release", "create", name, apk, "--repo", repo, "--verify-tag", ...describe]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  log(`${exists ? "Updated" : "Published"} ${name} with the APK of ${tag} (${latest}).`);
  return { name, created: !exists };
}

function main(argv) {
  const keys = { "--tag": "tag", "--repo": "repo" };
  const options = { tag: "", repo: process.env.GITHUB_REPOSITORY ?? "" };
  for (let index = 0; index < argv.length; index += 2) {
    const key = keys[argv[index]];
    if (!key || !argv[index + 1]) {
      throw new Error("Usage: fork-version-release.mjs --tag fork-android-X.Y.Z-N [--repo o/r]");
    }
    options[key] = argv[index + 1];
  }
  if (!options.tag || !options.repo) {
    throw new Error("Pass --tag, and --repo or GITHUB_REPOSITORY.");
  }
  publish(options);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error.message}`);
    if (error.stderr) console.error(String(error.stderr).trim());
    process.exit(1);
  }
}

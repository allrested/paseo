# Android

## App variants and EAS profiles

`APP_VARIANT` and `PASEO_ANDROID_NIGHTLY` drive variants in `packages/app/app.config.js`:

| Variant       | App name      | Package ID         | Firebase config secret         |
| ------------- | ------------- | ------------------ | ------------------------------ |
| `production`  | Paseo         | `sh.paseo`         | `GOOGLE_SERVICES_FILE_PROD`    |
| `development` | Paseo Debug   | `sh.paseo.debug`   | `GOOGLE_SERVICES_FILE_DEBUG`   |
| `nightly`     | Paseo Nightly | `sh.paseo.nightly` | `GOOGLE_SERVICES_FILE_NIGHTLY` |
| `fork`        | AI            | `sh.paseo.fork`    | none                           |

`fork` is the allrested fork's own app: it installs beside the store app, pairs on its own and has no Firebase file, so push notifications do not work in it. `npm run build:apk:fork` builds it (see [The fork's app](#the-forks-app)).

EAS profiles in `packages/app/eas.json`: `development`, `production`, `production-apk`, `nightly-apk`, and `nightly-ios`.

## Version codes

`packages/app/native-release-version.js` is the single source of truth for native and F-Droid version-code math. Do not re-derive these numbers elsewhere.

- Base formula: `major * 1_000_000 + minor * 1_000 + patch` (ignores prerelease metadata on Android).
- iOS reserves 1,000 slots per version (`versionCode * 1_000 + slot`): beta `N` uses `N`, stable uses `999`. Minor `999` is reserved for iOS Nightly (`0.999.0`).
- Nightly builds (`X.Y.Z-nightly.YYYYMMDD.N`, `1 <= N <= 99`) use `YYYYMMDDNN` on both platforms.
- Do not re-enable EAS remote version counters or Android `autoIncrement`; F-Droid needs build numbers in the repo.

## Local toolchain and emulator loopback

Pin `android-sdk 21.0` in `.tool-versions`, not `latest`. The mise plugin's `latest` resolved to an ancient `1.0` bundle whose `sdkmanager` predates `emulator`.

The Android emulator does not share host loopback (`localhost` is the emulator itself). Point both Metro and the daemon at `10.0.2.2`, or use `adb reverse`:

```bash
REACT_NATIVE_PACKAGER_HOSTNAME=10.0.2.2 \
  EXPO_PUBLIC_LOCAL_DAEMON=10.0.2.2:$PASEO_SERVICE_DAEMON_PORT \
  npm run android
```

Alternative: run `adb reverse tcp:8081 tcp:8081` and `adb reverse tcp:$PASEO_SERVICE_DAEMON_PORT tcp:$PASEO_SERVICE_DAEMON_PORT`, then pass `localhost`. Remember `EXPO_PUBLIC_LOCAL_DAEMON` is inlined at Metro bundle time (`npx expo start -c` on change).

## Dogfood APKs and diagnostics

`npm run build:apk` writes `artifacts/paseo-dogfood-universal.apk`; `npm run build:apk:arm64` writes `artifacts/paseo-dogfood-arm64.apk`. Both enable `PASEO_WATCHDOG_BUILD=1` and the React profiling renderer while keeping package ID `sh.paseo`.

- Collect logs from Files → Downloads → **Paseo diagnostics** (eight rotating `.jsonl` files, ~5 MiB each). Reinstall can orphan older files.
- `android.frame.metrics` uses native `monoMs`; JS events use `jsMonoMs`. Convert using `workspace.switch.press` (`monoMs = jsMonoMs - clockJsMonoMs + clockMonoMs`).
- A heartbeat overdue by more than 500 ms (250 ms interval) logs a stall gap; it bounds unresponsive time rather than naming a blocked stack. `recorder.dropped` means the queue overflowed, so missing events do not prove inactivity.
- Set `PASEO_REACT_PROFILING=0` to disable React commit timings. System trace markers (`perfetto`) require `PASEO_PROFILE_BUILD=1` and do not write Downloads files.

## The fork's app

The launcher shows **AI** with the [Flavours logo](https://pos.flavours.sa/flavours/logo192.png?v=1.0.0). The APK bundles the artwork so it works offline.

The allrested fork ships the [`fork` variant](#app-variants-and-eas-profiles) as an arm64 APK, signed with the
fork's own key, on prereleases of `allrested/paseo`. It is an ordinary release build: no watchdog
and no diagnostic logs.

### The key

`~/.paseo-fork/release.keystore` holds the key and `~/.paseo-fork/release.password` its password
(both mode 0600, the folder 0700), on the host that made them. Neither is in the repo. Android
installs an update only over the same key, so back up `~/.paseo-fork/` and never make a second
key: a lost or replaced key means uninstalling the app from every phone and pairing again. The
repository secrets below cannot be read back, so they are no backup.

The key was made once, with:

```bash
mkdir -p ~/.paseo-fork && chmod 700 ~/.paseo-fork
( umask 077; head -c 24 /dev/urandom | base64 | tr -d '/+=\n' > ~/.paseo-fork/release.password )
chmod 600 ~/.paseo-fork/release.password
keytool -genkeypair -keystore ~/.paseo-fork/release.keystore \
  -storepass:file ~/.paseo-fork/release.password -keypass:file ~/.paseo-fork/release.password \
  -alias paseo-fork -keyalg RSA -keysize 4096 -validity 36500 -dname "CN=Paseo Fork"
chmod 600 ~/.paseo-fork/release.keystore
```

Its certificate's SHA-256 is
`57:54:F5:87:F6:F4:42:FF:06:3B:09:50:A6:0D:D9:CB:6D:DF:72:0E:C9:F5:C0:62:EF:83:11:18:EB:2D:E4:F4`.
`apksigner verify --print-certs` prints the same digest, in lower case without colons, for an APK
signed with it.

### Releasing it

`.github/workflows/fork-android-apk.yml` builds the APK on GitHub Actions when you push a tag
`fork-android-<version>-<n>`, for example `fork-android-0.16.0-1`. A tag push runs the workflow
file of the tagged commit, so tag a commit that has it. For a tag push, the file does not have to
be on the fork's `main`. The run fails, and uploads nothing, unless the APK is `sh.paseo.fork` for
arm64, signed by `CN=Paseo Fork`, aligned for 16 KB pages and carrying ScriptFrame. Then it creates
the tag's prerelease if it is missing and attaches `paseo-fork-arm64.apk`.

After that the run gives the version its own release, which is what the repository page shows as
the latest one. `scripts/fork-version-release.mjs` publishes `Paseo v<version>` on the fork's tag
`v<version>`, with the version's `CHANGELOG.md` entry as its notes and the same APK attached. A
later build of the same version (`fork-android-<version>-2`) replaces the notes and the APK. A
build of an older version does not take the latest mark, and a beta build gets no version release.

The tag `v<version>` is the fork's own: it is on the fork's `main` as it was when it reached that
version, not on upstream's release commit. The sync workflow makes it
([Following upstream](#following-upstream)), and the release step fails without it. Do not push a
`v*` tag to the fork by hand: that starts upstream's Docker, npm and release notes workflows there.
The sync workflow makes the tag with its own token, and a tag made with that token starts no
workflow. GitHub lets that token tag only a commit whose workflow files are the ones on `main`,
which is why the tag is made at the moment the commit is `main`.

Any run that reaches the upload step publishes the APK: a tag push, a re-run or a dispatch. A
re-run or a dispatch replaces the APK already attached. The first tag of each upstream release is
pushed by the sync workflow ([Following upstream](#following-upstream)), which the owner asked for.
Start any other run only after the owner agrees to that upload.

The workflow reads the key from two repository secrets. Set them once from the files; neither
command prints a value:

```bash
base64 -w0 ~/.paseo-fork/release.keystore | gh secret set FORK_ANDROID_KEYSTORE --repo allrested/paseo
gh secret set FORK_ANDROID_KEYSTORE_PASSWORD --repo allrested/paseo < ~/.paseo-fork/release.password
```

Then tag, push the tag, find the run's ID and follow the run with `gh run watch`:

```bash
git tag fork-android-0.16.0-1 <commit>
git push origin fork-android-0.16.0-1
gh run list --repo allrested/paseo --workflow fork-android-apk.yml --branch fork-android-0.16.0-1
gh run watch <run-id> --repo allrested/paseo
```

To build an existing tag again, re-run its run: `gh run rerun <run-id> --repo allrested/paseo`
runs the tag's own workflow file again. GitHub re-runs a run only within 30 days of it. Or push
the next tag, `fork-android-<version>-<n+1>`, which works at any time.
GitHub fires `workflow_dispatch` only for a workflow file on the default branch, so once this file
is on the fork's `main` you can also start a build by hand, with the same tag for `--ref` and
`-f tag`:

```bash
gh workflow run fork-android-apk.yml --repo allrested/paseo \
  --ref fork-android-0.16.0-1 -f tag=fork-android-0.16.0-1
```

To publish a version's release again without building, for a changed changelog entry or a tag
from before this step existed, dispatch from `main` with `release_only`. It reads the changelog
from the tag and takes the APK from the tag's prerelease:

```bash
gh workflow run fork-android-apk.yml --repo allrested/paseo \
  --ref main -f tag=fork-android-0.21.4-1 -f release_only=true
```

### Following upstream

The fork's `main` is one upstream release tag with the fork's commits on top (ScriptFrame, this
app's build and the sync itself). `.github/workflows/fork-upstream-sync.yml` looks for a newer
stable release of getpaseo/paseo four times a day. When there is one, it replays the fork's commits
on the new tag, runs the fork's checks on the result (its script tests, the server build, the
plugin and app typechecks and the fork's app tests), moves `main` to it and tags it twice:
`v<version>`, the fork's tag of that version, and `fork-android-<version>-1`, which builds and
publishes that release's APK and then the version's release
([Releasing it](#releasing-it)). The `main` it replaced stays in the branch
`snapshot/pre-sync-main` until the next sync, and in the tags of the release it was on.

When `main` is on the newest release already but that release lacks one of the two tags (a sync
done by hand, or a tag pushed while the fork's workflows were paused), the workflow puts the
missing tag on `main` as it is, so the release still gets its APK and its release.

GitHub pauses workflows on forks from time to time: the repository's Actions page then says
"Workflows are not currently being run on this fork due to the scale of GitHub Actions usage", and
neither this workflow nor the APK build runs until a maintainer re-enables them on that page.
allrested/paseo-deploy checks for this: its scheduled run fails when this fork stays behind
upstream. After re-enabling, start the workflow once by hand; it catches up to the newest release.

To move to a release of your choice, older ones included, start the workflow with its tag:

```bash
gh workflow run fork-upstream-sync.yml --repo allrested/paseo -f tag=v0.21.4
```

The pushes use a deploy key with write access, held in the repository secret
`FORK_SYNC_DEPLOY_KEY`; the workflow's own token may not push upstream's changes to workflow
files, and a tag pushed with it would not start the APK build. To replace the key, make a new one,
add its public half under **Settings → Deploy keys** with write access, set the secret to the
private half and delete the old deploy key:

```bash
ssh-keygen -t ed25519 -N "" -C "fork-upstream-sync" -f fork-sync-key
gh repo deploy-key add fork-sync-key.pub --repo allrested/paseo --allow-write --title "fork-upstream-sync"
gh secret set FORK_SYNC_DEPLOY_KEY --repo allrested/paseo < fork-sync-key
rm fork-sync-key fork-sync-key.pub
```

When a fork commit conflicts with the new release, the run fails, names the files and changes
nothing; so does every later run until the conflict is resolved. Resolve it by hand and let the
workflow check the result before `main` moves. A push to a branch named `sync/<anything>` runs
the checks alone, on the pushed commit:

```bash
git fetch https://github.com/getpaseo/paseo.git refs/tags/v0.21.4:refs/upstream-release/v0.21.4 \
  refs/tags/v0.20.1:refs/upstream-release/v0.20.1
git checkout -B sync/upstream-0.21.4 origin/main
git rebase --onto refs/upstream-release/v0.21.4 refs/upstream-release/v0.20.1
git push --force origin sync/upstream-0.21.4
gh run watch --repo allrested/paseo \
  "$(gh run list --repo allrested/paseo --workflow fork-upstream-sync.yml --branch sync/upstream-0.21.4 --limit 1 --json databaseId --jq '.[0].databaseId')"
```

When that run is green, move `main` and start the sync workflow. It finds `main` on the release
without its tags and makes both, `v0.21.4` first:

```bash
git push --force-with-lease origin sync/upstream-0.21.4:main
gh workflow run fork-upstream-sync.yml --repo allrested/paseo
```

The workflow tells the release `main` is on from the `version` in the root `package.json`, so a
fork commit must not change it. Test the workflow and its script with
`node --test scripts/fork-upstream-sync.test.mjs`.

### A local build

`npm run build:apk:fork` writes `artifacts/paseo-fork-arm64.apk`, signed with the key in
`~/.paseo-fork/`; without the key it stops before it starts. It needs Android build tools 35.0.0
(`$ANDROID_HOME/build-tools/35.0.0`), and on Linux an x86_64 host: Google ships the Linux build
tools, NDK and `hermesc` for x86_64 only, so an arm64 Linux host cannot build it. That is why the
fork builds on GitHub Actions.

## Native runtime traps

- **Scroll view (`modules/paseo-scroll`):** See [chat-timeline.md](chat-timeline.md) for the timeline corrections. Register the module before React Native core through its Expo config plugin because prebuilt `react-android` ignores Java patches inside `node_modules`.
- **View preallocation (`src/view-preallocation`):** Prevents [react-native#60018](https://github.com/facebook/react-native/issues/60018) by keeping plain `View`s out of the queue. Three things bypass it: view transitions (flag off), `useTraitHiddenOnAndroid`/`enableViewCulling` (both off), and toggling `display: "contents"` on a non-plain component. On React Native upgrades, break on `PreAllocateViewMountItem.execute` and verify `fabricComponentName` is never `RCTView`. Delete once upgraded past [react-native#60019](https://github.com/facebook/react-native/pull/60019).
- **React version lockstep:** Keep `react` and `react-dom` pinned to the exact React version embedded by `react-native-renderer` in the installed `react-native` release. A newer patch can build cleanly and crash on Android startup with `Incompatible React versions`.

## F-Droid source-only builds

`expo prebuild` edits `packages/app/package.json` in place under F-Droid mode, and `--clean` does not undo it. Always build in a disposable clone (`git clone --local --no-hardlinks`), and pass `PASEO_FDROID_BUILD=1` to **install, prebuild, and Gradle**:

```bash
BUILD_DIR="$(mktemp -d)" && git clone --local --no-hardlinks . "$BUILD_DIR" && cd "$BUILD_DIR"
PASEO_FDROID_BUILD=1 npm ci
npm run build:app-deps
cd packages/app
PASEO_FDROID_BUILD=1 APP_VARIANT=production npx expo prebuild --platform android --clean --non-interactive
cd android
PASEO_FDROID_BUILD=1 ./gradlew assembleRelease --no-daemon --max-workers=1 -Dorg.gradle.parallel=false
```

- Keep the Gradle run serial and daemon-free; parallel workers exhaust memory when compiling all Expo modules from source.
- Pass `-PreactNativeArchitectures=<abi>` (`armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64`) for single-ABI builds. The version code becomes `baseVersionCode * 10 + abiSuffix` (`1..4`); F-Droid metadata uses four `VercodeOperation` blocks (`10 * %c + 1` through `4`).
- Keep excluded npm packages (camera, Firebase, dev-client) installed; the F-Droid profile strips only their Android native modules and config plugins.
- Keep `resourceClass: "large"` on EAS `production-apk`; default workers OOM-kill Hermes with exit code 137.

### F-Droid store metadata

F-Droid reads `fastlane/metadata/android/<locale>/` at the repo root (`en` becomes `en-US`). Google Play shares those screenshot symlinks; see [Store screenshots](release.md#store-screenshots).

`npm run fdroid:changelogs` (wired into the npm `version` lifecycle) writes four ABI-coded entries per stable release and aborts if `CHANGELOG.md` lacks the version heading. It must run before tagging because fdroidserver reads metadata from the tag commit. Beta releases are a no-op.

See [release.md](release.md) for EAS store submissions and [release.md#nightly](release.md#nightly) for Android Nightly.

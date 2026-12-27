# Versioning policy

The `Microsoft.JavaScript.V8` NuGet uses a Node.js-aligned
`MAJOR.MINOR.PATCH` scheme distinct from the legacy
`ReactNative.V8Jsi.Windows` scheme (which tracks React Native Windows
releases). The `Microsoft.JavaScript.LibNode` packages, built from the same
tree in the same CI run, share its version.

## Format

`MAJOR.MINOR.PATCH` — currently `26.x.y`. This follows the vendored Node.js
sources, not the Node.js 24.x runtime used to run build tools.

| Component | Meaning | Bump trigger |
|---|---|---|
| `MAJOR` | Node.js major LTS the build is on. | v8-jsi switches to a new Node.js major (e.g. v24 → v26). |
| `MINOR` | API / Node-minor checkpoint. | Use `minor` for v8-jsi features, API changes, or a Node.js minor-version sync (v26.M → v26.M+1). |
| `PATCH` | Node.js patch sync or bug-fix-only release. | Use `patch` for a Node.js patch-version sync without API changes or a v8-jsi bug fix. |

## Version sources and CI

The committed version comes from [`package.json`](../package.json) for the V8
family (V8 and LibNode), and from
[`src/legacy/package.json`](../src/legacy/package.json) for the legacy family.
Keep the corresponding local `config.json` values aligned when updating these
versions. Editing `config.json` alone does not change the CI version.

[`scripts/compute-version.ts`](../scripts/compute-version.ts) computes versions
from the committed versions and first-parent Git history. A family that isn't
being released uses the next patch with a `-g<sha8>` suffix, even on main. A
new line seeded with `X.Y.Z-0` uses `X.Y.Z-g<sha8>` until its first release.
CI stages the computed `config.json` and `release-info.json` as `version-config`.
Build and pack jobs use the computed configuration; tag jobs tag only the
families selected for release.

## Releasing

Include a Beachball [change file](CONTRIBUTING.md#change-files) with each PR
that changes a shipped package. Use `none` if a change file is required but
the change doesn't ship. For a Node.js major sync, set the root `package.json`
version to `X.0.0-0` in the sync PR and add a `patch` change file. Beachball
bumps that version to `X.0.0`; `major` change files aren't allowed.

Pushes to `main` trigger
[Prepare Release](../.ado/prepare-release-pipeline.yml), which batches the
pending change files. Beachball consumes the files, updates the committed
versions and `config.json`, and generates release notes. The pipeline opens or
refreshes one `RELEASE: … (main)` PR from `prepare-release/main`.

Approve the release PR after the bot's last push, then squash-merge it,
preserving exactly one `V8JSI-Release-Branch: main` line in the final commit
body. For a manually prepared release, the same marker is required: raise
each family being released above its previous version and align `config.json`.

CI's `isReleaseBuild` parameter defaults to `auto` (recognize the marker
except on scheduled runs).
`true` still requires a version change on the selected main commit; `false`
builds prerelease versions. A successful main CI run triggers Release. The
same commit must be both the built commit and the version commit, and Release
publishes only the families listed in the validated CI metadata. For an
ordinary main build, the Release run is marked `Skipped` and publishes nothing.

## Fields in `config.json`

- `v8jsi_version` — the `MAJOR.MINOR.PATCH` value consumed by
  `scripts/build.ts`, the `Microsoft.JavaScript.V8.nuspec` template, and
  `scripts/libnode-build.ts --pack`.
  CI computes it from the committed V8 family version and Git history.
- `version` — the value consumed by legacy packaging. CI computes it from the
  committed legacy family version and Git history.
- `nodejs_version` — the upstream Node.js version that `deps/nodejs/`
  is currently synced to. Authoritative source of the actual vendored
  bits remains `deps/nodejs/sync-config.json` (commit + branch);
  `nodejs_version` mirrors it as a human-readable label.

## Sync check

`scripts/build.ts` reads `NODE_MAJOR_VERSION` / `NODE_MINOR_VERSION` /
`NODE_PATCH_VERSION` from `deps/nodejs/src/node_version.h` and compares
the assembled version string against `config.json.nodejs_version`. A
mismatch fails the build with a clear message: re-run the fork-sync to
pick up the new Node.js bits, then update `nodejs_version` in
`config.json`. Apply the version policy above when preparing the release.

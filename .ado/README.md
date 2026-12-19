# Agent pools

[`build-template.yml`](build-template.yml) defines the `AgentPool` roles and passes
them to [`jobs/libnode.yml`](jobs/libnode.yml). The Light, Build, and Heavy
roles use `<host architecture><tier>`; x86 cross-builds use x64 roles.

| Role | Jobs |
| --- | --- |
| `X64Light` | Version setup, packaging, x64/x86 acceptance, `V8JsiSandboxTests_x64`, Windows and Linux x64 LibNode smoke tests, and tagging |
| `X64Build` | Windows x64/x86 combined v8jsi.dll + v8jsi2.dll builds; Windows x64 LibNode builds |
| `X64Heavy` | Windows x64/x86 sandbox builds; Linux x64 LibNode builds |
| `Arm64Light` | ARM64 acceptance, `V8JsiSandboxTests_arm64`, and Windows and Linux ARM64 LibNode smoke tests |
| `Arm64Build` | ARM64 combined v8jsi.dll + v8jsi2.dll builds |
| `Arm64Heavy` | Windows ARM64 sandbox builds; Windows and Linux ARM64 LibNode builds |
| `X64Cet` | Dedicated Windows Server CET tests |
| `MacOS` | Apple silicon pool for macOS LibNode builds and smoke tests |
| `MacOSX64` | Native Intel pool for the `osx-x64` LibNode smoke test (optional) |

`X64Cet` and `MacOS` are optional; their jobs are enabled only when the role is
mapped. `MacOS` and `MacOSX64` are whole pool objects. When `MacOSX64` is
omitted, the `osx-x64` smoke test uses `MacOS` under Rosetta 2.
If `Arm64Light` is omitted, its jobs use `Arm64Build`.

## Pool mappings

| Role | [Office CI](ci-pipeline.yml) (trusted) | [ms PR](pr-pipeline.yml) (untrusted) | [Template defaults](build-template.yml) |
| --- | --- | --- | --- |
| `X64Light` | `ogx-d4ads-v5-oss-pool-trusted` | `ogx-d4ads-v5-oss-pool-untrusted` | `fabric-internal-pool-large` |
| `X64Build` | `ogx-d16as-v4-oss-pool-trusted` | `ogx-d16as-v4-oss-pool-untrusted` | `fabric-internal-pool-large` |
| `X64Heavy` | `ogx-d16ads-v6-oss-pool-trusted` | `ogx-d16ads-v7-oss-pool-untrusted` | `fabric-internal-pool-large` |
| `Arm64Light` | `ogx-e4pds-v6-oss-pool-trusted` | `ogx-e4pds-v7-oss-pool-untrusted` | `windows-2025-1espt-arm64` (via `Arm64Build`) |
| `Arm64Build` | `ogx-e8pds-v6-oss-pool-trusted` | `ogx-e8pds-v7-oss-pool-untrusted` | `windows-2025-1espt-arm64` |
| `Arm64Heavy` | `ogx-d16pds-v6-oss-pool-trusted` | `ogx-d16pds-v7-oss-pool-untrusted` | `windows-2025-1espt-arm64` |
| `X64Cet` | `ogx-d4ads-v5-oss-pool-trusted` | `ogx-d4ads-v5-oss-pool-untrusted` | `Azure-Pipelines-1ESPT-ExDShared` |
| `MacOS` | `AcesShared` | Not mapped | Microsoft-hosted `macos-15-arm64` |
| `MacOSX64` | Not mapped | Not mapped | Microsoft-hosted `macos-15` |

Office CI selects the Apple silicon image with
`demands: ImageOverride -equals ACES_VM_SharedPool_Tahoe` and runs the `osx-x64`
smoke test under Rosetta 2. The ms PR pipeline runs no macOS jobs.
No pipeline currently uses the template defaults, which map `MacOSX64` to
native Intel for that smoke test.

macOS jobs take Xcode, Python, and the arm64 .NET SDK from the image; Node.js
`configure` runs with the newest `python3.X` on `PATH` that it accepts. They
install the latest Node.js 24 (`UseNode@1` with `checkLatest`) and the latest
Microsoft Rust production release (`RustInstaller@1` with `ms-prod`, as the
Windows LibNode jobs do). `UseDotNet@2` installs only the host architecture, so
the CI `osx-x64` smoke test installs the latest x64 .NET 10 SDK with Microsoft's
`dotnet-install.sh` and runs its x64 consumers under Rosetta 2.

## Prepare Release

The `microsoft.v8-jsi.prepare-release` definition in `office/ISS` uses
[`prepare-release-pipeline.yml`](prepare-release-pipeline.yml). It batches pushes
to `main` and uses the OGX Prepare Release template from `refs/tags/release`.
The build job installs the pinned Beachball tool and prepares the version changes
and notes. A separate writer job updates the release branch and PR.

### Setup

1. Make sure every package in `scripts/package-lock.json` is available from the npm
   registry configured in `scripts/`.
2. Create the `release` label in `microsoft/v8-jsi`.
3. Set up the definition with the YAML above and authorize the template resource.
   Use a different GitHub connection for the definition's source and triggers
   than for the writer.
   Authorize the GitHub writer connection `v8-jsi-prepare-release` only for this
   definition. The connection must have write access to contents, pull requests,
   and issues. Configure Branch control for `refs/heads/main`, `refs/tags/release`,
   and the Office template refs.
4. Apply the [Prepare Release branch rules](repo-rules/README.md#restrict-prepare-release-branches).

Run with `dryRun: true` when `main` has change files to validate the candidate
without updating GitHub.

## Release

Successful main runs of [`ci-pipeline.yml`](ci-pipeline.yml) trigger
[`release-pipeline.yml`](release-pipeline.yml), which uses the Office CI
`X64Light` pool (`ogx-d4ads-v5-oss-pool-trusted`). Its checkout-free gate
reads the `version-config` artifact from the selected CI run and publishes only
the package families listed for a validated release commit on main. Other
successful gate runs are named `Skipped - …`. The `forceRelease` parameter
only labels the run.

CI artifacts are named per package family: `nuget-v8`, `nuget-legacy`, and
`nuget-libnode`. LibNode build artifacts use `libnode-binaries-<rid>`.

See [VM images](image/README.md) for image details.

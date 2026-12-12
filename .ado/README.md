# Agent pools

[`windows-jobs.yml`](windows-jobs.yml) defines the `AgentPool` roles and passes
them to [`libnode-jobs.yml`](libnode-jobs.yml). The Light, Build, and Heavy
roles use `<host architecture><tier>`; x86 cross-builds use x64 roles.

| Role | Jobs |
| --- | --- |
| `X64Light` | Version setup, packaging, x64/x86 acceptance, Windows and Linux x64 LibNode smoke tests, and tagging |
| `X64Build` | Windows x64/x86 legacy and Node.js-source V8-JSI builds; Windows x64 LibNode builds |
| `X64Heavy` | Windows x64/x86 sandbox builds; Linux x64 LibNode builds |
| `Arm64Light` | ARM64 acceptance and Windows and Linux ARM64 LibNode smoke tests |
| `Arm64Build` | ARM64 legacy and Node.js-source V8-JSI builds |
| `Arm64Heavy` | Windows ARM64 sandbox builds; Windows and Linux ARM64 LibNode builds |
| `X64Cet` | Dedicated Windows Server CET tests |
| `MacOS` | macOS LibNode builds and smoke tests |

`X64Cet` and `MacOS` are optional; their jobs are enabled only when the role is
mapped. If `Arm64Light` is omitted, its jobs use `Arm64Build`.

## Pool mappings

| Role | [Office CI](windows-ci.yml) (trusted) | [ms PR](windows-pr-ms.yml) (untrusted) | [Office PR](windows-pr.yml) (template defaults) |
| --- | --- | --- | --- |
| `X64Light` | `ogx-d4ads-v5-oss-pool-trusted` | `ogx-d4ads-v5-oss-pool-untrusted` | `fabric-internal-pool-large` |
| `X64Build` | `ogx-d16as-v4-oss-pool-trusted` | `ogx-d16as-v4-oss-pool-untrusted` | `fabric-internal-pool-large` |
| `X64Heavy` | `ogx-d16ads-v6-oss-pool-trusted` | `ogx-d16ads-v7-oss-pool-untrusted` | `fabric-internal-pool-large` |
| `Arm64Light` | `ogx-e4pds-v6-oss-pool-trusted` | `ogx-e4pds-v7-oss-pool-untrusted` | `windows-2025-1espt-arm64` (via `Arm64Build`) |
| `Arm64Build` | `ogx-e8pds-v6-oss-pool-trusted` | `ogx-e8pds-v7-oss-pool-untrusted` | `windows-2025-1espt-arm64` |
| `Arm64Heavy` | `ogx-d16pds-v6-oss-pool-trusted` | `ogx-d16pds-v7-oss-pool-untrusted` | `windows-2025-1espt-arm64` |
| `X64Cet` | `ogx-d4ads-v5-oss-pool-trusted` | `ogx-d4ads-v5-oss-pool-untrusted` | `Azure-Pipelines-1ESPT-ExDShared` |
| `MacOS` | `Azure Pipelines` | Not mapped | `Azure Pipelines` |

[`windows-release.yml`](windows-release.yml) uses the Office CI `X64Light`
pool, `ogx-d4ads-v5-oss-pool-trusted`.

See [VM images](image/README.md) for image details.

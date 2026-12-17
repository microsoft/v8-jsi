# V8-JSI Fork Patches on Node.js

This Node.js tree is vendored. The hunks below are v8-jsi-side additions
that the fork-sync must keep when upstream Node.js diverges around them.
Defaults are unchanged: every patch is gated on opt-in (`--build-v8jsi`,
`v8jsi` / `no-*` keywords, `target_arch=="ia32"`, etc.), so upstream
behavior is preserved when the new options aren't requested. Two exceptions:
the libnode embedding API and its tests are part of every Node.js build of
this tree, and shared builds (`--shared`, vcbuild `dll`), which here are
always libnode, get libnode's settings: the Windows Hybrid CRT and hardening,
the Linux private C++ runtime, and the Linux and macOS library names. Fixes to
upstream code, such as the linked-binding error fix below, apply to every build
too.

## Rule of thumb

Preserve the downstream contracts below while merging upstream's surrounding
changes. Do not blindly keep an entire conflicting hunk: upstream can replace
the API, compiler phase, or default that our patch originally extended.

- Keep LTO flags on the compiler, not the Windows linker or librarian, and
  preserve static V8 linkage settings for host tools. Drop these adjustments
  when upstream provides equivalent phase and target settings.

## Contracts to preserve

- **`v8jsi` / `v8jsisb`** (vcbuild.bat keywords) and
  **`--build-v8jsi` / `--build-v8jsisb`** / **`build_v8jsi` / `build_v8jsisb`**
  (configure.py flag/var, node.gyp variable + `build_v8jsi==1` conditional
  `includes:` of `../../src/v8jsi.gyp` and `../../src/node-api/test/node_api_tests.gyp`).
- **Sandbox profile:** v8jsisb is jitless/lite with Turbofan, Maglev, Sparkplug,
  and WebAssembly off. The x64/ARM64 variants enable the V8 sandbox with a
  pointer-compression shared cage; x86 remains jitless without that 64-bit cage.
  Keep the ordinary v8jsi profile and non-v8jsi upstream defaults unchanged.
- **v8jsi and legacy v8jsi profiles:** configure.py's v8-jsi block enables
  pointer compression with a shared cage and disables the sandbox on x64/ARM64.
- **Build-time snapshot compiler:** mksnapshot still needs the compiler to
  generate embedded builtins when the shipped engine has Turbofan disabled.
  Keep the compiler dependencies and exclusion of both Turbolev frontend
  sources when Maglev is off, retaining `maglev-node-type.cc` for shared
  operation printing. The Maglev entry point in V8's
  `src/compiler/turboshaft/pipelines.h` is guarded by `V8_ENABLE_MAGLEV`,
  replacing the old phase stub with a disabled entry point.
- **Spill-slot verification:** `deps/v8/src/execution/frames.cc` takes only
  the verification-block removal from upstream V8 commit
  `1f85cf066d98318b5825cf7efe57a312cd0e0bc5`
  (`[execution] Remove manual verification in VisitSpillSlot()`).
  Parallel scavenging makes manual verification of forwarded objects unsafe.
  This does not take that commit's rewrite of `VisitSpillSlot` to visit a local
  decompressed slot. Keep the removal of both the verification block and its unused
  cage base; drop this local change once a future sync vendors V8 containing the
  commit.
- **Deterministic narrow profile:** vcbuild's `v8jsi`, `v8jsisb`, and
  `v8jsilegacy` tokens pass `--v8-disable-temporal-support`, which skips the
  upstream Cargo preflight. Configure disables Temporal
  before Rust detection and opts out of Node's LIEF/SEA tooling for these
  profiles. An explicit Temporal opt-in is rejected; upstream Node builds,
  including full/shared LibNode builds, retain their original defaults.
- **`no-node` / `no-cctest` / `no-embedtest` / `no-openssl-cli` / `no-fuzzers` /
  `no-nop` / `no-overlapped-checker`** in vcbuild.bat and the **"Additive
  target-list mode"** block that consumes them (`target_list`,
  `use_target_list`, the strip-leading-`;` line). Our explicit targets include
  `v8jsi_test`, `node_api_tests`, and `mkv8snapshot`.
- **x86 re-enablement** in vcbuild.bat (removal of *"32-bit Windows builds
  are not supported anymore"*, `msvs_host_arch` detection, `msbplatform=Win32`
  default, `--no-cross-compiling` for AMD64→x86), in configure.py
  (`'x86' : 'ia32'` mapping in `host_arch_win`), in node.gyp
  (`target_arch=="ia32"` block with `ImageHasSafeExceptionHandlers=false`),
  and in tools/v8_gypfiles/{toolchain.gypi, v8.gyp}
  (`OS=="win" and v8_target_arch=="ia32"` block, ia32
  `push_registers_asm.cc` source).
- **`where /R ..\..\src /T *.gyp*`** line in vcbuild.bat (reconfigure
  stamp watches v8-jsi-side gyp files).
- **`v8jsi_source_link_json`** in configure.py: an absolute path to the
  generated SourceLink map used by our GYP linker options.
- **Local metadata and licenses:** preserve `.syncignore`, these instructions,
  the SQLite, fast_float, and dragonbox license additions, and the Git-ignore exceptions
  that keep them trackable. Snapshot mode with `keepLocalDeletions` preserves
  pruning, but newly introduced build inputs still need explicit review.
- **Dragonbox licenses:** preserve `deps/v8/third_party/dragonbox/LICENSE-Apache2-LLVM`
  and `LICENSE-Boost`, copied byte-for-byte from jk-jeon/dragonbox revision
  `6c7c925b571d54486b9ffae8d9d18a822801cbda`. The revision follows
  `deps/v8/third_party/dragonbox/README.v8`, rather than the V8 `DEPS` pin.
  Refresh them from the recorded upstream revision when updating Dragonbox.
- **No eMudhra roots:** `src/node_root_certs.h` and `tools/certdata.txt` omit
  "emSign Root CA - G1", which upstream still ships after removing the other
  eMudhra roots. Keep it removed when a sync touches either file.
  `scripts/check-root-certs.ts` fails CI if an eMudhra root returns or Node's
  `kBlockedSPKIs` list loses an entry. Drop this contract once upstream
  removes the root.
- **libnode CET (win-x64):** configure.py's CET shadow-stack condition includes
  shared Windows x64 builds. Keep node.gyp's `V8JSI_CET_STARTUP_CHECK` define
  and the `v8-jsi:` startup check in `src/node.cc`, which applies the process
  default before parsing user-supplied V8 flags.
- **libnode embedding API (version 1):** the local-only files
  `src/node_embedding_api.h`, `src/node_embedding_api.cc`, and
  `src/node_embedding_api_cpp.h`, listed in node.gyp's `node_sources` and
  headers. The header is a published ABI: `api/node_embedding.model.json` and
  `stela.libnode.config.json` (repository root) fail the build on any change.
  The `.cc` uses Node's embedder API and internals (`CommonEnvironmentSetup`,
  `LoadEnvironment`, `node_napi_env__::New`, `napi_env__`'s scope counters, the
  event loop, cppgc setup); adapt it when upstream changes them.
- **libnode embedding tests:** the local-only `test/embedding` files
  (`embedtest_c_api*`, `embedtest_c_cpp_api*`, `embedtest_main.cc`,
  `embedding-api-test-cases.js`, `test-embedding-c-api.js`,
  `test-embedding-c-cpp-api.js`, `preload-with-worker.js`,
  `use-linked-modules.js`); in `embedtest.cc`, `test_main_cpp_api` instead of
  `NODE_MAIN` and the `uv.h` include, because `embedtest_main.cc` owns `main`;
  and in node.gyp, those sources in `embedtest`, which is also built for the
  Windows shared library. vcbuild.bat's target list builds `shared_embedtest`
  with `embedtest`.
- **Linked-binding initializer errors:** in `src/node_binding.cc`,
  `binding::GetLinkedBinding` returns right after the register function when
  it left an exception pending (`HasPendingException()`, marked `v8-jsi:`),
  and `napi_module_register_by_symbol` in `src/node_api.cc` returns before it
  overrides `module.exports` when the init function threw (also marked).
  V8 API calls such as `Object::Get()` and `Object::Set()` clear a pending
  exception (V8 12.1 and later), so without these checks
  `process._linkedBinding()` returns the exports instead of throwing, and so
  does `require()` of a Node-API addon whose init throws and returns new
  exports. The embedding API's `RegisterModule` has the same check. The
  embedding tests' `failing_module`, `failing_napi_module` (registered with
  `napi_module_register`, so it loads through `napi_module_register_by_symbol`),
  and `unsupported_module` cover it. Drop this contract once upstream Node.js
  has an equivalent fix.
- **libnode on Windows:** `class NODE_EXTERN EmbedderSnapshotData` and its
  `struct NODE_EXTERN DeleteSnapshotData` in `src/node.h` (upstream exports
  neither, so `embedtest` can't link against libnode.dll); the static C++
  runtime for shared builds in common.gypi (`MSVC_runtimeType`) and
  configure.py (`force_dynamic_crt`); and node.gyp's include of
  `../../src/libnode.gyp` with the libnode target's `libnode_stela_gen` and
  `libnode_source_link_gen` dependencies (the embedded API manifest and the
  GitHub Source Link map in libnode.pdb).
- **v8jsi source checksums:** common.gypi's top-level Windows condition for
  non-shared builds with `build_v8jsi==1` or `build_v8jsi_legacy==1` adds
  `/ZH:SHA_256` through `target_defaults.msvs_settings.VCCLCompilerTool`.
  Keep this at the graph-wide include so dependencies, host tools, and tests
  inherit SHA-256 source checksums in their PDBs, including the sandbox engine
  and legacy profiles. This condition supplies only the checksum option;
  it does not propagate the engine's CRT, linker, or CET settings.
  Shared builds continue to use the separate libnode settings below.
- **libnode settings:** common.gypi's include of
  `../../src/libnode_settings.gypi` for every shared build. That file sets the
  Windows Hybrid CRT and hardening, links libstdc++, libgcc, and libatomic
  privately into the Linux libnode.so (replacing node.gyp's `-latomic` for
  it), disables default debug information in macOS Release builds, and names
  the Linux and macOS libraries `libnode.so` and `libnode.dylib`. Its
  `target_conditions` match node.gyp's `libnode` target by name and override
  the versioned `product_extension` that node.gyp's conditions set.
- **Windows Temporal:** `deps/crates/crates.gyp` links `synchronization.lib` for
  Rust's `WaitOnAddress` and `WakeByAddress*` imports. Keep this link setting
  for both host tools (including `mksnapshot`) and the target library. Since
  Rust 1.100 the standard library gets these imports from synchronization.lib
  (`rustc --print native-static-libs`) instead of embedding them in the static
  library, as Rust 1.99 did. Drop this contract once upstream links the library.
- **OpenSSL version probe:** configure.py's `get_openssl_macros` adds
  `-DOPENSSL_NO_ASM` when the build uses no-asm OpenSSL (`openssl_no_asm`).
  It also defines it for Windows ARM64 because the asm dispatch headers lack
  that entry and this tree prunes their `linux-elf` fallback configuration.
  Otherwise, the probe fails and ncrypto is built for a pre-3.0 OpenSSL.
- **minimatch security floor:** our `deps/minimatch` 11.0.10 security fix
  release is ahead of upstream v26.x. Keep our copy while upstream is
  below 11.0.10; once upstream is 11.0.10 or later, take its whole directory and
  drop this contract. Accept the removal if a Node.js major removes minimatch.
- **Full-Node inputs for libnode:** ICU (`deps/icu-small`), LIEF, amaro,
  undici, acorn, minimatch, `deps/uv/src/unix`, the Linux and macOS OpenSSL
  configurations, the OpenSSL command-line sources (`deps/openssl/openssl/apps`,
  which `node.gypi` makes every Node.js target depend on), the V8 valgrind
  header, `test/common`, `test/testpy`,
  `test/root.status`, and the four fixtures the embedding tests load are
  synced in full (see `.syncignore`), except the npm lockfiles in undici and
  minimatch and everything in `deps/openssl/openssl/apps` other than its C
  sources and headers (sample keys, certificates, SRP verifiers,
  configuration files, and scripts), which are not build inputs. Never restore
  key or certificate files that the build doesn't use. The inputs were copied
  in once from the upstream commit, because `keepLocalDeletions` keeps a
  pruned path absent even after its ignore rule is removed. Upstream marks a
  few of these files executable, and Windows checkouts drop that bit, so stage
  new copies with `git update-index --chmod=+x` where upstream has it. A few
  upstream files also match Git ignore rules here (undici's `src/build/`,
  mbedtls's `error.c` under LIEF); add those with `git add -f`.
- **Vendored crate lockfiles:** the lockfiles inside the vendored crates
  (`deps/crates/vendor/*/Cargo.lock`) are pruned (see `.syncignore`): they pin
  each crate's own dev/test graph, and Cargo builds `node_crates` from
  `deps/crates/Cargo.lock` only.

## After-sync notice checklist

Paths and commands below are relative to the v8-jsi repository root.

- Review third-party membership and license texts in `scripts/notices/notices.json`.
  Review the JS/Wasm bundles under `deps/nodejs/deps/` that Node embeds as
  `internal/deps/*` modules (such as acorn, undici, minimatch, and amaro);
  PDB source records do not cover these resources.
- When Amaro changes, refresh `scripts/notices/texts/swc-wasm-crates.txt` from
  the SWC source and `Cargo.lock` pinned by that Amaro version. Its header records
  the revisions, lockfile hash, and `cargo tree` command for the Wasm runtime
  closure. Update crate attributions, license texts, and manifest evidence.
- When `deps/nodejs/deps/crates` changes, run
  `cargo tree --locked -e normal,no-proc-macro --target <triple>` from that
  directory for each supported LibNode target. Review the linked Temporal runtime
  closure and refresh the manifest's `rust-*` entries and license references.
- When GCC or Rust changes, review the runtime pieces retained in LibNode,
  including platform-specific Rust dependencies. Update manifest membership and
  evidence and `scripts/notices/texts/gcc-runtime.txt` or `rust-std.txt` as needed.
- Run `node scripts/gen-notice.ts` and commit the manifest, text, and generated
  NOTICE changes; `node scripts/gen-notice.ts --check` must pass.
- Audit locally built Windows PDBs for shipped binaries with
  `node scripts/source-link-check.ts --notices <pdb>...` (see AGENTS.md).

## When to call human

- Upstream removed something we patched against (e.g. the `cctest` keyword
  goes away). Our `no-cctest` / additive-list logic depends on the symbol
  existing. Mark unresolved.
- Upstream re-enables x86 itself (then our re-enablement hunks are
  duplicates — drop ours, keep upstream).
- Upstream changes the `configure_flags` assembly inside the `if defined …`
  chain in a way that breaks ordering relative to our
  `if defined build_v8jsi` line.

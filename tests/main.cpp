// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.
//
// Real-consumer smoke build. Validates the .targets-driven consumer path
// end-to-end: this TU and the consumer-side V8JsiRuntime.cpp / JsiAbiRuntime.cpp
// / jsi.cpp (pulled in by Microsoft.JavaScript.V8.<rid>.targets) all compile
// against the shipped header layout, link against v8jsi2.dll.lib, and run against
// v8jsi2.dll at load time.
//
// The default build also exercises the Hybrid CRT cross-CRT boundary: when built
// /MDd (Debug-CRT) and linked against a Release Hybrid-CRT v8jsi2.dll, every
// allocation/free below stays on the consumer-CRT side. The DLL sees only the C
// ABI vtable; STL types (std::string, fbjsi::JSError, etc.) never cross it.
//
// When built with SMOKE_SANDBOX defined (the consumer .vcxproj sets it when
// UseV8Sandbox=true), the harness additionally validates the sandbox package
// surface: it drives the jitless sandbox engine v8jsi2sb.dll through the same JSI
// C++ API (via a delay-load redirect) and confirms the broker ABI is consumable
// (compiles against v8sbhost_client.h, imports v8sbhost.dll, and runs a session).
//
// Scenario selection (argv):
//   (no args)                  cross-CRT / sandbox-surface smoke (runJsiChecks).
//   --jitless                 lone flag, second runtime, and normal shutdown.
//   --snapshot <blob>          create a runtime FROM a startup-snapshot blob and
//                              assert the baked-in global is restored with NO
//                              script evaluated (the public
//                              V8RuntimeArgs::startupSnapshotBlob surface).
//   --snapshot-reject <blob>   feed an INCOMPATIBLE (cross-engine) blob; assert
//                              the engine rejects it and falls back to a normal
//                              runtime (global absent), never crashing.
//   --cet-compatible          combine with a scenario to opt into CET-compatible
//                              code generation before any engine operation.
// The same exe serves both engines: default links v8jsi2.dll; SMOKE_SANDBOX
// redirects to v8jsi2sb.dll — so each snapshot scenario runs against whichever
// engine this build targets.
//
// Exit code:
//   0 = all checks passed.
//   1 = any failure (runtime construction, evaluation, type or value
//       mismatch, exception not propagated, etc.).

#include <V8JsiRuntime.h>
#include <jsi/jsi.h>
#include <jsi_abi/JsiAbiRuntime.h>
#include <jsi_abi/v8_jsi_abi.h>
#include <v8jsi_names.h>
#include <windows.h>

#include <cstdio>
#include <cstring>
#include <exception>
#include <memory>
#include <string>

#ifdef SMOKE_SANDBOX
#include <v8sbhost_client.h>

#include <delayimp.h>
#include <string.h>  // _stricmp
#endif

namespace fbjsi = facebook::jsi;

#define FAIL(msg)                                       \
  do {                                                  \
    std::fprintf(stderr, "test-harness: %s\n", (msg));  \
    return 1;                                           \
  } while (0)

#ifdef SMOKE_SANDBOX
// Redirect the delay-loaded "v8jsi2.dll" import to the jitless sandbox engine
// v8jsi2sb.dll, so the JSI C++ API (makeV8Runtime) drives the sandbox engine
// in-process. v8jsi2sb.dll exposes the same JSI ABI as v8jsi2.dll, so every
// import resolves from it. delayimp.lib reads __pfnDliNotifyHook2 on the first
// delay-load; it is declared `const` in <delayimp.h>, so we install the hook by
// defining that variable (the linker takes our definition over the library
// default) rather than assigning it at runtime.
static FARPROC WINAPI SmokeDelayHook(unsigned notify, PDelayLoadInfo info) {
  if (notify == dliNotePreLoadLibrary && info->szDll &&
      _stricmp(info->szDll, V8JSI_DLL_NAME) == 0) {
    return reinterpret_cast<FARPROC>(::LoadLibraryW(V8JSI_SB_DLL_NAME_W));
  }
  return nullptr;
}

extern "C" const PfnDliHook __pfnDliNotifyHook2 = SmokeDelayHook;

struct SandboxSmoke {
  bool ready = false;
  bool done = false;
  bool completed = false;
  v8sbhost_status status = v8sbhost_status_ok;
};

static void V8SBHOST_CDECL smokeSessionState(
    void *data, v8sbhost_session, v8sbhost_session_state state, v8sbhost_status status) {
  auto &smoke = *static_cast<SandboxSmoke *>(data);
  smoke.ready = state == v8sbhost_session_state_ready;
  if (status != v8sbhost_status_ok || state == v8sbhost_session_state_closed) {
    smoke.status = status;
    smoke.done = true;
  }
}

static void V8SBHOST_CDECL smokeRunEvent(
    void *data, v8sbhost_run, v8sbhost_run_event event, v8sbhost_status status) {
  if (event == v8sbhost_run_event_started) return;
  auto &smoke = *static_cast<SandboxSmoke *>(data);
  smoke.completed = event == v8sbhost_run_event_completed;
  smoke.status = status;
  smoke.done = true;
}

static bool pumpSandbox(SandboxSmoke &smoke, bool waitForRun) {
  const ULONGLONG deadline = ::GetTickCount64() + 30000;
  while (!smoke.done && (waitForRun || !smoke.ready)) {
    if (::GetTickCount64() >= deadline) return false;
    MSG msg;
    if (::PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE))
      ::DispatchMessageW(&msg);
    else
      ::MsgWaitForMultipleObjectsEx(0, nullptr, 10, QS_ALLINPUT,
                                   MWMO_INPUTAVAILABLE);
  }
  return !smoke.done || (smoke.completed && smoke.status == v8sbhost_status_ok);
}

static v8sbhost_status V8SBHOST_CDECL configureSmokeSession(
    void *, v8sbhost_config config) {
  auto status = v8sbhost_config_set_broker_mode(config, v8sbhost_broker_mode_dedicated);
  if (status != v8sbhost_status_ok) return status;
  return v8sbhost_config_set_prohibit_dynamic_code(config, true);
}

static v8sbhost_status V8SBHOST_CDECL configureSmokeRun(
    void *, v8sbhost_run_config config) {
  static const char script[] =
      "if (1 + 2 !== 3) throw new Error('smoke'); host.complete();";
  return v8sbhost_run_config_set_payload(config, script, sizeof(script) - 1);
}

static int runSandboxClientChecks() {
  MSG msg;
  ::PeekMessageW(&msg, nullptr, 0, 0, PM_NOREMOVE);
  if (v8sbhost_initialize(V8SBHOST_ABI_VERSION) != v8sbhost_status_ok)
    FAIL("v8sbhost_initialize failed");

  SandboxSmoke smoke;
  v8sbhost_session session = nullptr;
  if (v8sbhost_session_open(configureSmokeSession, nullptr, &session) !=
      v8sbhost_status_ok)
    FAIL("v8sbhost_session_open failed");
  v8sbhost_callbacks callbacks = V8SBHOST_CALLBACKS_INIT;
  callbacks.user_data = &smoke;
  callbacks.on_session_state = smokeSessionState;
  callbacks.on_run_event = smokeRunEvent;
  bool ok = v8sbhost_session_set_callbacks(session, &callbacks) == v8sbhost_status_ok &&
      pumpSandbox(smoke, false);
  v8sbhost_run run = nullptr;
  if (ok)
    ok = v8sbhost_session_start_run(session, configureSmokeRun, nullptr, &run) ==
        v8sbhost_status_ok && pumpSandbox(smoke, true);
  v8sbhost_session_close(session);
  if (!ok) {
    std::fprintf(stderr, "test-harness: sandbox client failed/timed out (0x%x)\n",
                 static_cast<unsigned>(smoke.status));
    return 1;
  }
  return 0;
}
#endif

// The shared JSI-ABI exercises. Run identically against v8jsi2.dll (default) and
// v8jsi2sb.dll (SMOKE_SANDBOX) — all are jitless-compatible (no JIT required).
static int runJsiChecks(fbjsi::Runtime &runtime) {
  // 1) Baseline number evaluation.
  {
    auto src = std::make_shared<fbjsi::StringBuffer>("1 + 2");
    auto r = runtime.evaluateJavaScript(src, "smoke-num.js");
    if (!r.isNumber() || r.getNumber() != 3.0) FAIL("1 + 2 != 3");
  }

  // 2) utf8 round-trip. JSI String allocated DLL-side via the C ABI is
  //    surfaced to the consumer through Runtime::utf8 (defined in jsi.cpp,
  //    consumer-compiled). The returned std::string lives entirely in the
  //    consumer's CRT heap; the DLL never sees the std::string object.
  {
    auto src = std::make_shared<fbjsi::StringBuffer>("'hello, ' + 'world'");
    auto r = runtime.evaluateJavaScript(src, "smoke-str.js");
    if (!r.isString()) FAIL("expected string result");
    std::string utf8 = r.asString(runtime).utf8(runtime);
    if (utf8 != "hello, world") FAIL("utf8 round-trip mismatch");
  }

  // 3) Global property set/get. createPropNameIDFromAscii inside jsi.cpp
  //    allocates a PropNameID handle through the C ABI; setProperty /
  //    getProperty round-trip a number value.
  {
    runtime.global().setProperty(runtime, "x", 42);
    auto v = runtime.global().getProperty(runtime, "x");
    if (!v.isNumber() || v.getNumber() != 42.0) FAIL("global.x != 42");
  }

  // 4) HostFunction create + call. The std::function lambda captures
  //    consumer-side state (the call counter); the engine invokes it through
  //    the C ABI host-function callback.
  {
    int calls = 0;
    auto fn = fbjsi::Function::createFromHostFunction(
        runtime,
        fbjsi::PropNameID::forAscii(runtime, "add"),
        2,
        [&calls](fbjsi::Runtime &rt, const fbjsi::Value &, const fbjsi::Value *a,
                 size_t n) -> fbjsi::Value {
          ++calls;
          if (n != 2 || !a[0].isNumber() || !a[1].isNumber())
            throw fbjsi::JSError(rt, "bad args");
          return fbjsi::Value(a[0].getNumber() + a[1].getNumber());
        });
    auto r = fn.call(runtime, fbjsi::Value(7.0), fbjsi::Value(35.0));
    if (!r.isNumber() || r.getNumber() != 42.0) FAIL("host fn result != 42");
    if (calls != 1) FAIL("host fn call counter != 1");
  }

  // 5) JS exception caught consumer-side. JSError is constructed inside
  //    jsi.cpp (consumer-compiled) when the C ABI signals a pending exception
  //    via jsi_status; thrown and caught entirely in the consumer's CRT. The
  //    engine never participates in the exception unwinding.
  {
    auto src = std::make_shared<fbjsi::StringBuffer>("throw new Error('boom')");
    bool caught = false;
    try {
      runtime.evaluateJavaScript(src, "smoke-throw.js");
    } catch (const fbjsi::JSError &) {
      caught = true;
    }
    if (!caught) FAIL("JSError was not propagated to consumer");
  }

  return 0;
}

#ifndef SMOKE_SANDBOX
// Keep the module loaded until every runtime/value created through its API dies.
static int runMacroLoadChecks() {
  struct Module {
    HMODULE handle = ::LoadLibraryW(V8JSI_DLL_NAME_W);
    ~Module() { if (handle) ::FreeLibrary(handle); }
  } module;
  if (!module.handle) FAIL("LoadLibraryW(V8JSI_DLL_NAME_W) failed");
  auto create = reinterpret_cast<v8_jsi_abi_runtime_create_fn>(
      ::GetProcAddress(module.handle, "v8_jsi_abi_runtime_create"));
  if (!create) FAIL("GetProcAddress(v8_jsi_abi_runtime_create) failed");
  auto runtime = jsi::abi::makeJsiAbiRuntime(create);
  if (int rc = runJsiChecks(*runtime)) return rc;
  std::printf("test-harness: macro LoadLibrary/GetProcAddress/evaluate OK\n");
  return 0;
}
#endif

// Read a whole file into a byte string. Returns false on any open/read failure.
static bool readFileBytes(const char *path, std::string &out) {
  FILE *f = nullptr;
  if (::fopen_s(&f, path, "rb") != 0 || !f) return false;
  ::fseek(f, 0, SEEK_END);
  long sz = ::ftell(f);
  ::fseek(f, 0, SEEK_SET);
  if (sz < 0) {
    ::fclose(f);
    return false;
  }
  out.resize(static_cast<size_t>(sz));
  size_t got = sz > 0 ? ::fread(&out[0], 1, static_cast<size_t>(sz), f) : 0;
  ::fclose(f);
  return got == static_cast<size_t>(sz);
}

// Snapshot scenario: build a runtime FROM a startup-snapshot blob via the public
// V8RuntimeArgs::startupSnapshotBlob field — the consumer-facing surface — and
// check the baked-in global. expectMarker=true: a MATCHING blob, so
// globalThis.snapshotMarker must be 42 with NO script evaluated (it can only
// have come from the snapshot). expectMarker=false: an INCOMPATIBLE
// (cross-engine) blob, which the engine must REJECT and fall back to a normal
// runtime (marker absent) — never crash. Either way the runtime must still run
// JS afterwards.
static int runSnapshotScenario(const char *blobPath, bool expectMarker) {
  std::string blob;
  if (!readFileBytes(blobPath, blob)) {
    std::fprintf(stderr, "test-harness: cannot read snapshot blob %s\n",
                 blobPath);
    return 1;
  }
  v8runtime::V8RuntimeArgs args;
  auto snapshot = std::make_shared<fbjsi::StringBuffer>(std::move(blob));
  args.startupSnapshotBlob = snapshot;
  const auto compat = v8_jsi_abi_snapshot_check(snapshot->data(), snapshot->size());
  std::printf("test-harness: snapshot validation: %s\n",
              v8_jsi_abi_snapshot_compat_to_string(compat));
  std::fflush(stdout);
  auto runtime = v8runtime::makeV8Runtime(std::move(args));
  if (!runtime) FAIL("makeV8Runtime(snapshot) returned null");
  if ((compat == v8_jsi_abi_snapshot_compat_ok) != expectMarker)
    FAIL("snapshot validation did not match expected compatibility");

  // Read the baked-in global BEFORE evaluating anything: if present it can only
  // have come from the snapshot, proving no parse/execute happened here.
  auto marker = runtime->global().getProperty(*runtime, "snapshotMarker");
  if (expectMarker) {
    if (!marker.isNumber() || marker.getNumber() != 42.0)
      FAIL("snapshotMarker != 42 — snapshot was not restored");
  } else {
    if (!marker.isUndefined())
      FAIL("snapshotMarker present — an incompatible snapshot was NOT rejected");
  }

  // Liveness: the runtime must still evaluate JS in either case.
  auto r = runtime->evaluateJavaScript(
      std::make_shared<fbjsi::StringBuffer>("1 + 1"), "snapshot-live.js");
  if (!r.isNumber() || r.getNumber() != 2.0)
    FAIL("runtime not live after the snapshot path");

  std::printf("test-harness: snapshot %s OK\n",
              expectMarker ? "consume (marker restored)"
                           : "reject (incompatible blob fell back)");
  return 0;
}

// Run in a fresh process: the first runtime fixes process-global V8 flags.
static int runJitlessScenario() {
  for (int i = 0; i < 2; ++i) {
    v8runtime::V8RuntimeArgs args;
    args.flags.jitless = true;  // The only engine flag on the first runtime.
    // The second runtime requests a changed value, not just the same jitless
    // flag again: an unguarded late write would crash with frozen V8 flags.
    args.flags.optimize_for_size = (i == 1);
    auto runtime = v8runtime::makeV8Runtime(std::move(args));
    if (!runtime) FAIL("makeV8Runtime(jitless) returned null");
    auto result = runtime->evaluateJavaScript(
        std::make_shared<fbjsi::StringBuffer>(
            "typeof WebAssembly === 'undefined' && 1 + 2 === 3"),
        "jitless-smoke.js");
    if (!result.isBool() || !result.getBool())
      FAIL("lone jitless flag was not applied or runtime is not live");
  }
  // Both runtimes are destroyed; return normally to exercise process shutdown.
  std::printf("test-harness: jitless / second runtime smoke OK\n");
  return 0;
}

int main(int argc, char **argv) {
  // Scenario dispatch. Snapshot modes return before the default smoke checks.
  const char *snapshotPath = nullptr;
  bool expectMarker = true;
  bool cetCompatible = false;
  for (int i = 1; i < argc; ++i) {
    if (std::strcmp(argv[i], "--snapshot") == 0 && i + 1 < argc) {
      snapshotPath = argv[++i];
      expectMarker = true;
    } else if (std::strcmp(argv[i], "--snapshot-reject") == 0 && i + 1 < argc) {
      snapshotPath = argv[++i];
      expectMarker = false;
    } else if (std::strcmp(argv[i], "--cet-compatible") == 0) {
      cetCompatible = true;
    }
  }

  try {
    if (cetCompatible) {
      char program[] = "consumer", flag[] = "--cet-compatible";
      char *flags[] = {program, flag};
      size_t count = 2;
      if (v8_jsi_abi_set_v8_flags(&count, flags, false) != jsi_status_ok)
        FAIL("--cet-compatible rejected before initialization");
    }
    if (argc == 2 && std::strcmp(argv[1], "--jitless") == 0)
      return runJitlessScenario();
    if (snapshotPath)
      return runSnapshotScenario(snapshotPath, expectMarker);

    // The delay-load redirect to v8jsi2sb.dll is installed by the file-scope
    // __pfnDliNotifyHook2 definition above (SMOKE_SANDBOX builds only), so it is
    // already in effect before the first v8jsi2.dll delay-import below.
    v8runtime::V8RuntimeArgs args;
    auto runtime = v8runtime::makeV8Runtime(std::move(args));
    if (!runtime) FAIL("makeV8Runtime returned null");

    if (int rc = runJsiChecks(*runtime)) return rc;

#ifndef SMOKE_SANDBOX
    if (int rc = runMacroLoadChecks()) return rc;
#endif

#ifdef SMOKE_SANDBOX
    // Confirm v8jsi2sb.dll actually backed the runtime (the redirect resolved).
    if (!::GetModuleHandleW(L"v8jsi2sb.dll"))
      FAIL("v8jsi2sb.dll was not loaded — delay-load redirect did not take");

    if (int rc = runSandboxClientChecks()) return rc;

    std::printf(
        "test-harness: sandbox smoke OK "
        "(v8jsi2sb.dll via JSI + v8sbhost.dll client/session/run API)\n");
#else
    std::printf("test-harness: cross-CRT smoke OK\n");
#endif
    return 0;
  } catch (const std::exception &ex) {
    std::fprintf(stderr, "test-harness: unexpected exception: %s\n", ex.what());
    return 1;
  } catch (...) {
    std::fprintf(stderr, "test-harness: unknown exception\n");
    return 1;
  }
}

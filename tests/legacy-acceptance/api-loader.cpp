// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

#include <gtest/gtest.h>
#include <string>
#include <unordered_map>
#include "node-api-jsi/ApiLoaders/V8Api.h"

extern "C" {
decltype(jsr_create_prepared_script) default_jsr_create_prepared_script;
decltype(jsr_delete_prepared_script) default_jsr_delete_prepared_script;
decltype(jsr_prepared_script_run) default_jsr_prepared_script_run;
}

namespace Microsoft::NodeApiJsi {
namespace {

template <typename T>
struct FakeFunction;

template <typename... TArgs>
struct FakeFunction<napi_status(NAPI_CDECL *)(TArgs...)> {
  static napi_status NAPI_CDECL call(TArgs...) {
    return napi_cancelled;
  }
};

struct FakeResolver : IFuncResolver {
  template <typename T>
  void add(const char *name, T func) {
    functions[name] = reinterpret_cast<FuncPtr>(func);
  }

  FuncPtr getFuncPtr(const char *name) override {
    ++calls[name];
    return functions[name];
  }

  std::unordered_map<std::string, FuncPtr> functions;
  std::unordered_map<std::string, int> calls;
};

TEST(LegacyApiLoader, RequiredFunctionsResolveOncePerInstance) {
  FakeResolver resolver;
  resolver.add("napi_get_version", &FakeFunction<decltype(&::napi_get_version)>::call);
  resolver.add("jsr_delete_runtime", &FakeFunction<decltype(&::jsr_delete_runtime)>::call);
  resolver.add("v8_platform_dispose", &FakeFunction<decltype(&::v8_platform_dispose)>::call);
  V8Api first(&resolver), second(&resolver);
  EXPECT_TRUE(resolver.calls.empty());
  for (auto *api : {&first, &second}) {
    V8Api::Scope scope(api);
    for (int i = 0; i < 2; ++i) {
      EXPECT_EQ(api->napi_get_version(nullptr, nullptr), napi_cancelled);
      EXPECT_EQ(api->jsr_delete_runtime(nullptr), napi_cancelled);
      EXPECT_EQ(api->v8_platform_dispose(), napi_cancelled);
    }
  }
  EXPECT_EQ(resolver.calls["napi_get_version"], 2);
  EXPECT_EQ(resolver.calls["jsr_delete_runtime"], 2);
  EXPECT_EQ(resolver.calls["v8_platform_dispose"], 2);
}

TEST(LegacyApiLoader, OptionalFunctionsCacheResolvedAndDefaultImplementations) {
  FakeResolver resolver;
  resolver.add("jsr_is_inspectable", &FakeFunction<decltype(&::jsr_is_inspectable)>::call);
  JSRuntimeApi found(&resolver), missing(&resolver);
  {
    JSRuntimeApi::Scope scope(&found);
    EXPECT_EQ(found.jsr_is_inspectable(nullptr, nullptr), napi_cancelled);
    resolver.functions.clear();
    EXPECT_EQ(found.jsr_is_inspectable(nullptr, nullptr), napi_cancelled);
  }
  {
    JSRuntimeApi::Scope scope(&missing);
    bool inspectable = true;
    EXPECT_EQ(missing.jsr_is_inspectable(nullptr, &inspectable), napi_ok);
    EXPECT_FALSE(inspectable);
    resolver.add("jsr_is_inspectable", &FakeFunction<decltype(&::jsr_is_inspectable)>::call);
    inspectable = true;
    EXPECT_EQ(missing.jsr_is_inspectable(nullptr, &inspectable), napi_ok);
    EXPECT_FALSE(inspectable);
  }
  EXPECT_EQ(resolver.calls["jsr_is_inspectable"], 2);
}

TEST(LegacyApiLoader, PreparedScriptFunctionsPreloadOnceAndChooseTheWholeSet) {
  // Each missing member must select the entire fallback set, regardless of the first call.
  for (const char *missing :
       {"", "jsr_create_prepared_script", "jsr_delete_prepared_script", "jsr_prepared_script_run"}) {
    for (int first = 0; first < 3; ++first) {
      SCOPED_TRACE(std::string(missing) + ":" + std::to_string(first));
      FakeResolver resolver;
#define JSR_PREPARED_SCRIPT(func) resolver.add(#func, &FakeFunction<decltype(&::func)>::call);
#include "node-api-jsi/ApiLoaders/JSRuntimeApi.inc"
      const bool fallback = *missing != '\0';
      if (fallback) {
        resolver.functions.erase(missing);
      }
      resolver.add("napi_create_string_utf8", &FakeFunction<decltype(&::napi_create_string_utf8)>::call);
      resolver.add("napi_delete_reference", &FakeFunction<decltype(&::napi_delete_reference)>::call);
      resolver.add("napi_get_reference_value", &FakeFunction<decltype(&::napi_get_reference_value)>::call);
      JSRuntimeApi api(&resolver);
      JSRuntimeApi::Scope scope(&api);
      EXPECT_TRUE(resolver.calls.empty());
      if (first == 0) {
        EXPECT_EQ(api.jsr_create_prepared_script(nullptr, nullptr, 0, nullptr, nullptr, "", nullptr), napi_cancelled);
      } else if (first == 1) {
        EXPECT_EQ(api.jsr_delete_prepared_script(nullptr, nullptr), napi_cancelled);
      } else {
        EXPECT_EQ(api.jsr_prepared_script_run(nullptr, nullptr, nullptr), napi_cancelled);
      }
#define JSR_PREPARED_SCRIPT(func) \
  EXPECT_EQ(api.func, fallback ? &default_##func : &FakeFunction<decltype(&::func)>::call);
#include "node-api-jsi/ApiLoaders/JSRuntimeApi.inc"
      EXPECT_EQ(api.jsr_delete_prepared_script(nullptr, nullptr), napi_cancelled);
#define JSR_PREPARED_SCRIPT(func) EXPECT_EQ(resolver.calls[#func], 1);
#include "node-api-jsi/ApiLoaders/JSRuntimeApi.inc"
    }
  }
}

} // namespace
} // namespace Microsoft::NodeApiJsi

// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.
#include <gtest/gtest.h>
#include <jsi/jsi.h>
#include <algorithm>
#include <thread>
#include "jsi/test/testlib.h"
#include "node-api-jsi/ApiLoaders/V8Api.h"
#include "node-api-jsi/NodeApiJsiRuntime.h"
#include "public/ScriptStore.h"
#include "public/V8JsiRuntime.h"
#include "public/v8_api.h"
#include <jsi/instrumentation.h>

using namespace Microsoft::NodeApiJsi;

namespace facebook::jsi {

bool isAbiRuntime() { return false; }

std::vector<facebook::jsi::RuntimeFactory> runtimeGenerators() {
  return std::vector<facebook::jsi::RuntimeFactory>{
#if defined(JSI_V8_IMPL)
      []() -> std::unique_ptr<facebook::jsi::Runtime> {
        v8runtime::V8RuntimeArgs args;
        args.flags.explicitMicrotaskPolicy = true;
        args.flags.enableGCApi = true;
        return v8runtime::makeV8Runtime(std::move(args));
      },
#endif
#if defined(_WIN32) // Node-API not supported on POSIX (LibLoader not implemented)
      []() -> std::unique_ptr<facebook::jsi::Runtime> {
        V8Api *v8Api = V8Api::fromLib();
        V8Api::setCurrent(v8Api);

        jsr_config config{};
        jsr_runtime runtime{};
        napi_env env{};
        v8Api->jsr_create_config(&config);
        v8Api->jsr_config_enable_gc_api(config, true);
        v8Api->jsr_create_runtime(config, &runtime);
        v8Api->jsr_delete_config(config);
        v8Api->jsr_runtime_get_node_api_env(runtime, &env);

        NodeApiEnvScope envScope{env};

        return makeNodeApiJsiRuntime(env, v8Api, [runtime]() { V8Api::current()->jsr_delete_runtime(runtime); });
      }
#endif
  };
};

} // namespace facebook::jsi

using namespace facebook::jsi;

namespace {

struct LifetimeStats {
  int64_t proxiesAllocated;
  int64_t proxiesFreed;
  int64_t trackersAllocated;
  int64_t trackersFreed;
};

// enableGCApi also enables the process-wide host proxy lifetime counters.
std::unique_ptr<Runtime> MakeLifetimeRuntime() {
  v8runtime::V8RuntimeArgs args;
  args.flags.enableGCApi = true;
  return v8runtime::makeV8Runtime(std::move(args));
}

// Reads the counters through a runtime that outlives the one under test.
LifetimeStats LifetimeSnapshot(Runtime &observer) {
  auto info = observer.instrumentation().getHeapInfo(false);
  return {
      info.at("v8jsi.hostProxiesAllocated"),
      info.at("v8jsi.hostProxiesFreed"),
      info.at("v8jsi.hostTrackersAllocated"),
      info.at("v8jsi.hostTrackersFreed")};
}

void ExpectAllReclaimed(Runtime &observer, LifetimeStats before) {
  auto after = LifetimeSnapshot(observer);
  EXPECT_EQ(after.proxiesAllocated - before.proxiesAllocated, after.proxiesFreed - before.proxiesFreed);
  EXPECT_EQ(after.trackersAllocated - before.trackersAllocated, after.trackersFreed - before.trackersFreed);
}

struct ReentrantCapture {
  ReentrantCapture(Runtime &runtime, bool &destroyed) : runtime(runtime), destroyed(destroyed) {}
  ~ReentrantCapture() {
    runtime.global().setProperty(runtime, "captureReleased", true);
    runtime.instrumentation().collectGarbage("reentrant capture release");
    destroyed = true;
  }
  Runtime &runtime;
  bool &destroyed;
};

void InstallReentrantFunction(Runtime &runtime, bool &destroyed) {
  auto capture = std::make_shared<ReentrantCapture>(runtime, destroyed);
  auto function = Function::createFromHostFunction(
      runtime,
      PropNameID::forAscii(runtime, "retained"),
      0,
      [capture](Runtime &, const Value &, const Value *, size_t) { return Value::undefined(); });
  runtime.global().setProperty(runtime, "retained", function);
}

// Like a TurboModule, returns a new host function for every property read.
struct FunctionFactory : HostObject {
  Value get(Runtime &runtime, const PropNameID &) override {
    return Function::createFromHostFunction(
        runtime,
        PropNameID::forAscii(runtime, "value"),
        0,
        [](Runtime &, const Value &, const Value *, size_t) { return Value(42); });
  }
};

struct QueuedTaskRunner : v8runtime::JSITaskRunner {
  void postTask(std::unique_ptr<v8runtime::JSITask> task) override {
    tasks.push_back(std::move(task));
  }
  size_t runAll() {
    size_t count = 0;
    while (!tasks.empty()) {
      auto task = std::move(tasks.front());
      tasks.erase(tasks.begin());
      task->run();
      ++count;
    }
    return count;
  }
  std::vector<std::unique_ptr<v8runtime::JSITask>> tasks;
};

// Creates a host function while being released, which reenters the release queue.
struct NestingCapture {
  NestingCapture(Runtime &runtime, int &active, int &maxActive, int &destroyed)
      : runtime(runtime), active(active), maxActive(maxActive), destroyed(destroyed) {}
  ~NestingCapture() {
    maxActive = std::max(maxActive, ++active);
    Function::createFromHostFunction(
        runtime,
        PropNameID::forAscii(runtime, "nested"),
        0,
        [](Runtime &, const Value &, const Value *, size_t) { return Value::undefined(); });
    --active;
    ++destroyed;
  }
  Runtime &runtime;
  int &active;
  int &maxActive;
  int &destroyed;
};

int64_t HeapLimitForSizes(size_t initial, size_t maximum) {
  v8runtime::V8RuntimeArgs args;
  // V8 flags apply only when the first runtime initializes V8.
  args.flags.enableGCApi = true;
  args.initial_heap_size_in_bytes = initial;
  args.maximum_heap_size_in_bytes = maximum;
  auto runtime = v8runtime::makeV8Runtime(std::move(args));
  EXPECT_EQ(runtime->evaluateJavaScript(std::make_shared<StringBuffer>("6 * 7"), "").getNumber(), 42);
  return runtime->instrumentation().getHeapInfo(false).at("heapSizeLimit");
}

} // namespace

TEST(LegacyHeapSizing, InitialSizePreservesDefaultMaximum) {
  const auto defaultLimit = HeapLimitForSizes(0, 0);
  EXPECT_EQ(HeapLimitForSizes(16 * 1024 * 1024, 0), defaultLimit);
}

TEST(LegacyHeapSizing, InitialSizeAboveDefaultMaximumIsClamped) {
  const auto defaultLimit = HeapLimitForSizes(0, 0);
  EXPECT_EQ(HeapLimitForSizes(static_cast<size_t>(defaultLimit) + 16 * 1024 * 1024, 0), defaultLimit);
}

TEST(LegacyHeapSizing, InitialSizeAboveExplicitMaximumIsCapped) {
  constexpr size_t maximum = 64 * 1024 * 1024;
  const auto limit = HeapLimitForSizes(maximum, maximum);
  EXPECT_LT(limit, HeapLimitForSizes(0, 0));
  EXPECT_EQ(HeapLimitForSizes(2 * maximum, maximum), limit);
}

TEST(LegacyHeapSizing, ExplicitMaximumIsIndependentOfInitialSize) {
  constexpr size_t maximum = 64 * 1024 * 1024;
  const auto limit = HeapLimitForSizes(maximum, maximum);
  EXPECT_LT(limit, HeapLimitForSizes(0, 0));
  EXPECT_EQ(HeapLimitForSizes(0, maximum), limit);
  EXPECT_EQ(HeapLimitForSizes(maximum / 4, maximum), limit);
}

TEST(HostProxyLifetime, CollectedCaptureMayReenterRuntime) {
  auto observer = MakeLifetimeRuntime();
  auto before = LifetimeSnapshot(*observer);
  bool destroyed = false;
  auto runtime = MakeLifetimeRuntime();
  InstallReentrantFunction(*runtime, destroyed);
  runtime->instrumentation().collectGarbage("retained capture");
  EXPECT_FALSE(destroyed);
  runtime->global().setProperty(*runtime, "retained", Value::undefined());
  runtime->instrumentation().collectGarbage("unreachable capture");
  EXPECT_TRUE(destroyed);
  EXPECT_TRUE(runtime->global().getProperty(*runtime, "captureReleased").getBool());
  ExpectAllReclaimed(*observer, before);
}

TEST(HostProxyLifetime, TeardownCaptureMayReenterRuntime) {
  auto observer = MakeLifetimeRuntime();
  auto before = LifetimeSnapshot(*observer);
  bool destroyed = false;
  auto runtime = MakeLifetimeRuntime();
  InstallReentrantFunction(*runtime, destroyed);
  runtime.reset();
  EXPECT_TRUE(destroyed);
  ExpectAllReclaimed(*observer, before);
}

TEST(HostProxyLifetime, TeardownKeepsReleasedFunctionShellsAlive) {
  auto observer = MakeLifetimeRuntime();
  auto before = LifetimeSnapshot(*observer);
  bool calledReleasedFunction = false;
  auto runtime = MakeLifetimeRuntime();
  {
    auto peer = Function::createFromHostFunction(
        *runtime,
        PropNameID::forAscii(*runtime, "peer"),
        0,
        [](Runtime &, const Value &, const Value *, size_t) { return Value(42); });
    runtime->global().setProperty(*runtime, "peer", peer);
    auto capture = std::shared_ptr<int>(new int(0), [rt = runtime.get(), &calledReleasedFunction](int *value) {
      delete value;
      calledReleasedFunction = rt->global().getPropertyAsFunction(*rt, "peer").call(*rt).isUndefined();
    });
    auto function = Function::createFromHostFunction(
        *runtime,
        PropNameID::forAscii(*runtime, "retained"),
        0,
        [capture](Runtime &, const Value &, const Value *, size_t) { return Value::undefined(); });
    runtime->global().setProperty(*runtime, "retained", function);
  }
  runtime.reset();
  EXPECT_TRUE(calledReleasedFunction);
  ExpectAllReclaimed(*observer, before);
}

TEST(HostProxyLifetime, TeardownKeepsReleasedHostObjectShellsAlive) {
  struct Peer : HostObject {
    Value get(Runtime &, const PropNameID &) override {
      return Value(42);
    }
    void set(Runtime &, const PropNameID &, const Value &) override {}
    std::vector<PropNameID> getPropertyNames(Runtime &runtime) override {
      return PropNameID::names(runtime, "value");
    }
  };
  auto observer = MakeLifetimeRuntime();
  auto before = LifetimeSnapshot(*observer);
  bool accessedReleasedHostObject = false;
  auto runtime = MakeLifetimeRuntime();
  {
    runtime->global().setProperty(*runtime, "peer", Object::createFromHostObject(*runtime, std::make_shared<Peer>()));
    auto capture = std::shared_ptr<int>(new int(0), [rt = runtime.get(), &accessedReleasedHostObject](int *value) {
      delete value;
      auto peer = rt->global().getPropertyAsObject(*rt, "peer");
      bool readUndefined = peer.getProperty(*rt, "value").isUndefined();
      bool enumeratedNothing = peer.getPropertyNames(*rt).size(*rt) == 0;
      peer.setProperty(*rt, "value", 1);
      accessedReleasedHostObject = readUndefined && enumeratedNothing;
    });
    auto function = Function::createFromHostFunction(
        *runtime,
        PropNameID::forAscii(*runtime, "retained"),
        0,
        [capture](Runtime &, const Value &, const Value *, size_t) { return Value::undefined(); });
    runtime->global().setProperty(*runtime, "retained", function);
  }
  runtime.reset();
  EXPECT_TRUE(accessedReleasedHostObject);
  ExpectAllReclaimed(*observer, before);
}

TEST(HostProxyLifetime, HostObjectsAreReclaimed) {
  auto observer = MakeLifetimeRuntime();
  auto before = LifetimeSnapshot(*observer);
  auto runtime = MakeLifetimeRuntime();
  auto host = std::make_shared<HostObject>();
  std::weak_ptr<HostObject> weakHost = host;
  {
    auto object = Object::createFromHostObject(*runtime, host);
    host.reset();
    runtime->instrumentation().collectGarbage("retained host object");
    EXPECT_FALSE(weakHost.expired());
    EXPECT_TRUE(object.isHostObject(*runtime));
  }
  runtime->instrumentation().collectGarbage("unreachable host object");
  EXPECT_TRUE(weakHost.expired());
  ExpectAllReclaimed(*observer, before);
}

TEST(HostProxyLifetime, PropertyReadsReclaimProxiesAndTrackers) {
  auto observer = MakeLifetimeRuntime();
  auto baseline = LifetimeSnapshot(*observer);
  auto runtime = MakeLifetimeRuntime();
  {
    auto module = Object::createFromHostObject(*runtime, std::make_shared<FunctionFactory>());
    auto retained = module.getPropertyAsFunction(*runtime, "value");
    runtime->instrumentation().collectGarbage("lifetime test warmup");

    constexpr int64_t batchSize = 10000;
    for (size_t batch = 0; batch != 10; ++batch) {
      auto before = LifetimeSnapshot(*observer);
      for (int64_t i = 0; i != batchSize; ++i) {
        EXPECT_TRUE(module.getProperty(*runtime, "value").isObject());
      }
      runtime->instrumentation().collectGarbage("property read batch");
      auto after = LifetimeSnapshot(*observer);
      EXPECT_EQ(batchSize, after.proxiesAllocated - before.proxiesAllocated);
      EXPECT_EQ(batchSize, after.trackersAllocated - before.trackersAllocated);
      ExpectAllReclaimed(*observer, before);
      EXPECT_EQ(42, retained.call(*runtime).getNumber());
    }
  }
  runtime->instrumentation().collectGarbage("release retained module and function");
  ExpectAllReclaimed(*observer, baseline);
  runtime.reset();
  ExpectAllReclaimed(*observer, baseline);
}

TEST(HostProxyLifetime, UnforcedCollectionsReclaimProxies) {
  auto observer = MakeLifetimeRuntime();
  auto baseline = LifetimeSnapshot(*observer);
  auto taskRunner = std::make_shared<QueuedTaskRunner>();
  v8runtime::V8RuntimeArgs args;
  args.flags.enableGCApi = true;
  args.foreground_task_runner = taskRunner;
  auto runtime = v8runtime::makeV8Runtime(std::move(args));
  size_t tasksRun = 0;
  bool reclaimed = false;
  {
    auto module = Object::createFromHostObject(*runtime, std::make_shared<FunctionFactory>());
    // Read until V8 collects on its own; heap sizing decides when that happens.
    for (size_t i = 0; !reclaimed && i != 5000000; ++i) {
      EXPECT_TRUE(module.getProperty(*runtime, "value").isObject());
      if (i % 1000 == 999) {
        tasksRun += taskRunner->runAll();
        reclaimed = LifetimeSnapshot(*observer).proxiesFreed != baseline.proxiesFreed;
      }
    }
  }
  EXPECT_TRUE(reclaimed);
  EXPECT_LT(0u, tasksRun);
  runtime.reset();
  ExpectAllReclaimed(*observer, baseline);
}

TEST(HostProxyLifetime, PostedTaskReleasesCollectedWrappers) {
  auto observer = MakeLifetimeRuntime();
  auto baseline = LifetimeSnapshot(*observer);
  auto taskRunner = std::make_shared<QueuedTaskRunner>();
  v8runtime::V8RuntimeArgs args;
  args.flags.enableGCApi = true;
  args.foreground_task_runner = taskRunner;
  auto runtime = v8runtime::makeV8Runtime(std::move(args));
  {
    runtime->evaluateJavaScript(
        std::make_shared<StringBuffer>(
            "function churn() { for (let i = 0; i < 100; ++i) { globalThis.last = new Array(100000); } }"),
        "churn.js");
    auto churn = runtime->global().getPropertyAsFunction(*runtime, "churn");
    {
      auto module = Object::createFromHostObject(*runtime, std::make_shared<FunctionFactory>());
      for (size_t i = 0; i != 1000; ++i) {
        EXPECT_TRUE(module.getProperty(*runtime, "value").isObject());
      }
    }
    taskRunner->runAll();
    auto before = LifetimeSnapshot(*observer);
    size_t tasksRun = 0;
    bool reclaimed = false;
    // Only JS allocations from here on: no host wrapper creation or explicit collection.
    for (size_t i = 0; !reclaimed && i != 1000; ++i) {
      churn.call(*runtime);
      if (!taskRunner->tasks.empty()) {
        EXPECT_EQ(before.trackersFreed, LifetimeSnapshot(*observer).trackersFreed);
        tasksRun += taskRunner->runAll();
        before = LifetimeSnapshot(*observer);
        reclaimed = before.trackersFreed - baseline.trackersFreed == before.trackersAllocated - baseline.trackersAllocated;
      }
    }
    EXPECT_LT(0u, tasksRun);
    EXPECT_TRUE(reclaimed);
    ExpectAllReclaimed(*observer, baseline);
  }
  runtime.reset();
  ExpectAllReclaimed(*observer, baseline);
}

TEST(HostProxyLifetime, ReentrantCaptureBatchReleasesIteratively) {
  auto observer = MakeLifetimeRuntime();
  auto before = LifetimeSnapshot(*observer);
  auto runtime = MakeLifetimeRuntime();
  int active = 0;
  int maxActive = 0;
  int destroyed = 0;
  constexpr int batchSize = 100;
  for (int i = 0; i != batchSize; ++i) {
    auto capture = std::make_shared<NestingCapture>(*runtime, active, maxActive, destroyed);
    Function::createFromHostFunction(
        *runtime,
        PropNameID::forAscii(*runtime, "reentrant"),
        0,
        [capture](Runtime &, const Value &, const Value *, size_t) { return Value::undefined(); });
  }
  runtime->instrumentation().collectGarbage("reentrant capture batch");
  EXPECT_EQ(batchSize, destroyed);
  EXPECT_EQ(1, maxActive);
  runtime.reset();
  ExpectAllReclaimed(*observer, before);
}

TEST(HostProxyLifetime, CaptureMayDestroyAnotherRuntime) {
  auto observer = MakeLifetimeRuntime();
  auto before = LifetimeSnapshot(*observer);
  auto a = MakeLifetimeRuntime();
  std::shared_ptr<Runtime> b = MakeLifetimeRuntime();
  std::weak_ptr<Runtime> weakB = b;
  {
    auto module = Object::createFromHostObject(*b, std::make_shared<FunctionFactory>());
    for (size_t i = 0; i != 100; ++i) {
      EXPECT_TRUE(module.getProperty(*b, "value").isObject());
    }
  }
  {
    auto ownsB = Function::createFromHostFunction(
        *a,
        PropNameID::forAscii(*a, "ownsB"),
        0,
        [b](Runtime &, const Value &, const Value *, size_t) { return Value::undefined(); });
  }
  b.reset();
  EXPECT_FALSE(weakB.expired());
  // Collects B's wrappers and A's function together; releasing A's capture destroys B.
  a->instrumentation().collectGarbage("capture owns another runtime");
  EXPECT_TRUE(weakB.expired());
  a.reset();
  ExpectAllReclaimed(*observer, before);
}

TEST(HostProxyLifetime, RuntimeTeardownReclaimsReachableWrappers) {
  auto observer = MakeLifetimeRuntime();
  for (size_t iteration = 0; iteration != 5; ++iteration) {
    auto baseline = LifetimeSnapshot(*observer);
    auto runtime = MakeLifetimeRuntime();
    {
      auto module = Object::createFromHostObject(*runtime, std::make_shared<FunctionFactory>());
      runtime->global().setProperty(*runtime, "retainedModule", module);
      runtime->global().setProperty(*runtime, "retainedMethod", module.getProperty(*runtime, "value"));
    }
    EXPECT_EQ(2, LifetimeSnapshot(*observer).proxiesAllocated - baseline.proxiesAllocated);
    runtime.reset();
    ExpectAllReclaimed(*observer, baseline);
  }
}

TEST(Basic, CreateOneRuntimes) {
  v8runtime::V8RuntimeArgs args;
  args.flags.enableInspector = true;
  args.flags.enableGCApi = true; // It can be enabled only once per process and we need it later for Node-API tests.
  auto runtime = v8runtime::makeV8Runtime(std::move(args));

  runtime->evaluateJavaScript(std::make_unique<facebook::jsi::StringBuffer>("x = 1"), "");
  EXPECT_EQ(runtime->global().getProperty(*runtime, "x").getNumber(), 1);
}

TEST(Basic, CreateManyRuntimes) {
  for (size_t i = 0; i < 100; i++) {
    v8runtime::V8RuntimeArgs args;
    args.flags.enableInspector = true;
    auto runtime = v8runtime::makeV8Runtime(std::move(args));

    runtime->evaluateJavaScript(std::make_unique<facebook::jsi::StringBuffer>("x = 1"), "");
    EXPECT_EQ(runtime->global().getProperty(*runtime, "x").getNumber(), 1);
  }
}

TEST(Basic, MultiThreadIsolate) {
  v8runtime::V8RuntimeArgs args;
  args.flags.enableMultiThread = true;
  auto runtime = v8runtime::makeV8Runtime(std::move(args));

  runtime->evaluateJavaScript(
      std::make_unique<facebook::jsi::StringBuffer>("x = {1:2, '3':4, 5:'six', 'seven':['eight', 'nine']}"), "");

  Runtime &rt = *runtime;

  Object x = rt.global().getPropertyAsObject(rt, "x");
  EXPECT_EQ(x.getProperty(rt, "1").getNumber(), 2);

  std::vector<std::thread> vec_thr;
  for (size_t i = 0; i < 10; ++i) {
    vec_thr.push_back(std::thread([&]() {
      EXPECT_EQ(x.getProperty(rt, PropNameID::forAscii(rt, "1")).getNumber(), 2);
      std::this_thread::sleep_for(std::chrono::milliseconds(50));
      EXPECT_EQ(x.getProperty(rt, "3").getNumber(), 4);
    }));
  }

  for (size_t i = 0; i < vec_thr.size(); ++i) {
    vec_thr.at(i).join();
  }
}

TEST(Basic, DestroyOnWorkerPreservesSiblingAndCreatingThreadReuse) {
  v8runtime::V8RuntimeArgs args;
  args.flags.enableMultiThread = true;
  auto first = v8runtime::makeV8Runtime(std::move(args));
  auto sibling = v8runtime::makeV8Runtime({});
  std::thread worker([runtime = std::move(first)]() mutable {
    EXPECT_EQ(runtime->evaluateJavaScript(std::make_shared<StringBuffer>("42"), "").getNumber(), 42);
    runtime.reset();
  });
  worker.join();
  EXPECT_EQ(sibling->evaluateJavaScript(std::make_shared<StringBuffer>("17"), "").getNumber(), 17);
  auto reused = v8runtime::makeV8Runtime({});
  sibling.reset();
  EXPECT_EQ(reused->evaluateJavaScript(std::make_shared<StringBuffer>("23"), "").getNumber(), 23);
}

TEST(Basic, DestroyLastRuntimeOnWorkerAllowsFreshRuntimeOnCreatingThread) {
  v8runtime::V8RuntimeArgs args;
  args.flags.enableMultiThread = true;
  auto runtime = v8runtime::makeV8Runtime(std::move(args));
  std::thread worker([runtime = std::move(runtime)]() mutable {
    EXPECT_EQ(runtime->evaluateJavaScript(std::make_shared<StringBuffer>("42"), "").getNumber(), 42);
    runtime.reset();
  });
  worker.join();
  auto fresh = v8runtime::makeV8Runtime({});
  EXPECT_EQ(fresh->evaluateJavaScript(std::make_shared<StringBuffer>("17"), "").getNumber(), 17);
}

#ifdef _WIN32 // Node-API not supported on POSIX (LibLoader not implemented)
TEST(Basic, CollectGarbageOutsideNodeApiScope) {
  auto api = V8Api::fromLib();
  V8Api::setCurrent(api);
  jsr_config config{};
  jsr_runtime runtime{};
  napi_env env{};
  ASSERT_EQ(api->jsr_create_config(&config), napi_ok);
  ASSERT_EQ(api->jsr_config_enable_gc_api(config, true), napi_ok);
  ASSERT_EQ(api->v8_config_enable_multithreading(config, true), napi_ok);
  ASSERT_EQ(api->jsr_create_runtime(config, &runtime), napi_ok);
  ASSERT_EQ(api->jsr_delete_config(config), napi_ok);
  ASSERT_EQ(api->jsr_runtime_get_node_api_env(runtime, &env), napi_ok);
  EXPECT_EQ(api->jsr_collect_garbage(env), napi_ok);
  EXPECT_EQ(api->jsr_delete_runtime(runtime), napi_ok);
}

TEST(Basic, MultiThreadIsolateNodeApi) {
  V8Api *v8Api = V8Api::fromLib();
  V8Api::setCurrent(v8Api);

  jsr_config config{};
  jsr_runtime runtime{};
  napi_env env{};
  v8Api->jsr_create_config(&config);
  v8Api->jsr_config_enable_gc_api(config, true);
  v8Api->v8_config_enable_multithreading(config, true);
  v8Api->jsr_create_runtime(config, &runtime);
  v8Api->jsr_delete_config(config);
  v8Api->jsr_runtime_get_node_api_env(runtime, &env);

  std::unique_ptr<facebook::jsi::Runtime> jsiRuntime;
  {
    NodeApiEnvScope envScope{env};
    jsiRuntime = makeNodeApiJsiRuntime(env, v8Api, [runtime]() { V8Api::current()->jsr_delete_runtime(runtime); });
  }

  jsiRuntime->evaluateJavaScript(
      std::make_unique<facebook::jsi::StringBuffer>("x = {1:2, '3':4, 5:'six', 'seven':['eight', 'nine']}"), "");

  Runtime &rt = *jsiRuntime;

  Object x = rt.global().getPropertyAsObject(rt, "x");
  EXPECT_EQ(x.getProperty(rt, "1").getNumber(), 2);

  std::vector<std::thread> vec_thr;
  for (size_t i = 0; i < 10; ++i) {
    vec_thr.push_back(std::thread([&]() {
      V8Api::setCurrent(v8Api);
      EXPECT_EQ(x.getProperty(rt, PropNameID::forAscii(rt, "1")).getNumber(), 2);
      std::this_thread::sleep_for(std::chrono::milliseconds(50));
      EXPECT_EQ(x.getProperty(rt, "3").getNumber(), 4);
    }));
  }

  for (size_t i = 0; i < vec_thr.size(); ++i) {
    vec_thr.at(i).join();
  }
}
#endif

namespace {
class CacheBuffer final : public Buffer {
 public:
  explicit CacheBuffer(std::vector<uint8_t> bytes) : bytes_(std::move(bytes)) {}
  const uint8_t *data() const override { return bytes_.data(); }
  size_t size() const override { return bytes_.size(); }
 private:
  std::vector<uint8_t> bytes_;
};
class CacheStore final : public PreparedScriptStore {
 public:
  std::vector<uint8_t> bytes;
  int loads{0}, stores{0};
  std::shared_ptr<const Buffer> tryGetPreparedScript(
      const ScriptSignature &, const JSRuntimeSignature &, const char *) noexcept override {
    ++loads;
    return bytes.empty() ? nullptr : std::make_shared<CacheBuffer>(bytes);
  }
  void persistPreparedScript(std::shared_ptr<const Buffer> buffer,
      const ScriptSignature &, const JSRuntimeSignature &, const char *) noexcept override {
    ++stores;
    bytes.assign(buffer->data(), buffer->data() + buffer->size());
  }
};
}
TEST(LegacyCodeCache, MismatchedVersionAndFlagsRecompileFromSource) {
  // SerializedCodeData stores version and flag hashes at byte offsets 4 and 12.
  for (size_t offset : {4u, 12u}) {
    SCOPED_TRACE(offset);
    auto store = std::make_shared<CacheStore>();
    auto evaluate = [&](const char *source) {
      v8runtime::V8RuntimeArgs args;
      args.flags.enableGCApi = true;
      args.preparedScriptStore = store;
      auto runtime = v8runtime::makeV8Runtime(std::move(args));
      return runtime->evaluateJavaScript(std::make_shared<StringBuffer>(source), "cache.js").getNumber();
    };
    EXPECT_EQ(evaluate("17"), 17);
    ASSERT_EQ(store->stores, 1);
    ASSERT_GT(store->bytes.size(), 16u);
    // V8's source hash records length, not contents. A same-length source
    // makes cache acceptance observable independently of the rejection path.
    EXPECT_EQ(evaluate("42"), 17);
    store->bytes[offset] ^= 0xff;
    EXPECT_EQ(evaluate("42"), 42);
    EXPECT_EQ(store->loads, 3);
  }
}

TEST(LegacyInstrumentation, EtwEnabledRuntimePreservesMicrotasksAndExceptions) {
  v8runtime::V8RuntimeArgs args;
  args.flags.enableSystemInstrumentation = true;
  args.flags.enableJitTracing = true;
  args.flags.enableGCTracing = true;
  args.flags.enableMessageTracing = true;
  args.flags.enableGCApi = true;
  args.flags.explicitMicrotaskPolicy = true;
  auto runtime = v8runtime::makeV8Runtime(std::move(args));
  EXPECT_EQ(runtime->evaluateJavaScript(std::make_shared<StringBuffer>(
      "var result=0; Promise.resolve(42).then(x=>result=x); result"), "etw.js").getNumber(), 0);
  runtime->drainMicrotasks();
  EXPECT_EQ(runtime->global().getProperty(*runtime, "result").getNumber(), 42);
  EXPECT_THROW(runtime->evaluateJavaScript(std::make_shared<StringBuffer>(
      "throw new Error('instrumented exception')"), "etw-error.js"), JSError);
  EXPECT_EQ(runtime->evaluateJavaScript(std::make_shared<StringBuffer>("gc(); 42"), "etw-gc.js").getNumber(), 42);
}

int main(int argc, char **argv) {
  ::testing::InitGoogleTest(&argc, argv);
  return RUN_ALL_TESTS();
}

// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.
#pragma once

#include "node-api/env-inl.h"
#include "node-api/js_runtime_api.h"
#include "public/V8JsiRuntime.h"
#include "public/compat.h"

#include "V8Windows.h"
#include "libplatform/libplatform.h"
#include "v8.h"

#include "IsolateData.h"
#if defined(_WIN32) && defined(V8JSI_ENABLE_INSPECTOR)
#include "inspector/inspector_agent.h"
#endif

#include <atomic>
#include <cstdlib>
#include <iostream>
#include <list>
#include <mutex>
#include <optional>
#include <sstream>
#include <string_view>
#include <unordered_map>

#include <cstdlib>

#include "V8Instrumentation.h"

namespace v8runtime {

// Process-wide counts of host proxies and lifetime trackers created by runtimes
// with enableGCApi; reported by their instrumentation().getHeapInfo().
struct HostProxyLifetimeCounters {
  std::atomic<uint64_t> proxiesAllocated{0};
  std::atomic<uint64_t> proxiesFreed{0};
  std::atomic<uint64_t> trackersAllocated{0};
  std::atomic<uint64_t> trackersFreed{0};
};

inline HostProxyLifetimeCounters hostProxyLifetimeCounters;

class NativeStateHolder;

// This class is used to hold the V8 platform singleton.
// It ensures that the platform is initialized and disposed only once.
// It is thread-safe.
// The platform must be initialized before any V8 isolate is created.
// The platform must be disposed before the process exits. Otherwise, we may see
// random failures caused by tasks still being in the delayed task queue.
// The queue can be still in in use by GC.
class V8PlatformHolder {
 public:
  // thread_pool_size of 0 is the default (V8 will use the number of cores N to compute it as min(N-1, 16))
  template <typename InitAction>
  static void initializePlatform(int thread_pool_size, InitAction&& init) {
    std::lock_guard<std::mutex> guard(mutex_s_);
    if (is_initialized_s_) {
      return;
    }
    is_initialized_s_ = true;
    applyProcessFlagDefaults();
    init();
    platform_s_ = v8::platform::NewDefaultPlatform(thread_pool_size).release();
    v8::V8::InitializePlatform(platform_s_);
    v8::V8::Initialize();
  }

  static void applyProcessFlagDefaults();

  static void disposePlatform() {
    std::lock_guard<std::mutex> guard(mutex_s_);
    if (!is_initialized_s_ || is_disposed_s_) {
      return;
    }
    is_disposed_s_ = true;
    v8::V8::Dispose();
    v8::V8::DisposePlatform();
    delete platform_s_;
    platform_s_ = nullptr;
  }

  V8PlatformHolder() = delete;
  V8PlatformHolder(const V8PlatformHolder &) = delete;
  V8PlatformHolder &operator=(const V8PlatformHolder &) = delete;

 private:
  static std::mutex mutex_s_;
  // Owned, but deleted only by disposePlatform(), never by a static
  // destructor. If the process exits without disposing, ExitProcess has already
  // killed the worker threads, possibly while they held the task runner's
  // mutex, and ~DefaultPlatform would wait for it forever in DLL_PROCESS_DETACH.
  static v8::Platform *platform_s_;
  static bool is_initialized_s_;
  static bool is_disposed_s_;
}; // namespace v8runtime

struct UnhandledPromiseRejection {
  v8::Global<v8::Promise> promise;
  v8::Global<v8::Message> message;
  v8::Global<v8::Value> value;
};

extern std::string JSStringToSTLString(v8::Isolate *isolate, v8::Local<v8::String> string);

class V8Runtime : public facebook::jsi::Runtime {
 public:
  V8Runtime(V8RuntimeArgs &&args);
  ~V8Runtime() override;
  void StopForegroundTasks();

 protected:
  std::shared_ptr<GatedTaskRunner> runtime_task_runner_;

 public: // Used by openInspector public API.
#if defined(_WIN32) && defined(V8JSI_ENABLE_INSPECTOR)
  std::shared_ptr<inspector::Agent> getInspectorAgent() {
    return inspector_agent_;
  }
#endif

 public: // Used by NAPI implementation
  inline v8::Global<v8::Context> &GetContext() {
    return context_;
  }

  inline v8::Local<v8::Context> GetContextLocal() const {
    return context_.Get(isolate_);
  }

  inline v8::Isolate *GetIsolate() const {
    return isolate_;
  }

  static V8Runtime *GetCurrent(v8::Local<v8::Context> context) noexcept;

  bool HasUnhandledPromiseRejection() noexcept;

  std::unique_ptr<UnhandledPromiseRejection> GetAndClearLastUnhandledPromiseRejection() noexcept;

  v8::Local<v8::Private> napi_type_tag() const noexcept {
    return isolate_data_->napi_type_tag();
  }

  v8::Local<v8::Private> napi_wrapper() const noexcept {
    return isolate_data_->napi_wrapper();
  }

  v8::Local<v8::Private> nativeStateKey() const noexcept {
    return isolate_data_->nativeStateKey();
  }

  // Methods to compile and execute JS script
  v8::Local<v8::Value>
  ExecuteString(const v8::Local<v8::String> &source, const std::string &sourceURL, std::uint64_t hash);
  v8::Local<v8::String> loadJavaScript(const std::shared_ptr<const facebook::jsi::Buffer> &buffer, std::uint64_t &hash);
  std::shared_ptr<const facebook::jsi::PreparedJavaScript> prepareJavaScript2(
      const std::shared_ptr<const facebook::jsi::Buffer> &,
      std::string);
  v8::Local<v8::Value> evaluatePreparedJavaScript2(const std::shared_ptr<const facebook::jsi::PreparedJavaScript> &);

  template <typename... Args>
  facebook::jsi::JSINativeException makeJSINativeException(Args &&...args) {
    std::ostringstream errorStream;
    ((errorStream << std::forward<Args>(args)), ...);
    return facebook::jsi::JSINativeException(errorStream.str());
  }

 private: // Used by NAPI implementation
  static void PromiseRejectCallback(v8::PromiseRejectMessage data);
  void
  SetUnhandledPromise(v8::Local<v8::Promise> promise, v8::Local<v8::Message> message, v8::Local<v8::Value> exception);
  void RemoveUnhandledPromise(v8::Local<v8::Promise> promise);

 private: // Used by NAPI implementation
  static int const RuntimeContextTag;
  static void *const RuntimeContextTagPtr;

 private:
  V8Runtime() = delete;
  V8Runtime(const V8Runtime &) = delete;
  V8Runtime(V8Runtime &&) = delete;
  V8Runtime &operator=(const V8Runtime &) = delete;
  V8Runtime &operator=(V8Runtime &&) = delete;

 public: // Implementation of JSI Runtime public methods
  facebook::jsi::Value evaluateJavaScript(
      const std::shared_ptr<const facebook::jsi::Buffer> &buffer,
      const std::string &sourceURL) override;

  std::shared_ptr<const facebook::jsi::PreparedJavaScript> prepareJavaScript(
      const std::shared_ptr<const facebook::jsi::Buffer> &,
      std::string) override;

  facebook::jsi::Value evaluatePreparedJavaScript(
      const std::shared_ptr<const facebook::jsi::PreparedJavaScript> &) override;

#if JSI_VERSION >= 12
  void queueMicrotask(const facebook::jsi::Function &callback) override;
#endif

#if JSI_VERSION >= 4
  bool drainMicrotasks(int maxMicrotasksHint = -1) override;
#endif

  facebook::jsi::Object global() override;

  std::string description() override;

  bool isInspectable() override;

  facebook::jsi::Instrumentation& instrumentation() override {
    return *instrumentation_;
  }

 private:
  bool CountsHostProxyLifetimes() const noexcept {
    return args_.flags.enableGCApi;
  }

  struct IHostProxy {
    explicit IHostProxy(bool countLifetime) noexcept : countLifetime_(countLifetime) {
      if (countLifetime_) ++hostProxyLifetimeCounters.proxiesAllocated;
    }

    virtual ~IHostProxy() {
      if (countLifetime_) ++hostProxyLifetimeCounters.proxiesFreed;
    }

    virtual void destroy() = 0;

   private:
    const bool countLifetime_;
  };

  class HostObjectLifetimeTrackers;

  class HostObjectLifetimeTracker {
   public:
    void ResetHandle() noexcept {
      objectTracker_.Reset();
    }

    void ReleaseResources() {
      hostProxy_->destroy();
    }

    HostObjectLifetimeTracker(
        V8Runtime &runtime, v8::Local<v8::Object> obj, std::unique_ptr<IHostProxy> hostProxy)
        : runtime_(runtime), hostProxy_(std::move(hostProxy)), countLifetime_(runtime.CountsHostProxyLifetimes()) {
      objectTracker_.Reset(runtime.GetIsolate(), obj);
      if (countLifetime_) ++hostProxyLifetimeCounters.trackersAllocated;
    }

    void Track() {
      objectTracker_.SetWeak(this, HostObjectLifetimeTracker::Destroyed, v8::WeakCallbackType::kParameter);
    }

    ~HostObjectLifetimeTracker() {
      ResetHandle();
      if (countLifetime_) ++hostProxyLifetimeCounters.trackersFreed;
    }

    bool IsEqual(IHostProxy *hostProxy) const noexcept {
      return hostProxy_.get() == hostProxy;
    }

   private:
    V8Runtime &runtime_;
    std::unique_ptr<IHostProxy> hostProxy_;
    v8::Global<v8::Object> objectTracker_;
    const bool countLifetime_;
    HostObjectLifetimeTracker *prev_{nullptr};
    HostObjectLifetimeTracker *next_{nullptr};

    friend class HostObjectLifetimeTrackers;

    static void Destroyed(const v8::WeakCallbackInfo<HostObjectLifetimeTracker> &data) {
      auto tracker = data.GetParameter();
      // V8's first pass permits only resetting the handle, not destroying
      // captured resources that may reenter V8. The runtime releases them later,
      // outside the GC, so V8 never retains the tracker after this callback.
      tracker->ResetHandle();
      tracker->runtime_.ScheduleHostObjectRelease(tracker);
    }
  };

  // Intrusive list: unlinking is O(1) and never allocates, including inside GC
  // callbacks and with MSVC iterator debugging, which makes std::list iterators
  // held per element quadratic to splice or erase.
  class HostObjectLifetimeTrackers {
   public:
    HostObjectLifetimeTrackers() = default;
    HostObjectLifetimeTrackers(const HostObjectLifetimeTrackers &) = delete;
    HostObjectLifetimeTrackers &operator=(const HostObjectLifetimeTrackers &) = delete;

    ~HostObjectLifetimeTrackers() {
      while (!empty()) {
        pop_front();
      }
    }

    bool empty() const noexcept {
      return head_ == nullptr;
    }

    void push_back(std::unique_ptr<HostObjectLifetimeTracker> tracker) noexcept {
      auto *node = tracker.release();
      node->prev_ = tail_;
      node->next_ = nullptr;
      (tail_ ? tail_->next_ : head_) = node;
      tail_ = node;
    }

    std::unique_ptr<HostObjectLifetimeTracker> remove(HostObjectLifetimeTracker *node) noexcept {
      (node->prev_ ? node->prev_->next_ : head_) = node->next_;
      (node->next_ ? node->next_->prev_ : tail_) = node->prev_;
      node->prev_ = node->next_ = nullptr;
      return std::unique_ptr<HostObjectLifetimeTracker>(node);
    }

    std::unique_ptr<HostObjectLifetimeTracker> pop_front() noexcept {
      return remove(head_);
    }

    template <typename Function>
    void for_each(Function function) const {
      for (auto *node = head_; node; node = node->next_) {
        function(*node);
      }
    }

    template <typename Predicate>
    bool any_of(Predicate predicate) const {
      for (auto *node = head_; node; node = node->next_) {
        if (predicate(*node)) return true;
      }
      return false;
    }

   private:
    HostObjectLifetimeTracker *head_{nullptr};
    HostObjectLifetimeTracker *tail_{nullptr};
  };

  class HostObjectProxy : public IHostProxy {
   private:
    static void GetInternal(const facebook::jsi::PropNameID &propId, const v8::PropertyCallbackInfo<v8::Value> &info) {
      HostObjectProxy *hostObjectProxy = GetHostObjectProxy(info);
      V8Runtime &runtime = hostObjectProxy->runtime_;
      std::shared_ptr<facebook::jsi::HostObject> hostObject = hostObjectProxy->hostObject_;
      if (!hostObject) {
        // Released during runtime teardown; the shell outlives its host object.
        info.GetReturnValue().Set(v8::Undefined(info.GetIsolate()));
        return;
      }

      facebook::jsi::Value result;
      try {
        result = hostObject->get(runtime, propId);
      } catch (const facebook::jsi::JSError &error) {
        if (info.GetIsolate()->IsExecutionTerminating()) return;
        info.GetReturnValue().Set(v8::Undefined(info.GetIsolate()));

        // Schedule to throw the exception back to JS.
        info.GetIsolate()->ThrowException(runtime.valueReference(error.value()));
        return;
      } catch (const std::exception &ex) {
        info.GetReturnValue().Set(v8::Undefined(info.GetIsolate()));

        // Schedule to throw the exception back to JS.
        v8::Local<v8::String> message =
            v8::String::NewFromUtf8(info.GetIsolate(), ex.what(), v8::NewStringType::kNormal).ToLocalChecked();
        info.GetIsolate()->ThrowException(v8::Exception::Error(message));
        return;
      } catch (...) {
        info.GetReturnValue().Set(v8::Undefined(info.GetIsolate()));

        // Schedule to throw the exception back to JS.
        v8::Local<v8::String> message =
            v8::String::NewFromOneByte(
                info.GetIsolate(),
                reinterpret_cast<const uint8_t *>("<Unknown exception in host function callback>"),
                v8::NewStringType::kNormal)
                .ToLocalChecked();
        info.GetIsolate()->ThrowException(v8::Exception::Error(message));
        return;
      }

      info.GetReturnValue().Set(runtime.valueReference(result));
    }

    // V8 14.6: setters use a void return slot.
    static v8::Intercepted SetInternal(
        const facebook::jsi::PropNameID &propId,
        v8::Local<v8::Value> value,
        const v8::PropertyCallbackInfo<void> &info) {
      HostObjectProxy *hostObjectProxy = GetHostObjectProxy(info);
      V8Runtime &runtime = hostObjectProxy->runtime_;
      std::shared_ptr<facebook::jsi::HostObject> hostObject = hostObjectProxy->hostObject_;
      if (!hostObject) {
        return v8::Intercepted::kNo;
      }

      try {
        hostObject->set(runtime, propId, runtime.createValue(value));
        // Preserve legacy own-property creation after a successful host callback.
        return v8::Intercepted::kNo;
      } catch (const facebook::jsi::JSError &error) {
        if (info.GetIsolate()->IsExecutionTerminating()) return v8::Intercepted::kYes;
        // Schedule to throw the exception back to JS.
        info.GetIsolate()->ThrowException(runtime.valueReference(error.value()));
      } catch (const std::exception &ex) {
        // Schedule to throw the exception back to JS.
        v8::Local<v8::String> message =
            v8::String::NewFromUtf8(info.GetIsolate(), ex.what(), v8::NewStringType::kNormal).ToLocalChecked();
        info.GetIsolate()->ThrowException(v8::Exception::Error(message));
      } catch (...) {
        // Schedule to throw the exception back to JS.
        v8::Local<v8::String> message =
            v8::String::NewFromOneByte(
                info.GetIsolate(),
                reinterpret_cast<const uint8_t *>("<Unknown exception in host function callback>"),
                v8::NewStringType::kNormal)
                .ToLocalChecked();
        info.GetIsolate()->ThrowException(v8::Exception::Error(message));
      }
      return v8::Intercepted::kYes;
    }

    template <typename T>
    static HostObjectProxy *GetHostObjectProxy(const v8::PropertyCallbackInfo<T> &info) {
      // V8 14.6: the holder is the object carrying the interceptor.
      v8::Local<v8::Object> obj = info.HolderV2();
      while (obj->InternalFieldCount() != 1) {
        // Walk the prototype chain
        v8::Local<v8::Value> proto = obj->GetPrototypeV2();
        obj = v8::Local<v8::Object>::Cast(proto);
      }
      v8::Local<v8::Value> externalValue = obj->GetInternalField(0).As<v8::Value>();

      v8::Local<v8::External> data = v8::Local<v8::External>::Cast(externalValue);
      HostObjectProxy *hostObjectProxy = reinterpret_cast<HostObjectProxy *>(data->Value());

      if (hostObjectProxy == nullptr) {
        std::abort();
      }
      return hostObjectProxy;
    }

   public:
    // V8 14.6: interceptors explicitly report whether the property was handled.
    static v8::Intercepted Get(v8::Local<v8::Name> v8PropName, const v8::PropertyCallbackInfo<v8::Value> &info) {
      V8Runtime &runtime = GetHostObjectProxy(info)->runtime_;
      if (v8PropName->IsString()) {
        GetInternal(
            make<facebook::jsi::PropNameID>(
                V8StringValue::make(runtime.GetIsolate(), v8::Local<v8::String>::Cast(v8PropName))),
            info);
      } else if (v8PropName->IsSymbol()) {
        GetInternal(
            make<facebook::jsi::PropNameID>(
                V8SymbolValue::make(runtime.GetIsolate(), v8::Local<v8::Symbol>::Cast(v8PropName))),
            info);
      } else {
        std::abort();
      }
      return v8::Intercepted::kYes;
    }

    // V8 14.6: interceptors explicitly report whether the property was handled.
    static v8::Intercepted GetIndexed(uint32_t index, const v8::PropertyCallbackInfo<v8::Value> &info) {
      std::string propName = std::to_string(index);
      V8Runtime &runtime = GetHostObjectProxy(info)->runtime_;
      GetInternal(
          facebook::jsi::PropNameID::forString(runtime, facebook::jsi::String::createFromUtf8(runtime, propName)),
          info);
      return v8::Intercepted::kYes;
    }

    // V8 14.6: interceptors explicitly report whether the property was handled.
    static v8::Intercepted
    Set(v8::Local<v8::Name> v8PropName, v8::Local<v8::Value> value, const v8::PropertyCallbackInfo<void> &info) {
      V8Runtime &runtime = GetHostObjectProxy(info)->runtime_;
      if (v8PropName->IsString()) {
        return SetInternal(
            make<facebook::jsi::PropNameID>(
                V8StringValue::make(runtime.GetIsolate(), v8::Local<v8::String>::Cast(v8PropName))),
            value,
            info);
      } else if (v8PropName->IsSymbol()) {
        return SetInternal(
            make<facebook::jsi::PropNameID>(
                V8SymbolValue::make(runtime.GetIsolate(), v8::Local<v8::Symbol>::Cast(v8PropName))),
            value,
            info);
      } else {
        std::abort();
      }
    }

    // V8 14.6: interceptors explicitly report whether the property was handled.
    static v8::Intercepted
    SetIndexed(uint32_t index, v8::Local<v8::Value> value, const v8::PropertyCallbackInfo<void> &info) {
      std::string propName = std::to_string(index);
      V8Runtime &runtime = GetHostObjectProxy(info)->runtime_;
      return SetInternal(
          facebook::jsi::PropNameID::forString(runtime, facebook::jsi::String::createFromUtf8(runtime, propName)),
          value,
          info);
    }

    // V8 14.6: enumeration receives the interceptor holder, not the receiver.
    static void Enumerator(const v8::PropertyCallbackInfo<v8::Array> &info) {
      v8::Local<v8::External> data = v8::Local<v8::External>::Cast(info.HolderV2()->GetInternalField(0).As<v8::Value>());
      HostObjectProxy *hostObjectProxy = reinterpret_cast<HostObjectProxy *>(data->Value());

      if (hostObjectProxy != nullptr && hostObjectProxy->hostObject_) {
        V8Runtime &runtime = hostObjectProxy->runtime_;
        std::shared_ptr<facebook::jsi::HostObject> hostObject = hostObjectProxy->hostObject_;

        std::vector<facebook::jsi::PropNameID> propIds = hostObject->getPropertyNames(runtime);

        v8::Local<v8::Array> result = v8::Array::New(info.GetIsolate(), static_cast<int>(propIds.size()));
        v8::Local<v8::Context> context = info.GetIsolate()->GetCurrentContext();

        for (uint32_t i = 0; i < result->Length(); i++) {
          v8::Local<v8::Value> propIdValue = runtime.valueRef(propIds[i]);
          if (!result->Set(context, i, propIdValue).FromJust()) {
            std::terminate();
          };
        }

        info.GetReturnValue().Set(result);
      } else {
        info.GetReturnValue().Set(v8::Array::New(info.GetIsolate()));
      }
    }

    HostObjectProxy(V8Runtime &rt, const std::shared_ptr<facebook::jsi::HostObject> &hostObject)
        : IHostProxy(rt.CountsHostProxyLifetimes()), runtime_(rt), hostObject_(hostObject) {}
    std::shared_ptr<facebook::jsi::HostObject> getHostObject() {
      return hostObject_;
    }

   private:
    void destroy() override {
      hostObject_.reset();
    }

    V8Runtime &runtime_;
    std::shared_ptr<facebook::jsi::HostObject> hostObject_;
  };

  class HostFunctionProxy : public IHostProxy {
   public:
    static void call(HostFunctionProxy &hostFunctionProxy, const v8::FunctionCallbackInfo<v8::Value> &callbackInfo) {
      V8Runtime &runtime = const_cast<V8Runtime &>(hostFunctionProxy.runtime_);
      v8::Isolate *isolate = callbackInfo.GetIsolate();

      std::vector<facebook::jsi::Value> argsVector;
      for (int i = 0; i < callbackInfo.Length(); i++) {
        argsVector.push_back(hostFunctionProxy.runtime_.createValue(callbackInfo[i]));
      }

      const facebook::jsi::Value &thisVal = runtime.createValue(callbackInfo.This());

      facebook::jsi::Value result;
      try {
        result = hostFunctionProxy.func_(runtime, thisVal, argsVector.data(), callbackInfo.Length());
      } catch (const facebook::jsi::JSError &error) {
        if (isolate->IsExecutionTerminating()) return;
        callbackInfo.GetReturnValue().Set(v8::Undefined(isolate));

        // Schedule to throw the exception back to JS
        isolate->ThrowException(runtime.valueReference(error.value()));
        return;
      } catch (const std::exception &ex) {
        callbackInfo.GetReturnValue().Set(v8::Undefined(isolate));

        // Schedule to throw the exception back to JS
        std::string errMessage = std::string("Exception in HostFunction: ") + ex.what();
        v8::Local<v8::String> message =
            v8::String::NewFromUtf8(isolate, errMessage.c_str(), v8::NewStringType::kNormal).ToLocalChecked();
        isolate->ThrowException(v8::Exception::Error(message));
        return;
      } catch (...) {
        callbackInfo.GetReturnValue().Set(v8::Undefined(isolate));

        // Schedule to throw the exception back to JS
        v8::Local<v8::String> message = v8::String::NewFromOneByte(
                                            isolate,
                                            reinterpret_cast<const uint8_t *>("Exception in HostFunction: <unknown>"),
                                            v8::NewStringType::kNormal)
                                            .ToLocalChecked();
        isolate->ThrowException(v8::Exception::Error(message));
        return;
      }

      callbackInfo.GetReturnValue().Set(runtime.valueReference(result));
    }

   public:
    static void HostFunctionCallback(const v8::FunctionCallbackInfo<v8::Value> &info) {
      TRACEV8RUNTIME_VERBOSE("HostFunctionCallback", TraceLoggingString("start", "op"));

      v8::HandleScope handle_scope(v8::Isolate::GetCurrent());
      v8::Local<v8::External> data = v8::Local<v8::External>::Cast(info.Data());
      HostFunctionProxy *hostFunctionProxy = reinterpret_cast<HostFunctionProxy *>(data->Value());
      hostFunctionProxy->call(*hostFunctionProxy, info);

      TRACEV8RUNTIME_VERBOSE("HostFunctionCallback", TraceLoggingString("end", "op"));
    }

    HostFunctionProxy(V8Runtime &runtime, facebook::jsi::HostFunctionType func)
        : IHostProxy(runtime.CountsHostProxyLifetimes()), func_(std::move(func)), runtime_(runtime) {}

   private:
    void destroy() override {
      func_ = [](Runtime &, const facebook::jsi::Value &, const facebook::jsi::Value *, size_t) {
        return facebook::jsi::Value::undefined();
      };
    }

    facebook::jsi::HostFunctionType func_;
    V8Runtime &runtime_;
  };

  template <typename T>
  class V8PointerValue final : public PointerValue {
    static V8PointerValue<T> *make(v8::Isolate *isolate, v8::Local<T> objectRef) {
      return new V8PointerValue<T>(isolate, objectRef);
    }

    V8PointerValue(v8::Isolate *isolate, v8::Local<T> obj) : v8Object_(isolate, obj) {}

    ~V8PointerValue() {
      v8Object_.Reset();
    }

    void invalidate() JSI_NOEXCEPT_15 override {
      delete this;
    }

    v8::Local<T> get(v8::Isolate *isolate) const {
      return v8Object_.Get(isolate);
    }

   private:
    v8::Persistent<T> v8Object_;

   protected:
    friend class V8Runtime;
  };

  using V8ObjectValue = V8PointerValue<v8::Object>;
  using V8StringValue = V8PointerValue<v8::String>;
  using V8SymbolValue = V8PointerValue<v8::Symbol>;

  class V8WeakObjectValue final : public PointerValue {
    static V8WeakObjectValue *make(v8::Isolate *isolate, v8::Local<v8::Object> obj) {
      return new V8WeakObjectValue(isolate, obj);
    }

    V8WeakObjectValue(v8::Isolate *isolate, v8::Local<v8::Object> obj) : v8Object_(isolate, obj) {
      v8Object_.SetWeak();
    }

    ~V8WeakObjectValue() {
      v8Object_.Reset();
    }

    void invalidate() JSI_NOEXCEPT_15 override {
      delete this;
    }

    v8::Local<v8::Object> get(v8::Isolate *isolate) const {
      return v8Object_.Get(isolate);
    }

   private:
    v8::Persistent<v8::Object> v8Object_;

   protected:
    friend class V8Runtime;
  };

  class ExternalOwningOneByteStringResource : public v8::String::ExternalOneByteStringResource {
   public:
    explicit ExternalOwningOneByteStringResource(const std::shared_ptr<const facebook::jsi::Buffer> &buffer)
        : buffer_(buffer) /*create a copy of shared_ptr*/ {}
    const char *data() const override {
      return reinterpret_cast<const char *>(buffer_->data());
    }
    size_t length() const override {
      return buffer_->size();
    }

   private:
    std::shared_ptr<const facebook::jsi::Buffer> buffer_;
  };

 private: // Implementation of JSI Runtime protected methods
  PointerValue *cloneSymbol(const PointerValue *pv) override;
#if JSI_VERSION >= 6
  PointerValue *cloneBigInt(const PointerValue *pv) override;
#endif
  PointerValue *cloneString(const PointerValue *pv) override;
  PointerValue *cloneObject(const PointerValue *pv) override;
  PointerValue *clonePropNameID(const PointerValue *pv) override;

  facebook::jsi::PropNameID createPropNameIDFromAscii(const char *str, size_t length) override;
  facebook::jsi::PropNameID createPropNameIDFromUtf8(const uint8_t *utf8, size_t length) override;
#if JSI_VERSION >= 19
  facebook::jsi::PropNameID createPropNameIDFromUtf16(const char16_t *utf16, size_t length) override;
#endif
  facebook::jsi::PropNameID createPropNameIDFromString(const facebook::jsi::String &str) override;
#if JSI_VERSION >= 5
  facebook::jsi::PropNameID createPropNameIDFromSymbol(const facebook::jsi::Symbol &sym) override;
#endif
  std::string utf8(const facebook::jsi::PropNameID &) override;
  bool compare(const facebook::jsi::PropNameID &, const facebook::jsi::PropNameID &) override;

  std::string symbolToString(const facebook::jsi::Symbol &) override;

#if JSI_VERSION >= 8
  facebook::jsi::BigInt createBigIntFromInt64(int64_t val) override;
  facebook::jsi::BigInt createBigIntFromUint64(uint64_t val) override;
  bool bigintIsInt64(const facebook::jsi::BigInt &) override;
  bool bigintIsUint64(const facebook::jsi::BigInt &val) override;
  uint64_t truncate(const facebook::jsi::BigInt &val) override;
  facebook::jsi::String bigintToString(const facebook::jsi::BigInt &, int) override;
#endif

  facebook::jsi::String createStringFromAscii(const char *str, size_t length) override;
  facebook::jsi::String createStringFromUtf8(const uint8_t *utf8, size_t length) override;
#if JSI_VERSION >= 19
  facebook::jsi::String createStringFromUtf16(const char16_t *utf16, size_t length) override;
#endif
  std::string utf8(const facebook::jsi::String &) override;

  facebook::jsi::Object createObject() override;
  facebook::jsi::Object createObject(std::shared_ptr<facebook::jsi::HostObject> ho) override;
  virtual std::shared_ptr<facebook::jsi::HostObject> getHostObject(const facebook::jsi::Object &) override;
  facebook::jsi::HostFunctionType &getHostFunction(const facebook::jsi::Function &) override;

#if JSI_VERSION >= 18
  facebook::jsi::Object createObjectWithPrototype(const facebook::jsi::Value &prototype) override;
#endif

#if JSI_VERSION >= 7
  bool hasNativeState(const facebook::jsi::Object &obj) override;
  std::shared_ptr<facebook::jsi::NativeState> getNativeState(const facebook::jsi::Object &obj) override;
  void setNativeState(const facebook::jsi::Object &obj, std::shared_ptr<facebook::jsi::NativeState> nativeState)
      override;
  NativeStateHolder *getNativeStateHolder(v8::Local<v8::Object> v8Object);
#endif

#if JSI_VERSION >= 17
  void setPrototypeOf(const facebook::jsi::Object &object, const facebook::jsi::Value &prototype) override;
  facebook::jsi::Value getPrototypeOf(const facebook::jsi::Object &object) override;
#endif

  facebook::jsi::Value getProperty(const facebook::jsi::Object &, const facebook::jsi::String &name) override;
  facebook::jsi::Value getProperty(const facebook::jsi::Object &, const facebook::jsi::PropNameID &name) override;
  bool hasProperty(const facebook::jsi::Object &, const facebook::jsi::String &name) override;
  bool hasProperty(const facebook::jsi::Object &, const facebook::jsi::PropNameID &name) override;
  void setPropertyValue(
      JSI_CONST_10 facebook::jsi::Object &,
      const facebook::jsi::PropNameID &name,
      const facebook::jsi::Value &value) override;
  void setPropertyValue(
      JSI_CONST_10 facebook::jsi::Object &,
      const facebook::jsi::String &name,
      const facebook::jsi::Value &value) override;

  bool isArray(const facebook::jsi::Object &) const override;
  bool isArrayBuffer(const facebook::jsi::Object &) const override;
  bool isFunction(const facebook::jsi::Object &) const override;
  bool isHostObject(const facebook::jsi::Object &) const override;
  bool isHostFunction(const facebook::jsi::Function &) const override;
  facebook::jsi::Array getPropertyNames(const facebook::jsi::Object &) override;

  facebook::jsi::WeakObject createWeakObject(const facebook::jsi::Object &) override;
  facebook::jsi::Value lockWeakObject(JSI_NO_CONST_3 JSI_CONST_10 facebook::jsi::WeakObject &) override;

  facebook::jsi::Array createArray(size_t length) override;
#if JSI_VERSION >= 9
  facebook::jsi::ArrayBuffer createArrayBuffer(std::shared_ptr<facebook::jsi::MutableBuffer>) override;
#endif
  size_t size(const facebook::jsi::Array &) override;
  size_t size(const facebook::jsi::ArrayBuffer &) override;
  uint8_t *data(const facebook::jsi::ArrayBuffer &) override;
  facebook::jsi::Value getValueAtIndex(const facebook::jsi::Array &, size_t i) override;
  void setValueAtIndexImpl(JSI_CONST_10 facebook::jsi::Array &, size_t i, const facebook::jsi::Value &value) override;

  facebook::jsi::Function createFunctionFromHostFunction(
      const facebook::jsi::PropNameID &name,
      unsigned int paramCount,
      facebook::jsi::HostFunctionType func) override;
  facebook::jsi::Value call(
      const facebook::jsi::Function &,
      const facebook::jsi::Value &jsThis,
      const facebook::jsi::Value *args,
      size_t count) override;
  facebook::jsi::Value
  callAsConstructor(const facebook::jsi::Function &, const facebook::jsi::Value *args, size_t count) override;

  bool strictEquals(const facebook::jsi::String &a, const facebook::jsi::String &b) const override;
  bool strictEquals(const facebook::jsi::Object &a, const facebook::jsi::Object &b) const override;
  bool strictEquals(const facebook::jsi::Symbol &a, const facebook::jsi::Symbol &b) const override;
#if JSI_VERSION >= 6
  bool strictEquals(const facebook::jsi::BigInt &a, const facebook::jsi::BigInt &b) const override;
#endif

  bool instanceOf(const facebook::jsi::Object &o, const facebook::jsi::Function &f) override;

#if JSI_VERSION >= 11
  void setExternalMemoryPressure(const facebook::jsi::Object &obj, size_t amount) override;
#endif

#if JSI_VERSION >= 14
  std::u16string utf16(const facebook::jsi::String &str) override;
  std::u16string utf16(const facebook::jsi::PropNameID &sym) override;
#endif

#if JSI_VERSION >= 16
  void getStringData(
      const facebook::jsi::String &str,
      void *ctx,
      void (*cb)(void *ctx, bool ascii, const void *data, size_t num)) override;

  void getPropNameIdData(
      const facebook::jsi::PropNameID &sym,
      void *ctx,
      void (*cb)(void *ctx, bool ascii, const void *data, size_t num)) override;
#endif

 private:
  void AddHostObjectLifetimeTracker(std::unique_ptr<HostObjectLifetimeTracker> hostObjectLifetimeTracker);
  void ScheduleHostObjectRelease(HostObjectLifetimeTracker *tracker) noexcept;
  void ReleaseCollectedHostObjects();

  static void OnMessage(v8::Local<v8::Message> message, v8::Local<v8::Value> error);
  static size_t NearHeapLimitCallback(void *raw_state, size_t current_heap_limit, size_t initial_heap_limit);

  static void GCPrologueCallback(v8::Isolate *isolate, v8::GCType type, v8::GCCallbackFlags flags);
  static void GCEpilogueCallback(v8::Isolate *isolate, v8::GCType type, v8::GCCallbackFlags flags);

 protected:
  // RAII wrapper for multi threaded support - order of the various scopes matters
  struct IsolateLocker {
    IsolateLocker(const V8Runtime *runtime)
        : _locker(makeOptionalLocker(runtime->GetIsolate(), runtime->isolate_data_->enable_multi_thread_)),
          _isolate_scope(runtime->GetIsolate()),
          _handle_scope(runtime->GetIsolate()),
          _context_scope(runtime->GetContextLocal()) {}

    static std::optional<v8::Locker> makeOptionalLocker(v8::Isolate *isolate, bool enabled) {
      if (enabled) {
        return std::make_optional<v8::Locker>(isolate);
      }

      return std::nullopt;
    }

   protected:
    std::optional<v8::Locker> _locker;
    v8::Isolate::Scope _isolate_scope;
    v8::HandleScope _handle_scope;
    v8::Context::Scope _context_scope;
  };

  // V8 14.6: instrumentation calls have no surrounding JSI operation scope.
  class ScopedInstrumentation final : public V8Instrumentation {
   public:
    explicit ScopedInstrumentation(V8Runtime *runtime)
        : V8Instrumentation(runtime->GetIsolate()), runtime_(runtime) {}
    std::string getRecordedGCStats() override {
      IsolateLocker locker(runtime_);
      return V8Instrumentation::getRecordedGCStats();
    }
    std::unordered_map<std::string, int64_t> getHeapInfo(bool includeExpensive) override {
      IsolateLocker locker(runtime_);
      auto info = V8Instrumentation::getHeapInfo(includeExpensive);
      if (runtime_->CountsHostProxyLifetimes()) {
        info["v8jsi.hostProxiesAllocated"] = static_cast<int64_t>(hostProxyLifetimeCounters.proxiesAllocated.load());
        info["v8jsi.hostProxiesFreed"] = static_cast<int64_t>(hostProxyLifetimeCounters.proxiesFreed.load());
        info["v8jsi.hostTrackersAllocated"] = static_cast<int64_t>(hostProxyLifetimeCounters.trackersAllocated.load());
        info["v8jsi.hostTrackersFreed"] = static_cast<int64_t>(hostProxyLifetimeCounters.trackersFreed.load());
      }
      return info;
    }
    void collectGarbage(std::string cause) override {
      IsolateLocker locker(runtime_);
      V8Instrumentation::collectGarbage(std::move(cause));
      runtime_->ReleaseCollectedHostObjects();
    }
    void startHeapSampling(size_t samplingInterval) override {
      IsolateLocker locker(runtime_);
      V8Instrumentation::startHeapSampling(samplingInterval);
    }
    void stopHeapSampling(std::ostream &os) override {
      IsolateLocker locker(runtime_);
      V8Instrumentation::stopHeapSampling(os);
    }
    void createSnapshotToFile(const std::string &path, const HeapSnapshotOptions &options) override {
      IsolateLocker locker(runtime_);
      V8Instrumentation::createSnapshotToFile(path, options);
    }
    void createSnapshotToStream(std::ostream &os, const HeapSnapshotOptions &options) override {
      IsolateLocker locker(runtime_);
      V8Instrumentation::createSnapshotToStream(os, options);
    }
   private:
    V8Runtime *runtime_;
  };

  v8::Local<v8::Context> CreateContext(v8::Isolate *isolate);

  void ReportException(v8::TryCatch *try_catch);

  void initializeTracing();
  void initializeV8();
  v8::Isolate *CreateNewIsolate();
  void createHostObjectConstructorPerContext();

  // Basically convenience casts
  template <typename T>
  v8::Local<T> pvRef(const PointerValue *pv) const {
    v8::EscapableHandleScope handle_scope(isolate_);
    const V8PointerValue<T> *v8PValue = static_cast<const V8PointerValue<T> *>(pv);
    return handle_scope.Escape(v8PValue->get(isolate_));
  }

  v8::Local<v8::String> stringRef(const facebook::jsi::String &str) const {
    return pvRef<v8::String>(getPointerValue(str));
  }
  v8::Local<v8::Value> valueRef(const facebook::jsi::PropNameID &sym) const {
    return pvRef<v8::Value>(getPointerValue(sym));
  }
  v8::Local<v8::Object> objectRef(const facebook::jsi::Object &obj) const {
    return pvRef<v8::Object>(getPointerValue(obj));
  }
  v8::Local<v8::Symbol> symbolRef(const facebook::jsi::Symbol &sym) const {
    return pvRef<v8::Symbol>(getPointerValue(sym));
  }
#if JSI_VERSION >= 6
  v8::Local<v8::BigInt> bigIntRef(const facebook::jsi::BigInt &bigInt) const {
    return pvRef<v8::BigInt>(getPointerValue(bigInt));
  }
#endif
  v8::Local<v8::Value> valueReference(const facebook::jsi::Value &value);
  facebook::jsi::Value createValue(v8::Local<v8::Value> value) const;

#if defined(_WIN32) && defined(V8JSI_ENABLE_INSPECTOR)
  std::shared_ptr<inspector::Agent> inspector_agent_;
#endif

  V8RuntimeArgs args_;

  v8::Isolate *isolate_{nullptr};
  v8::Global<v8::Context> context_;
  v8runtime::IsolateData *isolate_data_{nullptr};

  v8::Isolate::CreateParams create_params_;

  v8::Persistent<v8::Function> host_object_constructor_;

  HostObjectLifetimeTrackers host_object_lifetime_tracker_list_;
  // Trackers whose objects were collected, awaiting release outside the GC.
  HostObjectLifetimeTrackers collected_host_object_trackers_;
  bool host_object_release_posted_{false};
  bool releasing_host_objects_{false};

  std::string desc_;

  // V8 14.6: reuse an unentered isolate without retaining it on its creating thread.
  static thread_local std::weak_ptr<v8::Isolate> tls_isolate_;
  std::shared_ptr<v8::Isolate> isolate_owner_;

  bool ignore_unhandled_promises_{false};
  std::unique_ptr<UnhandledPromiseRejection> last_unhandled_promise_;

  static void JitCodeEventListener(const v8::JitCodeEvent *event);

  std::unique_ptr<facebook::jsi::Instrumentation> instrumentation_;
};
} // namespace v8runtime

// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

#include <node.h>
#include <node_buffer.h>
#include <cstdlib>
#include <cstring>

namespace {
void Echo(const v8::FunctionCallbackInfo<v8::Value>& args) {
  auto* isolate = args.GetIsolate();
  if (args.Length() != 1 || !args[0]->IsString()) {
    isolate->ThrowException(v8::Exception::TypeError(
        v8::String::NewFromUtf8Literal(isolate, "Expected a string")));
    return;
  }
  v8::String::Utf8Value text(isolate, args[0]);
  const auto size = static_cast<size_t>(text.length());
  char* data = static_cast<char*>(std::malloc(size));
  if (!data) {
    isolate->ThrowException(v8::Exception::Error(
        v8::String::NewFromUtf8Literal(isolate, "Allocation failed")));
    return;
  }
  std::memcpy(data, *text, size);
  // Buffer takes ownership; libnode releases the addon's UCRT allocation.
  args.GetReturnValue().Set(node::Buffer::New(isolate, data, size).ToLocalChecked());
}

void Initialize(v8::Local<v8::Object> exports) {
  NODE_SET_METHOD(exports, "echo", Echo);
  const auto name = node::GetAnonymousMainPath();
  auto* isolate = v8::Isolate::GetCurrent();
  exports->Set(isolate->GetCurrentContext(),
               v8::String::NewFromUtf8Literal(isolate, "anonymousMainPath"),
               v8::String::NewFromUtf8(isolate, name.c_str()).ToLocalChecked()).Check();
}
}  // namespace

NODE_MODULE(NODE_GYP_MODULE_NAME, Initialize)

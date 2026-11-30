// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

#pragma once

namespace facebook::jsi {

// Since keep is only stored, optimized code keeps it in a compressed stack slot across the call.
// Calling through probes[i & 1] with two textually different functions prevents inlining.
// JSON.stringify of the same object allocates enough to trigger young-generation GCs
// while that slot is live. No engine flags are needed.
inline constexpr char kForwardedSpillSlotScavenge[] = R"JS(
(function () {
  const payload = "x".repeat(16384);
  const sink = {slot: 0};
  function probeA(holder) {
    const keep = holder.a;
    const text = JSON.stringify(holder.b);
    sink.slot = keep;
    return text.length;
  }
  function probeB(holder) {
    const keep = holder.a;
    const text = JSON.stringify(holder.b);
    sink.slot = keep;
    return text.length + 1;
  }
  const probes = [probeA, probeB];
  const iterations = 10000;
  for (let i = 0; i < iterations; ++i) {
    const child = {index: i, text: payload};
    const holder = {a: child, b: child};
    const length = probes[i & 1](holder);
    if (sink.slot !== child || length <= payload.length) {
      throw new Error("Live object lost at iteration " + i);
    }
  }
  return iterations;
})()
)JS";

} // namespace facebook::jsi

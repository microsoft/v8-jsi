# Local build options

Preserve `v8jsi_use_stock_llvm` guards and the Spectre-mitigated CRT selection.
Keep `_LIBCPP_HAS_NO_PRAGMA_SYSTEM_HEADER` paired with the libc++ `/clang:-isystem` include in `build/config/c++/BUILD.gn`, guarded by `is_win && is_clang && v8jsi_use_stock_llvm`, to preserve source checksums and system-header diagnostics. The include must precede MSVC/UCRT `-imsvc` paths in clang's search order for `#include_next`. Remove this guard once stock clang records checksums for headers that use `#pragma clang system_header`.
Omit `/Qspectre` only when `v8jsi_use_stock_llvm` is enabled.
Remove the other option guards once the supported stock LLVM toolchain accepts them.

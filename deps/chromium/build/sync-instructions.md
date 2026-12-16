# Local build options

Preserve `v8jsi_use_stock_llvm` guards and the Spectre-mitigated CRT selection.
Keep `_LIBCPP_HAS_NO_PRAGMA_SYSTEM_HEADER` paired with the libc++ `/clang:-isystem` include in `build/config/c++/BUILD.gn`, guarded by `is_win && is_clang && v8jsi_use_stock_llvm`, to preserve source checksums and system-header diagnostics. The include must precede MSVC/UCRT `-imsvc` paths in clang's search order for `#include_next`.
Omit `/Qspectre` only when `v8jsi_use_stock_llvm` is enabled.
Remove each option guard once the supported stock LLVM toolchain accepts it.

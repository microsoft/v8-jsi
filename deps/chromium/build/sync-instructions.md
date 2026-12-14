# Local build options

Preserve `v8jsi_use_stock_llvm` guards and the Spectre-mitigated CRT selection.
Omit `/Qspectre` only when `v8jsi_use_stock_llvm` is enabled.
Remove each option guard once the supported stock LLVM toolchain accepts it.

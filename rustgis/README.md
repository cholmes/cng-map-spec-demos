# RustGIS web demo

[RustGIS](https://github.com/opengeos/RustGIS) compiled to WebAssembly, from a
local `cng-map` branch that adds `project.importCngMap`: a `*.map.json` opened
by file, drag-drop or `?project=<url>` imports as a map with loss reporting.

Example: [`?project=` a spec sample](./?project=https://cholmes.github.io/cng-map-spec/samples/hurricane-melissa.map.json).

The static bundle here is committed prebuilt (`trunk build --release` +
`cargo xtask web-pwa`, with Homebrew LLVM's clang for the wasm zstd build —
Apple's clang can't target wasm32). The branch is not yet public; this is the
running build only.

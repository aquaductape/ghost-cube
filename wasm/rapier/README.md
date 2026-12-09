# Rapier for Ghost Cube

`rapier.wasm` contains the rigid-body engine used by 3×3 break physics.
The Rust bridge targets Rapier 0.36.0 and Parry 0.31.1, the same engine
versions as the original `@dimforge/rapier3d@0.21.0` build. The bridge creates
convex hulls and cuboids and uses the corresponding upstream contact and CCD
routines. The source patch disables paths for sets that stay empty in this world.

The app loads the checked-in binary only when importing break physics.
Normal development and deployment use the regular npm commands.
To regenerate the binary after changing the Rust source, install Rust
with rustup, run `npm ci`, then run `npm run build:rapier` from the repo root.
The toolchain, Cargo dependencies, and Binaryen version are pinned. Binary
regeneration uses Rust’s gated immediate-abort profile to omit panic formatting.

Rapier and Parry are developed by Dimforge and licensed under Apache 2.0.

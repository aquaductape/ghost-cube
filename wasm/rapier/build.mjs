import { execFileSync } from 'node:child_process';
import { cpSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('.', import.meta.url));
const wasmOpt = fileURLToPath(new URL('../../node_modules/binaryen/bin/wasm-opt', import.meta.url));
const rapierSource = fileURLToPath(new URL('target/rapier3d', import.meta.url));
const target = 'wasm32-unknown-unknown';
// This pinned toolchain still gates rebuilding std without panic formatting.
const cargoEnv = { ...process.env, RUSTC_BOOTSTRAP: '1' };

// Use the dependency selected by Cargo.lock and keep the registry cache intact.
const metadata = JSON.parse(execFileSync('cargo', [
  'metadata', '--locked', '--format-version', '1', '--filter-platform', target,
], { cwd: directory, env: cargoEnv, encoding: 'utf8' }));
const rapier = metadata.packages.find(({ name }) => name === 'rapier3d');
rmSync(rapierSource, { recursive: true, force: true });
cpSync(dirname(rapier.manifest_path), rapierSource, { recursive: true });
for (const patch of ['rigid-only.patch', 'no-joints.patch']) {
  execFileSync('git', ['apply', fileURLToPath(new URL(patch, import.meta.url))], {
    cwd: rapierSource,
    env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(rapierSource) },
    stdio: 'inherit',
  });
}

execFileSync('cargo', [
  '-Z', 'build-std=std,panic_abort',
  '--config', `paths = ${JSON.stringify([rapierSource])}`,
  'build', '--locked', '--release', '--target', target, '--target-dir', 'target',
], { cwd: directory, env: cargoEnv, stdio: 'inherit' });
try {
  execFileSync(process.execPath, [
    wasmOpt, `target/${target}/release/ghost_cube_rapier.wasm`,
    '-Oz', '--enable-bulk-memory', '--enable-nontrapping-float-to-int', '--enable-sign-ext',
    // The Rust linker leaves the first 1 KiB unused in this module.
    '--low-memory-unused', '--remove-exports=__data_end,__heap_base',
    '--flatten', '--rereloop', '-Oz',
    '--strip-debug', '--strip-producers', '--strip-target-features',
    '-o', 'target/rapier.wasm',
  ], { cwd: directory, stdio: 'inherit' });
  renameSync(new URL('target/rapier.wasm', import.meta.url), new URL('rapier.wasm', import.meta.url));
} finally {
  rmSync(new URL('target/rapier.wasm', import.meta.url), { force: true });
}

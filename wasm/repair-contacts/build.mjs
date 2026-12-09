import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('.', import.meta.url));
const optimizer = fileURLToPath(new URL('../../node_modules/binaryen/bin/wasm-opt', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'ghost-repair-contacts-'));
const target = 'wasm32-unknown-unknown';
const raw = join(directory, 'target', target, 'release', 'ghost_cube_repair_contacts.wasm');
const optimized = join(scratch, 'optimized.wasm');
const options = { cwd: directory, stdio: 'inherit' };
const pending = new URL(`repair-contacts.${process.pid}.tmp`, import.meta.url);
try {
  // The pinned toolchain gates rebuilding std without panic formatting.
  execFileSync('cargo', [
    '-Z', 'build-std=std,panic_abort', 'build', '--locked', '--release',
    '--target', target, '--target-dir', 'target',
  ], { ...options, env: { ...process.env, RUSTC_BOOTSTRAP: '1' } });
  execFileSync(process.execPath, [
    optimizer, raw, '-O3', '--enable-bulk-memory', '--enable-nontrapping-float-to-int', '--enable-sign-ext',
    '--strip-debug', '--strip-producers', '--strip-target-features',
    '--remove-exports=__data_end,__heap_base', '-o', optimized,
  ], options);
  writeFileSync(pending, readFileSync(optimized));
  renameSync(pending, new URL('repair-contacts.wasm', import.meta.url));
} finally {
  rmSync(pending, { force: true });
  rmSync(scratch, { recursive: true, force: true });
}

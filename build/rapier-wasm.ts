import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { normalizePath } from 'vite';
import type { Plugin } from 'vite';

// The Wasm ABI reached by break-physics.ts through Rapier 0.21.0. Includes
// World construction/disposal and wasm-bindgen's implicit cleanup calls.
const usedExports = new Set([
  'memory',
  '__abort_handler',
  '__instance_terminated',
  '__wbindgen_add_to_stack_pointer',
  '__wbindgen_export',
  '__wbindgen_export2',
  '__wbindgen_export3',

  // World construction, pipeline, and cleanup.
  '__wbg_rawbroadphase_free',
  '__wbg_rawccdsolver_free',
  '__wbg_rawcolliderset_free',
  '__wbg_rawdebugrenderpipeline_free',
  '__wbg_rawimpulsejointset_free',
  '__wbg_rawintegrationparameters_free',
  '__wbg_rawislandmanager_free',
  '__wbg_rawmultibodyjointset_free',
  '__wbg_rawnarrowphase_free',
  '__wbg_rawphysicspipeline_free',
  '__wbg_rawrigidbodyset_free',
  '__wbg_rawserializationpipeline_free',
  '__wbg_rawsoftbodyset_free',
  'rawbroadphase_new',
  'rawccdsolver_new',
  'rawcolliderset_new',
  'rawdebugrenderpipeline_new',
  'rawimpulsejointset_new',
  'rawintegrationparameters_new',
  'rawintegrationparameters_set_dt',
  'rawintegrationparameters_set_numInternalPgsIterations',
  'rawintegrationparameters_set_numSolverIterations',
  'rawislandmanager_new',
  'rawmultibodyjointset_new',
  'rawnarrowphase_new',
  'rawphysicspipeline_new',
  'rawphysicspipeline_step',
  'rawrigidbodyset_new',
  'rawserializationpipeline_new',
  'rawsoftbodyset_new',

  // Colliders, piece/body motion, and the kinematic tray.
  'rawcolliderset_coSetCollisionGroups',
  'rawcolliderset_coSetFriction',
  'rawcolliderset_contains',
  'rawcolliderset_createCollider',
  'rawcolliderset_forEachColliderHandle',
  'rawrigidbodyset_contains',
  'rawrigidbodyset_createRigidBody',
  'rawrigidbodyset_forEachRigidBodyHandle',
  'rawrigidbodyset_rbAngvel',
  'rawrigidbodyset_rbLinvel',
  'rawrigidbodyset_rbRotation',
  'rawrigidbodyset_rbSetAngularDamping',
  'rawrigidbodyset_rbSetAngvel',
  'rawrigidbodyset_rbSetGravityScale',
  'rawrigidbodyset_rbSetLinearDamping',
  'rawrigidbodyset_rbSetLinvel',
  'rawrigidbodyset_rbSetNextKinematicRotation',
  'rawrigidbodyset_rbSetNextKinematicTranslation',
  'rawrigidbodyset_rbSetRotation',
  'rawrigidbodyset_rbTranslation',
  'rawrigidbodyset_rbWakeUp',
  'rawsoftbodyset_forEachSoftBodyHandle',
  'rawshape_convexHull',
  'rawshape_cuboid',
  '__wbg_rawshape_free',
  '__wbg_rawrotation_free',
  'rawrotation_new',
  'rawrotation_w',
  'rawrotation_x',
  'rawrotation_y',
  'rawrotation_z',
  '__wbg_rawvector_free',
  'rawvector_new',
  'rawvector_x',
  'rawvector_y',
  'rawvector_z',
]);

// Match the upstream binary's browser-compatible feature set.
const features = [
  'BulkMemory', 'BulkMemoryOpt', 'Multivalue', 'MutableGlobals',
  'NontrappingFPToInt', 'ReferenceTypes', 'SignExt',
] as const;
const passes = ['remove-unused-module-elements'];
const wasmFile = './rapier_wasm3d_bg.wasm';
const glueFile = './rapier_wasm3d_bg.js';

async function pruneRapierWasm(sourceDir: string, cacheDir: string): Promise<string> {
  const require = createRequire(import.meta.url);
  const { version: rapierVersion }: { version: string } = require(join(sourceDir, 'package.json'));
  if (rapierVersion !== '0.21.0') {
    throw new Error(`Review the break-physics WASM exports for Rapier ${rapierVersion} before changing its pinned version.`);
  }
  const bytes = await readFile(join(sourceDir, wasmFile));
  const { version: optimizerVersion }: { version: string } = require('binaryen/package.json');
  const key = createHash('sha256')
    .update(bytes)
    .update(JSON.stringify([optimizerVersion, [...usedExports], features, passes]))
    .digest('hex');
  const output = normalizePath(join(cacheDir, 'rapier-wasm', key, wasmFile));
  if (existsSync(output)) return normalizePath(await realpath(output));

  const { default: binaryen } = await import('binaryen');
  const module = binaryen.readBinary(bytes);
  let pruned: Uint8Array;
  try {
    module.setFeatures(features.reduce<number>((mask, feature) => mask | binaryen.Features[feature], 0));
    for (const name of usedExports) {
      if (!module.getExport(name)) throw new Error(`Rapier WASM no longer exports ${name}`);
    }
    const names = Array.from({ length: module.getNumExports() }, (_, i) =>
      binaryen.getExportInfo(module.getExportByIndex(i)).name);
    for (const name of names) {
      if (!usedExports.has(name)) module.removeExport(name);
    }
    module.runPasses(passes);
    pruned = module.emitBinary();
  } finally {
    module.dispose();
  }

  await mkdir(dirname(output), { recursive: true });
  const temp = `${output}.${process.pid}.tmp`;
  try {
    await writeFile(temp, pruned);
    await rename(temp, output);
  } finally {
    await rm(temp, { force: true });
  }
  return normalizePath(await realpath(output));
}

export function rapierWasm(): Plugin {
  let cacheDir: string;
  let rapierEntry: string | undefined;
  let optimized: Promise<string> | undefined;
  let optimizedPath: string | undefined;
  return {
    name: 'ghost-cube:rapier-wasm',
    enforce: 'pre',
    configResolved(config) {
      cacheDir = config.cacheDir;
    },
    async resolveId(source, importer) {
      const from = importer?.split('?')[0];
      if (source === glueFile && rapierEntry && optimizedPath && from === optimizedPath) {
        // Resolve from Rapier to share the same glue instance and dev URL.
        return this.resolve(source, rapierEntry, { skipSelf: true });
      }
      if (source === wasmFile && from?.endsWith('/@dimforge/rapier3d/rapier_wasm3d.js')) {
        rapierEntry = from;
        optimized ??= pruneRapierWasm(dirname(from), cacheDir);
        optimizedPath = await optimized;
        return optimizedPath;
      }
    },
  };
}

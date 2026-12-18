'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const NATIVE_DIR = __dirname;
const DEST_NODE_PATH = path.join(NATIVE_DIR, 'safeschool_native.node');

function getCompiledArtifactPath() {
  const releaseDir = path.join(NATIVE_DIR, 'target', 'release');
  switch (process.platform) {
    case 'win32':
      return path.join(releaseDir, 'safeschool_native.dll');
    case 'darwin':
      return path.join(releaseDir, 'libsafeschool_native.dylib');
    default:
      return path.join(releaseDir, 'libsafeschool_native.so');
  }
}

function buildNative({ copyOnly = false } = {}) {
  const artifactPath = getCompiledArtifactPath();

  if (!copyOnly) {
    const cargoResult = spawnSync('cargo', ['build', '--release'], {
      cwd: NATIVE_DIR,
      stdio: 'inherit',
      env: process.env,
    });

    if (cargoResult.error) {
      if (cargoResult.error.code === 'ENOENT' && fs.existsSync(artifactPath)) {
        console.warn('[native_core/build.js] cargo not found in PATH; using existing compiled artifact.');
      } else if (cargoResult.error.code === 'ENOENT' && fs.existsSync(DEST_NODE_PATH)) {
        console.warn('[native_core/build.js] cargo not found in PATH; keeping existing safeschool_native.node.');
        return DEST_NODE_PATH;
      } else {
        throw cargoResult.error;
      }
    } else if (cargoResult.status !== 0) {
      throw new Error(`cargo build --release failed with exit code ${cargoResult.status}`);
    }
  }

  if (!fs.existsSync(artifactPath)) {
    throw new Error(`Compiled native artifact not found at: ${artifactPath}`);
  }

  const tmpDest = `${DEST_NODE_PATH}.tmp-${process.pid}`;
  fs.copyFileSync(artifactPath, tmpDest);
  try {
    fs.renameSync(tmpDest, DEST_NODE_PATH);
  } catch (err) {
    fs.copyFileSync(tmpDest, DEST_NODE_PATH);
    fs.rmSync(tmpDest, { force: true });
  }

  const stat = fs.statSync(DEST_NODE_PATH);
  console.log(
    `[native_core/build.js] Built & copied ${path.basename(artifactPath)} -> ${path.relative(
      path.dirname(NATIVE_DIR),
      DEST_NODE_PATH
    )} (${stat.size} bytes)`
  );
  return DEST_NODE_PATH;
}

if (require.main === module) {
  const copyOnly = process.argv.includes('--copy-only');
  try {
    buildNative({ copyOnly });
  } catch (err) {
    console.error('[native_core/build.js] Build failed:', err?.message || err);
    process.exit(1);
  }
}

module.exports = {
  buildNative,
  getCompiledArtifactPath,
  DEST_NODE_PATH,
};

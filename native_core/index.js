'use strict';

const fs = require('node:fs');
const path = require('node:path');

const NODE_BINARY_PATH = path.join(__dirname, 'safeschool_native.node');

let nativeBinding = null;
let loadError = null;

try {
  if (fs.existsSync(NODE_BINARY_PATH)) {
    nativeBinding = require(NODE_BINARY_PATH);
  } else {
    loadError = new Error(`Native addon binary not found at ${NODE_BINARY_PATH}`);
  }
} catch (err) {
  nativeBinding = null;
  loadError = err;
}

function isNativeLoaded() {
  return Boolean(
    nativeBinding &&
      typeof nativeBinding.inspectAndHashImage === 'function' &&
      typeof nativeBinding.preprocessImageForOcr === 'function' &&
      typeof nativeBinding.processImageSinglePass === 'function' &&
      typeof nativeBinding.analyzeLocalTriageNative === 'function' &&
      typeof nativeBinding.hammingDistanceHex === 'function' &&
      typeof nativeBinding.computeSimhash64 === 'function' &&
      typeof nativeBinding.generateSecureTokenNative === 'function' &&
      typeof nativeBinding.stripImageMetadataNative === 'function'
  );
}

module.exports = {
  nativeBinding,
  isNativeLoaded,
  loadError,
  NODE_BINARY_PATH,
};

(() => {
  'use strict';

  // ISO/IEC 18004 QR Code Versions 1..6, Error Correction Level M (formatBits = 0)
  // Supports up to 106 UTF-8 bytes (~106 ASCII/Token chars) completely offline with zero dependencies.
  const VERSION_SPECS_M = [
    null,
    { version: 1, size: 21, totalCodewords: 26, dataCodewords: 16, ecPerBlock: 10, blocks: 1, remainderBits: 0, align: [] },
    { version: 2, size: 25, totalCodewords: 44, dataCodewords: 28, ecPerBlock: 16, blocks: 1, remainderBits: 7, align: [6, 18] },
    { version: 3, size: 29, totalCodewords: 70, dataCodewords: 44, ecPerBlock: 26, blocks: 1, remainderBits: 7, align: [6, 22] },
    { version: 4, size: 33, totalCodewords: 100, dataCodewords: 64, ecPerBlock: 18, blocks: 2, remainderBits: 7, align: [6, 26] },
    { version: 5, size: 37, totalCodewords: 134, dataCodewords: 86, ecPerBlock: 24, blocks: 2, remainderBits: 7, align: [6, 30] },
    { version: 6, size: 41, totalCodewords: 172, dataCodewords: 108, ecPerBlock: 16, blocks: 4, remainderBits: 7, align: [6, 34] },
  ];

  // GF(256) with primitive polynomial 0x11D
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (() => {
    let x = 1;
    for (let i = 0; i < 255; i += 1) {
      GF_EXP[i] = x;
      GF_EXP[i + 255] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i += 1) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = GF_EXP[i];
      for (let j = 0; j < poly.length; j += 1) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsComputeRemainder(data, ecCount) {
    const gen = rsGeneratorPoly(ecCount);
    const rem = new Array(ecCount).fill(0);
    for (let i = 0; i < data.length; i += 1) {
      const factor = data[i] ^ rem[0];
      rem.shift();
      rem.push(0);
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
    return rem;
  }

  function encodeUtf8(text) {
    const str = String(text || '');
    if (typeof TextEncoder === 'function') {
      return Array.from(new TextEncoder().encode(str));
    }
    const bytes = [];
    for (let i = 0; i < str.length; i += 1) {
      bytes.push(str.charCodeAt(i) & 0xff);
    }
    return bytes;
  }

  function appendBits(bitArr, val, len) {
    for (let i = len - 1; i >= 0; i -= 1) {
      bitArr.push((val >>> i) & 1);
    }
  }

  function pickSpec(byteLen) {
    for (let v = 1; v < VERSION_SPECS_M.length; v += 1) {
      const spec = VERSION_SPECS_M[v];
      // Byte mode for V1..V9: 4 mode bits + 8 count bits + 8*byteLen bits
      if (Math.ceil((12 + byteLen * 8) / 8) <= spec.dataCodewords) {
        return spec;
      }
    }
    throw new Error('Nội dung QR vượt quá giới hạn tối đa (106 byte).');
  }

  function buildCodewords(bytes, spec) {
    const bits = [];
    appendBits(bits, 0b0100, 4); // Byte mode
    appendBits(bits, bytes.length, 8);
    for (let i = 0; i < bytes.length; i += 1) {
      appendBits(bits, bytes[i], 8);
    }

    const maxDataBits = spec.dataCodewords * 8;
    const termLen = Math.min(4, maxDataBits - bits.length);
    for (let i = 0; i < termLen; i += 1) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const dataBytes = [];
    for (let i = 0; i < bits.length; i += 8) {
      let byte = 0;
      for (let b = 0; b < 8; b += 1) {
        byte = (byte << 1) | bits[i + b];
      }
      dataBytes.push(byte);
    }

    let padToggle = 0;
    while (dataBytes.length < spec.dataCodewords) {
      dataBytes.push(padToggle === 0 ? 0xec : 0x11);
      padToggle ^= 1;
    }

    const blockDataLen = Math.floor(spec.dataCodewords / spec.blocks);
    const dataBlocks = [];
    const ecBlocks = [];
    for (let b = 0; b < spec.blocks; b += 1) {
      const slice = dataBytes.slice(b * blockDataLen, (b + 1) * blockDataLen);
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeRemainder(slice, spec.ecPerBlock));
    }

    const allBits = [];
    for (let i = 0; i < blockDataLen; i += 1) {
      for (let b = 0; b < spec.blocks; b += 1) {
        appendBits(allBits, dataBlocks[b][i], 8);
      }
    }
    for (let i = 0; i < spec.ecPerBlock; i += 1) {
      for (let b = 0; b < spec.blocks; b += 1) {
        appendBits(allBits, ecBlocks[b][i], 8);
      }
    }
    for (let i = 0; i < spec.remainderBits; i += 1) {
      allBits.push(0);
    }
    return allBits;
  }

  function createMatrix(size) {
    return Array.from({ length: size }, () => new Uint8Array(size));
  }

  function setFuncModule(modules, isFunc, x, y, dark) {
    modules[y][x] = dark ? 1 : 0;
    isFunc[y][x] = 1;
  }

  function drawFinderPattern(modules, isFunc, x0, y0, size) {
    for (let dy = -1; dy <= 7; dy += 1) {
      const y = y0 + dy;
      if (y < 0 || y >= size) continue;
      for (let dx = -1; dx <= 7; dx += 1) {
        const x = x0 + dx;
        if (x < 0 || x >= size) continue;
        const maxDist = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
        const dark = maxDist !== 2 && maxDist !== 4;
        setFuncModule(modules, isFunc, x, y, dark);
      }
    }
  }

  function drawAlignmentPattern(modules, isFunc, cx, cy) {
    for (let dy = -2; dy <= 2; dy += 1) {
      for (let dx = -2; dx <= 2; dx += 1) {
        const dark = Math.max(Math.abs(dx), Math.abs(dy)) !== 1;
        setFuncModule(modules, isFunc, cx + dx, cy + dy, dark);
      }
    }
  }

  function drawFormatBits(modules, isFunc, size, maskIndex) {
    // EC Level M => formatBits = 0 (00)
    const data = (0 << 3) | (maskIndex & 7);
    let rem = data;
    for (let i = 0; i < 10; i += 1) {
      rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    }
    const bits = ((data << 10) | rem) ^ 0x5412;
    const getBit = (i) => ((bits >>> i) & 1) === 1;

    for (let i = 0; i <= 5; i += 1) setFuncModule(modules, isFunc, 8, i, getBit(i));
    setFuncModule(modules, isFunc, 8, 7, getBit(6));
    setFuncModule(modules, isFunc, 8, 8, getBit(7));
    setFuncModule(modules, isFunc, 7, 8, getBit(8));
    for (let i = 9; i < 15; i += 1) setFuncModule(modules, isFunc, 14 - i, 8, getBit(i));

    for (let i = 0; i < 8; i += 1) setFuncModule(modules, isFunc, size - 1 - i, 8, getBit(i));
    for (let i = 8; i < 15; i += 1) setFuncModule(modules, isFunc, 8, size - 15 + i, getBit(i));
    setFuncModule(modules, isFunc, 8, size - 8, true); // Dark module
  }

  function drawFunctionPatterns(modules, isFunc, spec) {
    const { size, align } = spec;
    // Timing patterns
    for (let i = 0; i < size; i += 1) {
      setFuncModule(modules, isFunc, 6, i, i % 2 === 0);
      setFuncModule(modules, isFunc, i, 6, i % 2 === 0);
    }
    // 3 Finder patterns + separators
    drawFinderPattern(modules, isFunc, 0, 0, size);
    drawFinderPattern(modules, isFunc, size - 7, 0, size);
    drawFinderPattern(modules, isFunc, 0, size - 7, size);

    // Alignment patterns
    for (let i = 0; i < align.length; i += 1) {
      for (let j = 0; j < align.length; j += 1) {
        const skipCorner =
          (i === 0 && j === 0) ||
          (i === 0 && j === align.length - 1) ||
          (i === align.length - 1 && j === 0);
        if (!skipCorner) {
          drawAlignmentPattern(modules, isFunc, align[i], align[j]);
        }
      }
    }

    // Reserve format bits with dummy mask 0 before placing data
    drawFormatBits(modules, isFunc, size, 0);
  }

  function placeDataBits(modules, isFunc, size, allBits) {
    let bitIdx = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert += 1) {
        for (let j = 0; j < 2; j += 1) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? size - 1 - vert : vert;
          if (!isFunc[y][x] && bitIdx < allBits.length) {
            modules[y][x] = allBits[bitIdx];
            bitIdx += 1;
          }
        }
      }
    }
  }

  function applyMask(modules, isFunc, size, maskIndex) {
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (isFunc[y][x]) continue;
        let invert = false;
        switch (maskIndex) {
          case 0: invert = (x + y) % 2 === 0; break;
          case 1: invert = y % 2 === 0; break;
          case 2: invert = x % 3 === 0; break;
          case 3: invert = (x + y) % 3 === 0; break;
          case 4: invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
          case 5: invert = ((x * y) % 2) + ((x * y) % 3) === 0; break;
          case 6: invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
          case 7: invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break;
          default: break;
        }
        if (invert) modules[y][x] ^= 1;
      }
    }
  }

  function computePenaltyScore(modules, size) {
    let penalty = 0;

    const countRuns = (isHorizontal) => {
      for (let a = 0; a < size; a += 1) {
        let runColor = 0;
        let runLen = 0;
        for (let b = 0; b < size; b += 1) {
          const val = isHorizontal ? modules[a][b] : modules[b][a];
          if (b === 0 || val !== runColor) {
            if (runLen >= 5) penalty += 3 + (runLen - 5);
            runColor = val;
            runLen = 1;
          } else {
            runLen += 1;
          }
        }
        if (runLen >= 5) penalty += 3 + (runLen - 5);
      }
    };
    countRuns(true);
    countRuns(false);

    for (let y = 0; y < size - 1; y += 1) {
      for (let x = 0; x < size - 1; x += 1) {
        const c = modules[y][x];
        if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) {
          penalty += 3;
        }
      }
    }

    const matchFinderLike = (arr) => {
      for (let i = 0; i <= arr.length - 11; i += 1) {
        const a =
          arr[i] === 1 && arr[i + 1] === 0 && arr[i + 2] === 1 && arr[i + 3] === 1 &&
          arr[i + 4] === 1 && arr[i + 5] === 0 && arr[i + 6] === 1 &&
          arr[i + 7] === 0 && arr[i + 8] === 0 && arr[i + 9] === 0 && arr[i + 10] === 0;
        const b =
          arr[i] === 0 && arr[i + 1] === 0 && arr[i + 2] === 0 && arr[i + 3] === 0 &&
          arr[i + 4] === 1 && arr[i + 5] === 0 && arr[i + 6] === 1 &&
          arr[i + 7] === 1 && arr[i + 8] === 1 && arr[i + 9] === 0 && arr[i + 10] === 1;
        if (a || b) penalty += 40;
      }
    };

    for (let y = 0; y < size; y += 1) {
      matchFinderLike(modules[y]);
    }
    for (let x = 0; x < size; x += 1) {
      const col = new Uint8Array(size);
      for (let y = 0; y < size; y += 1) col[y] = modules[y][x];
      matchFinderLike(col);
    }

    let darkCount = 0;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (modules[y][x]) darkCount += 1;
      }
    }
    const pct = (darkCount * 100) / (size * size);
    const k = Math.floor(Math.abs(pct - 50) / 5);
    penalty += k * 10;
    return penalty;
  }

  function encodeQrMatrix(text) {
    const bytes = encodeUtf8(text);
    const spec = pickSpec(bytes.length);
    const allBits = buildCodewords(bytes, spec);
    const { size, version } = spec;

    const baseModules = createMatrix(size);
    const isFunc = createMatrix(size);
    drawFunctionPatterns(baseModules, isFunc, spec);
    placeDataBits(baseModules, isFunc, size, allBits);

    let bestMask = 0;
    let bestScore = Infinity;
    let bestModules = null;

    for (let mask = 0; mask < 8; mask += 1) {
      const candidate = baseModules.map((row) => new Uint8Array(row));
      applyMask(candidate, isFunc, size, mask);
      drawFormatBits(candidate, isFunc, size, mask);
      const score = computePenaltyScore(candidate, size);
      if (score < bestScore) {
        bestScore = score;
        bestMask = mask;
        bestModules = candidate;
      }
    }

    return {
      version,
      size,
      mask: bestMask,
      modules: bestModules,
    };
  }

  function drawQrToCanvas(canvasOrCtx, text, options = {}) {
    if (!canvasOrCtx) return null;
    const qr = encodeQrMatrix(text);
    const pixelSize = Math.max(64, Number(options.size || 168));
    const quietZone = Math.max(2, Number(options.margin ?? 3));
    const fg = options.fg || '#0F172A';
    const bg = options.bg || '#FFFFFF';

    let ctx = null;
    let offsetX = Number(options.x || 0);
    let offsetY = Number(options.y || 0);

    if (typeof canvasOrCtx.getContext === 'function') {
      if (options.x === undefined && options.y === undefined) {
        canvasOrCtx.width = pixelSize;
        canvasOrCtx.height = pixelSize;
        offsetX = 0;
        offsetY = 0;
      }
      ctx = canvasOrCtx.getContext('2d');
    } else if (typeof canvasOrCtx.fillRect === 'function') {
      ctx = canvasOrCtx;
    }

    if (!ctx) return null;

    const totalModules = qr.size + quietZone * 2;
    const cell = pixelSize / totalModules;

    ctx.save();
    ctx.fillStyle = bg;
    ctx.fillRect(offsetX, offsetY, pixelSize, pixelSize);

    ctx.fillStyle = fg;
    for (let y = 0; y < qr.size; y += 1) {
      for (let x = 0; x < qr.size; x += 1) {
        if (qr.modules[y][x]) {
          const rx = Math.floor(offsetX + (x + quietZone) * cell);
          const ry = Math.floor(offsetY + (y + quietZone) * cell);
          const rw = Math.ceil(offsetX + (x + quietZone + 1) * cell) - rx;
          const rh = Math.ceil(offsetY + (y + quietZone + 1) * cell) - ry;
          ctx.fillRect(rx, ry, rw, rh);
        }
      }
    }
    ctx.restore();

    return {
      version: qr.version,
      size: qr.size,
      mask: qr.mask,
    };
  }

  const api = {
    encodeQrMatrix,
    drawQrToCanvas,
  };

  if (typeof window !== 'undefined') {
    window.SafeSchoolQR = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();

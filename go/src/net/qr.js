// Pure-JS ISO/IEC 18004 Byte-mode QR Code encoder (Versions 1..10, ECC Level M)
// Zero external dependencies. Produces crisp, iPhone-Camera-scannable SVG paths.

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(function initGF() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

const rsGenCache = new Map();

function rsGeneratorPoly(degree) {
  const cached = rsGenCache.get(degree);
  if (cached) return cached;
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  rsGenCache.set(degree, poly);
  return poly;
}

export function rsComputeECC(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// ISO/IEC 18004 Table 9 — ECC Level M (format indicator 0b00), Versions 1..10
// Format: { version, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data, align }
const VERSION_SPECS = [
  null,
  { version: 1, ecPerBlock: 10, g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0, align: [] },
  { version: 2, ecPerBlock: 16, g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0, align: [6, 18] },
  { version: 3, ecPerBlock: 26, g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0, align: [6, 22] },
  { version: 4, ecPerBlock: 18, g1Blocks: 2, g1Data: 32, g2Blocks: 0, g2Data: 0, align: [6, 26] },
  { version: 5, ecPerBlock: 24, g1Blocks: 2, g1Data: 43, g2Blocks: 0, g2Data: 0, align: [6, 30] },
  { version: 6, ecPerBlock: 16, g1Blocks: 4, g1Data: 27, g2Blocks: 0, g2Data: 0, align: [6, 34] },
  { version: 7, ecPerBlock: 18, g1Blocks: 4, g1Data: 31, g2Blocks: 0, g2Data: 0, align: [6, 22, 38] },
  { version: 8, ecPerBlock: 22, g1Blocks: 2, g1Data: 38, g2Blocks: 2, g2Data: 39, align: [6, 24, 42] },
  { version: 9, ecPerBlock: 22, g1Blocks: 3, g1Data: 36, g2Blocks: 2, g2Data: 37, align: [6, 26, 46] },
  { version: 10, ecPerBlock: 26, g1Blocks: 4, g1Data: 43, g2Blocks: 1, g2Data: 44, align: [6, 28, 50] },
];

export const QR_ECC_M_BITS = 0b00;
const FORMAT_MASK = 0x5412;
const FORMAT_BCH_POLY = 0x537;
const VERSION_BCH_POLY = 0x1f25;

export function getFormatBits(mask, eccBits = QR_ECC_M_BITS) {
  const data = ((eccBits & 0x3) << 3) | (mask & 0x7);
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if ((rem >>> (i + 10)) & 1) {
      rem ^= FORMAT_BCH_POLY << i;
    }
  }
  return ((data << 10) | rem) ^ FORMAT_MASK;
}

export function getVersionBits(version) {
  let rem = version << 12;
  for (let i = 5; i >= 0; i--) {
    if ((rem >>> (i + 12)) & 1) {
      rem ^= VERSION_BCH_POLY << i;
    }
  }
  return (version << 12) | rem;
}

function getDataCapacity(spec) {
  return spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data;
}

function selectSpec(byteLength) {
  for (let v = 1; v <= 10; v++) {
    const spec = VERSION_SPECS[v];
    const countBits = v <= 9 ? 8 : 16;
    const totalBits = 4 + countBits + byteLength * 8;
    const capacityBits = getDataCapacity(spec) * 8;
    if (totalBits <= capacityBits) return spec;
  }
  throw new Error(`QR payload too long (${byteLength} bytes; max 213 bytes for Version 10 ECC M)`);
}

function buildDataCodewords(bytes, spec) {
  const capacity = getDataCapacity(spec);
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  // Mode indicator: Byte mode (0100)
  pushBits(0b0100, 4);
  // Character count indicator: 8 bits for V1..V9, 16 bits for V10
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  // Payload bytes
  for (let i = 0; i < bytes.length; i++) {
    pushBits(bytes[i], 8);
  }
  // Terminator (up to 4 zero bits)
  const capBits = capacity * 8;
  const termLen = Math.min(4, capBits - bits.length);
  pushBits(0, termLen);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(capacity);
  let idx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    out[idx++] = b;
  }
  // Pad codewords 0xEC, 0x11 alternating
  const pads = [0xec, 0x11];
  let p = 0;
  while (idx < capacity) {
    out[idx++] = pads[p & 1];
    p++;
  }
  return out;
}

function interleaveWithECC(data, spec) {
  const blocks = [];
  const ecBlocks = [];
  let offset = 0;

  for (let i = 0; i < spec.g1Blocks; i++) {
    const slice = data.subarray(offset, offset + spec.g1Data);
    offset += spec.g1Data;
    blocks.push(slice);
    ecBlocks.push(rsComputeECC(slice, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.g2Blocks; i++) {
    const slice = data.subarray(offset, offset + spec.g2Data);
    offset += spec.g2Data;
    blocks.push(slice);
    ecBlocks.push(rsComputeECC(slice, spec.ecPerBlock));
  }

  const maxDataLen = Math.max(spec.g1Data, spec.g2Data);
  const totalLen = data.length + (spec.g1Blocks + spec.g2Blocks) * spec.ecPerBlock;
  const result = new Uint8Array(totalLen);
  let pos = 0;

  for (let col = 0; col < maxDataLen; col++) {
    for (let b = 0; b < blocks.length; b++) {
      if (col < blocks[b].length) {
        result[pos++] = blocks[b][col];
      }
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col++) {
    for (let b = 0; b < ecBlocks.length; b++) {
      result[pos++] = ecBlocks[b][col];
    }
  }
  return result;
}

function createMatrix(size) {
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));
  return { size, modules, reserved };
}

function setFunctionModule(grid, r, c, dark) {
  grid.modules[r][c] = dark ? 1 : 0;
  grid.reserved[r][c] = 1;
}

function drawFinderPattern(grid, top, left) {
  const { size } = grid;
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const isCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      setFunctionModule(grid, r, c, inOuter && (isBorder || isCenter));
    }
  }
}

function drawAlignmentPatterns(grid, centers) {
  if (centers.length === 0) return;
  const last = centers.length - 1;
  for (let i = 0; i <= last; i++) {
    for (let j = 0; j <= last; j++) {
      // Skip the three corners overlapping finder patterns
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      const cr = centers[i];
      const cc = centers[j];
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunctionModule(grid, cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }
}

function drawTimingPatterns(grid) {
  for (let i = 8; i < grid.size - 8; i++) {
    const dark = (i & 1) === 0;
    if (!grid.reserved[6][i]) setFunctionModule(grid, 6, i, dark);
    if (!grid.reserved[i][6]) setFunctionModule(grid, i, 6, dark);
  }
}

function reserveFormatAndDarkModule(grid) {
  const { size } = grid;
  // Top-left format strip
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      grid.reserved[8][i] = 1;
      grid.reserved[i][8] = 1;
    }
  }
  // Bottom-left and top-right format strips
  for (let i = 0; i < 8; i++) {
    grid.reserved[8][size - 1 - i] = 1;
  }
  for (let i = 0; i < 7; i++) {
    grid.reserved[size - 1 - i][8] = 1;
  }
  // Mandatory dark module at (4*V + 9, 8) === (size - 8, 8)
  setFunctionModule(grid, size - 8, 8, true);
}

function drawVersionInfo(grid, version) {
  if (version < 7) return;
  const bits = getVersionBits(version);
  const { size } = grid;
  for (let i = 0; i < 18; i++) {
    const dark = ((bits >>> i) & 1) === 1;
    const a = Math.floor(i / 3);
    const b = i % 3;
    setFunctionModule(grid, a, size - 11 + b, dark);
    setFunctionModule(grid, size - 11 + b, a, dark);
  }
}

function drawFormatInfo(grid, mask) {
  const bits = getFormatBits(mask, QR_ECC_M_BITS);
  const { size } = grid;
  const getBit = (idx) => ((bits >>> idx) & 1) === 1;

  // Top-left copy (MSB bit 14 at (8,0) down to LSB bit 0 at (0,8))
  for (let c = 0; c <= 5; c++) grid.modules[8][c] = getBit(14 - c) ? 1 : 0;
  grid.modules[8][7] = getBit(8) ? 1 : 0;
  grid.modules[8][8] = getBit(7) ? 1 : 0;
  grid.modules[7][8] = getBit(6) ? 1 : 0;
  for (let r = 5; r >= 0; r--) grid.modules[r][8] = getBit(r) ? 1 : 0;

  // Second copy: bottom-left vertical (bits 14..8) & top-right horizontal (bits 7..0)
  for (let i = 0; i < 7; i++) {
    grid.modules[size - 1 - i][8] = getBit(14 - i) ? 1 : 0;
  }
  for (let i = 0; i < 8; i++) {
    grid.modules[8][size - 8 + i] = getBit(7 - i) ? 1 : 0;
  }
  // Keep mandatory dark module set
  grid.modules[size - 8][8] = 1;
}

function placeDataBits(grid, codewords) {
  const { size, modules, reserved } = grid;
  const totalBits = codewords.length * 8;
  let bitIdx = 0;
  let upward = true;

  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col = 5; // Skip vertical timing column
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = col - dx;
        if (reserved[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        modules[r][c] = bit;
      }
    }
    upward = !upward;
  }
}

export function maskPredicate(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function applyMaskClone(baseGrid, mask) {
  const { size, modules, reserved } = baseGrid;
  const clone = {
    size,
    reserved,
    modules: modules.map((row, r) => {
      const copy = new Uint8Array(row);
      for (let c = 0; c < size; c++) {
        if (!reserved[r][c] && maskPredicate(mask, r, c)) {
          copy[c] ^= 1;
        }
      }
      return copy;
    }),
  };
  drawFormatInfo(clone, mask);
  return clone;
}

function scorePenalty(modules, size) {
  let penalty = 0;

  // Rule 1: 5+ consecutive same-color modules in row or column
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 3: Finder-like 1:1:3:1:1 patterns with 4 light modules on either side
  const isPatA = (get, i, n) =>
    i + 10 < n &&
    get(i) === 1 && get(i + 1) === 0 && get(i + 2) === 1 && get(i + 3) === 1 &&
    get(i + 4) === 1 && get(i + 5) === 0 && get(i + 6) === 1 &&
    get(i + 7) === 0 && get(i + 8) === 0 && get(i + 9) === 0 && get(i + 10) === 0;
  const isPatB = (get, i, n) =>
    i + 10 < n &&
    get(i) === 0 && get(i + 1) === 0 && get(i + 2) === 0 && get(i + 3) === 0 &&
    get(i + 4) === 1 && get(i + 5) === 0 && get(i + 6) === 1 &&
    get(i + 7) === 1 && get(i + 8) === 1 && get(i + 9) === 0 && get(i + 10) === 1;

  for (let r = 0; r < size; r++) {
    const getRow = (i) => modules[r][i];
    for (let c = 0; c <= size - 11; c++) {
      if (isPatA(getRow, c, size)) penalty += 40;
      if (isPatB(getRow, c, size)) penalty += 40;
    }
  }
  for (let c = 0; c < size; c++) {
    const getCol = (i) => modules[i][c];
    for (let r = 0; r <= size - 11; r++) {
      if (isPatA(getCol, r, size)) penalty += 40;
      if (isPatB(getCol, r, size)) penalty += 40;
    }
  }

  // Rule 4: Balance of dark vs light modules
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) darkCount += modules[r][c];
  }
  const total = size * size;
  const pct = (darkCount * 100) / total;
  const prev5 = Math.floor(pct / 5) * 5;
  const next5 = Math.ceil(pct / 5) * 5;
  penalty += Math.min(Math.abs(prev5 - 50) / 5, Math.abs(next5 - 50) / 5) * 10;

  return penalty;
}

function encodeUtf8(str) {
  return new TextEncoder().encode(String(str));
}

export function getVersionSpec(version) {
  return VERSION_SPECS[version] || null;
}

export function encodeQRMatrix(text) {
  const bytes = encodeUtf8(text);
  const spec = selectSpec(bytes.length);
  const size = spec.version * 4 + 17;

  const dataCodewords = buildDataCodewords(bytes, spec);
  const finalCodewords = interleaveWithECC(dataCodewords, spec);

  const baseGrid = createMatrix(size);
  drawFinderPattern(baseGrid, 0, 0);
  drawFinderPattern(baseGrid, 0, size - 7);
  drawFinderPattern(baseGrid, size - 7, 0);
  drawAlignmentPatterns(baseGrid, spec.align);
  drawTimingPatterns(baseGrid);
  reserveFormatAndDarkModule(baseGrid);
  drawVersionInfo(baseGrid, spec.version);
  placeDataBits(baseGrid, finalCodewords);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid = null;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = applyMaskClone(baseGrid, mask);
    const penalty = scorePenalty(candidate.modules, size);
    if (penalty < bestScore) {
      bestScore = penalty;
      bestMask = mask;
      bestGrid = candidate;
    }
  }

  return {
    version: spec.version,
    size,
    mask: bestMask,
    ecc: 'M',
    modules: bestGrid.modules.map((row) => Array.from(row, (v) => v === 1)),
    reserved: bestGrid.reserved.map((row) => Array.from(row, (v) => v === 1)),
  };
}

function escapeAttr(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function generateQRCodeSVG(
  text,
  { size = 240, fg = '#070609', bg = '#f1ebdf', quietZone = 3 } = {}
) {
  const qr = encodeQRMatrix(text);
  const pad = Math.max(0, Math.floor(quietZone));
  const total = qr.size + pad * 2;
  const cmds = [];

  for (let r = 0; r < qr.size; r++) {
    const row = qr.modules[r];
    let c = 0;
    while (c < qr.size) {
      if (!row[c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < qr.size && row[c]) c++;
      const runLen = c - start;
      cmds.push(`M${start + pad} ${r + pad}h${runLen}v1h-${runLen}z`);
    }
  }

  const safeSize = Math.max(48, Number(size) || 240);
  const safeFg = escapeAttr(fg);
  const safeBg = escapeAttr(bg);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${safeSize}" height="${safeSize}" role="img" aria-label="QR-код приглашения" shape-rendering="crispEdges">`,
    `<rect width="${total}" height="${total}" fill="${safeBg}"/>`,
    `<path d="${cmds.join('')}" fill="${safeFg}"/>`,
    `</svg>`,
  ].join('');
}

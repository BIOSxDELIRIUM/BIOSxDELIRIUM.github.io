/**
 * Pure ES Module Go (Weiqi / Baduk) Rules Engine.
 * Supports 5x5 .. 19x19 (standard 9x9, 13x13, 19x19), capture-before-suicide,
 * simple Ko + 64-bit BigInt Zobrist Positional Superko, Chinese Area Scoring,
 * full undo history, position replay, JSON serialization, and SGF FF[4].
 *
 * Zero external dependencies. Runs natively in iOS Safari 16+, Chrome, and Node 20+.
 */

export const EMPTY = 0;
export const BLACK = 1;
export const WHITE = 2;

const MASK64 = (1n << 64n) - 1n;

export function opponent(color) {
  if (color === BLACK) return WHITE;
  if (color === WHITE) return BLACK;
  return EMPTY;
}

/**
 * Standard hoshi (star) intersections for common board sizes.
 * @param {number} size
 * @returns {Array<{x: number, y: number}>}
 */
export function getStarPoints(size) {
  if (size === 5) {
    return [{ x: 2, y: 2 }];
  }
  if (size === 7) {
    return [
      { x: 2, y: 2 },
      { x: 4, y: 2 },
      { x: 3, y: 3 },
      { x: 2, y: 4 },
      { x: 4, y: 4 },
    ];
  }
  if (size === 9) {
    return [
      { x: 2, y: 2 },
      { x: 6, y: 2 },
      { x: 4, y: 4 },
      { x: 2, y: 6 },
      { x: 6, y: 6 },
    ];
  }
  if (size === 13) {
    return [
      { x: 3, y: 3 },
      { x: 9, y: 3 },
      { x: 6, y: 6 },
      { x: 3, y: 9 },
      { x: 9, y: 9 },
    ];
  }
  if (size === 19) {
    const pts = [];
    for (const y of [3, 9, 15]) {
      for (const x of [3, 9, 15]) {
        pts.push({ x, y });
      }
    }
    return pts;
  }
  if (size >= 11 && size % 2 === 1) {
    const d = size >= 13 ? 3 : 2;
    const m = (size - 1) >> 1;
    const hi = size - 1 - d;
    return [
      { x: d, y: d },
      { x: hi, y: d },
      { x: m, y: m },
      { x: d, y: hi },
      { x: hi, y: hi },
    ];
  }
  return [];
}

/**
 * Standard handicap stone coordinates (handicap 2..9) for 9x9, 13x13, 19x19.
 * Ordered traditionally: upper-right, lower-left, lower-right, upper-left,
 * then sides and tengen.
 * @param {number} size
 * @param {number} handicap
 * @returns {Array<{x: number, y: number}>}
 */
export function getHandicapPoints(size, handicap) {
  const h = Math.min(9, Math.max(0, Math.floor(handicap || 0)));
  if (h < 2 || size < 7) return [];

  const d = size >= 13 ? 3 : (size >= 9 ? 2 : 1);
  const hi = size - 1 - d;
  const mid = (size - 1) >> 1;

  const TR = { x: hi, y: d };
  const BL = { x: d, y: hi };
  const BR = { x: hi, y: hi };
  const TL = { x: d, y: d };
  const L = { x: d, y: mid };
  const R = { x: hi, y: mid };
  const T = { x: mid, y: d };
  const B = { x: mid, y: hi };
  const C = { x: mid, y: mid };

  if (size % 2 === 0) {
    return [TR, BL, BR, TL].slice(0, Math.min(h, 4));
  }

  switch (h) {
    case 2: return [TR, BL];
    case 3: return [TR, BL, BR];
    case 4: return [TR, BL, BR, TL];
    case 5: return [TR, BL, BR, TL, C];
    case 6: return [TR, BL, BR, TL, L, R];
    case 7: return [TR, BL, BR, TL, L, R, C];
    case 8: return [TR, BL, BR, TL, L, R, T, B];
    case 9: return [TR, BL, BR, TL, L, R, T, B, C];
    default: return [];
  }
}

// Deterministic SplitMix64 PRNG for cross-runtime Zobrist hashing.
function createSplitMix64(seed) {
  let state = BigInt(seed) & MASK64;
  return () => {
    state = (state + 0x9e3779b97f4a7c15n) & MASK64;
    let z = state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
    return (z ^ (z >> 31n)) & MASK64;
  };
}

const zobristCache = new Map();

export function getZobristTable(size) {
  let table = zobristCache.get(size);
  if (table) return table;
  const next = createSplitMix64(0x6f62616e5f7a6f62n ^ BigInt(size * 1000003));
  table = new BigUint64Array(size * size * 2);
  for (let i = 0; i < table.length; i++) {
    table[i] = next();
  }
  zobristCache.set(size, table);
  return table;
}

export function computeBoardHash(board, size, table = getZobristTable(size)) {
  let h = 0n;
  for (let i = 0; i < board.length; i++) {
    const c = board[i];
    if (c === BLACK) {
      h ^= table[i * 2];
    } else if (c === WHITE) {
      h ^= table[i * 2 + 1];
    }
  }
  return h;
}

function zobristKey(table, index, color) {
  return table[index * 2 + (color - 1)];
}

// Reusable per-size neighbor tables and flood-fill scratch buffers (pure leaf ops).
const scratchCache = new Map();

function getScratch(size) {
  let s = scratchCache.get(size);
  if (s) return s;
  const n = size * size;
  const neighbors = new Int32Array(n * 4);
  const neighborCount = new Uint8Array(n);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      let count = 0;
      if (x > 0) neighbors[i * 4 + count++] = i - 1;
      if (x < size - 1) neighbors[i * 4 + count++] = i + 1;
      if (y > 0) neighbors[i * 4 + count++] = i - size;
      if (y < size - 1) neighbors[i * 4 + count++] = i + size;
      neighborCount[i] = count;
    }
  }
  s = {
    size,
    n,
    neighbors,
    neighborCount,
    seen: new Int32Array(n),
    libSeen: new Int32Array(n),
    stack: new Int32Array(n),
    stamp: 0,
  };
  scratchCache.set(size, s);
  return s;
}

function nextStamp(scratch) {
  scratch.stamp += 1;
  if (scratch.stamp >= 0x3fffffff) {
    scratch.seen.fill(0);
    scratch.libSeen.fill(0);
    scratch.stamp = 1;
  }
  return scratch.stamp;
}

/**
 * Pure leaf flood-fill returning `{ color, stones, liberties }` with fresh arrays.
 */
function floodFillGroup(board, size, startIdx) {
  const color = board[startIdx];
  if (color === EMPTY) return null;
  const scratch = getScratch(size);
  const stamp = nextStamp(scratch);
  const { neighbors, neighborCount, seen, libSeen, stack } = scratch;

  let top = 0;
  stack[top++] = startIdx;
  seen[startIdx] = stamp;

  const stones = [];
  const liberties = [];

  while (top > 0) {
    const cur = stack[--top];
    stones.push(cur);
    const base = cur * 4;
    const cnt = neighborCount[cur];
    for (let k = 0; k < cnt; k++) {
      const nb = neighbors[base + k];
      const nc = board[nb];
      if (nc === EMPTY) {
        if (libSeen[nb] !== stamp) {
          libSeen[nb] = stamp;
          liberties.push(nb);
        }
      } else if (nc === color && seen[nb] !== stamp) {
        seen[nb] = stamp;
        stack[top++] = nb;
      }
    }
  }

  return { color, stones, liberties };
}

/**
 * Fast liberty check (stops as soon as 1 liberty is found).
 */
function hasAnyLiberty(board, size, startIdx) {
  const color = board[startIdx];
  const scratch = getScratch(size);
  const stamp = nextStamp(scratch);
  const { neighbors, neighborCount, seen, stack } = scratch;

  let top = 0;
  stack[top++] = startIdx;
  seen[startIdx] = stamp;

  while (top > 0) {
    const cur = stack[--top];
    const base = cur * 4;
    const cnt = neighborCount[cur];
    for (let k = 0; k < cnt; k++) {
      const nb = neighbors[base + k];
      const nc = board[nb];
      if (nc === EMPTY) return true;
      if (nc === color && seen[nb] !== stamp) {
        seen[nb] = stamp;
        stack[top++] = nb;
      }
    }
  }
  return false;
}

/**
 * Collects stones of a group into `out` if and only if it has 0 liberties.
 * Uses `skipStamp` across multiple neighbor probes to avoid duplicating groups.
 */
function collectDeadEnemyGroup(board, scratch, groupSeenStamp, startIdx, color, out) {
  const { neighbors, neighborCount, seen, stack } = scratch;
  if (seen[startIdx] === groupSeenStamp) return;

  let top = 0;
  stack[top++] = startIdx;
  seen[startIdx] = groupSeenStamp;

  let startLen = out.length;
  let alive = false;

  while (top > 0) {
    const cur = stack[--top];
    out.push(cur);
    const base = cur * 4;
    const cnt = neighborCount[cur];
    for (let k = 0; k < cnt; k++) {
      const nb = neighbors[base + k];
      const nc = board[nb];
      if (nc === EMPTY) {
        alive = true;
      } else if (nc === color && seen[nb] !== groupSeenStamp) {
        seen[nb] = groupSeenStamp;
        stack[top++] = nb;
      }
    }
  }

  if (alive) {
    out.length = startLen;
  }
}

export class GoGame {
  constructor({ size = 9, komi = undefined, handicap = 0 } = {}) {
    if (!Number.isInteger(size) || size < 5 || size > 19) {
      throw new RangeError(`Board size must be an integer between 5 and 19, got ${size}`);
    }
    this.size = size;
    this.handicap = Math.max(0, Math.min(9, Math.floor(handicap || 0)));
    this.komi = komi !== undefined ? Number(komi) : (this.handicap >= 2 ? 0.5 : 6.5);

    this.board = new Uint8Array(size * size);
    this.turn = BLACK;
    this.captures = { [BLACK]: 0, [WHITE]: 0 };
    this.koPoint = null;
    this.lastMove = null;
    this.history = [];
    this.consecutivePasses = 0;
    this.phase = 'playing';
    this.deadStones = new Set();

    this._zobrist = getZobristTable(size);

    if (this.handicap >= 2) {
      const pts = getHandicapPoints(size, this.handicap);
      for (const p of pts) {
        this.board[this.idx(p.x, p.y)] = BLACK;
      }
      this.handicap = pts.length;
      if (this.handicap >= 2) {
        this.turn = WHITE;
      }
    }

    this._initialBoard = new Uint8Array(this.board);
    this._initialTurn = this.turn;
    this.hash = computeBoardHash(this.board, this.size, this._zobrist);
    this._initialHash = this.hash;
    this.positionHashes = new Set([this.hash]);
  }

  idx(x, y) {
    return y * this.size + x;
  }

  xy(i) {
    const x = i % this.size;
    return { x, y: (i - x) / this.size };
  }

  inBounds(x, y) {
    return x >= 0 && y >= 0 && x < this.size && y < this.size;
  }

  get(x, y) {
    if (!this.inBounds(x, y)) return -1;
    return this.board[y * this.size + x];
  }

  /**
   * Recomputes Zobrist hash from current board (useful after direct setup edits).
   */
  recomputeHash() {
    this.hash = computeBoardHash(this.board, this.size, this._zobrist);
    if (this.history.length === 0) {
      this._initialBoard = new Uint8Array(this.board);
      this._initialTurn = this.turn;
      this._initialHash = this.hash;
      this.positionHashes = new Set([this.hash]);
    }
    return this.hash;
  }

  _syncIfMutatedBeforeFirstMove() {
    if (this.history.length !== 0) return;
    const actual = computeBoardHash(this.board, this.size, this._zobrist);
    if (actual !== this.hash) {
      this._initialBoard = new Uint8Array(this.board);
      this._initialTurn = this.turn;
      this._initialHash = actual;
      this.hash = actual;
      this.positionHashes = new Set([actual]);
    }
  }

  clone() {
    const copy = Object.create(GoGame.prototype);
    copy.size = this.size;
    copy.komi = this.komi;
    copy.handicap = this.handicap;
    copy.board = new Uint8Array(this.board);
    copy._initialBoard = new Uint8Array(this._initialBoard);
    copy._initialTurn = this._initialTurn;
    copy._initialHash = this._initialHash;
    copy.turn = this.turn;
    copy.captures = { [BLACK]: this.captures[BLACK], [WHITE]: this.captures[WHITE] };
    copy.koPoint = this.koPoint ? { x: this.koPoint.x, y: this.koPoint.y } : null;
    copy.lastMove = this.lastMove
      ? {
          ...this.lastMove,
          captured: this.lastMove.captured ? this.lastMove.captured.map(p => ({ x: p.x, y: p.y })) : [],
        }
      : null;
    copy.history = this.history.map(rec => ({
      ...rec,
      captured: rec.captured.map(p => ({ x: p.x, y: p.y })),
      capturedIndices: rec.capturedIndices.slice(),
      prevKo: rec.prevKo ? { x: rec.prevKo.x, y: rec.prevKo.y } : null,
    }));
    copy.consecutivePasses = this.consecutivePasses;
    copy.phase = this.phase;
    copy.deadStones = new Set(this.deadStones);
    copy._zobrist = this._zobrist;
    copy.hash = this.hash;
    copy.positionHashes = new Set(this.positionHashes);
    return copy;
  }

  getGroup(x, y) {
    if (!this.inBounds(x, y)) return null;
    return floodFillGroup(this.board, this.size, y * this.size + x);
  }

  getAllGroups() {
    const n = this.size * this.size;
    const visited = new Uint8Array(n);
    const groups = [];
    for (let i = 0; i < n; i++) {
      if (this.board[i] === EMPTY || visited[i]) continue;
      const g = floodFillGroup(this.board, this.size, i);
      for (let k = 0; k < g.stones.length; k++) {
        visited[g.stones[k]] = 1;
      }
      groups.push(g);
    }
    return groups;
  }

  getAtariGroups() {
    const all = this.getAllGroups();
    return all.filter(g => g.liberties.length === 1);
  }

  checkMove(x, y, color = this.turn) {
    if (this.phase !== 'playing') {
      return { legal: false, reason: 'not_playing' };
    }
    if (!Number.isInteger(x) || !Number.isInteger(y) || !this.inBounds(x, y)) {
      return { legal: false, reason: 'out_of_bounds' };
    }
    this._syncIfMutatedBeforeFirstMove();

    const i = y * this.size + x;
    if (this.board[i] !== EMPTY) {
      return { legal: false, reason: 'occupied' };
    }
    if (
      color === this.turn &&
      this.koPoint &&
      this.koPoint.x === x &&
      this.koPoint.y === y
    ) {
      return { legal: false, reason: 'ko' };
    }

    const opp = opponent(color);
    const board = this.board;
    const scratch = getScratch(this.size);
    const { neighbors, neighborCount } = scratch;

    // Tentatively place stone
    board[i] = color;
    const stamp = nextStamp(scratch);
    const captured = [];
    const base = i * 4;
    const cnt = neighborCount[i];
    for (let k = 0; k < cnt; k++) {
      const nb = neighbors[base + k];
      if (board[nb] === opp) {
        collectDeadEnemyGroup(board, scratch, stamp, nb, opp, captured);
      }
    }

    // Capture-before-suicide rule: if no stones captured, own group must keep >=1 liberty
    if (captured.length === 0 && !hasAnyLiberty(board, this.size, i)) {
      board[i] = EMPTY;
      return { legal: false, reason: 'suicide' };
    }

    // Revert tentative placement immediately
    board[i] = EMPTY;

    // Compute candidate Zobrist hash for positional superko
    let newHash = this.hash ^ zobristKey(this._zobrist, i, color);
    for (let k = 0; k < captured.length; k++) {
      newHash ^= zobristKey(this._zobrist, captured[k], opp);
    }

    if (this.positionHashes.has(newHash)) {
      // If it recreates the exact position immediately preceding the last move with 1-stone recapture, report 'ko'.
      const prevRec = this.history[this.history.length - 1];
      if (prevRec && !prevRec.pass && prevRec.prevHash === newHash && captured.length === 1) {
        return { legal: false, reason: 'ko' };
      }
      return { legal: false, reason: 'superko' };
    }

    return { legal: true, captured, hash: newHash };
  }

  play(x, y, color = this.turn) {
    const check = this.checkMove(x, y, color);
    if (!check.legal) {
      return {
        ok: false,
        reason: check.reason,
        captured: [],
        atariEnemy: [],
        atariSelf: false,
        koPoint: this.koPoint ? { x: this.koPoint.x, y: this.koPoint.y } : null,
        moveNumber: this.history.length,
      };
    }

    const opp = opponent(color);
    const i = this.idx(x, y);
    const capturedIndices = check.captured;
    const capturedXY = capturedIndices.map(ci => this.xy(ci));
    const prevKo = this.koPoint ? { x: this.koPoint.x, y: this.koPoint.y } : null;
    const prevHash = this.hash;
    const prevTurn = this.turn;
    const prevConsecutivePasses = this.consecutivePasses;
    const prevPhase = this.phase;

    // Apply move and captures
    this.board[i] = color;
    for (let k = 0; k < capturedIndices.length; k++) {
      this.board[capturedIndices[k]] = EMPTY;
    }
    this.captures[color] += capturedIndices.length;

    // Inspect own group and adjacent opponent groups for Atari & Ko
    const ownGroup = floodFillGroup(this.board, this.size, i);
    const atariSelf = ownGroup.liberties.length === 1;

    let newKo = null;
    if (
      capturedIndices.length === 1 &&
      ownGroup.stones.length === 1 &&
      ownGroup.liberties.length === 1 &&
      ownGroup.liberties[0] === capturedIndices[0]
    ) {
      newKo = this.xy(capturedIndices[0]);
    }

    const atariEnemy = [];
    const seenEnemyRoot = new Set();
    const scratch = getScratch(this.size);
    const base = i * 4;
    const cnt = scratch.neighborCount[i];
    for (let k = 0; k < cnt; k++) {
      const nb = scratch.neighbors[base + k];
      if (this.board[nb] === opp && !seenEnemyRoot.has(nb)) {
        const g = floodFillGroup(this.board, this.size, nb);
        for (let s = 0; s < g.stones.length; s++) seenEnemyRoot.add(g.stones[s]);
        if (g.liberties.length === 1) {
          atariEnemy.push(g.stones);
        }
      }
    }

    this.hash = check.hash;
    this.positionHashes.add(this.hash);
    this.koPoint = newKo;
    this.consecutivePasses = 0;
    this.turn = opp;

    const moveNumber = this.history.length + 1;
    const rec = {
      x,
      y,
      color,
      pass: false,
      captured: capturedXY,
      capturedIndices,
      prevKo,
      prevHash,
      hashAfter: this.hash,
      prevTurn,
      prevConsecutivePasses,
      prevPhase,
      moveNumber,
    };
    this.history.push(rec);
    this.lastMove = {
      x,
      y,
      color,
      pass: false,
      captured: capturedXY.map(p => ({ x: p.x, y: p.y })),
      moveNumber,
    };

    return {
      ok: true,
      captured: capturedXY,
      atariEnemy,
      atariSelf,
      koPoint: newKo ? { x: newKo.x, y: newKo.y } : null,
      moveNumber,
    };
  }

  pass(color = this.turn) {
    if (this.phase !== 'playing') {
      return { ok: false, phase: this.phase, consecutivePasses: this.consecutivePasses };
    }
    this._syncIfMutatedBeforeFirstMove();

    const moveNumber = this.history.length + 1;
    const rec = {
      x: -1,
      y: -1,
      color,
      pass: true,
      captured: [],
      capturedIndices: [],
      prevKo: this.koPoint ? { x: this.koPoint.x, y: this.koPoint.y } : null,
      prevHash: this.hash,
      hashAfter: this.hash,
      prevTurn: this.turn,
      prevConsecutivePasses: this.consecutivePasses,
      prevPhase: this.phase,
      moveNumber,
    };
    this.history.push(rec);

    this.koPoint = null;
    this.consecutivePasses += 1;
    this.turn = opponent(color);
    if (this.consecutivePasses >= 2) {
      this.phase = 'scoring';
    }
    this.lastMove = {
      x: -1,
      y: -1,
      color,
      pass: true,
      captured: [],
      moveNumber,
    };

    return {
      ok: true,
      phase: this.phase,
      consecutivePasses: this.consecutivePasses,
    };
  }

  resumePlaying() {
    this.phase = 'playing';
    this.consecutivePasses = 0;
    this.deadStones.clear();
  }

  finishGame() {
    this.phase = 'finished';
    return this.score();
  }

  canUndo() {
    return this.history.length > 0;
  }

  undo(steps = 1) {
    if (this.history.length === 0) return false;
    const count = Math.min(this.history.length, Math.max(1, Math.floor(steps)));
    for (let s = 0; s < count; s++) {
      const rec = this.history.pop();
      if (!rec.pass) {
        const opp = opponent(rec.color);
        this.board[this.idx(rec.x, rec.y)] = EMPTY;
        for (let k = 0; k < rec.capturedIndices.length; k++) {
          this.board[rec.capturedIndices[k]] = opp;
        }
        this.captures[rec.color] -= rec.capturedIndices.length;
        if (rec.hashAfter !== this._initialHash) {
          this.positionHashes.delete(rec.hashAfter);
        }
      }
      this.hash = rec.prevHash;
      this.koPoint = rec.prevKo ? { x: rec.prevKo.x, y: rec.prevKo.y } : null;
      this.turn = rec.prevTurn;
      this.consecutivePasses = rec.prevConsecutivePasses;
      this.phase = rec.prevPhase;
    }

    if (this.phase === 'playing') {
      this.deadStones.clear();
    }

    const top = this.history[this.history.length - 1];
    this.lastMove = top
      ? {
          x: top.x,
          y: top.y,
          color: top.color,
          pass: top.pass,
          captured: top.captured.map(p => ({ x: p.x, y: p.y })),
          moveNumber: top.moveNumber,
        }
      : null;

    return true;
  }

  toggleDeadGroup(x, y) {
    if (!this.inBounds(x, y)) return this.deadStones;
    const g = this.getGroup(x, y);
    if (!g) return this.deadStones;

    let anyDead = false;
    for (let k = 0; k < g.stones.length; k++) {
      if (this.deadStones.has(g.stones[k])) {
        anyDead = true;
        break;
      }
    }

    if (anyDead) {
      for (let k = 0; k < g.stones.length; k++) {
        this.deadStones.delete(g.stones[k]);
      }
    } else {
      for (let k = 0; k < g.stones.length; k++) {
        this.deadStones.add(g.stones[k]);
      }
    }
    return this.deadStones;
  }

  setDeadStones(indicesIterable) {
    const next = new Set();
    const n = this.size * this.size;
    for (const i of indicesIterable) {
      if (Number.isInteger(i) && i >= 0 && i < n && this.board[i] !== EMPTY) {
        next.add(i);
      }
    }
    this.deadStones = next;
    return this.deadStones;
  }

  /**
   * Chinese Area Scoring.
   * Alive stones count as their own color; dead stones are removed so their
   * intersections become empty points scored by whichever alive color exclusively
   * encloses the connected region.
   */
  score() {
    const size = this.size;
    const n = size * size;
    const board = this.board;
    const dead = this.deadStones;
    const territoryMap = new Int8Array(n);
    const scratch = getScratch(size);
    const { neighbors, neighborCount } = scratch;

    let blackStones = 0;
    let whiteStones = 0;
    let blackTerritory = 0;
    let whiteTerritory = 0;

    for (let i = 0; i < n; i++) {
      const c = board[i];
      if (c !== EMPTY && !dead.has(i)) {
        territoryMap[i] = c;
        if (c === BLACK) blackStones++;
        else whiteStones++;
      }
    }

    const visited = new Uint8Array(n);
    const stack = new Int32Array(n);
    const region = [];

    for (let i = 0; i < n; i++) {
      if (territoryMap[i] !== 0 || visited[i]) continue;
      let top = 0;
      stack[top++] = i;
      visited[i] = 1;
      region.length = 0;

      let touchesBlack = false;
      let touchesWhite = false;

      while (top > 0) {
        const cur = stack[--top];
        region.push(cur);
        const base = cur * 4;
        const cnt = neighborCount[cur];
        for (let k = 0; k < cnt; k++) {
          const nb = neighbors[base + k];
          const aliveColor = territoryMap[nb];
          if (aliveColor === BLACK) {
            touchesBlack = true;
          } else if (aliveColor === WHITE) {
            touchesWhite = true;
          } else if (!visited[nb]) {
            visited[nb] = 1;
            stack[top++] = nb;
          }
        }
      }

      if (touchesBlack && !touchesWhite) {
        for (let r = 0; r < region.length; r++) {
          territoryMap[region[r]] = BLACK;
        }
        blackTerritory += region.length;
      } else if (touchesWhite && !touchesBlack) {
        for (let r = 0; r < region.length; r++) {
          territoryMap[region[r]] = WHITE;
        }
        whiteTerritory += region.length;
      }
    }

    const blackTotal = blackStones + blackTerritory;
    const whiteTotal = Math.round((whiteStones + whiteTerritory + this.komi) * 10) / 10;
    const diff = Math.round((blackTotal - whiteTotal) * 10) / 10;
    const winner = diff >= 0 ? BLACK : WHITE;
    const margin = Math.abs(diff);

    return {
      black: { stones: blackStones, territory: blackTerritory, total: blackTotal },
      white: { stones: whiteStones, territory: whiteTerritory, komi: this.komi, total: whiteTotal },
      winner,
      margin,
      territoryMap,
    };
  }

  /**
   * Reconstructs exact board snapshot at `moveIndex` (0 = initial, history.length = current)
   * for instant replay scrubbing.
   */
  getPositionAt(moveIndex) {
    const target = Math.max(0, Math.min(this.history.length, Math.floor(moveIndex)));
    const board = new Uint8Array(this._initialBoard);
    const captures = { [BLACK]: 0, [WHITE]: 0 };
    let turn = this._initialTurn;
    let lastMove = null;

    for (let m = 0; m < target; m++) {
      const rec = this.history[m];
      if (!rec.pass) {
        board[rec.y * this.size + rec.x] = rec.color;
        for (let k = 0; k < rec.capturedIndices.length; k++) {
          board[rec.capturedIndices[k]] = EMPTY;
        }
        captures[rec.color] += rec.capturedIndices.length;
      }
      turn = opponent(rec.color);
      lastMove = {
        x: rec.x,
        y: rec.y,
        color: rec.color,
        pass: rec.pass,
        captured: rec.captured.map(p => ({ x: p.x, y: p.y })),
        moveNumber: rec.moveNumber,
      };
    }

    return {
      board,
      lastMove,
      captures,
      turn,
      moveNumber: target,
    };
  }

  serialize() {
    return {
      version: 1,
      size: this.size,
      komi: this.komi,
      handicap: this.handicap,
      board: Array.from(this.board),
      initialBoard: Array.from(this._initialBoard),
      initialTurn: this._initialTurn,
      initialHash: this._initialHash.toString(16),
      turn: this.turn,
      captures: { [BLACK]: this.captures[BLACK], [WHITE]: this.captures[WHITE] },
      koPoint: this.koPoint ? { x: this.koPoint.x, y: this.koPoint.y } : null,
      lastMove: this.lastMove
        ? {
            ...this.lastMove,
            captured: this.lastMove.captured ? this.lastMove.captured.map(p => ({ x: p.x, y: p.y })) : [],
          }
        : null,
      history: this.history.map(rec => ({
        x: rec.x,
        y: rec.y,
        color: rec.color,
        pass: rec.pass,
        captured: rec.captured.map(p => ({ x: p.x, y: p.y })),
        capturedIndices: rec.capturedIndices.slice(),
        prevKo: rec.prevKo ? { x: rec.prevKo.x, y: rec.prevKo.y } : null,
        prevHash: rec.prevHash.toString(16),
        hashAfter: rec.hashAfter.toString(16),
        prevTurn: rec.prevTurn,
        prevConsecutivePasses: rec.prevConsecutivePasses,
        prevPhase: rec.prevPhase,
        moveNumber: rec.moveNumber,
      })),
      consecutivePasses: this.consecutivePasses,
      phase: this.phase,
      deadStones: Array.from(this.deadStones),
      hash: this.hash.toString(16),
      positionHashes: Array.from(this.positionHashes, h => h.toString(16)),
    };
  }

  static deserialize(data) {
    const obj = typeof data === 'string' ? JSON.parse(data) : data;
    if (!obj || typeof obj.size !== 'number') {
      throw new TypeError('Invalid serialized GoGame payload');
    }
    const g = Object.create(GoGame.prototype);
    g.size = obj.size;
    g.komi = obj.komi;
    g.handicap = obj.handicap || 0;
    g._zobrist = getZobristTable(g.size);
    g.board = Uint8Array.from(obj.board);
    g._initialBoard = obj.initialBoard ? Uint8Array.from(obj.initialBoard) : new Uint8Array(g.board);
    g._initialTurn = obj.initialTurn || (g.handicap >= 2 ? WHITE : BLACK);
    g._initialHash = obj.initialHash
      ? BigInt('0x' + obj.initialHash)
      : computeBoardHash(g._initialBoard, g.size, g._zobrist);
    g.turn = obj.turn;
    g.captures = {
      [BLACK]: (obj.captures && (obj.captures[BLACK] ?? obj.captures['1'])) || 0,
      [WHITE]: (obj.captures && (obj.captures[WHITE] ?? obj.captures['2'])) || 0,
    };
    g.koPoint = obj.koPoint ? { x: obj.koPoint.x, y: obj.koPoint.y } : null;
    g.history = (obj.history || []).map(rec => ({
      x: rec.x,
      y: rec.y,
      color: rec.color,
      pass: Boolean(rec.pass),
      captured: (rec.captured || []).map(p => ({ x: p.x, y: p.y })),
      capturedIndices: (rec.capturedIndices || []).slice(),
      prevKo: rec.prevKo ? { x: rec.prevKo.x, y: rec.prevKo.y } : null,
      prevHash: BigInt('0x' + rec.prevHash),
      hashAfter: BigInt('0x' + rec.hashAfter),
      prevTurn: rec.prevTurn,
      prevConsecutivePasses: rec.prevConsecutivePasses || 0,
      prevPhase: rec.prevPhase || 'playing',
      moveNumber: rec.moveNumber,
    }));
    g.lastMove = obj.lastMove
      ? {
          ...obj.lastMove,
          captured: (obj.lastMove.captured || []).map(p => ({ x: p.x, y: p.y })),
        }
      : (g.history.length
          ? {
              x: g.history[g.history.length - 1].x,
              y: g.history[g.history.length - 1].y,
              color: g.history[g.history.length - 1].color,
              pass: g.history[g.history.length - 1].pass,
              captured: g.history[g.history.length - 1].captured.map(p => ({ x: p.x, y: p.y })),
              moveNumber: g.history[g.history.length - 1].moveNumber,
            }
          : null);
    g.consecutivePasses = obj.consecutivePasses || 0;
    g.phase = obj.phase || 'playing';
    g.deadStones = new Set(obj.deadStones || []);
    g.hash = obj.hash ? BigInt('0x' + obj.hash) : computeBoardHash(g.board, g.size, g._zobrist);
    if (Array.isArray(obj.positionHashes) && obj.positionHashes.length > 0) {
      g.positionHashes = new Set(obj.positionHashes.map(h => BigInt('0x' + h)));
    } else {
      g.positionHashes = new Set([g._initialHash, g.hash]);
      for (const rec of g.history) {
        g.positionHashes.add(rec.hashAfter);
      }
    }
    return g;
  }

  toSGF() {
    const coord = (x, y) => String.fromCharCode(97 + x) + String.fromCharCode(97 + y);
    const parts = [
      `GM[1]FF[4]CA[UTF-8]SZ[${this.size}]KM[${this.komi}]`,
    ];
    if (this.handicap >= 2) {
      parts.push(`HA[${this.handicap}]`);
    }

    // Encode setup stones present on _initialBoard
    const ab = [];
    const aw = [];
    for (let i = 0; i < this._initialBoard.length; i++) {
      const c = this._initialBoard[i];
      if (c === BLACK) {
        const p = this.xy(i);
        ab.push(`[${coord(p.x, p.y)}]`);
      } else if (c === WHITE) {
        const p = this.xy(i);
        aw.push(`[${coord(p.x, p.y)}]`);
      }
    }
    if (ab.length > 0) parts.push(`AB${ab.join('')}`);
    if (aw.length > 0) parts.push(`AW${aw.join('')}`);
    if (ab.length > 0 || aw.length > 0) {
      parts.push(`PL[${this._initialTurn === WHITE ? 'W' : 'B'}]`);
    }

    let sgf = `(;${parts.join('')}`;
    for (const rec of this.history) {
      const tag = rec.color === BLACK ? 'B' : 'W';
      if (rec.pass) {
        sgf += `;${tag}[]`;
      } else {
        sgf += `;${tag}[${coord(rec.x, rec.y)}]`;
      }
    }
    sgf += ')';
    return sgf;
  }

  static fromSGF(sgf) {
    if (typeof sgf !== 'string' || !sgf.includes('(')) {
      throw new SyntaxError('Invalid SGF string');
    }

    // Tokenize main line nodes (ignoring comments/branching outside first line).
    const nodes = [];
    let i = 0;
    const len = sgf.length;
    let current = null;
    let depth = 0;

    while (i < len) {
      const ch = sgf[i];
      if (ch === '(') {
        depth++;
        i++;
        continue;
      }
      if (ch === ')') {
        depth--;
        i++;
        if (depth === 0) break;
        continue;
      }
      if (depth !== 1) {
        i++;
        continue;
      }
      if (ch === ';') {
        current = [];
        nodes.push(current);
        i++;
        continue;
      }
      if (current && ch >= 'A' && ch <= 'Z') {
        let key = '';
        while (i < len && sgf[i] >= 'A' && sgf[i] <= 'Z') {
          key += sgf[i++];
        }
        const values = [];
        while (i < len) {
          while (i < len && /\s/.test(sgf[i])) i++;
          if (sgf[i] !== '[') break;
          i++; // skip '['
          let val = '';
          while (i < len && sgf[i] !== ']') {
            if (sgf[i] === '\\' && i + 1 < len) {
              val += sgf[i + 1];
              i += 2;
            } else {
              val += sgf[i++];
            }
          }
          if (sgf[i] === ']') i++;
          values.push(val);
        }
        current.push({ key, values });
        continue;
      }
      i++;
    }

    if (nodes.length === 0) {
      throw new SyntaxError('SGF contains no game nodes');
    }

    const root = nodes[0];
    let size = 9;
    let komi = undefined;
    let handicap = 0;
    const setupBlack = [];
    const setupWhite = [];
    let nextPlayer = null;

    const parseCoord = (v) => {
      if (!v || v.length !== 2) return null;
      const x = v.charCodeAt(0) - 97;
      const y = v.charCodeAt(1) - 97;
      if (x < 0 || y < 0) return null;
      return { x, y };
    };

    for (const prop of root) {
      const v0 = prop.values[0];
      if (prop.key === 'SZ' && v0) {
        const parsed = parseInt(v0, 10);
        if (Number.isInteger(parsed)) size = parsed;
      } else if (prop.key === 'KM' && v0 !== undefined) {
        const parsed = parseFloat(v0);
        if (!Number.isNaN(parsed)) komi = parsed;
      } else if (prop.key === 'HA' && v0 !== undefined) {
        const parsed = parseInt(v0, 10);
        if (Number.isInteger(parsed)) handicap = parsed;
      } else if (prop.key === 'AB') {
        for (const v of prop.values) {
          const p = parseCoord(v);
          if (p) setupBlack.push(p);
        }
      } else if (prop.key === 'AW') {
        for (const v of prop.values) {
          const p = parseCoord(v);
          if (p) setupWhite.push(p);
        }
      } else if (prop.key === 'PL' && v0) {
        nextPlayer = v0 === 'W' ? WHITE : BLACK;
      }
    }

    const hasExplicitSetup = setupBlack.length > 0 || setupWhite.length > 0;
    const game = new GoGame({
      size,
      komi,
      handicap: hasExplicitSetup ? 0 : handicap,
    });

    if (hasExplicitSetup) {
      game.handicap = handicap;
      for (const p of setupBlack) {
        if (game.inBounds(p.x, p.y)) game.board[game.idx(p.x, p.y)] = BLACK;
      }
      for (const p of setupWhite) {
        if (game.inBounds(p.x, p.y)) game.board[game.idx(p.x, p.y)] = WHITE;
      }
      if (nextPlayer) {
        game.turn = nextPlayer;
      } else if (handicap >= 2 || setupBlack.length > setupWhite.length) {
        game.turn = WHITE;
      }
      game.recomputeHash();
    }

    for (let nIdx = 0; nIdx < nodes.length; nIdx++) {
      for (const prop of nodes[nIdx]) {
        if (prop.key === 'B' || prop.key === 'W') {
          const color = prop.key === 'B' ? BLACK : WHITE;
          const v = prop.values[0] || '';
          if (v === '' || (size <= 19 && v === 'tt')) {
            game.pass(color);
          } else {
            const p = parseCoord(v);
            if (p && game.inBounds(p.x, p.y)) {
              game.play(p.x, p.y, color);
            }
          }
        }
      }
    }

    return game;
  }
}

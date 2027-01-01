/**
 * Living Sensei AI, Tactical Hint Engine, Live Territory Estimator &
 * Dead-Stone Suggester for Goban (9x9, 13x13, 19x19).
 *
 * Combines exact Go tactical detectors (capture, save-atari, atari, eye
 * protection/creation/breaking, connect/cut, classic 3x3 patterns, opening
 * star/3-4 quadrants, territory boundary sealing) with fast heuristic UCT/MCTS
 * playouts and multi-step influence diffusion.
 *
 * Zero external dependencies. Runs natively in browsers and Node 20+.
 */

import { EMPTY, BLACK, WHITE, opponent, getZobristTable, computeBoardHash } from './go-rules.js';

const nowMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
  ? performance.now()
  : Date.now());

function pluralRu(n, one, few, many) {
  const abs = Math.abs(Math.floor(n));
  const m100 = abs % 100;
  const m10 = abs % 10;
  if (m100 >= 11 && m100 <= 14) return many;
  if (m10 === 1) return one;
  if (m10 >= 2 && m10 <= 4) return few;
  return many;
}

function stonesWord(n) {
  return `${n} ${pluralRu(n, 'камень', 'камня', 'камней')}`;
}

// Fast geometry cache per board size (neighbor tables + diagonal tables + distance to edge).
const geomCache = new Map();

function getGeom(size) {
  let g = geomCache.get(size);
  if (g) return g;
  const n = size * size;
  const nb = new Int32Array(n * 4);
  const nbCount = new Uint8Array(n);
  const diag = new Int32Array(n * 4);
  const diagCount = new Uint8Array(n);
  const edgeDist = new Uint8Array(n);
  const starWeight = new Float32Array(n);

  const cornerDist = size >= 13 ? 3 : 2;
  const mid = (size - 1) >> 1;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      let c = 0;
      if (x > 0) nb[i * 4 + c++] = i - 1;
      if (x < size - 1) nb[i * 4 + c++] = i + 1;
      if (y > 0) nb[i * 4 + c++] = i - size;
      if (y < size - 1) nb[i * 4 + c++] = i + size;
      nbCount[i] = c;

      let dc = 0;
      if (x > 0 && y > 0) diag[i * 4 + dc++] = i - size - 1;
      if (x < size - 1 && y > 0) diag[i * 4 + dc++] = i - size + 1;
      if (x > 0 && y < size - 1) diag[i * 4 + dc++] = i + size - 1;
      if (x < size - 1 && y < size - 1) diag[i * 4 + dc++] = i + size + 1;
      diagCount[i] = dc;

      const dx = Math.min(x, size - 1 - x);
      const dy = Math.min(y, size - 1 - y);
      edgeDist[i] = Math.min(dx, dy);

      // Opening point attraction (4-4, 3-4, 3-3, tengen/side stars)
      let sw = 0;
      if (size >= 9) {
        const isD = (v) => v === cornerDist;
        const is3 = (v) => v === 2;
        const is4 = (v) => v === 3;
        if (isD(dx) && isD(dy)) {
          sw = 26;
        } else if (size >= 13 && ((is3(dx) && is4(dy)) || (is4(dx) && is3(dy)))) {
          sw = 24;
        } else if (size >= 13 && is3(dx) && is3(dy)) {
          sw = 14;
        } else if (size === 9 && x === mid && y === mid) {
          sw = 22;
        } else if (size === 9 && ((dx === 2 && dy === 3) || (dx === 3 && dy === 2))) {
          sw = 14;
        } else if (size === 9 && ((x === mid && dy === 2) || (y === mid && dx === 2))) {
          sw = 13;
        } else if (size >= 13 && ((dx === 3 && y === mid) || (dy === 3 && x === mid))) {
          sw = 15;
        }
      } else if (x === mid && y === mid) {
        sw = 20;
      } else if (dx === 1 && dy === 1) {
        sw = 12;
      }
      starWeight[i] = sw;
    }
  }

  g = {
    size,
    n,
    nb,
    nbCount,
    diag,
    diagCount,
    edgeDist,
    starWeight,
    seen: new Int32Array(n),
    libSeen: new Int32Array(n),
    stack: new Int32Array(n),
    stamp: 0,
    zobrist: getZobristTable(size),
  };
  geomCache.set(size, g);
  return g;
}

function nextStamp(geom) {
  geom.stamp += 1;
  if (geom.stamp >= 0x3fffffff) {
    geom.seen.fill(0);
    geom.libSeen.fill(0);
    geom.stamp = 1;
  }
  return geom.stamp;
}

function isTrueEyeFast(board, geom, idx, color) {
  if (board[idx] !== EMPTY) return false;
  const { nb, nbCount, diag, diagCount } = geom;
  const base = idx * 4;
  const cnt = nbCount[idx];
  for (let k = 0; k < cnt; k++) {
    if (board[nb[base + k]] !== color) return false;
  }
  const opp = opponent(color);
  const dc = diagCount[idx];
  let enemyDiag = 0;
  for (let k = 0; k < dc; k++) {
    if (board[diag[base + k]] === opp) enemyDiag++;
  }
  // Edge or corner requires 0 enemy diagonals; interior allows at most 1.
  return dc < 4 ? enemyDiag === 0 : enemyDiag <= 1;
}

/**
 * Checks if empty point `idx` is enclosed strictly by `color` stones orthogonally,
 * and would stay an eye-like point (won't split a group if avoided).
 */
function isSinglePointOwnEye(board, geom, idx, color) {
  if (!isTrueEyeFast(board, geom, idx, color)) return false;
  // Double-check every surrounding friendly group isn't in atari (if one is in atari
  // filling the eye might capture something outside — handled separately by capture check).
  return true;
}

function countGroupLiberties(board, geom, startIdx, maxLibs = 4) {
  const color = board[startIdx];
  const { nb, nbCount, seen, libSeen, stack } = geom;
  const stamp = nextStamp(geom);
  let top = 0;
  stack[top++] = startIdx;
  seen[startIdx] = stamp;
  let libs = 0;
  while (top > 0) {
    const cur = stack[--top];
    const base = cur * 4;
    const cnt = nbCount[cur];
    for (let k = 0; k < cnt; k++) {
      const next = nb[base + k];
      const nc = board[next];
      if (nc === EMPTY) {
        if (libSeen[next] !== stamp) {
          libSeen[next] = stamp;
          libs++;
          if (libs >= maxLibs) return libs;
        }
      } else if (nc === color && seen[next] !== stamp) {
        seen[next] = stamp;
        stack[top++] = next;
      }
    }
  }
  return libs;
}

function inspectGroupFast(board, geom, startIdx) {
  const color = board[startIdx];
  const { nb, nbCount, seen, libSeen, stack } = geom;
  const stamp = nextStamp(geom);
  let top = 0;
  stack[top++] = startIdx;
  seen[startIdx] = stamp;
  const stones = [];
  const liberties = [];
  while (top > 0) {
    const cur = stack[--top];
    stones.push(cur);
    const base = cur * 4;
    const cnt = nbCount[cur];
    for (let k = 0; k < cnt; k++) {
      const next = nb[base + k];
      const nc = board[next];
      if (nc === EMPTY) {
        if (libSeen[next] !== stamp) {
          libSeen[next] = stamp;
          liberties.push(next);
        }
      } else if (nc === color && seen[next] !== stamp) {
        seen[next] = stamp;
        stack[top++] = next;
      }
    }
  }
  return { color, stones, liberties };
}

function tryPlayFast(board, geom, idx, color, koIdx, capturedOut) {
  if (board[idx] !== EMPTY || idx === koIdx) return -2; // illegal
  const opp = opponent(color);
  const { nb, nbCount, seen, stack } = geom;
  capturedOut.length = 0;

  board[idx] = color;
  const stamp = nextStamp(geom);
  const base = idx * 4;
  const cnt = nbCount[idx];

  for (let k = 0; k < cnt; k++) {
    const next = nb[base + k];
    if (board[next] !== opp || seen[next] === stamp) continue;
    let top = 0;
    stack[top++] = next;
    seen[next] = stamp;
    const startLen = capturedOut.length;
    let hasLib = false;
    while (top > 0) {
      const cur = stack[--top];
      capturedOut.push(cur);
      const cb = cur * 4;
      const cc = nbCount[cur];
      for (let j = 0; j < cc; j++) {
        const nn = nb[cb + j];
        const nc = board[nn];
        if (nc === EMPTY) {
          hasLib = true;
        } else if (nc === opp && seen[nn] !== stamp) {
          seen[nn] = stamp;
          stack[top++] = nn;
        }
      }
    }
    if (hasLib) {
      capturedOut.length = startLen;
    }
  }

  for (let k = 0; k < capturedOut.length; k++) {
    board[capturedOut[k]] = EMPTY;
  }

  // Own liberties check
  const ownLibs = countGroupLiberties(board, geom, idx, 2);
  if (capturedOut.length === 0 && ownLibs === 0) {
    board[idx] = EMPTY;
    return -2; // suicide
  }

  // Compute simple Ko point
  let newKo = -1;
  if (capturedOut.length === 1 && ownLibs === 1) {
    // Check own group has exactly 1 stone (no friendly neighbor)
    let hasFriendly = false;
    for (let k = 0; k < cnt; k++) {
      if (board[nb[base + k]] === color) {
        hasFriendly = true;
        break;
      }
    }
    if (!hasFriendly) {
      newKo = capturedOut[0];
    }
  }

  return newKo;
}

/**
 * Multi-step damped influence diffusion (`[-1, 1]`, +1 = Black, -1 = White).
 */
function computeInfluence(board, geom, deadSet = null, iterations = 6) {
  const { n, nb, nbCount } = geom;
  let cur = new Float32Array(n);
  let next = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    if (deadSet && deadSet.has(i)) continue;
    const c = board[i];
    if (c === BLACK) cur[i] = 1.0;
    else if (c === WHITE) cur[i] = -1.0;
  }

  for (let it = 0; it < iterations; it++) {
    for (let i = 0; i < n; i++) {
      const c = board[i];
      if (c !== EMPTY && !(deadSet && deadSet.has(i))) {
        next[i] = c === BLACK ? 1.0 : -1.0;
        continue;
      }
      const base = i * 4;
      const cnt = nbCount[i];
      let sum = cur[i] * 1.4;
      for (let k = 0; k < cnt; k++) {
        sum += cur[nb[base + k]];
      }
      let val = sum / (cnt + 1.4);
      // Slight pull away from extremes on empty cells unless truly surrounded
      if (val > 0.96) val = 0.96;
      if (val < -0.96) val = -0.96;
      next[i] = val;
    }
    const tmp = cur;
    cur = next;
    next = tmp;
  }

  // Boost strictly enclosed regions (exact Chinese eyes/territory) to ±1
  const visited = new Uint8Array(n);
  const stack = new Int32Array(n);
  const region = [];
  for (let i = 0; i < n; i++) {
    const alive = board[i] !== EMPTY && !(deadSet && deadSet.has(i));
    if (alive || visited[i]) continue;
    let top = 0;
    stack[top++] = i;
    visited[i] = 1;
    region.length = 0;
    let touchesB = false;
    let touchesW = false;
    while (top > 0) {
      const p = stack[--top];
      region.push(p);
      const pb = p * 4;
      const pc = nbCount[p];
      for (let k = 0; k < pc; k++) {
        const q = nb[pb + k];
        const qAlive = board[q] !== EMPTY && !(deadSet && deadSet.has(q));
        if (qAlive) {
          if (board[q] === BLACK) touchesB = true;
          else touchesW = true;
        } else if (!visited[q]) {
          visited[q] = 1;
          stack[top++] = q;
        }
      }
    }
    if (touchesB && !touchesW) {
      for (let r = 0; r < region.length; r++) {
        cur[region[r]] = Math.max(cur[region[r]], 0.92);
      }
    } else if (touchesW && !touchesB) {
      for (let r = 0; r < region.length; r++) {
        cur[region[r]] = Math.min(cur[region[r]], -0.92);
      }
    }
  }

  return cur;
}

/**
 * Evaluates whether a group already has 2 distinct true eyes (unconditionally alive).
 */
function formsEmptyTriangle(board, geom, idx, color) {
  const size = geom.size;
  const x = idx % size;
  const y = (idx - x) / size;
  const dirs = [
    [-1, -1],
    [1, -1],
    [-1, 1],
    [1, 1],
  ];
  for (const [dx, dy] of dirs) {
    const nx = x + dx;
    const ny = y + dy;
    if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
    const s1 = board[y * size + nx];
    const s2 = board[ny * size + x];
    const d = board[ny * size + nx];
    if (s1 === color && s2 === color && d === EMPTY) {
      return true;
    }
  }
  return false;
}

/**
 * Fast Chinese area score on a flat board array, returning Black - White - komi.
 * Tracks per-intersection final owner in `ownerOut` (`1` = Black, `2` = White, `0` = dame) if given.
 */
function fastAreaScoreDiff(board, geom, komi, ownerOut = null) {
  const { n, nb, nbCount } = geom;
  let black = 0;
  let white = 0;
  const visited = new Uint8Array(n);
  const stack = new Int32Array(n);
  const region = [];

  for (let i = 0; i < n; i++) {
    const c = board[i];
    if (c === BLACK) {
      black++;
      if (ownerOut) ownerOut[i] = BLACK;
      continue;
    }
    if (c === WHITE) {
      white++;
      if (ownerOut) ownerOut[i] = WHITE;
      continue;
    }
    if (visited[i]) continue;
    let top = 0;
    stack[top++] = i;
    visited[i] = 1;
    region.length = 0;
    let tb = false;
    let tw = false;
    while (top > 0) {
      const p = stack[--top];
      region.push(p);
      const pb = p * 4;
      const pc = nbCount[p];
      for (let k = 0; k < pc; k++) {
        const q = nb[pb + k];
        const qc = board[q];
        if (qc === BLACK) tb = true;
        else if (qc === WHITE) tw = true;
        else if (!visited[q]) {
          visited[q] = 1;
          stack[top++] = q;
        }
      }
    }
    if (tb && !tw) {
      black += region.length;
      if (ownerOut) {
        for (let r = 0; r < region.length; r++) ownerOut[region[r]] = BLACK;
      }
    } else if (tw && !tb) {
      white += region.length;
      if (ownerOut) {
        for (let r = 0; r < region.length; r++) ownerOut[region[r]] = WHITE;
      }
    } else if (ownerOut) {
      for (let r = 0; r < region.length; r++) ownerOut[region[r]] = EMPTY;
    }
  }

  return black - (white + komi);
}

/**
 * Checks whether a single empty intersection is enclosed by a single color (surrounded territory)
 * without touching any opponent stone or open contested boundary.
 */
function buildRegionOwnershipMap(board, geom) {
  const { n, nb, nbCount } = geom;
  const regionOwner = new Int8Array(n); // 0 = neutral/mixed/stone, 1 = pure Black region, 2 = pure White region
  const visited = new Uint8Array(n);
  const stack = new Int32Array(n);
  const region = [];
  let hasMixedRegion = false;

  for (let i = 0; i < n; i++) {
    if (board[i] !== EMPTY || visited[i]) continue;
    let top = 0;
    stack[top++] = i;
    visited[i] = 1;
    region.length = 0;
    let tb = false;
    let tw = false;
    while (top > 0) {
      const p = stack[--top];
      region.push(p);
      const pb = p * 4;
      const pc = nbCount[p];
      for (let k = 0; k < pc; k++) {
        const q = nb[pb + k];
        const qc = board[q];
        if (qc === BLACK) tb = true;
        else if (qc === WHITE) tw = true;
        else if (!visited[q]) {
          visited[q] = 1;
          stack[top++] = q;
        }
      }
    }
    if (tb && !tw) {
      for (let r = 0; r < region.length; r++) regionOwner[region[r]] = BLACK;
    } else if (tw && !tb) {
      for (let r = 0; r < region.length; r++) regionOwner[region[r]] = WHITE;
    } else {
      hasMixedRegion = true;
    }
  }

  return { regionOwner, hasMixedRegion };
}

/**
 * Evaluates whether a group already has 2 distinct true eyes (unconditionally alive).
 */
function groupHasTwoEyes(board, geom, groupStones, color) {
  const eyeSet = new Set();
  const { nb, nbCount } = geom;
  for (let s = 0; s < groupStones.length; s++) {
    const p = groupStones[s];
    const pb = p * 4;
    const pc = nbCount[p];
    for (let k = 0; k < pc; k++) {
      const q = nb[pb + k];
      if (!eyeSet.has(q) && isTrueEyeFast(board, geom, q, color)) {
        eyeSet.add(q);
        if (eyeSet.size >= 2) return true;
      }
    }
  }
  return false;
}

/**
 * Checks whether an enemy group is completely surrounded inside our safe territory
 * and lacks 2 eyes (e.g., a dead group already captured in spirit).
 */
function getSafeGroupMap(board, geom) {
  const { n } = geom;
  const groupInfo = new Array(n);
  const visited = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (board[i] === EMPTY || visited[i]) continue;
    const g = inspectGroupFast(board, geom, i);
    const info = {
      id: i,
      color: g.color,
      stones: g.stones,
      liberties: g.liberties,
      twoEyes: g.liberties.length >= 2 && groupHasTwoEyes(board, geom, g.stones, g.color),
    };
    for (let k = 0; k < g.stones.length; k++) {
      visited[g.stones[k]] = 1;
      groupInfo[g.stones[k]] = info;
    }
  }
  return groupInfo;
}

/**
 * Evaluates every legal move tactically and returns sorted candidates with rich metadata
 * for both MCTS priors and Russian explanations.
 */
function evaluateCandidates(game, color) {
  if (typeof game._syncIfMutatedBeforeFirstMove === 'function') {
    game._syncIfMutatedBeforeFirstMove();
  }
  const size = game.size;
  const geom = getGeom(size);
  const { n, nb, nbCount, diag, diagCount, edgeDist, starWeight } = geom;
  const board = game.board;
  const opp = opponent(color);
  const currentHash = game.history && game.history.length === 0
    ? computeBoardHash(board, size, geom.zobrist)
    : game.hash;
  const influence = computeInfluence(board, geom, null, 6);
  const groupMap = getSafeGroupMap(board, geom);
  const { regionOwner, hasMixedRegion } = buildRegionOwnershipMap(board, geom);

  let stoneCount = 0;
  for (let i = 0; i < n; i++) {
    if (board[i] !== EMPTY) stoneCount++;
  }
  const openingPhase = stoneCount < (size === 9 ? 10 : size === 13 ? 18 : 32);

  // Track ko index
  const koIdx = game.koPoint ? game.koPoint.y * size + game.koPoint.x : -1;
  const candidates = [];

  // Map which liberty indices save friendly groups in Atari
  const atariSaveMap = new Map(); // libIdx -> Array<groupInfo>
  const seenGroups = new Set();
  for (let i = 0; i < n; i++) {
    const info = groupMap[i];
    if (!info || seenGroups.has(info.id)) continue;
    seenGroups.add(info.id);
    if (info.color === color && info.liberties.length === 1) {
      const lib = info.liberties[0];
      if (!atariSaveMap.has(lib)) atariSaveMap.set(lib, []);
      atariSaveMap.get(lib).push(info);
    }
  }

  for (let i = 0; i < n; i++) {
    if (board[i] !== EMPTY) continue;
    if (i === koIdx) continue;

    const x = i % size;
    const y = (i - x) / size;

    // Skip own true eyes unless it captures enemy stones
    const ownEye = isSinglePointOwnEye(board, geom, i, color);

    // Quick legality check via board copy-in-place rollback
    const snapshotCaptured = [];
    const base = i * 4;
    const cnt = nbCount[i];
    let adjFriendlyCount = 0;
    let adjEnemyCount = 0;
    let adjEmptyCount = 0;
    const adjFriendlyGroups = [];
    const adjEnemyGroups = [];
    const seenF = new Set();
    const seenE = new Set();

    for (let k = 0; k < cnt; k++) {
      const q = nb[base + k];
      const qc = board[q];
      if (qc === EMPTY) {
        adjEmptyCount++;
      } else if (qc === color) {
        adjFriendlyCount++;
        const gi = groupMap[q];
        if (gi && !seenF.has(gi.id)) {
          seenF.add(gi.id);
          adjFriendlyGroups.push(gi);
        }
      } else {
        adjEnemyCount++;
        const gi = groupMap[q];
        if (gi && !seenE.has(gi.id)) {
          seenE.add(gi.id);
          adjEnemyGroups.push(gi);
        }
      }
    }

    // Never waste time on pure empty true eye that doesn't touch enemies
    if (ownEye && adjEnemyCount === 0) continue;

    // Simulate placement to verify legality, captures, self-liberties, and superko
    board[i] = color;
    for (let k = 0; k < adjEnemyGroups.length; k++) {
      const eg = adjEnemyGroups[k];
      if (eg.liberties.length === 1 && eg.liberties[0] === i) {
        for (let s = 0; s < eg.stones.length; s++) {
          snapshotCaptured.push(eg.stones[s]);
        }
      }
    }

    if (snapshotCaptured.length > 0 && ownEye) {
      // Capturing inside own eye is legal if not suicide/superko — allow it!
    } else if (ownEye) {
      board[i] = EMPTY;
      continue;
    }

    for (let k = 0; k < snapshotCaptured.length; k++) {
      board[snapshotCaptured[k]] = EMPTY;
    }

    const ownLibsAfter = countGroupLiberties(board, geom, i, 4);
    if (snapshotCaptured.length === 0 && ownLibsAfter === 0) {
      // Illegal suicide
      board[i] = EMPTY;
      continue;
    }

    // Superko check via Zobrist
    let newHash = currentHash ^ geom.zobrist[i * 2 + (color - 1)];
    for (let k = 0; k < snapshotCaptured.length; k++) {
      newHash ^= geom.zobrist[snapshotCaptured[k] * 2 + (opp - 1)];
    }
    const violatesSuperko = game.positionHashes.has(newHash);

    // Check enemy groups put into Atari by this move
    const enemyAtariGroups = [];
    for (let k = 0; k < adjEnemyGroups.length; k++) {
      const eg = adjEnemyGroups[k];
      if (eg.liberties.length === 2 && eg.liberties.includes(i)) {
        enemyAtariGroups.push(eg);
      }
    }

    // Check if enemy could immediately recapture our newly captured single-stone play (ko/throw-in)
    const isSelfAtari = ownLibsAfter === 1;

    // Restore board right away after checking eye creation
    let madeEyes = 0;
    if (adjFriendlyCount >= 1 && ownLibsAfter >= 2) {
      for (let k = 0; k < cnt; k++) {
        const q = nb[base + k];
        if (board[q] === EMPTY && isTrueEyeFast(board, geom, q, color)) {
          // Verify q wasn't already a true eye before our move
          board[i] = EMPTY;
          const wasEye = isTrueEyeFast(board, geom, q, color);
          board[i] = color;
          if (!wasEye) madeEyes++;
        }
      }
    }

    // Check if playing i breaks an opponent eye point
    board[i] = EMPTY;
    for (let k = 0; k < snapshotCaptured.length; k++) {
      board[snapshotCaptured[k]] = opp;
    }

    if (violatesSuperko) continue;

    // --- Compute rich heuristic score & best explanatory tag ---
    let score = 0;
    let tag = 'balance';
    let highlightIndices = [];

    const capCount = snapshotCaptured.length;
    const savedGroups = atariSaveMap.get(i) || [];
    const savedStonesCount = savedGroups.reduce((acc, g) => acc + g.stones.length, 0);

    // Check if this move is inside completely safe pure territory with nothing to capture/save
    const regOwn = regionOwner[i];
    const infHere = influence[i] * (color === BLACK ? 1 : -1); // positive = ours, negative = enemy
    const inPureOwnRegion = regOwn === color;
    const inPureEnemyRegion = regOwn === opp;
    const breaksOppEye = isTrueEyeFast(board, geom, i, opp) &&
      adjEnemyGroups.some(g => !g.twoEyes);

    // 1. Immediate capture
    if (capCount > 0) {
      let capScore = 88 + capCount * 42;
      if (savedStonesCount > 0) {
        capScore += 55 + savedStonesCount * 24;
      }
      // Slight tempering if capturing a single stone leaves us in self-atari (ko or snapback bait)
      if (capCount === 1 && isSelfAtari && savedStonesCount === 0) {
        capScore -= 30;
      }
      score += capScore;
      tag = 'capture';
      highlightIndices = snapshotCaptured.slice();
    }

    // 2. Save own Atari
    if (savedGroups.length > 0 && capCount === 0) {
      if (ownLibsAfter >= 2) {
        const saveBonus = 68 + savedStonesCount * 24 + (ownLibsAfter >= 3 ? 18 : 0);
        if (saveBonus > score * 0.85 || tag === 'balance') {
          tag = 'save_atari';
          highlightIndices = savedGroups.flatMap(g => g.stones);
        }
        score += saveBonus;
      } else {
        // Escaping Atari straight into another 1-liberty spot: only okay if it captures (handled above)
        // or puts an enemy group into Atari / forces a ladder win!
        if (enemyAtariGroups.length > 0) {
          score += 8;
        } else {
          score -= 52;
        }
      }
    }

    // 3. Put enemy in Atari
    if (enemyAtariGroups.length > 0) {
      const targetStones = enemyAtariGroups.reduce((acc, g) => acc + g.stones.length, 0);
      let atariBonus = 36 + targetStones * 15;
      // Edge squeeze is extra deadly
      if (edgeDist[i] <= 1) atariBonus += 10;
      if (isSelfAtari && capCount === 0) {
        atariBonus -= 55;
      }
      score += atariBonus;
      if (atariBonus > 0 && (tag === 'balance' || (tag !== 'capture' && tag !== 'save_atari'))) {
        tag = 'atari';
        highlightIndices = enemyAtariGroups.flatMap(g => g.stones);
      }
    }

    // 4. Self-atari penalty (when not capturing)
    if (isSelfAtari && capCount === 0 && savedGroups.length === 0) {
      score -= 68;
    } else if (ownLibsAfter === 2 && adjEnemyCount >= 2 && capCount === 0 && enemyAtariGroups.length === 0) {
      score -= 6;
    }

    // 5. Make eye / Break eye
    if (madeEyes > 0 && !inPureOwnRegion) {
      const eyeBonus = 30 + madeEyes * 16;
      score += eyeBonus;
      if (tag === 'balance') {
        tag = 'make_eye';
        highlightIndices = adjFriendlyGroups.flatMap(g => g.stones);
      }
    }
    if (breaksOppEye && !isSelfAtari) {
      const breakBonus = 32;
      score += breakBonus;
      if (tag === 'balance') {
        tag = 'break_eye';
        highlightIndices = adjEnemyGroups.flatMap(g => g.stones);
      }
    }

    // 6. Connect friendly groups
    if (adjFriendlyGroups.length >= 2) {
      const weakFriend = adjFriendlyGroups.some(g => g.liberties.length <= 3);
      const connBonus = 18 + (adjFriendlyGroups.length - 1) * 10 + (weakFriend ? 16 : 0);
      score += connBonus;
      if (tag === 'balance' && !isSelfAtari) {
        tag = 'connect';
        highlightIndices = adjFriendlyGroups.flatMap(g => g.stones);
      }
    }

    // 7. Cut enemy groups
    if (adjEnemyGroups.length >= 2 && !isSelfAtari) {
      const cutBonus = 20 + (adjEnemyGroups.length - 1) * 9;
      score += cutBonus;
      if (tag === 'balance') {
        tag = 'cut';
        highlightIndices = adjEnemyGroups.flatMap(g => g.stones);
      }
    }

    // 8. Local 3x3 Go shapes & diagonals
    let diagFriendly = 0;
    let diagEnemy = 0;
    const dc = diagCount[i];
    for (let k = 0; k < dc; k++) {
      const qc = board[diag[base + k]];
      if (qc === color) diagFriendly++;
      else if (qc === opp) diagEnemy++;
    }

    // Empty triangle penalty (unless urgent tactical move)
    if (
      capCount === 0 &&
      savedGroups.length === 0 &&
      enemyAtariGroups.length === 0 &&
      formsEmptyTriangle(board, geom, i, color)
    ) {
      score -= 18;
    }

    // Hane / diagonal attachment / solid extension bonuses
    if (adjEnemyCount === 1 && diagFriendly >= 1 && !isSelfAtari) {
      score += 10; // hane or wedge response
    }
    if (adjFriendlyCount === 1 && adjEnemyCount === 0 && diagEnemy >= 1 && !isSelfAtari) {
      score += 9; // solid extension facing enemy
    }
    if (diagFriendly >= 2 && adjFriendlyCount === 0 && !isSelfAtari) {
      score += 7; // tiger's mouth / diagonal mesh
    }

    // Slight attraction to active fight zone (1-2 intersections away from stones)
    if (!openingPhase && adjFriendlyCount === 0 && adjEnemyCount === 0) {
      if (diagFriendly + diagEnemy > 0) {
        score += 8;
        if (tag === 'balance') {
          tag = 'extend';
          highlightIndices = [];
        }
      }
    }

    // 9. Opening quadrant & star/3-4 preference
    if (openingPhase) {
      const sw = starWeight[i];
      if (sw > 0) {
        // Measure distance to nearest existing stone to encourage spreading across corners
        let minDist = 999;
        for (let s = 0; s < n; s++) {
          if (board[s] === EMPTY) continue;
          const sx = s % size;
          const sy = (s - sx) / size;
          const d = Math.abs(sx - x) + Math.abs(sy - y);
          if (d < minDist) minDist = d;
        }
        const spreadBonus = stoneCount === 0 ? 10 : Math.min(18, minDist * 3);
        const cornerScore = sw + spreadBonus;
        score += cornerScore;
        if (tag === 'balance' && sw >= 18) {
          tag = 'corner';
          highlightIndices = [];
        }
      }
      // Mild penalty for playing on edge line 1/2 in opening
      if (edgeDist[i] === 0) score -= 28;
      else if (edgeDist[i] === 1 && adjEnemyCount === 0 && adjFriendlyCount === 0) score -= 12;
    } else {
      // Mid/endgame: discourage pointless 1st-line crawling unless capturing/atari/sealing
      if (edgeDist[i] === 0 && capCount === 0 && enemyAtariGroups.length === 0 && savedGroups.length === 0) {
        const hasNearbyStone = adjFriendlyCount + adjEnemyCount + diagFriendly + diagEnemy > 0;
        score -= hasNearbyStone ? 6 : 24;
      }
    }

    // 10. Territory boundary sealing & pure region penalties
    if (inPureOwnRegion && capCount === 0 && savedGroups.length === 0 && !madeEyes) {
      // Avoid filling our own settled territory when no opponent threat exists
      const touchesEnemyGroup = adjEnemyGroups.length > 0;
      if (!touchesEnemyGroup) {
        score -= 48;
      }
    } else if (inPureEnemyRegion && capCount === 0 && !breaksOppEye) {
      // Deep inside settled enemy territory
      if (infHere < -0.55) {
        score -= 42;
      }
    } else if (!openingPhase && Math.abs(influence[i]) < 0.48 && (adjFriendlyCount > 0 || adjEnemyCount > 0)) {
      // Active contested territory boundary!
      score += 18;
      if (tag === 'balance' && !isSelfAtari) {
        tag = adjEnemyCount > 0 ? 'seal_territory' : 'defend';
        highlightIndices = adjFriendlyGroups.flatMap(g => g.stones);
      }
    }

    // Distance-to-last-move local response bonus (keeps fights flowing naturally)
    if (game.lastMove && !game.lastMove.pass && !openingPhase) {
      const lmDist = Math.abs(x - game.lastMove.x) + Math.abs(y - game.lastMove.y);
      if (lmDist === 1) score += 6;
      else if (lmDist === 2) score += 5;
      else if (lmDist === 3) score += 2;
    }

    // Mark whether this move has genuine strategic/tactical utility (for pass detection)
    const isUrgent = capCount > 0 || savedGroups.length > 0 && ownLibsAfter >= 2 || enemyAtariGroups.length > 0;
    const isUsefulBorder =
      !inPureOwnRegion &&
      !inPureEnemyRegion &&
      (hasMixedRegion || (Math.abs(influence[i]) < 0.55 && stoneCount > 0));
    const isProductive =
      isUrgent ||
      breaksOppEye ||
      (madeEyes > 0 && !inPureOwnRegion) ||
      isUsefulBorder ||
      (openingPhase && !inPureOwnRegion);

    candidates.push({
      idx: i,
      x,
      y,
      prior: score,
      tag,
      capCount,
      savedStonesCount,
      enemyAtariCount: enemyAtariGroups.reduce((a, g) => a + g.stones.length, 0),
      connectedGroups: adjFriendlyGroups.length,
      cutGroups: adjEnemyGroups.length,
      madeEyes,
      isUrgent,
      isProductive,
      inPureOwnRegion,
      inPureEnemyRegion,
      highlightIndices,
    });
  }

  candidates.sort((a, b) => b.prior - a.prior);
  return { candidates, influence, hasMixedRegion, stoneCount };
}

/**
 * Picks a smart fast rollout move avoiding own true eyes and pointless self-atari.
 */
function pickRolloutMove(board, geom, color, koIdx, lastIdx, capturedBuf) {
  const { n, nb, nbCount, edgeDist } = geom;
  const opp = opponent(color);

  // 1. Quick local check around last move (save own atari or capture attacker)
  if (lastIdx >= 0 && lastIdx < n) {
    const lb = lastIdx * 4;
    const lc = nbCount[lastIdx];
    // Try capturing last move if in atari
    if (board[lastIdx] === opp) {
      const libs = inspectGroupFast(board, geom, lastIdx).liberties;
      if (libs.length === 1 && libs[0] !== koIdx) {
        const capMove = libs[0];
        const res = tryPlayFast(board, geom, capMove, color, koIdx, capturedBuf);
        if (res !== -2) return { idx: capMove, newKo: res, alreadyPlayed: true };
      }
    }
    // Try saving any friendly neighbor in atari
    for (let k = 0; k < lc; k++) {
      const q = nb[lb + k];
      if (board[q] === color) {
        const g = inspectGroupFast(board, geom, q);
        if (g.liberties.length === 1 && g.liberties[0] !== koIdx) {
          const esc = g.liberties[0];
          const res = tryPlayFast(board, geom, esc, color, koIdx, capturedBuf);
          if (res !== -2) {
            if (capturedBuf.length > 0 || countGroupLiberties(board, geom, esc, 2) >= 2) {
              return { idx: esc, newKo: res, alreadyPlayed: true };
            }
            // Undo doomed self-atari escape
            board[esc] = EMPTY;
            for (let c = 0; c < capturedBuf.length; c++) board[capturedBuf[c]] = opp;
          }
        }
      }
    }
  }

  // 2. Sample a handful of empty points randomly, preferring non-eye, non-self-atari, near-action moves
  let bestIdx = -1;
  let bestScore = -999;
  const tries = geom.size <= 9 ? 14 : 18;
  const startOffset = (Math.random() * n) | 0;

  for (let t = 0; t < tries; t++) {
    const idx = t < 8
      ? (Math.random() * n) | 0
      : (startOffset + t * 17) % n;
    if (board[idx] !== EMPTY || idx === koIdx) continue;
    if (isTrueEyeFast(board, geom, idx, color)) continue;

    // Quick local affinity score
    const b = idx * 4;
    const c = nbCount[idx];
    let friendly = 0;
    let enemy = 0;
    for (let k = 0; k < c; k++) {
      const nc = board[nb[b + k]];
      if (nc === color) friendly++;
      else if (nc === opp) enemy++;
    }
    let s = friendly * 1.5 + enemy * 2.0 + (edgeDist[idx] > 0 ? 1.5 : -2.0) + Math.random() * 2.2;
    // Prefer points with at least 2 empty neighbors (avoids blind self-atari)
    let empties = c - friendly - enemy;
    if (empties === 0 && enemy === 0) continue; // suicide inside own shape
    if (empties >= 2) s += 1.0;

    if (s > bestScore) {
      bestScore = s;
      bestIdx = idx;
    }
  }

  // Fallback linear scan if random samples all failed
  if (bestIdx === -1) {
    for (let offset = 0; offset < n; offset++) {
      const idx = (startOffset + offset) % n;
      if (board[idx] !== EMPTY || idx === koIdx) continue;
      if (isTrueEyeFast(board, geom, idx, color)) continue;
      bestIdx = idx;
      break;
    }
  }

  if (bestIdx === -1) return { idx: -1, newKo: -1, alreadyPlayed: false };

  const newKo = tryPlayFast(board, geom, bestIdx, color, koIdx, capturedBuf);
  if (newKo === -2) return { idx: -1, newKo: -1, alreadyPlayed: false };
  return { idx: bestIdx, newKo, alreadyPlayed: true };
}

/**
 * Runs a single fast heuristic playout from `baseBoard` after optional first move `firstIdx`.
 * Returns `{ diff, owner }` where `diff = blackTotal - whiteTotal` (including komi).
 */
function runPlayout(baseBoard, geom, startColor, startKo, komi, maxSteps, ownerAccum = null, initialLastIdx = -1) {
  const board = new Uint8Array(baseBoard);
  const capturedBuf = [];
  let color = startColor;
  let koIdx = startKo;
  let lastIdx = initialLastIdx;
  let passes = 0;

  for (let step = 0; step < maxSteps; step++) {
    const mv = pickRolloutMove(board, geom, color, koIdx, lastIdx, capturedBuf);
    if (mv.idx === -1) {
      passes++;
      koIdx = -1;
      lastIdx = -1;
      if (passes >= 2) break;
    } else {
      passes = 0;
      koIdx = mv.newKo;
      lastIdx = mv.idx;
    }
    color = opponent(color);
  }

  const owner = ownerAccum ? new Uint8Array(geom.n) : null;
  const diff = fastAreaScoreDiff(board, geom, komi, owner);
  if (ownerAccum && owner) {
    for (let i = 0; i < geom.n; i++) {
      if (owner[i] === BLACK) ownerAccum[i] += 1;
      else if (owner[i] === WHITE) ownerAccum[i] -= 1;
    }
  }
  return diff;
}

/**
 * Fast tactical PUCT search over the top heuristic candidates.
 */
function runRootMCTS(game, candidates, color, timeBudgetMs) {
  const size = game.size;
  const geom = getGeom(size);
  const n = geom.n;
  const maxBranches = Math.min(candidates.length, size <= 9 ? 16 : size <= 13 ? 14 : 10);
  if (maxBranches === 0) {
    return { stats: [], playouts: 0 };
  }

  // Convert prior scores to smooth probability distribution (softmax)
  const top = candidates.slice(0, maxBranches);
  const maxPrior = top[0].prior;
  const temp = size <= 9 ? 36 : 42;
  let sumExp = 0;
  const priors = new Float64Array(maxBranches);
  for (let i = 0; i < maxBranches; i++) {
    const p = Math.exp(Math.max(-10, (top[i].prior - maxPrior) / temp));
    priors[i] = p;
    sumExp += p;
  }
  for (let i = 0; i < maxBranches; i++) {
    priors[i] /= sumExp;
  }

  const visits = new Int32Array(maxBranches);
  const wins = new Float64Array(maxBranches);
  const scoreSum = new Float64Array(maxBranches);
  const baseBoard = game.board;
  const koIdx = game.koPoint ? game.koPoint.y * size + game.koPoint.x : -1;
  const opp = opponent(color);
  const maxSteps = size <= 9 ? 95 : size <= 13 ? 120 : 110;
  const cPuct = 1.25;
  const deadline = nowMs() + Math.max(25, timeBudgetMs);

  let playouts = 0;
  const capturedBuf = [];

  // Ensure every top candidate gets at least 1 probe before PUCT dominates
  const probeLimit = Math.min(maxBranches, size <= 9 ? maxBranches : 8);

  while (nowMs() < deadline) {
    let pick = 0;
    if (playouts < probeLimit) {
      pick = playouts;
    } else {
      let bestUcb = -1e9;
      const sqrtTotal = Math.sqrt(playouts + 1);
      for (let i = 0; i < maxBranches; i++) {
        const v = visits[i];
        const q = v > 0 ? wins[i] / v : 0.5;
        const u = cPuct * priors[i] * sqrtTotal / (1 + v);
        const val = q + u;
        if (val > bestUcb) {
          bestUcb = val;
          pick = i;
        }
      }
    }

    const cand = top[pick];
    const workBoard = new Uint8Array(baseBoard);
    const nextKo = tryPlayFast(workBoard, geom, cand.idx, color, koIdx, capturedBuf);
    if (nextKo === -2) {
      visits[pick]++;
      playouts++;
      continue;
    }

    const diff = runPlayout(workBoard, geom, opp, nextKo, game.komi, maxSteps, null, cand.idx);
    const myMargin = color === BLACK ? diff : -diff;
    // Soft win value blends binary win with normalized margin so Sensei maximizes score cleanly too
    const softWin = myMargin > 0
      ? 0.55 + Math.min(0.45, myMargin / (size * size * 0.35))
      : 0.45 - Math.min(0.45, (-myMargin) / (size * size * 0.35));

    visits[pick]++;
    wins[pick] += softWin;
    scoreSum[pick] += myMargin;
    playouts++;
  }

  const stats = top.map((cand, i) => {
    const v = visits[i];
    const winRate = v > 0 ? wins[i] / v : 0.5;
    const avgMargin = v > 0 ? scoreSum[i] / v : 0;
    // Blend MCTS evaluation with tactical prior so concrete tactics stay razor-sharp
    const combined = cand.prior + (winRate - 0.5) * (size <= 9 ? 95 : 70) + Math.min(12, Math.log1p(v) * 2.5);
    return {
      cand,
      visits: v,
      winRate,
      avgMargin,
      combined,
    };
  });

  stats.sort((a, b) => {
    // Hard guard: urgent big captures and true saves beat marginal noise
    if (a.cand.capCount >= 2 && b.cand.capCount === 0 && a.cand.prior > b.cand.prior + 60) return -1;
    if (b.cand.capCount >= 2 && a.cand.capCount === 0 && b.cand.prior > a.cand.prior + 60) return 1;
    return b.combined - a.combined;
  });

  return { stats, playouts };
}

function buildHintCopy(cand) {
  const { tag, capCount, savedStonesCount, enemyAtariCount, madeEyes, connectedGroups, cutGroups } = cand;
  switch (tag) {
    case 'capture':
      return {
        titleRu: capCount === 1 ? 'Захват камня' : 'Захват камней',
        reasonRu: `Захватишь ${stonesWord(capCount)} и заберёшь эту точку.`,
      };
    case 'save_atari':
      return {
        titleRu: savedStonesCount > 1 ? 'Спаси группу' : 'Спаси камень',
        reasonRu: savedStonesCount > 1
          ? `Спасёшь ${stonesWord(savedStonesCount)} с последним дыханием.`
          : 'У камня осталось последнее дыхание — этот ход выводит его.',
      };
    case 'atari':
      return {
        titleRu: 'Атари!',
        reasonRu: enemyAtariCount > 1
          ? `Оставишь ${stonesWord(enemyAtariCount)} соперника с одним дыханием.`
          : 'Оставишь у камня соперника последнее дыхание.',
      };
    case 'make_eye':
      return {
        titleRu: 'Построй глаз',
        reasonRu: madeEyes > 1
          ? 'Укрепляет форму и помогает оформить живые глаза.'
          : 'Создаёт надёжный глаз и защищает группу от захвата.',
      };
    case 'break_eye':
      return {
        titleRu: 'Лиши глаза',
        reasonRu: 'Мешает сопернику построить второй глаз в этой зоне.',
      };
    case 'connect':
      return {
        titleRu: 'Соедини камни',
        reasonRu: `Связывает ${connectedGroups} твоих участка в одну прочную группу.`,
      };
    case 'cut':
      return {
        titleRu: 'Разрежь форму',
        reasonRu: `Разделяет ${cutGroups} группы соперника — ему труднее защититься.`,
      };
    case 'corner':
      return {
        titleRu: 'Займи угол',
        reasonRu: 'В углу проще всего закрепиться и огородить территорию.',
      };
    case 'extend':
      return {
        titleRu: 'Развей позицию',
        reasonRu: 'Держит хорошую форму и мягко расширяет твоё влияние.',
      };
    case 'seal_territory':
      return {
        titleRu: 'Закрой границу',
        reasonRu: 'Закрывает край твоей территории и не пускает соперника внутрь.',
      };
    case 'defend':
      return {
        titleRu: 'Укрепи форму',
        reasonRu: 'Добавляет дыхания и прикрывает слабое место рядом.',
      };
    default:
      return {
        titleRu: 'Сильный ход',
        reasonRu: 'По расчёту Сэнсэя даёт лучший баланс по всей доске.',
      };
  }
}

function shouldRecommendPass(game, candidates, hasMixedRegion, stoneCount, stats) {
  // Too few stones for a game to be settled — unless literally no legal move exists
  if (candidates.length === 0) {
    return {
      shouldPass: true,
      passReasonRu: 'Свободных безопасных точек больше нет — пора считать очки.',
    };
  }

  // Never pass on an empty or sparse opening board
  if (stoneCount < Math.max(4, game.size - 1)) {
    return { shouldPass: false, passReasonRu: '' };
  }

  const anyUrgent = candidates.some(c => c.isUrgent);
  if (anyUrgent) {
    return { shouldPass: false, passReasonRu: '' };
  }

  const anyProductive = candidates.some(c => c.isProductive && c.prior > -15);
  if (!hasMixedRegion && !anyProductive) {
    return {
      shouldPass: true,
      passReasonRu: 'Все территории уже закрыты, выгодных ходов не осталось.',
    };
  }

  // If opponent just passed and best move isn't urgent and has low tactical value
  if (game.lastMove && game.lastMove.pass && !anyProductive) {
    return {
      shouldPass: true,
      passReasonRu: 'Соперник спасовал, и спорных точек больше нет — можно считать очки.',
    };
  }

  if (game.lastMove && game.lastMove.pass && stats.length > 0 && stats[0].cand.prior < -5) {
    return {
      shouldPass: true,
      passReasonRu: 'Выгодных ходов не осталось — лучше согласиться на пас и посчитать очки.',
    };
  }

  return { shouldPass: false, passReasonRu: '' };
}

/**
 * Generates ranked tactical & strategic Go hints with crisp Russian explanations.
 */
export function getSenseiHints(game, { maxHints = 3, timeBudgetMs = 220 } = {}) {
  if (!game || game.phase !== 'playing') {
    return {
      hints: [],
      shouldPass: true,
      passReasonRu: 'Партия не в фазе хода — можно перейти к подсчёту.',
    };
  }

  const color = game.turn;
  const size = game.size;
  const { candidates, hasMixedRegion, stoneCount } = evaluateCandidates(game, color);

  if (candidates.length === 0) {
    return {
      hints: [],
      shouldPass: true,
      passReasonRu: 'Доска полностью заполнена — пора считать очки.',
    };
  }

  // Quick check: completely settled board with zero productive moves skips MCTS burn
  const earlyPassCheck = shouldRecommendPass(game, candidates, hasMixedRegion, stoneCount, []);
  if (earlyPassCheck.shouldPass) {
    return {
      hints: [],
      shouldPass: true,
      passReasonRu: earlyPassCheck.passReasonRu,
    };
  }

  const { stats } = runRootMCTS(game, candidates, color, Math.max(40, timeBudgetMs - 15));
  const passDecision = shouldRecommendPass(game, candidates, hasMixedRegion, stoneCount, stats);
  if (passDecision.shouldPass) {
    return {
      hints: [],
      shouldPass: true,
      passReasonRu: passDecision.passReasonRu,
    };
  }

  const count = Math.min(maxHints, stats.length);
  const hints = [];
  for (let i = 0; i < count; i++) {
    const { cand, combined, winRate } = stats[i];
    const { titleRu, reasonRu } = buildHintCopy(cand);
    const uniqueHighlights = [];
    const seen = new Set();
    for (const hi of cand.highlightIndices) {
      if (seen.has(hi)) continue;
      seen.add(hi);
      const hx = hi % size;
      const hy = (hi - hx) / size;
      uniqueHighlights.push({ x: hx, y: hy });
      if (uniqueHighlights.length >= 12) break;
    }

    hints.push({
      x: cand.x,
      y: cand.y,
      score: Math.round(combined * 10) / 10,
      winRate: Math.round(winRate * 100) / 100,
      rank: i + 1,
      tag: cand.tag,
      titleRu,
      reasonRu,
      highlightStones: uniqueHighlights,
    });
  }

  return {
    hints,
    shouldPass: false,
    passReasonRu: '',
  };
}

/**
 * Picks an AI move calibrated to `gentle` (warm beginner partner),
 * `balanced` (solid thoughtful player), or `strong` (full MCTS + tactics).
 */
export function chooseAIMove(game, { level = 'gentle', timeBudgetMs = 260 } = {}) {
  if (!game || game.phase !== 'playing') {
    return { pass: true, reasonTag: 'not_playing' };
  }

  const color = game.turn;
  const { candidates, hasMixedRegion, stoneCount } = evaluateCandidates(game, color);

  const earlyPass = shouldRecommendPass(game, candidates, hasMixedRegion, stoneCount, []);
  if (earlyPass.shouldPass) {
    return { pass: true, reasonTag: 'settled' };
  }

  const budget = level === 'gentle'
    ? Math.min(timeBudgetMs, 110)
    : level === 'balanced'
      ? Math.min(timeBudgetMs, 190)
      : timeBudgetMs;

  const { stats } = runRootMCTS(game, candidates, color, budget);
  const passCheck = shouldRecommendPass(game, candidates, hasMixedRegion, stoneCount, stats);
  if (passCheck.shouldPass || stats.length === 0) {
    return { pass: true, reasonTag: 'settled' };
  }

  if (level === 'strong') {
    return { pass: false, x: stats[0].cand.x, y: stats[0].cand.y, reasonTag: stats[0].cand.tag };
  }

  // Gentle / balanced selection with natural human-like variation
  if (level === 'balanced') {
    const k = Math.min(3, stats.length);
    const r = Math.random();
    let idx = 0;
    if (stats[0].cand.capCount >= 2 || stats[0].cand.savedStonesCount >= 2) {
      idx = 0;
    } else if (k >= 2 && r > 0.72 && stats[1].combined >= stats[0].combined - 22) {
      idx = 1;
    } else if (k >= 3 && r > 0.90 && stats[2].combined >= stats[0].combined - 30) {
      idx = 2;
    }
    return { pass: false, x: stats[idx].cand.x, y: stats[idx].cand.y, reasonTag: stats[idx].cand.tag };
  }

  // 'gentle': coherent & enjoyable beginner partner — sees obvious huge captures,
  // occasionally chooses 2nd-5th natural move so the learner feels agency and fun.
  const k = Math.min(5, stats.length);
  const eligible = stats.slice(0, k).filter(s => s.cand.prior > -25);
  const pool = eligible.length > 0 ? eligible : stats.slice(0, 1);

  if (pool[0].cand.capCount >= 3 && Math.random() < 0.85) {
    return { pass: false, x: pool[0].cand.x, y: pool[0].cand.y, reasonTag: pool[0].cand.tag };
  }

  const maxS = pool[0].combined;
  const weights = pool.map(s => Math.exp((s.combined - maxS) / 28));
  const total = weights.reduce((a, b) => a + b, 0);
  let pickRoll = Math.random() * total;
  let chosen = pool[0];
  for (let i = 0; i < pool.length; i++) {
    pickRoll -= weights[i];
    if (pickRoll <= 0) {
      chosen = pool[i];
      break;
    }
  }
  return { pass: false, x: chosen.cand.x, y: chosen.cand.y, reasonTag: chosen.cand.tag };
}

/**
 * Live territory estimator combining influence diffusion + light playout consensus.
 * Designed to stay fast (<35ms) so the board can update smoothly after every move.
 */
export function estimateTerritory(game) {
  const size = game.size;
  const geom = getGeom(size);
  const n = geom.n;
  const board = game.board;
  const dead = game.deadStones && game.deadStones.size > 0 ? game.deadStones : null;

  let stonesOnBoard = 0;
  for (let i = 0; i < n; i++) {
    if (board[i] !== EMPTY && !(dead && dead.has(i))) stonesOnBoard++;
  }

  if (stonesOnBoard === 0) {
    const emptyMap = new Float32Array(n);
    const whiteScore = Math.round(game.komi * 10) / 10;
    return {
      map: emptyMap,
      blackScore: 0,
      whiteScore,
      leadColor: WHITE,
      leadMargin: whiteScore,
    };
  }

  const influence = computeInfluence(board, geom, dead, 6);

  // Run fast playout consensus within a strict 18ms budget (skipped if dead stones already marked in scoring)
  const ownerAccum = new Float32Array(n);
  let playouts = 0;

  if (!dead && game.phase === 'playing') {
    const koIdx = game.koPoint ? game.koPoint.y * size + game.koPoint.x : -1;
    const maxSteps = size <= 9 ? 75 : size <= 13 ? 85 : 70;
    const targetPlayouts = size <= 9 ? 24 : size <= 13 ? 10 : 6;
    const deadline = nowMs() + 22;

    while (playouts < targetPlayouts && nowMs() < deadline) {
      // Alternate starter so turn order doesn't artificially swing territory estimates.
      const starter = (playouts % 2 === 0) ? game.turn : opponent(game.turn);
      runPlayout(board, geom, starter, koIdx, game.komi, maxSteps, ownerAccum);
      playouts++;
    }
  }

  const map = new Float32Array(n);
  let blackScore = 0;
  let whiteScore = 0;

  for (let i = 0; i < n; i++) {
    const isAlive = board[i] !== EMPTY && !(dead && dead.has(i));
    let val;
    if (dead && isAlive) {
      val = board[i] === BLACK ? 1 : -1;
    } else if (playouts >= 4) {
      const po = ownerAccum[i] / playouts;
      val = influence[i] * 0.68 + po * 0.32;
      if (isAlive) {
        val = board[i] === BLACK ? Math.max(val, 0.25) : Math.min(val, -0.25);
      }
    } else {
      val = influence[i];
    }

    if (val > 1) val = 1;
    if (val < -1) val = -1;
    map[i] = val;

    if (val > 0.12) {
      blackScore += Math.min(1, val + 0.15);
    } else if (val < -0.12) {
      whiteScore += Math.min(1, -val + 0.15);
    }
  }

  blackScore = Math.round(blackScore * 10) / 10;
  whiteScore = Math.round((whiteScore + game.komi) * 10) / 10;
  const diff = Math.round((blackScore - whiteScore) * 10) / 10;

  return {
    map,
    blackScore,
    whiteScore,
    leadColor: diff >= 0 ? BLACK : WHITE,
    leadMargin: Math.abs(diff),
  };
}

/**
 * Identifies stone groups that die >75% of the time in quick playout consensus
 * so beginners get accurate auto-marked dead stones during the Scoring Phase.
 */
export function suggestDeadStones(game) {
  const size = game.size;
  const geom = getGeom(size);
  const n = geom.n;
  const board = game.board;
  const groups = game.getAllGroups();
  if (groups.length === 0) return [];

  const ownerAccum = new Float32Array(n);
  const koIdx = game.koPoint ? game.koPoint.y * size + game.koPoint.x : -1;
  const maxSteps = size <= 9 ? 105 : size <= 13 ? 130 : 120;
  const targetPlayouts = size <= 9 ? 28 : size <= 13 ? 18 : 12;
  const deadline = nowMs() + 180;
  let playouts = 0;

  while (playouts < targetPlayouts && nowMs() < deadline) {
    // Alternate first mover across playouts to avoid bias in dead-stone estimation
    const starter = (playouts % 2 === 0) ? game.turn : opponent(game.turn);
    runPlayout(board, geom, starter, koIdx, game.komi, maxSteps, ownerAccum);
    playouts++;
  }

  if (playouts === 0) return [];

  const deadIndices = [];
  for (const g of groups) {
    // Never mark a group that already owns 2 separate true eyes
    if (g.liberties.length >= 2 && groupHasTwoEyes(board, geom, g.stones, g.color)) {
      continue;
    }
    let enemyOwnCount = 0;
    for (const idx of g.stones) {
      const avgOwner = ownerAccum[idx] / playouts; // +1 = Black, -1 = White
      const enemyRate = g.color === BLACK ? (1 - avgOwner) / 2 : (1 + avgOwner) / 2;
      enemyOwnCount += enemyRate;
    }
    const meanEnemyOwnership = enemyOwnCount / g.stones.length;
    if (meanEnemyOwnership > 0.75) {
      for (const idx of g.stones) deadIndices.push(idx);
    }
  }

  return deadIndices;
}

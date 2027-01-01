// Museum-grade procedural Kaya/Hinoki Goban canvas renderer with:
// - Offscreen cached procedural wood grain & beveled 3D slab thickness
// - Pre-rendered Nachiguro slate & Hamaguri clam-shell stone sprites
// - Deterministic hand-placed stone micro-jitter
// - Adaptive quality tiers & dirty-frame rAF (zero CPU when idle/hidden)
// - Mobile touch-offset precision crosshair & 2.2x optical glass loupe (13x13 / 19x19)
// - Smooth spring placement, capture motes, liberty filaments, Atari amber pulse,
//   territory watercolor wash, Ko marker, Sensei hint rings, and partner live hover.

const EMPTY = 0;
const BLACK = 1;
const WHITE = 2;

const COORD_LETTERS = 'ABCDEFGHJKLMNOPQRST'; // Standard Go skips I

// Adaptive DPR ceiling tiers (bios-opus55-visual-mastery discipline)
const DPR_TIERS = [1.0, 1.5, 2.0, 2.5];

const THEME_PALETTES = {
  dark: {
    woodTop: '#e1b56e',
    woodMid: '#cd984d',
    woodBot: '#bc8438',
    bevelLight: '#b98236',
    bevelMid: '#7d5020',
    bevelDark: '#4f3011',
    grainDark: 'rgba(84, 49, 14, 0.14)',
    grainSoft: 'rgba(116, 70, 24, 0.08)',
    grainLight: 'rgba(255, 232, 184, 0.11)',
    pore: 'rgba(66, 36, 9, 0.12)',
    grid: 'rgba(24, 18, 12, 0.78)',
    gridOuter: 'rgba(18, 13, 8, 0.88)',
    hoshi: '#1c150e',
    coord: 'rgba(28, 20, 12, 0.62)',
    slabShadow: 'rgba(0, 0, 0, 0.62)',
    amber: '#f2b35c',
    amberRGB: '242, 179, 92',
    amethyst: '#8b5cf6',
    amethystRGB: '139, 92, 246',
    ivoryRGB: '241, 235, 223',
    slateRGB: '16, 15, 22',
    illegalRGB: '214, 92, 68',
    loupeRim: 'rgba(241, 235, 223, 0.86)',
    loupeRimDark: 'rgba(24, 18, 12, 0.55)',
    labelOnBlack: '#f1ebdf',
    labelOnWhite: '#181410',
    territoryBlack: 'rgba(18, 16, 22, 0.34)',
    territoryWhite: 'rgba(252, 247, 236, 0.44)',
  },
  light: {
    woodTop: '#edd5a4',
    woodMid: '#e1c388',
    woodBot: '#d3b170',
    bevelLight: '#cfb073',
    bevelMid: '#a48248',
    bevelDark: '#7a5e2f',
    grainDark: 'rgba(122, 84, 34, 0.10)',
    grainSoft: 'rgba(148, 108, 48, 0.06)',
    grainLight: 'rgba(255, 248, 228, 0.18)',
    pore: 'rgba(110, 74, 28, 0.08)',
    grid: 'rgba(30, 24, 18, 0.72)',
    gridOuter: 'rgba(24, 18, 12, 0.84)',
    hoshi: '#231b13',
    coord: 'rgba(42, 32, 20, 0.56)',
    slabShadow: 'rgba(56, 40, 20, 0.24)',
    amber: '#c47210',
    amberRGB: '196, 114, 16',
    amethyst: '#6d47d9',
    amethystRGB: '109, 71, 217',
    ivoryRGB: '250, 246, 238',
    slateRGB: '26, 23, 20',
    illegalRGB: '196, 62, 48',
    loupeRim: 'rgba(255, 252, 245, 0.94)',
    loupeRimDark: 'rgba(42, 32, 20, 0.32)',
    labelOnBlack: '#f7f3eb',
    labelOnWhite: '#1d1812',
    territoryBlack: 'rgba(26, 24, 28, 0.26)',
    territoryWhite: 'rgba(255, 252, 246, 0.52)',
  },
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function jitterPair(x, y, size) {
  // Subtle organic placement offset (±0.85% of cell width), deterministic per coordinate
  const h1 = Math.sin((x + 1) * 127.1 + (y + 1) * 311.7 + size * 74.7) * 43758.5453;
  const h2 = Math.sin((x + 1) * 269.5 + (y + 1) * 183.3 + size * 19.3) * 28471.3219;
  const fx = (h1 - Math.floor(h1)) * 2 - 1;
  const fy = (h2 - Math.floor(h2)) * 2 - 1;
  return { dx: fx * 0.0085, dy: fy * 0.0085 };
}

function roundedRectPath(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function easeOutBack(t) {
  const c1 = 1.45;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
}

function easeOutCubic(t) {
  return 1 - Math.pow(1 - t, 3);
}

export class GobanCanvas {
  constructor(canvas, callbacks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.cb = callbacks;

    // Rendering state
    this.theme = 'dark';
    this.size = 9;
    this.starPoints = [];
    this.game = null;
    this.viewSnapshot = null; // When scrubbing replay: { board, lastMove }
    this.interactive = true;
    this.playerColor = null; // null = both colors allowed (local/dojo)
    this.nextColor = BLACK;

    // Visual assistants
    this.showLiberties = true;
    this.showAtari = true;
    this.showTerritory = false;
    this.showCoords = false;
    this.confirmMove = false;
    this.territoryMap = null; // Float32Array or Int8Array length size*size
    this.hints = [];
    this.selectedHintIndex = -1;
    this.dojoTargets = []; // [{ x, y }]
    this.dojoHighlightLiberties = false;
    this.partnerHover = null; // { x, y } | null

    // Pointer & precision state
    this.hoverPoint = null; // { x, y } | null
    this.pendingPoint = null; // { x, y } | null (when confirmMove is on)
    this.activeTouch = false;
    this.touchPointerId = null;
    this.touchScreenPos = null; // { x, y } CSS px relative to canvas
    this.mouseDown = false;
    this._lastTickKey = null;
    this._lastHoverSentKey = null;
    this._hoverThrottleTimer = null;

    // Animations
    this.dropAnims = new Map(); // idx -> { start, color }
    this.ripples = []; // { x, y, start, colorRGB, maxScale, duration }
    this.captures = []; // { x, y, color, start, vx, vy, motes }
    this.ambientPulse = false;

    // Geometry (CSS px)
    this.cssSize = 360;
    this.boardLeft = 0;
    this.boardTop = 0;
    this.boardWidth = 360;
    this.boardHeight = 360;
    this.bevelDepth = 10;
    this.gridLeft = 24;
    this.gridTop = 24;
    this.cell = 36;

    // Adaptive quality & caching
    const isMobile = (globalThis.innerWidth || 800) < 768;
    this.tierIndex = isMobile ? 2 : 3;
    this.dpr = this._computeDpr();
    this.boardCache = null;
    this.boardCacheKey = '';
    this.spriteCache = null;
    this.spriteCacheKey = '';
    this.territoryCache = null;
    this.territoryCacheVersion = 0;
    this._renderedTerritoryVersion = -1;

    // rAF lifecycle
    this._rafId = null;
    this._dirty = true;
    this._destroyed = false;
    this._frameTimes = [];
    this._lastFrameTs = 0;
    this._goodFrames = 0;
    this._reducedMotionQuery = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)') || null;
    this._reducedMotion = Boolean(this._reducedMotionQuery?.matches);

    this._bindEvents();
    this.resize();
  }

  _computeDpr() {
    const raw = globalThis.devicePixelRatio || 1;
    const cap = DPR_TIERS[Math.max(0, Math.min(DPR_TIERS.length - 1, this.tierIndex))];
    return Math.min(raw, cap);
  }

  _bindEvents() {
    this._onPointerDown = (e) => this.handlePointerDown(e);
    this._onPointerMove = (e) => this.handlePointerMove(e);
    this._onPointerUp = (e) => this.handlePointerUp(e);
    this._onPointerCancel = (e) => this.handlePointerCancel(e);
    this._onPointerLeave = () => this.handlePointerLeave();
    this._onVisibility = () => {
      if (document.hidden) {
        this._stopLoop();
      } else {
        this.requestRender();
      }
    };
    this._onResize = () => this.resize();
    this._onReducedMotion = (e) => {
      this._reducedMotion = Boolean(e.matches);
      if (this._reducedMotion) this._stopLoop();
      this.requestRender();
    };

    this.canvas.addEventListener('pointerdown', this._onPointerDown);
    this.canvas.addEventListener('pointermove', this._onPointerMove);
    this.canvas.addEventListener('pointerup', this._onPointerUp);
    this.canvas.addEventListener('pointercancel', this._onPointerCancel);
    this.canvas.addEventListener('pointerleave', this._onPointerLeave);
    document.addEventListener('visibilitychange', this._onVisibility);
    window.addEventListener('resize', this._onResize, { passive: true });
    this._reducedMotionQuery?.addEventListener?.('change', this._onReducedMotion);
  }

  destroy() {
    this._destroyed = true;
    this._stopLoop();
    if (this._hoverThrottleTimer) clearTimeout(this._hoverThrottleTimer);
    this.canvas.removeEventListener('pointerdown', this._onPointerDown);
    this.canvas.removeEventListener('pointermove', this._onPointerMove);
    this.canvas.removeEventListener('pointerup', this._onPointerUp);
    this.canvas.removeEventListener('pointercancel', this._onPointerCancel);
    this.canvas.removeEventListener('pointerleave', this._onPointerLeave);
    document.removeEventListener('visibilitychange', this._onVisibility);
    window.removeEventListener('resize', this._onResize);
    this._reducedMotionQuery?.removeEventListener?.('change', this._onReducedMotion);
  }

  setState({
    game,
    starPoints,
    theme,
    interactive,
    playerColor,
    showLiberties,
    showAtari,
    showTerritory,
    showCoords,
    confirmMove,
    territoryMap,
    hints,
    selectedHintIndex,
    dojoTargets,
    dojoHighlightLiberties,
    viewSnapshot,
    ambientPulse,
  } = {}) {
    let invalidateBoard = false;
    let invalidateTerritory = false;

    if (theme && theme !== this.theme) {
      this.theme = theme;
      invalidateBoard = true;
      invalidateTerritory = true;
    }
    if (showCoords !== undefined && showCoords !== this.showCoords) {
      this.showCoords = Boolean(showCoords);
      invalidateBoard = true;
    }
    if (game !== undefined) {
      this.game = game;
      if (game && game.size !== this.size) {
        this.size = game.size;
        invalidateBoard = true;
        invalidateTerritory = true;
        this.pendingPoint = null;
        this.hoverPoint = null;
        this.dropAnims.clear();
        this.captures = [];
        this.ripples = [];
      }
      if (game) this.nextColor = game.turn;
    }
    if (starPoints !== undefined) {
      this.starPoints = starPoints;
      invalidateBoard = true;
    }
    if (interactive !== undefined) this.interactive = Boolean(interactive);
    if (playerColor !== undefined) this.playerColor = playerColor;
    if (showLiberties !== undefined) this.showLiberties = Boolean(showLiberties);
    if (showAtari !== undefined) this.showAtari = Boolean(showAtari);
    if (showTerritory !== undefined) {
      if (showTerritory !== this.showTerritory) invalidateTerritory = true;
      this.showTerritory = Boolean(showTerritory);
    }
    if (confirmMove !== undefined) {
      this.confirmMove = Boolean(confirmMove);
      if (!this.confirmMove) this.pendingPoint = null;
    }
    if (territoryMap !== undefined) {
      this.territoryMap = territoryMap;
      invalidateTerritory = true;
    }
    if (hints !== undefined) this.hints = hints || [];
    if (selectedHintIndex !== undefined) this.selectedHintIndex = selectedHintIndex;
    if (dojoTargets !== undefined) this.dojoTargets = dojoTargets || [];
    if (dojoHighlightLiberties !== undefined) {
      this.dojoHighlightLiberties = Boolean(dojoHighlightLiberties);
    }
    if (viewSnapshot !== undefined) {
      this.viewSnapshot = viewSnapshot;
      invalidateTerritory = true;
    }
    if (ambientPulse !== undefined) this.ambientPulse = Boolean(ambientPulse);

    if (invalidateBoard) {
      this.boardCacheKey = '';
      this._computeGeometry();
    }
    if (invalidateTerritory) {
      this.territoryCacheVersion++;
    }
    this.requestRender();
  }

  setPartnerHover(point) {
    this.partnerHover = point;
    this.requestRender();
  }

  clearPending() {
    this.pendingPoint = null;
    this.cb.onPendingChange?.(null);
    this.requestRender();
  }

  confirmPending() {
    if (!this.pendingPoint) return false;
    const pt = this.pendingPoint;
    this.pendingPoint = null;
    this.cb.onPendingChange?.(null);
    this.cb.onPlay?.(pt.x, pt.y);
    return true;
  }

  triggerPlacementAnim(x, y, color, captured = []) {
    const now = performance.now();
    const pal = THEME_PALETTES[this.theme];
    const idx = y * this.size + x;
    this.dropAnims.set(idx, { start: now, color });
    this.ripples.push({
      x,
      y,
      start: now,
      colorRGB: color === BLACK ? pal.amberRGB : pal.ivoryRGB,
      maxScale: 1.55,
      duration: 440,
    });

    if (captured && captured.length) {
      for (const c of captured) {
        const rng = mulberry32((c.x + 11) * 997 + (c.y + 7) * 313 + Math.floor(now));
        const motes = [];
        const moteCount = this.tierIndex >= 2 ? 5 : 3;
        for (let m = 0; m < moteCount; m++) {
          const ang = (Math.PI * 2 * m) / moteCount + rng() * 0.8;
          motes.push({
            ang,
            spd: 0.45 + rng() * 0.55,
            rad: 1.4 + rng() * 1.8,
          });
        }
        this.captures.push({
          x: c.x,
          y: c.y,
          color: color === BLACK ? WHITE : BLACK,
          start: now,
          driftX: (rng() - 0.5) * 0.4,
          driftY: -0.75 - rng() * 0.35,
          motes,
        });
      }
    }
    this.requestRender();
  }

  triggerIllegalAnim(x, y) {
    const pal = THEME_PALETTES[this.theme];
    this.ripples.push({
      x,
      y,
      start: performance.now(),
      colorRGB: pal.illegalRGB,
      maxScale: 1.35,
      duration: 420,
    });
    this.requestRender();
  }

  resize() {
    const rect = this.canvas.parentElement?.getBoundingClientRect();
    const availW = rect?.width || 360;
    const availH = rect?.height || availW;
    const size = Math.max(220, Math.floor(Math.min(availW, availH)));
    this.cssSize = size;
    this.dpr = this._computeDpr();

    this.canvas.style.width = `${size}px`;
    this.canvas.style.height = `${size}px`;
    this.canvas.width = Math.round(size * this.dpr);
    this.canvas.height = Math.round(size * this.dpr);

    this.boardCacheKey = '';
    this.spriteCacheKey = '';
    this.territoryCacheVersion++;
    this._computeGeometry();
    this.requestRender();
  }

  _computeGeometry() {
    const s = this.cssSize;
    const shadowPad = Math.max(6, Math.round(s * 0.022));
    this.bevelDepth = Math.max(7, Math.min(14, Math.round(s * 0.024)));
    this.boardLeft = shadowPad;
    this.boardTop = Math.round(shadowPad * 0.4);
    this.boardWidth = s - shadowPad * 2;
    this.boardHeight = s - shadowPad * 1.4 - this.bevelDepth;

    // Slight vertical grace so 19x19 feels airy and outer-line stones sit fully inside the Kaya face
    const side = Math.min(this.boardWidth, this.boardHeight);
    const coordExtra = this.showCoords ? Math.max(10, side * 0.036) : 0;
    const baseRatio = this.size >= 19 ? 0.044 : this.size >= 13 ? 0.06 : this.size >= 9 ? 0.092 : this.size >= 7 ? 0.112 : 0.135;
    // Mathematical guarantee: edgePad >= 1.24 * stoneRadius (rad = 0.478 * cell)
    const minRatio = this.size > 1 ? (0.478 * 1.24) / (this.size - 1 + 2 * 0.478 * 1.24) : 0.25;
    const edgePad = Math.max(12, side * Math.max(baseRatio, minRatio));
    const totalPad = edgePad + coordExtra;

    const span = side - totalPad * 2;
    this.cell = this.size > 1 ? span / (this.size - 1) : span;
    const gridW = this.cell * (this.size - 1);
    this.gridLeft = this.boardLeft + (this.boardWidth - gridW) / 2;
    this.gridTop = this.boardTop + (this.boardHeight - gridW) / 2;
  }

  _gridToCanvas(x, y) {
    return {
      cx: this.gridLeft + x * this.cell,
      cy: this.gridTop + y * this.cell,
    };
  }

  _canvasToGrid(px, py) {
    const gx = Math.round((px - this.gridLeft) / this.cell);
    const gy = Math.round((py - this.gridTop) / this.cell);
    if (gx < 0 || gx >= this.size || gy < 0 || gy >= this.size) return null;
    // Allow slightly generous edge snap for outer lines
    const cx = this.gridLeft + gx * this.cell;
    const cy = this.gridTop + gy * this.cell;
    const maxDist = Math.max(this.cell * 0.85, 28);
    if (Math.hypot(px - cx, py - cy) > maxDist) return null;
    return { x: gx, y: gy };
  }

  _touchOffsetPx() {
    // Keep the thumb completely below the target intersection on iPhone screens
    return Math.max(54, Math.min(76, this.cell * (this.size >= 19 ? 3.1 : this.size >= 13 ? 2.2 : 1.55)));
  }

  _canInteractForPlacement() {
    if (!this.interactive || !this.game || this.viewSnapshot) return false;
    if (this.game.phase === 'scoring') return true;
    if (this.game.phase !== 'playing') return false;
    if (this.playerColor !== null && this.game.turn !== this.playerColor) return false;
    return true;
  }

  _emitHover(pt) {
    const key = pt ? `${pt.x},${pt.y}` : 'none';
    if (key === this._lastHoverSentKey) return;
    this._lastHoverSentKey = key;
    if (this._hoverThrottleTimer) return;
    this.cb.onHover?.(pt);
    this._hoverThrottleTimer = setTimeout(() => {
      this._hoverThrottleTimer = null;
    }, 95);
  }

  handlePointerDown(e) {
    this.cb.onGesture?.();
    if (!this._canInteractForPlacement()) return;

    const rect = this.canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;

    // In scoring phase, direct tap toggles dead group cleanly (no thumb offset needed)
    if (this.game.phase === 'scoring') {
      const pt = this._canvasToGrid(px, py);
      if (pt) this.cb.onDeadToggle?.(pt.x, pt.y);
      return;
    }

    if (e.pointerType === 'touch') {
      e.preventDefault();
      this.canvas.setPointerCapture?.(e.pointerId);
      this.activeTouch = true;
      this.touchPointerId = e.pointerId;
      this.touchScreenPos = { x: px, y: py };

      const targetY = Math.max(this.gridTop, py - this._touchOffsetPx());
      const targetX = Math.max(this.gridLeft, Math.min(this.gridLeft + (this.size - 1) * this.cell, px));
      const pt = this._canvasToGrid(targetX, targetY);
      this.hoverPoint = pt;
      this._lastTickKey = pt ? `${pt.x},${pt.y}` : null;
      this._emitHover(pt);
      this.requestRender();
      return;
    }

    // Desktop mouse
    if (e.button !== 0) return;
    this.mouseDown = true;
    const pt = this._canvasToGrid(px, py);
    if (!pt) return;
    this._trySelectHintOrPlace(pt);
  }

  handlePointerMove(e) {
    const rect = this.canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;

    if (this.activeTouch && e.pointerId === this.touchPointerId) {
      e.preventDefault();
      this.touchScreenPos = { x: px, y: py };
      const targetY = Math.max(this.gridTop, py - this._touchOffsetPx());
      const targetX = Math.max(this.gridLeft, Math.min(this.gridLeft + (this.size - 1) * this.cell, px));
      const pt = this._canvasToGrid(targetX, targetY);
      const prevKey = this._lastTickKey;
      const newKey = pt ? `${pt.x},${pt.y}` : null;
      this.hoverPoint = pt;
      if (newKey && newKey !== prevKey) {
        this._lastTickKey = newKey;
        this.cb.onTick?.();
      }
      this._emitHover(pt);
      this.requestRender();
      return;
    }

    if (e.pointerType !== 'touch') {
      const pt = this._canvasToGrid(px, py);
      const changed =
        (pt?.x ?? -1) !== (this.hoverPoint?.x ?? -1) ||
        (pt?.y ?? -1) !== (this.hoverPoint?.y ?? -1);
      if (changed) {
        this.hoverPoint = pt;
        if (this.game?.phase === 'playing') this._emitHover(pt);
        this.requestRender();
      }
    }
  }

  handlePointerUp(e) {
    if (this.activeTouch && e.pointerId === this.touchPointerId) {
      e.preventDefault();
      this.canvas.releasePointerCapture?.(e.pointerId);
      const pt = this.hoverPoint;
      this.activeTouch = false;
      this.touchPointerId = null;
      this.touchScreenPos = null;
      this.hoverPoint = null;
      this._lastTickKey = null;
      this._emitHover(null);
      if (pt) {
        this._trySelectHintOrPlace(pt, true);
      }
      this.requestRender();
      return;
    }
    this.mouseDown = false;
  }

  handlePointerCancel(e) {
    if (e.pointerId === this.touchPointerId) {
      this.activeTouch = false;
      this.touchPointerId = null;
      this.touchScreenPos = null;
      this.hoverPoint = null;
      this._lastTickKey = null;
      this._emitHover(null);
      this.requestRender();
    }
  }

  handlePointerLeave() {
    if (!this.activeTouch) {
      this.hoverPoint = null;
      this._emitHover(null);
      this.requestRender();
    }
  }

  _trySelectHintOrPlace(pt, fromTouch = false) {
    if (!this._canInteractForPlacement() || this.game.phase !== 'playing') return;

    // Check if tapping a Sensei hint ring directly when confirmMove is on or already pending
    const hintIdx = this.hints.findIndex((h) => h.x === pt.x && h.y === pt.y);
    if (hintIdx >= 0 && hintIdx !== this.selectedHintIndex && this.game.get(pt.x, pt.y) === EMPTY) {
      this.selectedHintIndex = hintIdx;
      this.cb.onHintSelect?.(hintIdx, this.hints[hintIdx]);
    }

    // If user already confirmed this exact pending intersection, play immediately
    if (this.confirmMove || (this.size >= 19 && fromTouch)) {
      if (this.pendingPoint && this.pendingPoint.x === pt.x && this.pendingPoint.y === pt.y) {
        this.pendingPoint = null;
        this.cb.onPendingChange?.(null);
        this.cb.onPlay?.(pt.x, pt.y);
        return;
      }
      const check = this.game.checkMove(pt.x, pt.y, this.game.turn);
      if (!check.legal) {
        this.triggerIllegalAnim(pt.x, pt.y);
        this.cb.onIllegalTap?.(pt.x, pt.y, check.reason);
        return;
      }
      this.pendingPoint = { x: pt.x, y: pt.y };
      this.cb.onPendingChange?.(this.pendingPoint);
      this.cb.onTick?.();
      this.requestRender();
      return;
    }

    this.cb.onPlay?.(pt.x, pt.y);
  }

  // ------------------------------------------------------------------
  // Offscreen Procedural Wood Slab & Stone Sprites
  // ------------------------------------------------------------------

  _ensureBoardCache() {
    const key = `${this.theme}|${this.size}|${this.cssSize}|${this.dpr}|${this.showCoords ? 1 : 0}`;
    if (this.boardCache && this.boardCacheKey === key) return;
    this.boardCacheKey = key;

    const c = document.createElement('canvas');
    c.width = Math.round(this.cssSize * this.dpr);
    c.height = Math.round(this.cssSize * this.dpr);
    const ctx = c.getContext('2d');
    ctx.scale(this.dpr, this.dpr);

    const pal = THEME_PALETTES[this.theme];
    const x = this.boardLeft;
    const y = this.boardTop;
    const w = this.boardWidth;
    const h = this.boardHeight;
    const r = Math.max(5, Math.min(11, Math.round(this.cssSize * 0.018)));
    const bevel = this.bevelDepth;

    // 1. Soft grounded atelier shadow beneath wood slab
    ctx.save();
    ctx.shadowColor = pal.slabShadow;
    ctx.shadowBlur = Math.max(12, Math.round(this.cssSize * 0.045));
    ctx.shadowOffsetY = Math.round(bevel * 0.85);
    roundedRectPath(ctx, x, y + 2, w, h + bevel - 2, r);
    ctx.fillStyle = pal.bevelDark;
    ctx.fill();
    ctx.restore();

    // 2. Carved 3D front end-grain bevel
    const bevelGrad = ctx.createLinearGradient(0, y + h - 4, 0, y + h + bevel);
    bevelGrad.addColorStop(0, pal.bevelLight);
    bevelGrad.addColorStop(0.28, pal.bevelMid);
    bevelGrad.addColorStop(1, pal.bevelDark);
    roundedRectPath(ctx, x, y + 3, w, h + bevel - 3, r);
    ctx.fillStyle = bevelGrad;
    ctx.fill();

    // Subtle vertical end-grain striations along front face
    ctx.save();
    roundedRectPath(ctx, x, y + h - 6, w, bevel + 6, r);
    ctx.clip();
    const rngEnd = mulberry32(4207);
    ctx.lineWidth = 0.8;
    for (let i = 0; i < Math.floor(w / 4); i++) {
      const gx = x + i * 4 + rngEnd() * 2;
      ctx.strokeStyle = i % 2 === 0 ? 'rgba(30,16,6,0.12)' : 'rgba(255,220,165,0.08)';
      ctx.beginPath();
      ctx.moveTo(gx, y + h - 2);
      ctx.lineTo(gx, y + h + bevel);
      ctx.stroke();
    }
    ctx.restore();

    // 3. Top Kaya / Hinoki wood face
    ctx.save();
    roundedRectPath(ctx, x, y, w, h, r);
    ctx.clip();

    const woodGrad = ctx.createLinearGradient(x, y, x + w * 0.85, y + h);
    woodGrad.addColorStop(0, pal.woodTop);
    woodGrad.addColorStop(0.52, pal.woodMid);
    woodGrad.addColorStop(1, pal.woodBot);
    ctx.fillStyle = woodGrad;
    ctx.fillRect(x, y, w, h);

    // Organic quarter-sawn Kaya growth-ring grain lines
    const rng = mulberry32(this.theme === 'dark' ? 1337 : 7331);
    const numBands = Math.round(w * 0.42);
    for (let i = 0; i < numBands; i++) {
      const baseX = x + (i / numBands) * w + (rng() - 0.5) * 3.5;
      const sway = (rng() - 0.5) * 9.5;
      const freq = 0.004 + rng() * 0.006;
      const phase = rng() * Math.PI * 2;
      const strong = i % 7 === 0 || i % 11 === 0;
      ctx.strokeStyle = strong
        ? pal.grainDark
        : i % 3 === 0
          ? pal.grainLight
          : pal.grainSoft;
      ctx.lineWidth = strong ? 1.15 + rng() * 0.7 : 0.65 + rng() * 0.6;
      ctx.beginPath();
      const steps = 12;
      for (let s = 0; s <= steps; s++) {
        const py = y + (s / steps) * h;
        const px = baseX + Math.sin(py * freq + phase) * sway;
        if (s === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }

    // Subtle soft wider cathedral rings
    const ringCount = 5;
    for (let i = 0; i < ringCount; i++) {
      const cx = x + w * (0.18 + rng() * 0.64);
      const cy = y + h * (0.15 + rng() * 0.7);
      const radX = w * (0.25 + rng() * 0.4);
      const radY = h * (0.85 + rng() * 0.65);
      ctx.strokeStyle = pal.grainSoft;
      ctx.lineWidth = 2.5 + rng() * 2;
      ctx.beginPath();
      ctx.ellipse(cx, cy, radX, radY, (rng() - 0.5) * 0.08, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Fine pore texture for unmistakable tactile wood realism
    const pores = Math.min(480, Math.floor(w * 1.15));
    ctx.fillStyle = pal.pore;
    for (let i = 0; i < pores; i++) {
      const px = x + rng() * w;
      const py = y + rng() * h;
      ctx.fillRect(px, py, 0.75, 1.5 + rng() * 3.5);
    }

    // Soft warm lantern sheen from upper-left + delicate edge falloff
    const sheen = ctx.createRadialGradient(
      x + w * 0.24,
      y + h * 0.18,
      w * 0.05,
      x + w * 0.42,
      y + h * 0.42,
      w * 0.92
    );
    sheen.addColorStop(0, this.theme === 'dark' ? 'rgba(255, 240, 200, 0.18)' : 'rgba(255, 253, 242, 0.24)');
    sheen.addColorStop(0.55, 'rgba(255, 240, 200, 0)');
    sheen.addColorStop(1, this.theme === 'dark' ? 'rgba(54, 28, 6, 0.16)' : 'rgba(110, 74, 28, 0.09)');
    ctx.fillStyle = sheen;
    ctx.fillRect(x, y, w, h);

    // Top-edge luminous bevel highlight
    ctx.strokeStyle = 'rgba(255, 242, 208, 0.34)';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(x + r, y + 0.7);
    ctx.lineTo(x + w - r, y + 0.7);
    ctx.stroke();

    // Inner dark chamfer lip at front edge of top face
    ctx.strokeStyle = 'rgba(60, 32, 8, 0.25)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x + r * 0.6, y + h - 0.6);
    ctx.lineTo(x + w - r * 0.6, y + h - 0.6);
    ctx.stroke();

    // 4. Crisp Sumi ink grid lines (half-pixel aligned for razor precision)
    const n = this.size;
    const gx0 = this.gridLeft;
    const gy0 = this.gridTop;
    const gw = this.cell * (n - 1);
    const snap = (v) => Math.round(v * this.dpr) / this.dpr;
    const halfPx = (1 / this.dpr) * 0.5;

    ctx.lineCap = 'square';
    ctx.strokeStyle = pal.grid;
    const innerWidth = n >= 19 ? 0.8 : 1.0;
    ctx.lineWidth = innerWidth;

    for (let i = 1; i < n - 1; i++) {
      const vx = snap(gx0 + i * this.cell) + halfPx;
      ctx.beginPath();
      ctx.moveTo(vx, snap(gy0));
      ctx.lineTo(vx, snap(gy0 + gw));
      ctx.stroke();

      const hy = snap(gy0 + i * this.cell) + halfPx;
      ctx.beginPath();
      ctx.moveTo(snap(gx0), hy);
      ctx.lineTo(snap(gx0 + gw), hy);
      ctx.stroke();
    }

    // Outer frame slightly thicker like traditional hand-ruled Goban
    ctx.strokeStyle = pal.gridOuter;
    ctx.lineWidth = n >= 19 ? 1.25 : 1.5;
    ctx.strokeRect(
      snap(gx0) + halfPx,
      snap(gy0) + halfPx,
      snap(gw),
      snap(gw)
    );

    // 5. Hoshi star points
    const hoshiRadius = Math.max(2.1, Math.min(4.0, this.cell * 0.088));
    ctx.fillStyle = pal.hoshi;
    for (const pt of this.starPoints) {
      const { cx, cy } = this._gridToCanvas(pt.x, pt.y);
      ctx.beginPath();
      ctx.arc(cx, cy, hoshiRadius, 0, Math.PI * 2);
      ctx.fill();
    }

    // 6. Optional coordinates
    if (this.showCoords) {
      const fontSize = Math.max(8.5, Math.min(11.5, this.cell * 0.28));
      ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.fillStyle = pal.coord;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const offset = Math.max(10, this.cell * 0.52);

      for (let i = 0; i < n; i++) {
        const ch = COORD_LETTERS[i] || '';
        const colX = gx0 + i * this.cell;
        ctx.fillText(ch, colX, gy0 - offset);
        ctx.fillText(ch, colX, gy0 + gw + offset);

        const num = String(n - i);
        const rowY = gy0 + i * this.cell;
        ctx.fillText(num, gx0 - offset, rowY);
        ctx.fillText(num, gx0 + gw + offset, rowY);
      }
    }

    ctx.restore();

    // Subtle rim border around rounded wood top
    roundedRectPath(ctx, x, y, w, h, r);
    ctx.strokeStyle = this.theme === 'dark' ? 'rgba(255, 224, 168, 0.16)' : 'rgba(90, 62, 24, 0.22)';
    ctx.lineWidth = 1;
    ctx.stroke();

    this.boardCache = c;
  }

  _ensureStoneSprites() {
    const rad = this.cell * 0.478;
    const key = `${Math.round(rad * 10)}|${this.dpr}|${this.theme}`;
    if (this.spriteCache && this.spriteCacheKey === key) return;
    this.spriteCacheKey = key;

    const pad = Math.ceil(rad * 0.35);
    const dim = Math.ceil((rad + pad) * 2);
    const center = dim / 2;

    const makeCanvas = () => {
      const c = document.createElement('canvas');
      c.width = Math.round(dim * this.dpr);
      c.height = Math.round(dim * this.dpr);
      const ctx = c.getContext('2d');
      ctx.scale(this.dpr, this.dpr);
      return { c, ctx };
    };

    // Nachiguro Slate (Black) sprite
    const black = makeCanvas();
    {
      const { ctx } = black;
      // Grounded cast shadow (shifted down-right from upper-left lantern)
      const sh = ctx.createRadialGradient(
        center + rad * 0.16,
        center + rad * 0.2,
        rad * 0.25,
        center + rad * 0.16,
        center + rad * 0.2,
        rad * 1.18
      );
      sh.addColorStop(0, 'rgba(0, 0, 0, 0.46)');
      sh.addColorStop(0.68, 'rgba(0, 0, 0, 0.22)');
      sh.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = sh;
      ctx.beginPath();
      ctx.arc(center + rad * 0.16, center + rad * 0.2, rad * 1.18, 0, Math.PI * 2);
      ctx.fill();

      // Main obsidian slate body
      const body = ctx.createRadialGradient(
        center - rad * 0.32,
        center - rad * 0.32,
        rad * 0.08,
        center + rad * 0.05,
        center + rad * 0.08,
        rad * 1.04
      );
      body.addColorStop(0, '#474a52');
      body.addColorStop(0.24, '#24262c');
      body.addColorStop(0.66, '#0f1014');
      body.addColorStop(1, '#040406');
      ctx.fillStyle = body;
      ctx.beginPath();
      ctx.arc(center, center, rad, 0, Math.PI * 2);
      ctx.fill();

      // Soft satin specular sheen
      const spec = ctx.createRadialGradient(
        center - rad * 0.34,
        center - rad * 0.36,
        0,
        center - rad * 0.34,
        center - rad * 0.36,
        rad * 0.48
      );
      spec.addColorStop(0, 'rgba(255, 250, 240, 0.25)');
      spec.addColorStop(0.55, 'rgba(255, 250, 240, 0.05)');
      spec.addColorStop(1, 'rgba(255, 250, 240, 0)');
      ctx.fillStyle = spec;
      ctx.beginPath();
      ctx.arc(center, center, rad, 0, Math.PI * 2);
      ctx.fill();

      // Warm reflected bounce light from Kaya wood at lower-right rim
      const rim = ctx.createRadialGradient(
        center + rad * 0.42,
        center + rad * 0.45,
        0,
        center + rad * 0.3,
        center + rad * 0.32,
        rad * 0.85
      );
      rim.addColorStop(0, 'rgba(218, 168, 92, 0.14)');
      rim.addColorStop(1, 'rgba(218, 168, 92, 0)');
      ctx.fillStyle = rim;
      ctx.beginPath();
      ctx.arc(center, center, rad * 0.99, 0, Math.PI * 2);
      ctx.fill();
    }

    // 3 Hamaguri Clam-shell (White) variants with distinct natural shell striations
    const whiteVariants = [0, 1, 2].map((variant) => {
      const w = makeCanvas();
      const { ctx } = w;
      const sh = ctx.createRadialGradient(
        center + rad * 0.16,
        center + rad * 0.2,
        rad * 0.22,
        center + rad * 0.16,
        center + rad * 0.2,
        rad * 1.18
      );
      sh.addColorStop(0, 'rgba(18, 12, 4, 0.40)');
      sh.addColorStop(0.68, 'rgba(18, 12, 4, 0.16)');
      sh.addColorStop(1, 'rgba(18, 12, 4, 0)');
      ctx.fillStyle = sh;
      ctx.beginPath();
      ctx.arc(center + rad * 0.16, center + rad * 0.2, rad * 1.18, 0, Math.PI * 2);
      ctx.fill();

      ctx.save();
      ctx.beginPath();
      ctx.arc(center, center, rad, 0, Math.PI * 2);
      ctx.clip();

      // Pearl ivory body
      const body = ctx.createRadialGradient(
        center - rad * 0.3,
        center - rad * 0.32,
        rad * 0.06,
        center + rad * 0.08,
        center + rad * 0.1,
        rad * 1.06
      );
      body.addColorStop(0, '#fffdf9');
      body.addColorStop(0.32, '#f6efe2');
      body.addColorStop(0.72, '#dfd3be');
      body.addColorStop(1, '#baa98f');
      ctx.fillStyle = body;
      ctx.fillRect(0, 0, dim, dim);

      // Subtle parallel curved Hamaguri shell striations
      const angle = (variant - 1) * 0.58 + 0.3;
      ctx.save();
      ctx.translate(center, center);
      ctx.rotate(angle);
      ctx.lineWidth = Math.max(0.55, rad * 0.045);
      for (let s = -4; s <= 4; s++) {
        const yOff = s * rad * 0.21;
        ctx.strokeStyle = s % 2 === 0 ? 'rgba(176, 158, 128, 0.22)' : 'rgba(255, 255, 255, 0.24)';
        ctx.beginPath();
        ctx.moveTo(-rad * 1.1, yOff);
        ctx.quadraticCurveTo(0, yOff + rad * 0.14, rad * 1.1, yOff);
        ctx.stroke();
      }
      ctx.restore();

      // Top-left pearlescent highlight
      const spec = ctx.createRadialGradient(
        center - rad * 0.33,
        center - rad * 0.34,
        0,
        center - rad * 0.33,
        center - rad * 0.34,
        rad * 0.44
      );
      spec.addColorStop(0, 'rgba(255, 255, 255, 0.72)');
      spec.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.fillStyle = spec;
      ctx.fillRect(0, 0, dim, dim);

      // Subtle warm golden Kaya bounce on lower edge
      const bounce = ctx.createRadialGradient(
        center + rad * 0.4,
        center + rad * 0.5,
        0,
        center + rad * 0.25,
        center + rad * 0.38,
        rad * 0.85
      );
      bounce.addColorStop(0, 'rgba(208, 162, 86, 0.24)');
      bounce.addColorStop(1, 'rgba(208, 162, 86, 0)');
      ctx.fillStyle = bounce;
      ctx.fillRect(0, 0, dim, dim);

      ctx.restore();

      // Whisper-thin contour edge so white stones read crisply on sunlit hinoki too
      ctx.strokeStyle = 'rgba(120, 102, 78, 0.24)';
      ctx.lineWidth = 0.7;
      ctx.beginPath();
      ctx.arc(center, center, rad - 0.35, 0, Math.PI * 2);
      ctx.stroke();

      return w.c;
    });

    this.spriteCache = { black: black.c, white: whiteVariants, dim, rad };
  }

  _ensureTerritoryOverlay() {
    if (this._renderedTerritoryVersion === this.territoryCacheVersion) return;
    this._renderedTerritoryVersion = this.territoryCacheVersion;

    const map = this._activeTerritoryMap();
    if (!map) {
      this.territoryCache = null;
      return;
    }

    const n = this.size;
    // Small soft grid interpolated smoothly across board coordinates
    const low = document.createElement('canvas');
    low.width = n;
    low.height = n;
    const lctx = low.getContext('2d');
    const img = lctx.createImageData(n, n);
    const isDark = this.theme === 'dark';

    for (let i = 0; i < n * n; i++) {
      const v = Number(map[i] || 0);
      // Support both Int8Array (0/1/2) and Float32Array (-1..+1)
      let strength = 0;
      let isBlack = true;
      if (map instanceof Int8Array) {
        if (v === BLACK) { strength = 0.85; isBlack = true; }
        else if (v === WHITE) { strength = 0.85; isBlack = false; }
      } else {
        const clamped = Math.max(-1, Math.min(1, v));
        if (Math.abs(clamped) < 0.14) continue;
        strength = (Math.abs(clamped) - 0.14) / 0.86;
        isBlack = clamped > 0;
      }

      if (strength <= 0.01) continue;
      const p = i * 4;
      if (isBlack) {
        img.data[p] = isDark ? 16 : 24;
        img.data[p + 1] = isDark ? 14 : 22;
        img.data[p + 2] = isDark ? 20 : 28;
        img.data[p + 3] = Math.round(strength * (isDark ? 105 : 86));
      } else {
        img.data[p] = 252;
        img.data[p + 1] = 246;
        img.data[p + 2] = 234;
        img.data[p + 3] = Math.round(strength * (isDark ? 118 : 132));
      }
    }
    lctx.putImageData(img, 0, 0);
    this.territoryCache = low;
  }

  _activeTerritoryMap() {
    if (!this.game) return null;
    if (this.viewSnapshot) return null;
    if (this.game.phase === 'scoring' || this.game.phase === 'finished') {
      try {
        return this.game.score().territoryMap;
      } catch {
        return null;
      }
    }
    if (this.showTerritory) return this.territoryMap;
    return null;
  }

  // ------------------------------------------------------------------
  // Animation Loop (dirty-frame, pauses cleanly when idle or hidden)
  // ------------------------------------------------------------------

  requestRender() {
    this._dirty = true;
    if (this._destroyed || document.hidden) return;
    if (this._rafId == null) {
      this._lastFrameTs = 0;
      this._rafId = requestAnimationFrame((ts) => this._loop(ts));
    }
  }

  _stopLoop() {
    if (this._rafId != null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
  }

  _hasOngoingAnimation(now) {
    if (this.activeTouch) return true;
    if (this._reducedMotion) return false;
    if (this.ambientPulse) return true;
    if (this.ripples.length > 0 || this.captures.length > 0 || this.dropAnims.size > 0) return true;
    if (this.pendingPoint) return true;
    if (this.hints.length > 0) return true;
    if (this.dojoTargets.length > 0) return true;
    if (this.partnerHover) return true;
    if (this.showAtari && this.game && !this.viewSnapshot && this.game.phase === 'playing') {
      const ataris = this.game.getAtariGroups?.() || [];
      if (ataris.length > 0) return true;
    }
    // Check pending drop animations not yet pruned
    for (const anim of this.dropAnims.values()) {
      if (now - anim.start < 280) return true;
    }
    return false;
  }

  _loop(ts) {
    this._rafId = null;
    if (this._destroyed || document.hidden) return;

    if (this._lastFrameTs > 0) {
      const dt = ts - this._lastFrameTs;
      this._frameTimes.push(dt);
      if (this._frameTimes.length >= 45) {
        const avg = this._frameTimes.reduce((a, b) => a + b, 0) / this._frameTimes.length;
        this._frameTimes = [];
        if (avg > 23 && this.tierIndex > 0) {
          this.tierIndex--;
          this._goodFrames = 0;
          this.resize();
        } else if (avg < 12 && this.tierIndex < DPR_TIERS.length - 1) {
          this._goodFrames++;
          if (this._goodFrames >= 3) {
            this.tierIndex++;
            this._goodFrames = 0;
            this.resize();
          }
        } else {
          this._goodFrames = 0;
        }
      }
    }
    this._lastFrameTs = ts;

    this._render(ts);
    this._dirty = false;

    if (this._hasOngoingAnimation(ts)) {
      this._rafId = requestAnimationFrame((nextTs) => this._loop(nextTs));
    }
  }

  // ------------------------------------------------------------------
  // Frame Composition
  // ------------------------------------------------------------------

  _render(now) {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.cssSize, this.cssSize);

    this._ensureBoardCache();
    this._ensureStoneSprites();
    this._ensureTerritoryOverlay();

    const pal = THEME_PALETTES[this.theme];
    const board = this.viewSnapshot?.board || this.game?.board;
    const lastMove = this.viewSnapshot?.lastMove ?? this.game?.lastMove;
    const isScoring = !this.viewSnapshot && (this.game?.phase === 'scoring' || this.game?.phase === 'finished');

    // 1. Cached procedural wood slab + sumi grid
    ctx.drawImage(this.boardCache, 0, 0, this.cssSize, this.cssSize);

    if (!board) return;

    // 2. Smooth watercolor territory wash (optional live lens or scoring phase)
    if (this.territoryCache) {
      ctx.save();
      const pad = this.cell * 0.5;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      const gridW = this.cell * (this.size - 1);
      ctx.drawImage(
        this.territoryCache,
        this.gridLeft - pad,
        this.gridTop - pad,
        gridW + pad * 2,
        gridW + pad * 2
      );
      ctx.restore();
    }

    // 3. Crisp small territory markers during scoring/finished phase
    if (isScoring && this.game) {
      const map = this._activeTerritoryMap();
      if (map) {
        for (let y = 0; y < this.size; y++) {
          for (let x = 0; x < this.size; x++) {
            const idx = y * this.size + x;
            if (board[idx] !== EMPTY && !this.game.deadStones?.has(idx)) continue;
            const owner = map[idx];
            if (owner !== BLACK && owner !== WHITE) continue;
            const { cx, cy } = this._gridToCanvas(x, y);
            const r = Math.max(2.6, this.cell * 0.13);
            ctx.fillStyle = owner === BLACK ? 'rgba(18, 16, 20, 0.78)' : 'rgba(255, 251, 244, 0.92)';
            ctx.strokeStyle = owner === BLACK ? 'rgba(241, 235, 223, 0.25)' : 'rgba(60, 48, 34, 0.35)';
            ctx.lineWidth = 0.8;
            ctx.beginPath();
            ctx.arc(cx, cy, r, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }
        }
      }
    }

    // 4. Dojo target inviting rings
    if (this.dojoTargets.length > 0 && !this.viewSnapshot) {
      const pulse = 0.5 + 0.5 * Math.sin(now * 0.0045);
      for (const t of this.dojoTargets) {
        const { cx, cy } = this._gridToCanvas(t.x, t.y);
        const outer = this.cell * (0.42 + pulse * 0.14);
        ctx.save();
        ctx.strokeStyle = `rgba(${pal.amberRGB}, ${0.55 + pulse * 0.35})`;
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.arc(cx, cy, outer, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = `rgba(${pal.amberRGB}, ${0.14 + pulse * 0.14})`;
        ctx.beginPath();
        ctx.arc(cx, cy, this.cell * 0.32, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    // 5. Living Liberty Breathing filaments (hovering stone, Dojo step, or endangered last-move group)
    if ((this.showLiberties || this.dojoHighlightLiberties) && !this.viewSnapshot && this.game?.phase === 'playing') {
      this._renderLiberties(ctx, pal, now, lastMove);
    }

    // 6. Atari Amber Pulse (last remaining liberty glows warm #f2b35c)
    let atariStoneSet = null;
    if (this.showAtari && !this.viewSnapshot && this.game?.phase === 'playing') {
      atariStoneSet = this._renderAtari(ctx, pal, now);
    }

    // 7. Ko indicator
    if (!this.viewSnapshot && this.game?.koPoint) {
      const { cx, cy } = this._gridToCanvas(this.game.koPoint.x, this.game.koPoint.y);
      const half = Math.max(4, this.cell * 0.19);
      ctx.save();
      ctx.strokeStyle = `rgba(${pal.illegalRGB}, 0.85)`;
      ctx.lineWidth = 1.8;
      ctx.strokeRect(cx - half, cy - half, half * 2, half * 2);
      ctx.restore();
    }

    // 8. Expanding wood-grain ripples (placement / illegal)
    this._renderRipples(ctx, now);

    // 9. Stones (pre-rendered sprites with spring settle)
    const { black, white, dim, rad } = this.spriteCache;
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        const idx = y * this.size + x;
        const color = board[idx];
        if (color === EMPTY) continue;

        const { cx, cy } = this._gridToCanvas(x, y);
        const jit = jitterPair(x, y, this.size);
        let px = cx + jit.dx * this.cell;
        let py = cy + jit.dy * this.cell;
        let scale = 1;

        const anim = this.dropAnims.get(idx);
        if (anim) {
          const t = (now - anim.start) / 220;
          if (t >= 1) {
            this.dropAnims.delete(idx);
          } else {
            const p = easeOutBack(Math.max(0, t));
            scale = 1.16 - 0.16 * p;
            py -= (1 - easeOutCubic(Math.max(0, t))) * (this.cell * 0.14);
          }
        }

        const isDead = isScoring && this.game?.deadStones?.has(idx);
        const sprite = color === BLACK ? black : white[(x * 7 + y * 13) % white.length];

        ctx.save();
        if (isDead) ctx.globalAlpha = 0.36;
        const drawDim = dim * scale;
        ctx.drawImage(sprite, px - drawDim / 2, py - drawDim / 2, drawDim, drawDim);

        // Subtle warm amber rim on stones currently in Atari
        if (atariStoneSet && atariStoneSet.has(idx)) {
          const pulse = 0.45 + 0.55 * Math.sin(now * 0.0052);
          ctx.strokeStyle = `rgba(${pal.amberRGB}, ${0.35 + pulse * 0.45})`;
          ctx.lineWidth = Math.max(1.4, this.cell * 0.055);
          ctx.beginPath();
          ctx.arc(px, py, rad * 0.94, 0, Math.PI * 2);
          ctx.stroke();
        }

        // Dead stone scoring mark (clean diagonal cross)
        if (isDead) {
          ctx.globalAlpha = 0.92;
          const m = rad * 0.42;
          ctx.strokeStyle = color === BLACK ? '#f1ebdf' : '#181410';
          ctx.lineWidth = Math.max(1.5, this.cell * 0.055);
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(px - m, py - m);
          ctx.lineTo(px + m, py + m);
          ctx.moveTo(px + m, py - m);
          ctx.lineTo(px - m, py + m);
          ctx.stroke();
        }

        ctx.restore();
      }
    }

    // 10. Refined Last-Move inlaid ring
    if (lastMove && !lastMove.pass && lastMove.x >= 0 && lastMove.y >= 0) {
      const idx = lastMove.y * this.size + lastMove.x;
      if (board[idx] !== EMPTY) {
        const { cx, cy } = this._gridToCanvas(lastMove.x, lastMove.y);
        const jit = jitterPair(lastMove.x, lastMove.y, this.size);
        const px = cx + jit.dx * this.cell;
        const py = cy + jit.dy * this.cell;
        const isBlack = board[idx] === BLACK;

        ctx.save();
        ctx.strokeStyle = isBlack ? pal.labelOnBlack : pal.labelOnWhite;
        ctx.globalAlpha = 0.88;
        ctx.lineWidth = Math.max(1.4, this.cell * 0.052);
        ctx.beginPath();
        ctx.arc(px, py, rad * 0.42, 0, Math.PI * 2);
        ctx.stroke();

        if (this.ambientPulse) {
          const glow = 0.5 + 0.5 * Math.sin(now * 0.0022);
          ctx.strokeStyle = `rgba(${pal.amberRGB}, ${0.18 + glow * 0.3})`;
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.arc(px, py, rad * (0.98 + glow * 0.25), 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    // 11. Captured stones lifting away + woodlight motes
    this._renderCaptures(ctx, now, pal);

    // 12. Sensei Hint rings (top 1–3)
    if (this.hints.length > 0 && !this.viewSnapshot && this.game?.phase === 'playing') {
      this._renderHints(ctx, pal, now);
    }

    // 13. Partner remote hover whisper ring
    if (this.partnerHover && !this.viewSnapshot && this.game?.phase === 'playing') {
      const { cx, cy } = this._gridToCanvas(this.partnerHover.x, this.partnerHover.y);
      const pulse = 0.5 + 0.5 * Math.sin(now * 0.006);
      ctx.save();
      ctx.strokeStyle = `rgba(${pal.ivoryRGB}, ${0.32 + pulse * 0.25})`;
      ctx.lineWidth = 1.6;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.arc(cx, cy, rad * (0.72 + pulse * 0.14), 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // 14. Precision hover ghost stone & hairline crosshair (or pending confirmation stone)
    const ghostPt = this.pendingPoint || this.hoverPoint;
    if (ghostPt && !this.viewSnapshot && this.game?.phase === 'playing' && this._canInteractForPlacement()) {
      if (this.game.get(ghostPt.x, ghostPt.y) === EMPTY) {
        this._renderGhostAndCrosshair(ctx, ghostPt, pal, now, Boolean(this.pendingPoint));
      }
    }

    // 15. Optical 2.2x Glass Magnifier Loupe when dragging on 13×13 or 19×19 touchscreens
    if (this.activeTouch && this.hoverPoint && this.size >= 13 && this.touchScreenPos) {
      this._renderOpticalLoupe(ctx, this.hoverPoint, pal);
    }
  }

  _renderLiberties(ctx, pal, now, lastMove) {
    const groupsToShow = [];
    const seenIds = new Set();

    const addGroupAt = (x, y, force = false) => {
      const g = this.game.getGroup(x, y);
      if (!g) return;
      const key = g.stones[0];
      if (seenIds.has(key)) return;
      if (force || g.liberties.length <= 3) {
        seenIds.add(key);
        groupsToShow.push(g);
      }
    };

    if (this.dojoHighlightLiberties && lastMove && !lastMove.pass) {
      addGroupAt(lastMove.x, lastMove.y, true);
    } else if (lastMove && !lastMove.pass && this.game.get(lastMove.x, lastMove.y) !== EMPTY) {
      addGroupAt(lastMove.x, lastMove.y, false);
    }

    if (this.hoverPoint && !this.activeTouch && this.game.get(this.hoverPoint.x, this.hoverPoint.y) !== EMPTY) {
      addGroupAt(this.hoverPoint.x, this.hoverPoint.y, true);
    }

    if (groupsToShow.length === 0) return;

    const breathe = 0.5 + 0.5 * Math.sin(now * 0.004);
    const isLight = this.theme === 'light';
    for (const g of groupsToShow) {
      const libSet = new Set(g.liberties);
      const isAtari = g.liberties.length === 1;
      const rgb = isAtari
        ? pal.amberRGB
        : g.color === BLACK
          ? (isLight ? '120, 74, 16' : '245, 226, 184')
          : '42, 34, 24';

      ctx.save();
      ctx.strokeStyle = `rgba(${rgb}, ${isAtari ? 0.68 : isLight ? 0.52 : 0.44})`;
      ctx.lineWidth = Math.max(1.2, this.cell * 0.045);

      for (const sIdx of g.stones) {
        const sx = sIdx % this.size;
        const sy = Math.floor(sIdx / this.size);
        const sPos = this._gridToCanvas(sx, sy);
        const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
        for (const [dx, dy] of dirs) {
          const nx = sx + dx;
          const ny = sy + dy;
          if (nx < 0 || nx >= this.size || ny < 0 || ny >= this.size) continue;
          const nIdx = ny * this.size + nx;
          if (!libSet.has(nIdx)) continue;
          const lPos = this._gridToCanvas(nx, ny);
          ctx.beginPath();
          ctx.moveTo(sPos.cx + dx * this.cell * 0.44, sPos.cy + dy * this.cell * 0.44);
          ctx.lineTo(lPos.cx, lPos.cy);
          ctx.stroke();
        }
      }

      for (const lIdx of g.liberties) {
        const lx = lIdx % this.size;
        const ly = Math.floor(lIdx / this.size);
        const { cx, cy } = this._gridToCanvas(lx, ly);
        ctx.fillStyle = `rgba(${rgb}, ${0.52 + breathe * 0.3})`;
        ctx.beginPath();
        ctx.arc(cx, cy, Math.max(2.6, this.cell * (isAtari ? 0.13 : 0.105)), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  _renderAtari(ctx, pal, now) {
    const groups = this.game.getAtariGroups?.() || [];
    if (groups.length === 0) return null;

    const stoneSet = new Set();
    const libs = new Set();
    for (const g of groups) {
      for (const s of g.stones) stoneSet.add(s);
      for (const l of g.liberties) libs.add(l);
    }

    const pulse = 0.5 + 0.5 * Math.sin(now * 0.0052);
    for (const lIdx of libs) {
      const lx = lIdx % this.size;
      const ly = Math.floor(lIdx / this.size);
      const { cx, cy } = this._gridToCanvas(lx, ly);
      const haloR = this.cell * (0.34 + pulse * 0.14);

      ctx.save();
      const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, haloR);
      grad.addColorStop(0, `rgba(${pal.amberRGB}, ${0.42 + pulse * 0.25})`);
      grad.addColorStop(1, `rgba(${pal.amberRGB}, 0)`);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(cx, cy, haloR, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = `rgba(${pal.amberRGB}, ${0.72 + pulse * 0.26})`;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(cx, cy, this.cell * 0.22, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    return stoneSet;
  }

  _renderRipples(ctx, now) {
    const kept = [];
    for (const r of this.ripples) {
      const t = (now - r.start) / r.duration;
      if (t >= 1) continue;
      kept.push(r);
      const { cx, cy } = this._gridToCanvas(r.x, r.y);
      const p = easeOutCubic(Math.max(0, t));
      const rad = this.cell * (0.42 + (r.maxScale - 0.42) * p);
      ctx.save();
      ctx.strokeStyle = `rgba(${r.colorRGB}, ${(1 - t) * 0.55})`;
      ctx.lineWidth = 2.2 * (1 - t * 0.65);
      ctx.beginPath();
      ctx.arc(cx, cy, rad, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
    this.ripples = kept;
  }

  _renderCaptures(ctx, now, pal) {
    const { black, white, dim } = this.spriteCache;
    const kept = [];
    const duration = 520;
    for (const c of this.captures) {
      const t = (now - c.start) / duration;
      if (t >= 1) continue;
      kept.push(c);

      const { cx, cy } = this._gridToCanvas(c.x, c.y);
      const p = easeOutCubic(Math.max(0, t));
      const px = cx + c.driftX * this.cell * p;
      const py = cy + c.driftY * this.cell * p;
      const scale = 1 + 0.16 * p;
      const sprite = c.color === BLACK ? black : white[0];

      ctx.save();
      ctx.globalAlpha = Math.max(0, 1 - t * 1.15);
      ctx.drawImage(sprite, px - (dim * scale) / 2, py - (dim * scale) / 2, dim * scale, dim * scale);
      ctx.restore();

      // Delicate departing woodlight motes
      ctx.save();
      for (const m of c.motes) {
        const dist = this.cell * (0.28 + m.spd * 0.72 * p);
        const mx = cx + Math.cos(m.ang) * dist;
        const my = cy + Math.sin(m.ang) * dist - p * 8;
        ctx.fillStyle = `rgba(${pal.amberRGB}, ${(1 - t) * 0.68})`;
        ctx.beginPath();
        ctx.arc(mx, my, m.rad * (1 - t * 0.5), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
    this.captures = kept;
  }

  _renderHints(ctx, pal, now) {
    const pulse = 0.5 + 0.5 * Math.sin(now * 0.0042);
    const rad = this.spriteCache.rad;

    this.hints.forEach((h, i) => {
      const { cx, cy } = this._gridToCanvas(h.x, h.y);
      const isPrimary = i === 0 || i === this.selectedHintIndex;
      const rank = h.rank || i + 1;
      const ringR = rad * (isPrimary ? 0.86 + pulse * 0.08 : 0.72);

      ctx.save();
      if (isPrimary) {
        const halo = ctx.createRadialGradient(cx, cy, 0, cx, cy, rad * 1.18);
        halo.addColorStop(0, `rgba(${pal.amethystRGB}, ${0.34 + pulse * 0.18})`);
        halo.addColorStop(0.65, `rgba(${pal.amberRGB}, ${0.12 + pulse * 0.1})`);
        halo.addColorStop(1, `rgba(${pal.amethystRGB}, 0)`);
        ctx.fillStyle = halo;
        ctx.beginPath();
        ctx.arc(cx, cy, rad * 1.18, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.fillStyle = isPrimary
        ? `rgba(${pal.amethystRGB}, 0.88)`
        : `rgba(${pal.amethystRGB}, 0.56)`;
      ctx.strokeStyle = isPrimary
        ? `rgba(${pal.ivoryRGB}, 0.92)`
        : `rgba(${pal.ivoryRGB}, 0.64)`;
      ctx.lineWidth = isPrimary ? 2.1 : 1.4;
      ctx.beginPath();
      ctx.arc(cx, cy, ringR * 0.78, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      const fs = Math.max(10, Math.min(16, this.cell * 0.42));
      ctx.font = `700 ${fs}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.fillStyle = '#faf7f2';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(rank), cx, cy + 0.5);
      ctx.restore();
    });
  }

  _renderGhostAndCrosshair(ctx, pt, pal, now, isPending) {
    const { cx, cy } = this._gridToCanvas(pt.x, pt.y);
    const { black, white, dim, rad } = this.spriteCache;
    const color = this.game.turn;
    const sprite = color === BLACK ? black : white[0];
    const gridW = this.cell * (this.size - 1);

    // Subtle hairline axis crosshair spanning the board when dragging with touch or pending
    if (this.activeTouch || isPending) {
      ctx.save();
      ctx.strokeStyle = isPending
        ? `rgba(${pal.amberRGB}, 0.55)`
        : `rgba(${pal.ivoryRGB}, 0.42)`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(this.gridLeft, cy);
      ctx.lineTo(this.gridLeft + gridW, cy);
      ctx.moveTo(cx, this.gridTop);
      ctx.lineTo(cx, this.gridTop + gridW);
      ctx.stroke();
      ctx.restore();
    }

    // Translucent ghost stone
    ctx.save();
    ctx.globalAlpha = isPending ? 0.84 : this.activeTouch ? 0.78 : 0.46;
    ctx.drawImage(sprite, cx - dim / 2, cy - dim / 2, dim, dim);
    ctx.restore();

    // Precision target ring around ghost stone
    if (this.activeTouch || isPending) {
      const pulse = 0.5 + 0.5 * Math.sin(now * 0.008);
      ctx.save();
      ctx.strokeStyle = isPending
        ? `rgba(${pal.amberRGB}, ${0.72 + pulse * 0.25})`
        : `rgba(${pal.ivoryRGB}, 0.88)`;
      ctx.lineWidth = 1.9;
      ctx.beginPath();
      ctx.arc(cx, cy, rad * (1.06 + (isPending ? pulse * 0.1 : 0)), 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }

  _renderOpticalLoupe(ctx, pt, pal) {
    const target = this._gridToCanvas(pt.x, pt.y);
    const loupeR = Math.max(46, Math.min(62, this.cssSize * 0.16));
    const zoom = 2.25;

    // Position loupe cleanly above the target stone, flipping gracefully inside canvas bounds
    let lx = target.cx;
    let ly = target.cy - loupeR - this.cell * 1.35;
    if (ly - loupeR < 10) {
      // Near top row: slide sideways so the finger and stone stay unobstructed
      ly = Math.max(loupeR + 10, target.cy - loupeR * 0.35);
      lx = target.cx < this.cssSize / 2
        ? target.cx + loupeR + this.cell * 1.4
        : target.cx - loupeR - this.cell * 1.4;
    }
    lx = Math.max(loupeR + 10, Math.min(this.cssSize - loupeR - 10, lx));
    ly = Math.max(loupeR + 10, Math.min(this.cssSize - loupeR - 10, ly));

    ctx.save();
    // Loupe drop shadow
    ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 8;
    ctx.beginPath();
    ctx.arc(lx, ly, loupeR, 0, Math.PI * 2);
    ctx.fillStyle = pal.woodMid;
    ctx.fill();
    ctx.restore();

    // Clip magnified lens contents
    ctx.save();
    ctx.beginPath();
    ctx.arc(lx, ly, loupeR, 0, Math.PI * 2);
    ctx.clip();

    ctx.translate(lx, ly);
    ctx.scale(zoom, zoom);
    ctx.translate(-target.cx, -target.cy);

    // Draw zoomed wood slab
    ctx.drawImage(this.boardCache, 0, 0, this.cssSize, this.cssSize);

    // Draw neighboring stones magnified
    const { black, white, dim } = this.spriteCache;
    const board = this.game.board;
    const minX = Math.max(0, pt.x - 2);
    const maxX = Math.min(this.size - 1, pt.x + 2);
    const minY = Math.max(0, pt.y - 2);
    const maxY = Math.min(this.size - 1, pt.y + 2);
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const c = board[y * this.size + x];
        if (c === EMPTY) continue;
        const p = this._gridToCanvas(x, y);
        const jit = jitterPair(x, y, this.size);
        const sprite = c === BLACK ? black : white[(x * 7 + y * 13) % white.length];
        ctx.drawImage(sprite, p.cx + jit.dx * this.cell - dim / 2, p.cy + jit.dy * this.cell - dim / 2, dim, dim);
      }
    }

    // Magnified ghost stone & crisp reticle at center
    if (board[pt.y * this.size + pt.x] === EMPTY) {
      const ghost = this.game.turn === BLACK ? black : white[0];
      ctx.globalAlpha = 0.62;
      ctx.drawImage(ghost, target.cx - dim / 2, target.cy - dim / 2, dim, dim);
      ctx.globalAlpha = 1;
    }

    ctx.strokeStyle = `rgba(${pal.amberRGB}, 0.9)`;
    ctx.lineWidth = 0.7;
    const cross = this.cell * 0.6;
    ctx.beginPath();
    ctx.moveTo(target.cx - cross, target.cy);
    ctx.lineTo(target.cx + cross, target.cy);
    ctx.moveTo(target.cx, target.cy - cross);
    ctx.lineTo(target.cx, target.cy + cross);
    ctx.stroke();

    ctx.restore();

    // Inner glass specular arc
    ctx.save();
    const gloss = ctx.createRadialGradient(
      lx - loupeR * 0.32,
      ly - loupeR * 0.36,
      loupeR * 0.1,
      lx,
      ly,
      loupeR
    );
    gloss.addColorStop(0, 'rgba(255, 255, 255, 0.22)');
    gloss.addColorStop(0.5, 'rgba(255, 255, 255, 0)');
    gloss.addColorStop(1, 'rgba(0, 0, 0, 0.16)');
    ctx.fillStyle = gloss;
    ctx.beginPath();
    ctx.arc(lx, ly, loupeR, 0, Math.PI * 2);
    ctx.fill();

    // Glass bezel rim
    ctx.strokeStyle = pal.loupeRimDark;
    ctx.lineWidth = 3.5;
    ctx.beginPath();
    ctx.arc(lx, ly, loupeR, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = pal.loupeRim;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(lx, ly, loupeR - 1, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
}

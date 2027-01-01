// Pure Web Audio physical synthesis for Kaya wood Goban & slate/clam-shell stones.
// Zero external audio assets; unlocked cleanly on the first pointer gesture.

const PENTA_YO = [293.66, 329.63, 392.0, 440.0, 493.88, 587.33]; // D4 E4 G4 A4 B4 D5

export class GobanSound {
  constructor({ enabled = true } = {}) {
    this.enabled = Boolean(enabled);
    this.ctx = null;
    this.master = null;
    this.noiseBuffer = null;
    this._unlocked = false;
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
  }

  isEnabled() {
    return this.enabled;
  }

  _ensureContext() {
    if (this.ctx) return this.ctx;
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioCtx) return null;
    try {
      this.ctx = new AudioCtx();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.78;

      // Soft limiter so overlapping captures stay warm on iPhone speakers
      const comp = this.ctx.createDynamicsCompressor();
      comp.threshold.value = -14;
      comp.knee.value = 18;
      comp.ratio.value = 4;
      comp.attack.value = 0.002;
      comp.release.value = 0.08;
      this.master.connect(comp);
      comp.connect(this.ctx.destination);

      this.noiseBuffer = this._createNoiseBuffer(this.ctx, 0.25);
    } catch {
      this.ctx = null;
    }
    return this.ctx;
  }

  _createNoiseBuffer(ctx, durationSec) {
    const length = Math.max(1, Math.floor(ctx.sampleRate * durationSec));
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    return buffer;
  }

  unlock() {
    const ctx = this._ensureContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    if (!this._unlocked) {
      try {
        const silent = ctx.createBuffer(1, 1, ctx.sampleRate);
        const src = ctx.createBufferSource();
        src.buffer = silent;
        src.connect(ctx.destination);
        src.start(0);
        this._unlocked = true;
      } catch {
        // Ignore Safari gesture race
      }
    }
  }

  _ready() {
    if (!this.enabled) return null;
    const ctx = this._ensureContext();
    if (!ctx) return null;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    return ctx;
  }

  vibrate(pattern) {
    if (!this.enabled) return;
    try {
      globalThis.navigator?.vibrate?.(pattern);
    } catch {
      // Unsupported on iOS Safari
    }
  }

  /**
   * Layered stone-on-Kaya-wood impact:
   * - Nachiguro slate (1): slightly warmer, denser snap
   * - Hamaguri clam-shell (2): slightly crisper, pearl overtone
   */
  playStoneClack(color = 1, intensity = 1, delay = 0) {
    const ctx = this._ready();
    if (!ctx || !this.master) return;

    const now = ctx.currentTime + delay;
    const gainScale = Math.max(0.15, Math.min(1.25, intensity));
    const jitter = 0.955 + Math.random() * 0.09; // ±4.5% organic pitch variation
    const isWhite = color === 2;

    // 1. Sharp stone-contact transient (bandpass noise burst)
    if (this.noiseBuffer) {
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;

      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime((isWhite ? 2950 : 2350) * jitter, now);
      bp.Q.setValueAtTime(isWhite ? 2.4 : 1.9, now);

      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.0001, now);
      nGain.gain.linearRampToValueAtTime(0.42 * gainScale, now + 0.0012);
      nGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.014);

      src.connect(bp);
      bp.connect(nGain);
      nGain.connect(this.master);
      src.start(now);
      src.stop(now + 0.022);
    }

    // 2. Hard click resonance (high-Q mineral tap)
    const snap = ctx.createOscillator();
    snap.type = 'triangle';
    snap.frequency.setValueAtTime((isWhite ? 4150 : 3450) * jitter, now);
    snap.frequency.exponentialRampToValueAtTime((isWhite ? 1680 : 1280) * jitter, now + 0.012);
    const snapGain = ctx.createGain();
    snapGain.gain.setValueAtTime(0.0001, now);
    snapGain.gain.linearRampToValueAtTime(0.17 * gainScale, now + 0.0009);
    snapGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.016);
    snap.connect(snapGain);
    snapGain.connect(this.master);
    snap.start(now);
    snap.stop(now + 0.02);

    // 3. Kaya wood body drum (fundamental mode ~155-175 Hz)
    const bodyLow = ctx.createOscillator();
    bodyLow.type = 'sine';
    bodyLow.frequency.setValueAtTime((isWhite ? 172 : 158) * jitter, now);
    bodyLow.frequency.exponentialRampToValueAtTime((isWhite ? 124 : 112) * jitter, now + 0.09);
    const lowGain = ctx.createGain();
    lowGain.gain.setValueAtTime(0.0001, now);
    lowGain.gain.linearRampToValueAtTime(0.32 * gainScale, now + 0.0022);
    lowGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.105);
    bodyLow.connect(lowGain);
    lowGain.connect(this.master);
    bodyLow.start(now);
    bodyLow.stop(now + 0.115);

    // 4. Hollow wood secondary mode (~335-380 Hz)
    const bodyMid = ctx.createOscillator();
    bodyMid.type = 'triangle';
    bodyMid.frequency.setValueAtTime((isWhite ? 385 : 342) * jitter, now);
    bodyMid.frequency.exponentialRampToValueAtTime((isWhite ? 292 : 255) * jitter, now + 0.055);
    const midGain = ctx.createGain();
    midGain.gain.setValueAtTime(0.0001, now);
    midGain.gain.linearRampToValueAtTime(0.12 * gainScale, now + 0.0018);
    midGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.068);
    bodyMid.connect(midGain);
    midGain.connect(this.master);
    bodyMid.start(now);
    bodyMid.stop(now + 0.075);

    this.vibrate(10);
  }

  /** Dry staggered stone-gathering clatter into the wooden go-ke bowl. */
  playCapture(count = 1) {
    const ctx = this._ready();
    if (!ctx || !this.master) return;

    const taps = Math.max(1, Math.min(5, count));
    for (let i = 0; i < taps; i++) {
      const delay = 0.055 + i * (0.048 + Math.random() * 0.022);
      const scale = 0.42 - i * 0.045;
      this.playStoneClack(i % 2 === 0 ? 2 : 1, Math.max(0.22, scale), delay);
    }

    // Subtle warm harmonic glow for multi-stone captures
    const base = ctx.currentTime + 0.06;
    const freq = count >= 3 ? PENTA_YO[3] : PENTA_YO[2];
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, base);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, base);
    g.gain.linearRampToValueAtTime(count >= 3 ? 0.075 : 0.048, base + 0.014);
    g.gain.exponentialRampToValueAtTime(0.0001, base + 0.36);
    osc.connect(g);
    g.connect(this.master);
    osc.start(base);
    osc.stop(base + 0.4);

    if (count >= 2) this.vibrate([12, 28, 12]);
  }

  /** Delicate low amber wooden pulse when a group enters Atari (1 liberty left). */
  playAtari() {
    const ctx = this._ready();
    if (!ctx || !this.master) return;

    const now = ctx.currentTime + 0.04;
    const notes = [293.66, 440.0]; // Warm D4 + A4 wood bell
    notes.forEach((f, idx) => {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f, now);
      const g = ctx.createGain();
      const peak = idx === 0 ? 0.09 : 0.04;
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(peak, now + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 0.34);
      osc.connect(g);
      g.connect(this.master);
      osc.start(now);
      osc.stop(now + 0.38);
    });
  }

  /** Ultra-quiet wooden tick while sliding the precision touch crosshair. */
  playTick() {
    const ctx = this._ready();
    if (!ctx || !this.master) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    const jitter = 0.96 + Math.random() * 0.08;
    osc.frequency.setValueAtTime(1180 * jitter, now);
    osc.frequency.exponentialRampToValueAtTime(520 * jitter, now + 0.012);

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(0.045, now + 0.001);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.018);

    osc.connect(g);
    g.connect(this.master);
    osc.start(now);
    osc.stop(now + 0.022);
  }

  /** Quiet double wood knock for pass. */
  playPass() {
    const ctx = this._ready();
    if (!ctx || !this.master) return;

    [0, 0.075].forEach((offset, i) => {
      const t = ctx.currentTime + offset;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(i === 0 ? 220 : 185, t);
      osc.frequency.exponentialRampToValueAtTime(140, t + 0.06);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(0.11, t + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.085);
      osc.connect(g);
      g.connect(this.master);
      osc.start(t);
      osc.stop(t + 0.095);
    });
  }

  /** Soft muted thud for an illegal intersection tap. */
  playIllegal() {
    const ctx = this._ready();
    if (!ctx || !this.master) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(118, now);
    osc.frequency.exponentialRampToValueAtTime(74, now + 0.09);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(0.14, now + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.11);
    osc.connect(g);
    g.connect(this.master);
    osc.start(now);
    osc.stop(now + 0.12);
    this.vibrate([18, 22, 18]);
  }

  /** Warm ascending wooden chime for Dojo steps and couple hints. */
  playDojoStep() {
    const ctx = this._ready();
    if (!ctx || !this.master) return;

    const now = ctx.currentTime + 0.03;
    [392.0, 587.33].forEach((freq, i) => {
      const t = now + i * 0.09;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(0.085, t + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.48);
      osc.connect(g);
      g.connect(this.master);
      osc.start(t);
      osc.stop(t + 0.52);
    });
  }

  /** Delicate chime for a partner reaction stamp. */
  playEmote() {
    const ctx = this._ready();
    if (!ctx || !this.master) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(523.25, now);
    osc.frequency.exponentialRampToValueAtTime(659.25, now + 0.08);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(0.055, now + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);
    osc.connect(g);
    g.connect(this.master);
    osc.start(now);
    osc.stop(now + 0.32);
  }

  /** Serene Japanese Yo-scale resonant chord on game completion. */
  playVictory() {
    const ctx = this._ready();
    if (!ctx || !this.master) return;

    const chord = [PENTA_YO[0], PENTA_YO[2], PENTA_YO[3], PENTA_YO[5]];
    const now = ctx.currentTime + 0.05;
    chord.forEach((freq, i) => {
      const t = now + i * 0.11;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t);

      const overtone = ctx.createOscillator();
      overtone.type = 'triangle';
      overtone.frequency.setValueAtTime(freq * 2, t);

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(0.08 - i * 0.008, t + 0.025);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 1.35);

      const og = ctx.createGain();
      og.gain.setValueAtTime(0.0001, t);
      og.gain.linearRampToValueAtTime(0.018, t + 0.018);
      og.gain.exponentialRampToValueAtTime(0.0001, t + 0.65);

      osc.connect(g);
      overtone.connect(og);
      g.connect(this.master);
      og.connect(this.master);

      osc.start(t);
      overtone.start(t);
      osc.stop(t + 1.45);
      overtone.stop(t + 0.72);
    });
  }
}

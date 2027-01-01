/**
 * Dual-mode Module Web Worker + Main-Thread Client for Living Sensei AI.
 *
 * Usage as Worker: `new Worker(new URL('./ai-worker.js', import.meta.url), { type: 'module' })`
 * Usage from UI:   `import { SenseiWorkerClient } from './src/engine/ai-worker.js'`
 *
 * Automatically falls back to direct main-thread execution when Web Workers are
 * unavailable or fail to load (e.g., `file://` or restricted WebViews).
 */

import { GoGame } from './go-rules.js';
import {
  getSenseiHints,
  chooseAIMove,
  estimateTerritory,
  suggestDeadStones,
} from './sensei-ai.js';

function executeTask(type, serializedGame, opts) {
  const game = serializedGame instanceof GoGame
    ? serializedGame
    : GoGame.deserialize(serializedGame);

  switch (type) {
    case 'getHints':
      return getSenseiHints(game, opts || {});
    case 'chooseMove':
      return chooseAIMove(game, opts || {});
    case 'estimateTerritory':
      return estimateTerritory(game);
    case 'suggestDeadStones':
      return suggestDeadStones(game);
    default:
      throw new Error(`Unknown Sensei worker task: ${type}`);
  }
}

function createCancelledError() {
  const err = new Error('Sensei request cancelled');
  err.name = 'AbortError';
  err.cancelled = true;
  return err;
}

// ---------------------------------------------------------------------------
// Module Web Worker Handler
// ---------------------------------------------------------------------------
const isWorkerScope =
  typeof self !== 'undefined' &&
  typeof WorkerGlobalScope !== 'undefined' &&
  self instanceof WorkerGlobalScope;

if (isWorkerScope) {
  self.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || typeof msg.id !== 'number') return;
    try {
      const result = executeTask(msg.type, msg.game, msg.opts);
      const transfer =
        msg.type === 'estimateTerritory' && result && result.map instanceof Float32Array
          ? [result.map.buffer]
          : [];
      self.postMessage({ id: msg.id, ok: true, result }, transfer);
    } catch (err) {
      self.postMessage({
        id: msg.id,
        ok: false,
        error: err && err.message ? err.message : String(err),
      });
    }
  });
}

// ---------------------------------------------------------------------------
// Main-Thread Client with Stale Request Cancellation & Automatic Fallback
// ---------------------------------------------------------------------------
export class SenseiWorkerClient {
  constructor({ workerUrl = null, preferWorker = true } = {}) {
    this._workerUrl = workerUrl;
    this._worker = null;
    this._useFallback = !preferWorker;
    this._disposed = false;
    this._nextId = 1;
    this._pending = new Map(); // id -> { type, resolve, reject }
    this._latestByType = new Map(); // type -> id
    this._fallbackTimerByType = new Map(); // type -> timerId

    if (!this._useFallback) {
      this._initWorker();
    }
  }

  _initWorker() {
    if (typeof Worker === 'undefined') {
      this._useFallback = true;
      return;
    }
    try {
      const url = this._workerUrl || new URL('./ai-worker.js', import.meta.url);
      const worker = new Worker(url, { type: 'module' });
      worker.addEventListener('message', (e) => this._handleMessage(e));
      worker.addEventListener('error', () => {
        // Gracefully downgrade to main-thread fallback if worker cannot load/run
        this._switchToFallback();
      });
      this._worker = worker;
    } catch {
      this._useFallback = true;
      this._worker = null;
    }
  }

  _switchToFallback() {
    if (this._worker) {
      try {
        this._worker.terminate();
      } catch {
        // ignore
      }
      this._worker = null;
    }
    this._useFallback = true;
    // Reject any worker-bound in-flight messages cleanly so callers aren't hung
    for (const [id, entry] of this._pending.entries()) {
      this._pending.delete(id);
      entry.reject(new Error('Worker unavailable, switched to main-thread fallback'));
    }
  }

  _handleMessage(event) {
    const data = event.data;
    if (!data || typeof data.id !== 'number') return;
    const entry = this._pending.get(data.id);
    if (!entry) return;
    this._pending.delete(data.id);
    if (this._latestByType.get(entry.type) === data.id) {
      this._latestByType.delete(entry.type);
    }
    if (data.ok) {
      entry.resolve(data.result);
    } else {
      entry.reject(new Error(data.error || 'Sensei worker error'));
    }
  }

  _cancelPrevious(type) {
    const prevId = this._latestByType.get(type);
    if (prevId !== undefined) {
      const prevEntry = this._pending.get(prevId);
      if (prevEntry) {
        this._pending.delete(prevId);
        prevEntry.reject(createCancelledError());
      }
      this._latestByType.delete(type);
    }
    const prevTimer = this._fallbackTimerByType.get(type);
    if (prevTimer !== undefined) {
      clearTimeout(prevTimer);
      this._fallbackTimerByType.delete(type);
    }
  }

  _request(type, serializedGame, opts) {
    if (this._disposed) {
      return Promise.reject(createCancelledError());
    }
    this._cancelPrevious(type);

    const id = this._nextId++;
    this._latestByType.set(type, id);

    // Ensure payload is plain JSON-safe for postMessage even if caller passed a GoGame instance
    const payload = serializedGame instanceof GoGame
      ? serializedGame.serialize()
      : serializedGame;

    return new Promise((resolve, reject) => {
      this._pending.set(id, { type, resolve, reject });

      if (this._worker && !this._useFallback) {
        try {
          this._worker.postMessage({ id, type, game: payload, opts });
          return;
        } catch {
          this._switchToFallback();
          // Fall through to execute this request on main thread immediately
          this._pending.set(id, { type, resolve, reject });
        }
      }

      // Main-thread fallback yielded onto next macrotask so UI paints stay crisp
      const timer = setTimeout(() => {
        this._fallbackTimerByType.delete(type);
        const entry = this._pending.get(id);
        if (!entry) return;
        this._pending.delete(id);
        if (this._latestByType.get(type) === id) {
          this._latestByType.delete(type);
        }
        try {
          entry.resolve(executeTask(type, payload, opts));
        } catch (err) {
          entry.reject(err);
        }
      }, 0);
      this._fallbackTimerByType.set(type, timer);
    });
  }

  getHints(serializedGame, opts = {}) {
    return this._request('getHints', serializedGame, opts);
  }

  chooseMove(serializedGame, opts = {}) {
    return this._request('chooseMove', serializedGame, opts);
  }

  estimateTerritory(serializedGame) {
    return this._request('estimateTerritory', serializedGame, undefined);
  }

  suggestDeadStones(serializedGame) {
    return this._request('suggestDeadStones', serializedGame, undefined);
  }

  dispose() {
    this._disposed = true;
    for (const timer of this._fallbackTimerByType.values()) {
      clearTimeout(timer);
    }
    this._fallbackTimerByType.clear();
    for (const entry of this._pending.values()) {
      entry.reject(createCancelledError());
    }
    this._pending.clear();
    this._latestByType.clear();
    if (this._worker) {
      try {
        this._worker.terminate();
      } catch {
        // ignore
      }
      this._worker = null;
    }
  }
}

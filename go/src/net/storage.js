// Safe localStorage wrapper (Safari Private Browsing & quota-safe)

const SESSION_KEY = 'goban_session_v1';
const PREFS_SLOT = 'goban_prefs_v1';

export const DEFAULT_PREFS = Object.freeze({
  theme: 'dark',
  sound: true,
  showLiberties: true,
  showAtari: true,
  showTerritory: false,
  showCoords: false,
  confirmMove: false,
  boardSize: 9,
  aiLevel: 'gentle',
  dojoCompleted: false,
});

function getStorage() {
  try {
    const ls = globalThis.localStorage;
    if (!ls || typeof ls.getItem !== 'function' || typeof ls.setItem !== 'function') {
      return null;
    }
    return ls;
  } catch {
    return null;
  }
}

function safeRead(key) {
  const ls = getStorage();
  if (!ls) return null;
  try {
    const raw = ls.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function safeWrite(key, value) {
  const ls = getStorage();
  if (!ls) return false;
  try {
    ls.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function safeRemove(key) {
  const ls = getStorage();
  if (!ls) return false;
  try {
    ls.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function saveSession(session) {
  if (!session || typeof session !== 'object') return false;
  return safeWrite(SESSION_KEY, {
    ...session,
    savedAt: Date.now(),
  });
}

export function loadSession() {
  const data = safeRead(SESSION_KEY);
  if (!data || typeof data !== 'object') return null;
  return data;
}

export function clearSession() {
  return safeRemove(SESSION_KEY);
}

export function savePrefs(prefs) {
  const current = loadPrefs();
  const next = { ...DEFAULT_PREFS, ...current };
  if (prefs && typeof prefs === 'object') {
    for (const key of Object.keys(DEFAULT_PREFS)) {
      if (Object.prototype.hasOwnProperty.call(prefs, key) && typeof prefs[key] === typeof DEFAULT_PREFS[key]) {
        next[key] = prefs[key];
      }
    }
  }
  safeWrite(PREFS_SLOT, next);
  return next;
}

export function loadPrefs() {
  const data = safeRead(PREFS_SLOT);
  const merged = { ...DEFAULT_PREFS };
  if (data && typeof data === 'object') {
    for (const key of Object.keys(DEFAULT_PREFS)) {
      if (Object.prototype.hasOwnProperty.call(data, key) && typeof data[key] === typeof DEFAULT_PREFS[key]) {
        merged[key] = data[key];
      }
    }
  }
  return merged;
}

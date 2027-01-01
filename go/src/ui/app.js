// Main application controller for «Гобан — Го для двоих».
// Connects GoGame, SenseiWorkerClient, RoomSync, QR invites, Dojo, and GobanCanvas.

import { BLACK, WHITE, GoGame, getStarPoints, opponent } from '../engine/go-rules.js';
import { SenseiWorkerClient } from '../engine/ai-worker.js';
import { RoomSync, parseInviteFromLocation } from '../net/sync-engine.js';
import { generateQRCodeSVG } from '../net/qr.js';
import {
  saveSession,
  loadSession,
  clearSession,
  savePrefs,
  loadPrefs,
} from '../net/storage.js';
import { DOJO_LESSONS, createLessonGame } from '../tutorial/dojo.js';
import { RU_COPY } from '../i18n/ru-copy.js';
import { GobanCanvas } from './board-canvas.js';
import { GobanSound } from './sound.js';

const $ = (id) => document.getElementById(id);

function formatNumRu(n) {
  return Number.isInteger(n) ? String(n) : String(n).replace('.', ',');
}

function buildHeroGame() {
  // Balanced, serene classic 9×9 opening constellation behind the entry sheet.
  const g = new GoGame({ size: 9, komi: 6.5 });
  const moves = [
    [2, 2], [6, 6],
    [6, 2], [2, 6],
    [4, 4], [4, 2],
    [5, 4], [3, 6],
    [2, 4], [6, 4],
    [4, 6],
  ];
  for (const [x, y] of moves) g.play(x, y);
  return g;
}

function defaultKomiForSize(size) {
  return size === 19 ? 7.5 : 6.5;
}

function isLocalhostHost() {
  const h = globalThis.location?.hostname || '';
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

async function resolveShareBaseUrl() {
  if (!isLocalhostHost()) {
    return `${location.origin}${location.pathname}`;
  }
  try {
    const res = await fetch('/api/lan', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      if (data?.preferredLanUrl) {
        const clean = String(data.preferredLanUrl).replace(/\/+$/, '');
        return `${clean}${location.pathname}`;
      }
    }
  } catch {
    // Fall back to current origin when static server has no /api/lan
  }
  return `${location.origin}${location.pathname}`;
}

class GobanApp {
  constructor() {
    this.prefs = loadPrefs();
    this.sound = new GobanSound({ enabled: this.prefs.sound });
    this.sensei = new SenseiWorkerClient();
    this.roomSync = null;

    this.mode = 'hero'; // 'hero' | 'online' | 'ai' | 'local' | 'dojo'
    this.game = buildHeroGame();
    this.myColor = null; // null = both sides local; BLACK | WHITE in online/ai
    this.hostColor = BLACK;
    this.isRoomHost = false;
    this.aiLevel = this.prefs.aiLevel || 'gentle';
    this.aiThinking = false;
    this.aiToken = 0;

    // Contextual states
    this.hints = [];
    this.selectedHintIndex = -1;
    this.territoryMap = null;
    this.pendingPoint = null;
    this.whisperActionFn = null;
    this.dialogHandlers = null;
    this.activeSheetId = null;

    // Setup sheet draft state
    this.setupMode = 'ai';
    this.draftSize = this.prefs.boardSize || 9;
    this.draftLevel = this.prefs.aiLevel || 'gentle';
    this.draftColor = BLACK;

    // Online room state
    this.roomState = {
      roomId: null,
      shareCode: null,
      key: null,
      inviteUrl: '',
      status: 'idle',
      transport: 'none',
      peerOnline: false,
    };

    // Scoring state
    this.scoreSelfAccepted = false;
    this.scorePeerAccepted = false;
    this.deadSuggestedForMove = -1;

    // Dojo state
    this.dojo = {
      index: 0,
      solved: false,
      hintShown: false,
      nudgeText: '',
      nudgeTimer: null,
      revertTimer: null,
    };

    // Replay state
    this.replay = {
      active: false,
      index: 0,
    };

    this._emoteTimer = null;
    this._whisperResetTimer = null;
    this._prevCaptures = { [BLACK]: 0, [WHITE]: 0 };

    this.board = new GobanCanvas($('goban-canvas'), {
      onGesture: () => this.sound.unlock(),
      onTick: () => this.sound.playTick(),
      onPlay: (x, y) => this.handleBoardPlay(x, y),
      onHover: (pt) => this.handleLocalHover(pt),
      onIllegalTap: (x, y, reason) => this.handleIllegalTap(reason),
      onDeadToggle: (x, y) => this.handleDeadToggle(x, y),
      onHintSelect: (idx, hint) => this.handleHintSelect(idx, hint),
      onPendingChange: (pt) => this.handlePendingChange(pt),
    });

    this._populateStaticCopy();
    this._applyTheme(this.prefs.theme, false);
    this._syncPrefUI();
    this._bindEvents();
    this._registerServiceWorker();
    this._boot();
  }

  // ------------------------------------------------------------------
  // Initialization & Static Copy Population
  // ------------------------------------------------------------------

  _populateStaticCopy() {
    // Emote buttons
    const emoteGrid = $('emote-grid');
    emoteGrid.innerHTML = '';
    for (const em of RU_COPY.emotes) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'emote-btn';
      btn.textContent = em.label;
      btn.addEventListener('click', () => {
        this.sound.unlock();
        if (this.roomSync && this.mode === 'online') {
          this.roomSync.sendEmote(em.id);
          this._showEmoteToast(em.label);
          this.sound.playEmote();
        }
        this.closeSheet();
      });
      emoteGrid.appendChild(btn);
    }

    // 4-card concise rules sheet
    const rulesList = $('rules-list');
    rulesList.innerHTML = '';
    for (const card of RU_COPY.rulesCards) {
      const item = document.createElement('article');
      item.className = 'rule-item';
      const h3 = document.createElement('h3');
      h3.textContent = card.title;
      const p = document.createElement('p');
      p.textContent = card.text;
      item.append(h3, p);
      rulesList.appendChild(item);
    }
  }

  _registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    if (location.protocol !== 'https:' && !isLocalhostHost()) return;
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  async _boot() {
    // Check if opened from QR code or shared link (#room=...&k=...)
    const invite = parseInviteFromLocation();
    if (invite?.roomId) {
      this._hideStartOverlay();
      await this.joinOnlineRoom({
        roomId: invite.roomId,
        key: invite.key,
        shareCode: invite.shareCode,
      });
      return;
    }

    // Check saved unfinished match for 1-tap resume
    this._refreshResumeBanner();
    this._renderAll();
  }

  _refreshResumeBanner() {
    const saved = loadSession();
    const btn = $('btn-resume-saved');
    if (saved?.serializedGame && (saved.mode === 'ai' || saved.mode === 'local' || saved.mode === 'online')) {
      try {
        const g = GoGame.deserialize(saved.serializedGame);
        if (g.phase !== 'finished' && g.history.length > 0) {
          const modeName = saved.mode === 'ai'
            ? 'С Сэнсэем'
            : saved.mode === 'online'
              ? (saved.shareCode || 'Онлайн')
              : 'На одном экране';
          $('resume-meta').textContent = `${g.size}×${g.size} · ${modeName} · ход ${g.history.length}`;
          btn.hidden = false;
          return;
        }
      } catch {
        // Ignore corrupt storage
      }
    }
    btn.hidden = true;
  }

  // ------------------------------------------------------------------
  // Event Binding
  // ------------------------------------------------------------------

  _bindEvents() {
    // Start overlay actions
    $('btn-resume-saved').addEventListener('click', () => {
      this.sound.unlock();
      this._resumeSavedSession();
    });
    $('btn-mode-online').addEventListener('click', () => {
      this.sound.unlock();
      this.openRoomSheet('create');
    });
    $('btn-mode-dojo').addEventListener('click', () => {
      this.sound.unlock();
      this.startDojo(0);
    });
    $('btn-mode-sensei').addEventListener('click', () => {
      this.sound.unlock();
      this.openSetupSheet('ai');
    });
    $('btn-mode-local').addEventListener('click', () => {
      this.sound.unlock();
      this.openSetupSheet('local');
    });
    $('btn-start-theme').addEventListener('click', () => {
      this.sound.unlock();
      this._toggleTheme();
    });
    $('btn-start-rules').addEventListener('click', () => {
      this.sound.unlock();
      this.openSheet('sheet-rules');
    });

    // Top bar
    $('btn-menu').addEventListener('click', () => {
      this.sound.unlock();
      this._showStartOverlay();
    });
    $('btn-rules').addEventListener('click', () => {
      this.sound.unlock();
      this.openSheet('sheet-rules');
    });

    // Bottom dock
    $('btn-hint').addEventListener('click', () => {
      this.sound.unlock();
      this.requestSenseiHints();
    });
    $('btn-lenses').addEventListener('click', () => {
      this.sound.unlock();
      this.openSheet('sheet-lenses');
    });
    $('btn-undo').addEventListener('click', () => {
      this.sound.unlock();
      this.handleUndoClick();
    });
    $('btn-pass').addEventListener('click', () => {
      this.sound.unlock();
      this.handlePassClick();
    });
    $('btn-more').addEventListener('click', () => {
      this.sound.unlock();
      this._prepareMoreSheet();
      this.openSheet('sheet-more');
    });

    // Whisper strip inline action
    $('whisper-action').addEventListener('click', () => {
      this.sound.unlock();
      const fn = this.whisperActionFn;
      this.whisperActionFn = null;
      $('whisper-action').hidden = true;
      fn?.();
    });

    // Confirm move bar
    $('btn-cancel-move').addEventListener('click', () => {
      this.sound.unlock();
      this.board.clearPending();
    });
    $('btn-confirm-move').addEventListener('click', () => {
      this.sound.unlock();
      this.board.confirmPending();
    });

    // Dojo bar
    $('btn-dojo-exit').addEventListener('click', () => {
      this.sound.unlock();
      this._exitDojo();
    });
    $('btn-dojo-hint').addEventListener('click', () => {
      this.sound.unlock();
      const lesson = DOJO_LESSONS[this.dojo.index];
      if (!lesson) return;
      this.dojo.hintShown = true;
      this.dojo.nudgeText = '';
      if (this.dojo.nudgeTimer) {
        clearTimeout(this.dojo.nudgeTimer);
        this.dojo.nudgeTimer = null;
      }
      this.sound.playDojoStep();
      $('dojo-body').textContent = lesson.hintText;
      this._renderBoard();
    });
    $('btn-dojo-next').addEventListener('click', () => {
      this.sound.unlock();
      if (this.dojo.index + 1 < DOJO_LESSONS.length) {
        this.startDojo(this.dojo.index + 1);
      } else {
        this._savePref('dojoCompleted', true);
        this.openSheet('sheet-dojo-done');
      }
    });

    // Scoring bar
    $('btn-score-resume').addEventListener('click', () => {
      this.sound.unlock();
      this.handleResumePlaying();
    });
    $('btn-score-agree').addEventListener('click', () => {
      this.sound.unlock();
      this.handleAgreeScore();
    });

    // Replay bar
    $('btn-replay-exit').addEventListener('click', () => {
      this.sound.unlock();
      this.exitReplay();
    });
    $('btn-replay-prev').addEventListener('click', () => {
      this.sound.unlock();
      this.setReplayIndex(this.replay.index - 1);
    });
    $('btn-replay-next').addEventListener('click', () => {
      this.sound.unlock();
      this.setReplayIndex(this.replay.index + 1);
    });
    $('replay-slider').addEventListener('input', (e) => {
      this.setReplayIndex(Number(e.target.value));
    });

    // Sheet backdrop & close buttons
    $('sheet-backdrop').addEventListener('click', () => this.closeSheet());
    document.querySelectorAll('[data-close-sheet]').forEach((btn) => {
      btn.addEventListener('click', () => this.closeSheet());
    });

    // Room sheet tabs & choices
    $('tab-room-create').addEventListener('click', () => this._setRoomTab('create'));
    $('tab-room-join').addEventListener('click', () => this._setRoomTab('join'));
    this._bindChoiceGroup('room-size-row', 'size', (val) => {
      this.draftSize = Number(val);
      $('room-size-hint').textContent = RU_COPY.sizes[this.draftSize]?.desc || '';
    });
    this._bindChoiceGroup('room-color-row', 'color', (val) => {
      this.draftColor = Number(val);
    });
    $('btn-create-room').addEventListener('click', () => {
      this.sound.unlock();
      this.createOnlineRoom();
    });
    $('btn-join-room').addEventListener('click', () => {
      this.sound.unlock();
      this._submitJoinByCode();
    });
    $('input-room-code').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this._submitJoinByCode();
      }
    });
    $('btn-copy-code').addEventListener('click', () => this._copyText(this.roomState.shareCode, RU_COPY.room.codeCopied));
    $('btn-copy-link').addEventListener('click', () => this._copyText(this.roomState.inviteUrl, RU_COPY.room.copied));
    $('btn-share-room').addEventListener('click', () => this._shareInvite());

    // Setup sheet (AI / local)
    this._bindChoiceGroup('setup-size-row', 'size', (val) => {
      this.draftSize = Number(val);
      $('setup-size-hint').textContent = RU_COPY.sizes[this.draftSize]?.desc || '';
    });
    this._bindChoiceGroup('setup-level-row', 'level', (val) => {
      this.draftLevel = val;
      $('setup-level-hint').textContent = RU_COPY.aiLevels[this.draftLevel]?.desc || '';
    });
    this._bindChoiceGroup('setup-color-row', 'color', (val) => {
      this.draftColor = Number(val);
    });
    $('btn-start-setup').addEventListener('click', () => {
      this.sound.unlock();
      this._savePref('boardSize', this.draftSize);
      if (this.setupMode === 'ai') {
        this._savePref('aiLevel', this.draftLevel);
        this.startAIGame({ size: this.draftSize, level: this.draftLevel, playerColor: this.draftColor });
      } else {
        this.startLocalGame({ size: this.draftSize });
      }
      this.closeSheet();
    });

    // Lenses toggles & theme
    document.querySelectorAll('.toggle-row[data-pref]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.sound.unlock();
        const key = btn.dataset.pref;
        const next = !this.prefs[key];
        this._savePref(key, next);
        if (key === 'sound') this.sound.setEnabled(next);
        if (key === 'showTerritory' && next) this._refreshTerritory();
        if (key === 'confirmMove' && !next) this.board.clearPending();
        this._syncPrefUI();
        this._renderBoard();
      });
    });
    $('btn-theme-dark').addEventListener('click', () => this._applyTheme('dark', true));
    $('btn-theme-light').addEventListener('click', () => this._applyTheme('light', true));

    // More drawer actions
    $('btn-more-share').addEventListener('click', () => {
      if (this.roomState.inviteUrl) {
        this._showWaitingRoomPane();
        this.openSheet('sheet-room');
      }
    });
    $('btn-more-replay').addEventListener('click', () => {
      this.closeSheet();
      this.enterReplay();
    });
    $('btn-more-dojo').addEventListener('click', () => {
      this.closeSheet();
      this.startDojo(0);
    });
    $('btn-more-rules').addEventListener('click', () => this.openSheet('sheet-rules'));
    $('btn-more-new').addEventListener('click', () => {
      this.closeSheet();
      this._showStartOverlay();
    });
    $('btn-more-leave').addEventListener('click', () => {
      this.closeSheet();
      this.leaveOnlineRoom();
    });

    // Rules shortcut to Dojo
    $('btn-rules-dojo').addEventListener('click', () => {
      this.closeSheet();
      this.startDojo(0);
    });

    // Generic dialog
    $('btn-dialog-cancel').addEventListener('click', () => {
      const fn = this.dialogHandlers?.onCancel;
      this.dialogHandlers = null;
      this.closeSheet();
      fn?.();
    });
    $('btn-dialog-confirm').addEventListener('click', () => {
      const fn = this.dialogHandlers?.onConfirm;
      this.dialogHandlers = null;
      this.closeSheet();
      fn?.();
    });

    // Victory overlay
    $('btn-victory-again').addEventListener('click', () => {
      this.sound.unlock();
      this.handleRematch();
    });
    $('btn-victory-replay').addEventListener('click', () => {
      this.closeSheet();
      this.enterReplay();
    });
    $('btn-victory-menu').addEventListener('click', () => {
      this.closeSheet();
      this._showStartOverlay();
    });

    // Dojo done sheet
    $('btn-dojo-done-play').addEventListener('click', () => {
      this.closeSheet();
      this.startAIGame({ size: 9, level: 'gentle', playerColor: BLACK });
    });
    $('btn-dojo-done-online').addEventListener('click', () => {
      this.openRoomSheet('create');
    });

    // Escape closes active sheet
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.activeSheetId) {
        this.closeSheet();
      }
    });
  }

  _bindChoiceGroup(containerId, dataAttr, onChange) {
    const group = $(containerId);
    group.querySelectorAll('.choice-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        group.querySelectorAll('.choice-btn').forEach((b) => b.classList.remove('is-selected'));
        btn.classList.add('is-selected');
        onChange(btn.dataset[dataAttr]);
      });
    });
  }

  // ------------------------------------------------------------------
  // Theme & Preferences
  // ------------------------------------------------------------------

  _savePref(key, value) {
    this.prefs = savePrefs({ ...this.prefs, [key]: value });
  }

  _toggleTheme() {
    this._applyTheme(this.prefs.theme === 'dark' ? 'light' : 'dark', true);
  }

  _applyTheme(theme, persist = true) {
    const next = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    $('meta-theme-color')?.setAttribute('content', next === 'dark' ? '#070609' : '#f3ede2');
    $('btn-start-theme').textContent = next === 'dark' ? 'Утро · Кипарис' : 'Сумерки · Кая';
    $('btn-theme-dark').classList.toggle('is-selected', next === 'dark');
    $('btn-theme-light').classList.toggle('is-selected', next === 'light');
    if (persist) this._savePref('theme', next);
    this.board.setState({ theme: next });
  }

  _syncPrefUI() {
    document.querySelectorAll('.toggle-row[data-pref]').forEach((btn) => {
      const val = Boolean(this.prefs[btn.dataset.pref]);
      btn.setAttribute('aria-checked', String(val));
    });
  }

  // ------------------------------------------------------------------
  // Sheets & Overlay Navigation
  // ------------------------------------------------------------------

  _hideStartOverlay() {
    $('start-overlay').hidden = true;
    $('app-shell').classList.remove('is-hero');
    this.board.resize();
  }

  _showStartOverlay() {
    this.closeSheet();
    this._refreshResumeBanner();
    $('start-overlay').hidden = false;
    $('app-shell').classList.add('is-hero');
    this.board.setState({ ambientPulse: true, interactive: false });
    this.board.resize();
  }

  openSheet(id) {
    this.closeSheet();
    this.activeSheetId = id;
    $('sheet-backdrop').hidden = false;
    $(id).hidden = false;
  }

  closeSheet() {
    if (this.activeSheetId) {
      $(this.activeSheetId).hidden = true;
      this.activeSheetId = null;
    }
    $('sheet-backdrop').hidden = true;
  }

  openRoomSheet(tab = 'create') {
    this._setRoomTab(tab);
    this.openSheet('sheet-room');
  }

  _setRoomTab(tab) {
    const isCreate = tab === 'create';
    $('tab-room-create').classList.toggle('is-active', isCreate);
    $('tab-room-create').setAttribute('aria-selected', String(isCreate));
    $('tab-room-join').classList.toggle('is-active', !isCreate);
    $('tab-room-join').setAttribute('aria-selected', String(!isCreate));
    $('room-tabs').hidden = false;
    $('pane-room-create').hidden = !isCreate;
    $('pane-room-waiting').hidden = true;
    $('pane-room-join').hidden = isCreate;
    $('join-error').hidden = true;
  }

  _showWaitingRoomPane() {
    $('room-tabs').hidden = true;
    $('pane-room-create').hidden = true;
    $('pane-room-join').hidden = true;
    $('pane-room-waiting').hidden = false;
  }

  openSetupSheet(mode) {
    this.setupMode = mode;
    $('setup-sheet-title').textContent = mode === 'ai' ? 'Партия с Сэнсэем' : 'На одном экране';
    $('setup-level-group').hidden = mode !== 'ai';
    $('setup-color-group').hidden = mode !== 'ai';
    this.openSheet('sheet-setup');
  }

  _openDialog({ title, text, confirmLabel, cancelLabel, onConfirm, onCancel }) {
    $('dialog-title').textContent = title;
    $('dialog-text').textContent = text;
    $('btn-dialog-confirm').textContent = confirmLabel;
    $('btn-dialog-cancel').textContent = cancelLabel;
    this.dialogHandlers = { onConfirm, onCancel };
    this.openSheet('sheet-dialog');
  }

  _prepareMoreSheet() {
    const isOnline = this.mode === 'online' && Boolean(this.roomSync);
    $('emotes-group').hidden = !isOnline;
    $('btn-more-share').hidden = !isOnline;
    $('btn-more-leave').hidden = !isOnline;
    $('btn-more-replay').hidden = this.mode === 'dojo' || this.game.history.length === 0;
  }

  // ------------------------------------------------------------------
  // Game Mode Starters
  // ------------------------------------------------------------------

  _teardownActiveRun() {
    this.aiToken++;
    this.aiThinking = false;
    if (this.dojo.revertTimer) {
      clearTimeout(this.dojo.revertTimer);
      this.dojo.revertTimer = null;
    }
    if (this.dojo.nudgeTimer) {
      clearTimeout(this.dojo.nudgeTimer);
      this.dojo.nudgeTimer = null;
    }
    this.dojo.nudgeText = '';
    this.hints = [];
    this.selectedHintIndex = -1;
    this.territoryMap = null;
    this.pendingPoint = null;
    this.replay.active = false;
    this.scoreSelfAccepted = false;
    this.scorePeerAccepted = false;
    this.deadSuggestedForMove = -1;
    this.board.setPartnerHover(null);
    this.board.clearPending();
  }

  startLocalGame({ size = 9 } = {}) {
    this.leaveOnlineRoomSilent();
    this._teardownActiveRun();
    this.mode = 'local';
    this.myColor = null;
    this.game = new GoGame({ size, komi: defaultKomiForSize(size) });
    this._prevCaptures = { [BLACK]: 0, [WHITE]: 0 };
    this._hideStartOverlay();
    this._setWhisper(RU_COPY.whispers.moveBlack, 'neutral');
    this._persistSession();
    this._renderAll();
  }

  startAIGame({ size = 9, level = 'gentle', playerColor = BLACK } = {}) {
    this.leaveOnlineRoomSilent();
    this._teardownActiveRun();
    this.mode = 'ai';
    this.aiLevel = level;
    this.myColor = playerColor;
    this.game = new GoGame({ size, komi: defaultKomiForSize(size) });
    this._prevCaptures = { [BLACK]: 0, [WHITE]: 0 };
    this._hideStartOverlay();
    this._setWhisper(
      playerColor === BLACK ? RU_COPY.whispers.ready : RU_COPY.colors.senseiTurn + '…',
      playerColor === BLACK ? 'amber' : 'neutral'
    );
    this._persistSession();
    this._renderAll();
    if (this.game.turn !== this.myColor) {
      this._scheduleAIMove();
    }
  }

  startDojo(stepIndex = 0) {
    this.leaveOnlineRoomSilent();
    this._teardownActiveRun();
    const idx = Math.max(0, Math.min(DOJO_LESSONS.length - 1, stepIndex));
    const lesson = DOJO_LESSONS[idx];
    this.mode = 'dojo';
    this.myColor = lesson.playerColor;
    this.dojo.index = idx;
    this.dojo.solved = false;
    this.dojo.hintShown = false;
    this.dojo.nudgeText = '';
    this.game = createLessonGame(lesson, GoGame);
    this._prevCaptures = { [BLACK]: 0, [WHITE]: 0 };
    this._hideStartOverlay();
    this._renderAll();
  }

  _exitDojo() {
    this._teardownActiveRun();
    this.mode = 'hero';
    this.game = buildHeroGame();
    this._showStartOverlay();
    this._renderAll();
  }

  _resumeSavedSession() {
    const saved = loadSession();
    if (!saved?.serializedGame) return;
    try {
      const restored = GoGame.deserialize(saved.serializedGame);
      if (saved.mode === 'online' && saved.roomId) {
        this._hideStartOverlay();
        this.game = restored;
        this.myColor = saved.myColor ?? BLACK;
        this.hostColor = saved.hostColor ?? BLACK;
        this.joinOnlineRoom({
          roomId: saved.roomId,
          // Reuse the entry path the player chose. Code entry and an invite link
          // are different RoomSync inputs, even after local persistence.
          key: saved.joinMethod === 'code' ? undefined : saved.key,
          shareCode: saved.shareCode,
          keepGame: true,
          isHost: Boolean(saved.isRoomHost),
        });
        return;
      }
      this._teardownActiveRun();
      this.mode = saved.mode || 'local';
      this.myColor = saved.myColor ?? null;
      this.aiLevel = saved.aiLevel || this.prefs.aiLevel || 'gentle';
      this.game = restored;
      this._prevCaptures = { ...restored.captures };
      this._hideStartOverlay();
      this._setWhisper(this._defaultTurnWhisper(), this._isMyTurn() ? 'amber' : 'neutral');
      this._renderAll();
      if (this.prefs.showTerritory) this._refreshTerritory();
      if (this.mode === 'ai' && this.game.phase === 'playing' && !this._isMyTurn()) {
        this._scheduleAIMove();
      }
    } catch {
      clearSession();
      this._refreshResumeBanner();
    }
  }

  _persistSession() {
    if (this.mode === 'hero' || this.mode === 'dojo') return;
    saveSession({
      mode: this.mode,
      myColor: this.myColor,
      hostColor: this.hostColor,
      isRoomHost: this.isRoomHost,
      joinMethod: this.roomState.joinMethod,
      aiLevel: this.aiLevel,
      roomId: this.roomState.roomId,
      shareCode: this.roomState.shareCode,
      key: this.roomState.key,
      serializedGame: this.game.serialize(),
    });
  }

  // ------------------------------------------------------------------
  // Two-Phone Online Room Lifecycle
  // ------------------------------------------------------------------

  _ensureRoomSync() {
    this.leaveOnlineRoomSilent();
    const sync = new RoomSync();
    sync.on('status', (st) => this._handleRoomStatus(st));
    sync.on('peer-joined', () => this._handlePeerJoined());
    sync.on('peer-left', () => this._handlePeerLeft());
    sync.on('message', (msg) => this._handleRoomMessage(msg));
    this.roomSync = sync;
    return sync;
  }

  async createOnlineRoom() {
    this._teardownActiveRun();
    this.mode = 'online';
    this.isRoomHost = true;
    this.hostColor = this.draftColor;
    this.myColor = this.draftColor;
    const size = this.draftSize;
    this.game = new GoGame({ size, komi: defaultKomiForSize(size) });
    this._prevCaptures = { [BLACK]: 0, [WHITE]: 0 };

    const baseUrl = await resolveShareBaseUrl();
    const sync = this._ensureRoomSync();
    const created = await sync.createRoom({
      size,
      komi: this.game.komi,
      handicap: 0,
      hostColor: this.hostColor,
      baseUrl,
    });

    this.roomState = {
      ...this.roomState,
      ...created,
      joinMethod: 'host',
      status: 'waiting',
      peerOnline: false,
    };

    // Push initial state snapshot so late-joining or reconnecting partner syncs immediately
    sync.sendStateSync(this.game.serialize(), {
      hostColor: this.hostColor,
      size: this.game.size,
      komi: this.game.komi,
      moveNumber: 0,
    }).catch(() => {});

    // Render crisp high-contrast QR SVG
    $('qr-plate').innerHTML = generateQRCodeSVG(created.inviteUrl, {
      size: 220,
      fg: '#0b090e',
      bg: '#f5efe3',
      quietZone: 3,
    });
    $('room-code-display').textContent = created.shareCode;
    $('waiting-status-text').textContent = RU_COPY.room.waitingTitle;
    $('waiting-hint').textContent = RU_COPY.room.waitingHint;
    this._showWaitingRoomPane();
    this._hideStartOverlay();
    this._persistSession();
    this._renderAll();
  }

  async _submitJoinByCode() {
    const raw = $('input-room-code').value.trim().toUpperCase();
    if (!raw || raw.length < 4) {
      $('join-error').textContent = RU_COPY.room.invalidCode;
      $('join-error').hidden = false;
      return;
    }
    $('join-error').hidden = true;
    await this.joinOnlineRoom({ shareCode: raw, roomId: raw });
    this.closeSheet();
    this._hideStartOverlay();
  }

  async joinOnlineRoom({ roomId, key, shareCode, keepGame = false, isHost = false } = {}) {
    if (!keepGame) {
      this._teardownActiveRun();
      this.game = new GoGame({ size: 9, komi: 6.5 });
      this._prevCaptures = { [BLACK]: 0, [WHITE]: 0 };
      this.myColor = WHITE;
    }
    this.mode = 'online';
    this.isRoomHost = Boolean(isHost);
    const sync = this._ensureRoomSync();
    this._setWhisper(RU_COPY.room.connecting, 'neutral');
    const joined = await sync.joinRoom({ roomId, key, shareCode });
    this.roomState = {
      ...this.roomState,
      ...joined,
      joinMethod: isHost ? 'host' : key ? 'link' : 'code',
      inviteUrl: location.href,
      status: 'waiting',
    };
    this._persistSession();
    this._renderAll();
  }

  leaveOnlineRoomSilent() {
    if (this.roomSync) {
      try {
        this.roomSync.leave();
      } catch {
        // ignore
      }
      this.roomSync = null;
    }
  }

  leaveOnlineRoom() {
    this.leaveOnlineRoomSilent();
    this.roomState = {
      roomId: null,
      shareCode: null,
      key: null,
      inviteUrl: '',
      status: 'idle',
      transport: 'none',
      peerOnline: false,
    };
    clearSession();
    // Clear #room hash cleanly without reloading
    if (location.hash) {
      history.replaceState(null, '', location.pathname + location.search);
    }
    this._showStartOverlay();
    this._renderAll();
  }

  _handleRoomStatus(st) {
    this.roomState.status = st.state;
    this.roomState.transport = st.transport;
    this.roomState.peerOnline = Boolean(st.peerOnline);

    const dot = $('room-dot');
    dot.dataset.state = st.state;
    const labelMap = {
      connecting: RU_COPY.room.connecting,
      waiting: RU_COPY.room.waiting,
      connected: RU_COPY.room.connected,
      reconnecting: RU_COPY.room.reconnecting,
      offline: RU_COPY.room.offline,
    };
    const label = labelMap[st.state] || '';
    $('room-pill-label').textContent = label;
    if (this.activeSheetId === 'sheet-room' && !$('pane-room-waiting').hidden) {
      $('waiting-status-text').textContent = st.peerOnline
        ? RU_COPY.room.connected
        : label || RU_COPY.room.waitingTitle;
    }
  }

  _handlePeerJoined() {
    this.roomState.peerOnline = true;
    this.sound.playDojoStep();
    if (this.activeSheetId === 'sheet-room' && !$('pane-room-waiting').hidden) {
      this.closeSheet();
    }
    // The guest starts with a temporary board before receiving the room settings.
    // Only the host may publish the initial board and seat assignment.
    if (this.isRoomHost && this.roomSync && this.game) {
      this.roomSync.sendStateSync(this.game.serialize(), {
        hostColor: this.hostColor,
        moveNumber: this.game.history.length,
      }).catch(() => {});
    }
    this._setWhisper(RU_COPY.room.peerJoined, 'amber', 3200);
    this._renderTopBar();
  }

  _handlePeerLeft() {
    this.roomState.peerOnline = false;
    this.board.setPartnerHover(null);
    this._setWhisper(RU_COPY.room.peerLeft, 'neutral');
    this._renderTopBar();
  }

  _handleRoomMessage({ type, payload }) {
    if (!payload) return;

    // A reconnect may replay the last move or pass after the local game was
    // restored. One saved pass must never become two votes to start scoring.
    if ((type === 'move' || type === 'pass') && Number.isInteger(payload.moveNumber)) {
      const next = this.game.history.length + 1;
      if (payload.moveNumber < next) return;
      if (payload.moveNumber > next || (payload.serializedGame && payload.serializedGame.size !== this.game.size)) {
        if (payload.serializedGame?.history?.length === payload.moveNumber) {
          this._handleRoomMessage({ type: 'sync_state', payload });
        }
        return;
      }
    }

    switch (type) {
      case 'sync_state': {
        if (payload.serializedGame) {
          this.game = GoGame.deserialize(payload.serializedGame);
          this._prevCaptures = { ...this.game.captures };
          if (payload.meta?.hostColor !== undefined && !this.isRoomHost) {
            this.hostColor = payload.meta.hostColor;
            this.myColor = opponent(this.hostColor);
          }
          this.hints = [];
          this.selectedHintIndex = -1;
          this.board.clearPending();
          this._persistSession();
          this._renderAll();
          if (this.prefs.showTerritory) this._refreshTerritory();
          if (this.game.phase === 'scoring') this._enterScoringPhase();
        }
        break;
      }
      case 'move': {
        const res = this.game.play(payload.x, payload.y, this.game.turn);
        if (!res.ok && payload.serializedGame) {
          this.game = GoGame.deserialize(payload.serializedGame);
        }
        this._afterMoveFeedback(payload.x, payload.y, this.game.lastMove?.color || WHITE, res);
        this.board.setPartnerHover(null);
        this._persistSession();
        this._renderAll();
        break;
      }
      case 'pass': {
        const passRes = this.game.pass(this.game.turn);
        if (!passRes.ok && payload.serializedGame) {
          this.game = GoGame.deserialize(payload.serializedGame);
        }
        this.sound.playPass();
        this.hints = [];
        if (this.game.phase === 'scoring') {
          this._enterScoringPhase();
        } else {
          this._setWhisper(RU_COPY.whispers.passPartner, 'amber');
        }
        this._persistSession();
        this._renderAll();
        break;
      }
      case 'undo_request': {
        this._openDialog({
          title: RU_COPY.undo.partnerRequests,
          text: 'Откатить последний ход назад?',
          confirmLabel: RU_COPY.undo.accept,
          cancelLabel: RU_COPY.undo.decline,
          onConfirm: () => {
            if (this.game.undo(1)) {
              this.hints = [];
              this.roomSync?.sendUndoResponse(true, this.game.serialize());
              this._setWhisper(RU_COPY.whispers.undoDone, 'neutral');
              this._persistSession();
              this._renderAll();
            }
          },
          onCancel: () => {
            this.roomSync?.sendUndoResponse(false, null);
          },
        });
        break;
      }
      case 'undo_response': {
        if (payload.accepted && payload.serializedGame) {
          this.game = GoGame.deserialize(payload.serializedGame);
          this._prevCaptures = { ...this.game.captures };
          this.hints = [];
          this.sound.playTick();
          this._setWhisper(RU_COPY.undo.accepted, 'neutral');
          this._persistSession();
          this._renderAll();
        } else {
          this._setWhisper(RU_COPY.undo.declined, 'neutral');
        }
        break;
      }
      case 'dead_toggle': {
        if (Array.isArray(payload.deadStones)) {
          this.game.setDeadStones(payload.deadStones);
          this.scoreSelfAccepted = false;
          this.scorePeerAccepted = false;
          this.sound.playTick();
          this._renderAll();
        }
        break;
      }
      case 'score_accept': {
        this.scorePeerAccepted = Boolean(payload.accepted);
        if (this.scorePeerAccepted && this.scoreSelfAccepted) {
          this._finishGameAndShowVictory();
        } else if (this.scorePeerAccepted) {
          this._setWhisper('Партнёр согласен со счётом.', 'amber');
          this._renderScoringBar();
        }
        break;
      }
      case 'rematch': {
        if (payload.serializedGame) {
          this._teardownActiveRun();
          this.game = GoGame.deserialize(payload.serializedGame);
          this._prevCaptures = { [BLACK]: 0, [WHITE]: 0 };
          if (payload.hostColor !== undefined) {
            this.hostColor = payload.hostColor;
            this.myColor = this.isRoomHost ? this.hostColor : opponent(this.hostColor);
          }
          this.closeSheet();
          this.sound.playDojoStep();
          this._setWhisper('Новая партия. Цвета поменялись.', 'amber');
          this._persistSession();
          this._renderAll();
        }
        break;
      }
      case 'hover': {
        if (payload.x == null || payload.y == null) {
          this.board.setPartnerHover(null);
        } else {
          this.board.setPartnerHover({ x: payload.x, y: payload.y });
        }
        break;
      }
      case 'emote': {
        const found = RU_COPY.emotes.find((e) => e.id === payload.emoteId);
        if (found) {
          this._showEmoteToast(found.label);
          this.sound.playEmote();
        }
        break;
      }
      default:
        break;
    }
  }

  async _shareInvite() {
    const url = this.roomState.inviteUrl;
    if (!url) return;
    if (navigator.share) {
      try {
        await navigator.share({
          title: RU_COPY.app.title,
          text: RU_COPY.room.shareText,
          url,
        });
        return;
      } catch {
        // User cancelled or unsupported; fall back to copy
      }
    }
    this._copyText(url, RU_COPY.room.copied);
  }

  async _copyText(text, okLabel) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      this._showEmoteToast(okLabel);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch { /* ignore */ }
      ta.remove();
      this._showEmoteToast(okLabel);
    }
  }

  // ------------------------------------------------------------------
  // Gameplay Interaction
  // ------------------------------------------------------------------

  _isMyTurn() {
    if (!this.game || this.game.phase !== 'playing') return false;
    if (this.mode === 'hero') return false;
    if (this.mode === 'local' || this.mode === 'dojo') return true;
    return this.game.turn === this.myColor;
  }

  handleLocalHover(pt) {
    if (this.mode === 'online' && this.roomSync && this.game.phase === 'playing') {
      if (pt) this.roomSync.sendHover(pt.x, pt.y);
      else this.roomSync.sendHover(null, null);
    }
  }

  handlePendingChange(pt) {
    this.pendingPoint = pt;
    this._renderContextSlot();
  }

  handleIllegalTap(reason) {
    this.sound.playIllegal();
    const msg = RU_COPY.illegal[reason] || RU_COPY.illegal.suicide;
    this._setWhisper(msg, 'error', 2800);
  }

  handleBoardPlay(x, y) {
    if (this.replay.active || this.aiThinking) return;

    if (this.mode === 'dojo') {
      this._handleDojoMove(x, y);
      return;
    }

    if (!this._isMyTurn()) {
      this.handleIllegalTap('not_your_turn');
      return;
    }

    const playingColor = this.game.turn;
    const res = this.game.play(x, y, playingColor);
    if (!res.ok) {
      this.board.triggerIllegalAnim(x, y);
      this.handleIllegalTap(res.reason);
      return;
    }

    this._afterMoveFeedback(x, y, playingColor, res);

    if (this.mode === 'online' && this.roomSync) {
      this.roomSync.sendMove(x, y, res.moveNumber, this.game.serialize());
    }

    this._persistSession();
    this._renderAll();

    if (this.mode === 'ai' && this.game.phase === 'playing' && !this._isMyTurn()) {
      this._scheduleAIMove();
    }
  }

  _handleDojoMove(x, y) {
    if (this.dojo.solved) return;
    const lesson = DOJO_LESSONS[this.dojo.index];
    if (!lesson) return;

    const res = this.game.play(x, y, lesson.playerColor);
    if (!res.ok) {
      this.board.triggerIllegalAnim(x, y);
      this.handleIllegalTap(res.reason);
      return;
    }

    this.board.triggerPlacementAnim(x, y, lesson.playerColor, res.captured);
    this.sound.playStoneClack(lesson.playerColor, 1);
    if (res.captured.length > 0) this.sound.playCapture(res.captured.length);

    const check = lesson.validate(this.game, x, y, res);
    if (check.solved) {
      this.dojo.solved = true;
      this.dojo.nudgeText = '';
      if (this.dojo.nudgeTimer) {
        clearTimeout(this.dojo.nudgeTimer);
        this.dojo.nudgeTimer = null;
      }
      this.sound.playDojoStep();
      $('dojo-body').textContent = `${lesson.successTitle}. ${lesson.successText}`;
      $('btn-dojo-hint').hidden = true;
      $('btn-dojo-next').hidden = false;
      $('btn-dojo-next').textContent = this.dojo.index + 1 < DOJO_LESSONS.length
        ? RU_COPY.dojo.nextButton
        : RU_COPY.dojo.playButton;
      if (lesson.highlightTerritory) {
        this.territoryMap = this.game.score().territoryMap;
      }
      this._renderAll();
    } else {
      this.sound.playIllegal();
      this.dojo.nudgeText = check.nudgeRu || check.feedbackRu || '';
      if (this.dojo.nudgeTimer) clearTimeout(this.dojo.nudgeTimer);
      this.dojo.nudgeTimer = setTimeout(() => {
        this.dojo.nudgeTimer = null;
        if (this.mode === 'dojo' && !this.dojo.solved) {
          this.dojo.nudgeText = '';
          this._renderContextSlot();
        }
      }, 3200);
      this._renderAll();
      if (this.dojo.revertTimer) clearTimeout(this.dojo.revertTimer);
      this.dojo.revertTimer = setTimeout(() => {
        this.dojo.revertTimer = null;
        if (this.mode === 'dojo' && !this.dojo.solved && this.game.canUndo()) {
          this.game.undo(1);
          this._renderAll();
        }
      }, 850);
    }
  }

  _afterMoveFeedback(x, y, color, res) {
    this.hints = [];
    this.selectedHintIndex = -1;
    this.board.clearPending();
    this.board.triggerPlacementAnim(x, y, color, res.captured || []);
    this.sound.playStoneClack(color, 1);

    const capCount = res.captured?.length || 0;
    const hasEnemyAtari = Array.isArray(res.atariEnemy) && res.atariEnemy.length > 0;

    if (capCount > 0) {
      this.sound.playCapture(capCount);
      const colorName = color === BLACK ? RU_COPY.colors.black : RU_COPY.colors.white;
      this._setWhisper(RU_COPY.whispers.captureBy(colorName, capCount), 'amber');
    } else if (res.atariSelf) {
      this.sound.playAtari();
      this._setWhisper(RU_COPY.whispers.atariSelf, 'amber');
    } else if (hasEnemyAtari) {
      this.sound.playAtari();
      this._setWhisper(
        this._isMyTurn() ? RU_COPY.whispers.atari : RU_COPY.whispers.atariEnemy,
        'amber'
      );
    } else {
      this._setWhisper(this._defaultTurnWhisper(), this._isMyTurn() ? 'amber' : 'neutral');
    }

    if (this.prefs.showTerritory) this._refreshTerritory();
  }

  async _scheduleAIMove() {
    const token = ++this.aiToken;
    this.aiThinking = true;
    this._renderAll();

    const startMs = Date.now();
    try {
      const choice = await this.sensei.chooseMove(this.game.serialize(), {
        level: this.aiLevel,
        timeBudgetMs: this.aiLevel === 'strong' ? 380 : 260,
      });
      if (token !== this.aiToken || this.mode !== 'ai' || this.game.phase !== 'playing') return;

      // Dignified human pause so your own stone drop finishes smoothly before Sensei replies
      const elapsed = Date.now() - startMs;
      const minDelay = 420;
      if (elapsed < minDelay) {
        await new Promise((r) => setTimeout(r, minDelay - elapsed));
      }
      if (token !== this.aiToken || this.mode !== 'ai' || this.game.phase !== 'playing') return;

      const aiColor = this.game.turn;
      if (choice.pass || choice.x === undefined || choice.y === undefined) {
        this.game.pass(aiColor);
        this.sound.playPass();
        if (this.game.phase === 'scoring') {
          this._enterScoringPhase();
        } else {
          this._setWhisper('Сэнсэй сказал пас. Можно доиграть или тоже пропустить ход.', 'amber');
        }
      } else {
        const res = this.game.play(choice.x, choice.y, aiColor);
        if (res.ok) {
          this._afterMoveFeedback(choice.x, choice.y, aiColor, res);
        }
      }
      this._persistSession();
    } catch {
      // Cancelled or worker fallback interrupted cleanly
    } finally {
      if (token === this.aiToken) {
        this.aiThinking = false;
        this._renderAll();
      }
    }
  }

  // ------------------------------------------------------------------
  // Sensei Hints & Territory Overlay
  // ------------------------------------------------------------------

  async requestSenseiHints() {
    if (this.mode === 'dojo') {
      $('btn-dojo-hint').click();
      return;
    }
    if (this.replay.active || this.game.phase !== 'playing' || this.aiThinking) return;

    this._setWhisper(RU_COPY.whispers.thinkingHints, 'sensei');
    try {
      const res = await this.sensei.getHints(this.game.serialize(), {
        maxHints: 3,
        timeBudgetMs: 240,
      });
      if (this.game.phase !== 'playing') return;

      if (res.shouldPass && (!res.hints || res.hints.length === 0)) {
        this.hints = [];
        this._setWhisper(res.passReasonRu || RU_COPY.whispers.senseiPass, 'sensei');
      } else if (res.hints?.length) {
        this.hints = res.hints;
        this.selectedHintIndex = 0;
        const top = res.hints[0];
        this.sound.playDojoStep();
        this._setWhisper(`${top.titleRu}. ${top.reasonRu}`, 'sensei');
      } else {
        this.hints = [];
        this._setWhisper(RU_COPY.whispers.noHints, 'sensei');
      }
      this._renderBoard();
    } catch {
      // Ignore cancelled hint requests
    }
  }

  handleHintSelect(idx, hint) {
    if (!hint) return;
    this.selectedHintIndex = idx;
    this._setWhisper(`${hint.titleRu}. ${hint.reasonRu}`, 'sensei');
    this._renderBoard();
  }

  async _refreshTerritory() {
    if (!this.game || this.game.phase !== 'playing' || this.mode === 'dojo') return;
    try {
      const est = await this.sensei.estimateTerritory(this.game.serialize());
      if (est?.map) {
        this.territoryMap = est.map;
        this.board.setState({ territoryMap: est.map, showTerritory: this.prefs.showTerritory });
      }
    } catch {
      // Cancelled
    }
  }

  // ------------------------------------------------------------------
  // Undo, Pass, Scoring & Replay
  // ------------------------------------------------------------------

  handleUndoClick() {
    if (this.replay.active || this.mode === 'hero' || this.mode === 'dojo') return;
    if (!this.game.canUndo()) {
      this._setWhisper(RU_COPY.undo.nothingToUndo, 'neutral', 2000);
      return;
    }

    if (this.mode === 'online' && this.roomSync) {
      this.roomSync.sendUndoRequest(this.game.history.length);
      this._setWhisper(RU_COPY.undo.requestSent, 'neutral', 3000);
      return;
    }

    // In AI mode, undo both Sensei's reply and your last move so it's your turn again
    const steps = this.mode === 'ai' && this.game.history.length >= 2 && this.game.turn === this.myColor
      ? 2
      : 1;
    this.aiToken++;
    this.aiThinking = false;
    this.game.undo(steps);
    this._prevCaptures = { ...this.game.captures };
    this.hints = [];
    this.sound.playTick();
    this._setWhisper(RU_COPY.whispers.undoDone, 'neutral');
    if (this.prefs.showTerritory) this._refreshTerritory();
    this._persistSession();
    this._renderAll();
  }

  handlePassClick() {
    if (this.replay.active || this.mode === 'hero' || this.mode === 'dojo') return;
    if (this.game.phase !== 'playing' || !this._isMyTurn() || this.aiThinking) return;

    this._openDialog({
      title: RU_COPY.passConfirm.title,
      text: RU_COPY.passConfirm.text,
      confirmLabel: RU_COPY.passConfirm.confirm,
      cancelLabel: RU_COPY.passConfirm.cancel,
      onConfirm: () => this._executePass(),
    });
  }

  _executePass() {
    const color = this.game.turn;
    const res = this.game.pass(color);
    if (!res.ok) return;

    this.sound.playPass();
    this.hints = [];
    this.board.clearPending();

    if (this.mode === 'online' && this.roomSync) {
      this.roomSync.sendPass(this.game.history.length, this.game.serialize());
    }

    if (this.game.phase === 'scoring') {
      this._enterScoringPhase();
    } else {
      const msg = this.mode === 'online'
        ? RU_COPY.whispers.passSelf
        : RU_COPY.whispers.pass(color === BLACK ? RU_COPY.colors.black : RU_COPY.colors.white);
      this._setWhisper(msg, 'neutral');
    }

    this._persistSession();
    this._renderAll();

    if (this.mode === 'ai' && this.game.phase === 'playing' && !this._isMyTurn()) {
      this._scheduleAIMove();
    }
  }

  async _enterScoringPhase() {
    this.scoreSelfAccepted = false;
    this.scorePeerAccepted = false;
    $('scoring-note').textContent = RU_COPY.scoring.tapDeadPrompt;
    this._renderAll();

    const moveNum = this.game.history.length;
    if (this.deadSuggestedForMove === moveNum) return;
    this.deadSuggestedForMove = moveNum;

    try {
      const deadIndices = await this.sensei.suggestDeadStones(this.game.serialize());
      if (this.game.phase !== 'scoring') return;
      if (Array.isArray(deadIndices) && deadIndices.length > 0) {
        this.game.setDeadStones(deadIndices);
        $('scoring-note').textContent = RU_COPY.scoring.deadMarkedNote;
        this._renderAll();
      }
    } catch {
      // Manual dead-stone toggle still works seamlessly
    }
  }

  handleDeadToggle(x, y) {
    if (this.game.phase !== 'scoring') return;
    const dead = this.game.toggleDeadGroup(x, y);
    this.scoreSelfAccepted = false;
    this.scorePeerAccepted = false;
    this.sound.playTick();
    if (this.mode === 'online' && this.roomSync) {
      this.roomSync.sendDeadToggle(x, y, dead);
    }
    this._renderAll();
  }

  handleResumePlaying() {
    if (this.game.phase !== 'scoring') return;
    this.game.resumePlaying();
    this.scoreSelfAccepted = false;
    this.scorePeerAccepted = false;
    this._setWhisper(this._defaultTurnWhisper(), 'neutral');
    if (this.mode === 'online' && this.roomSync) {
      this.roomSync.sendStateSync(this.game.serialize(), { moveNumber: this.game.history.length });
    }
    this._persistSession();
    this._renderAll();
  }

  handleAgreeScore() {
    if (this.game.phase !== 'scoring') return;
    this.scoreSelfAccepted = true;
    if (this.mode === 'online' && this.roomSync) {
      this.roomSync.sendScoreAccept(true);
      if (!this.scorePeerAccepted) {
        $('scoring-note').textContent = RU_COPY.scoring.waitingPartner;
        this._renderScoringBar();
        return;
      }
    }
    this._finishGameAndShowVictory();
  }

  _finishGameAndShowVictory() {
    const s = this.game.finishGame();
    this.sound.playVictory();
    this._persistSession();

    const winnerName = s.winner === BLACK ? RU_COPY.colors.black : RU_COPY.colors.white;
    $('victory-title').textContent = RU_COPY.scoring.winnerTitle(winnerName);
    $('victory-margin').textContent = RU_COPY.scoring.marginLine(s.margin);
    $('sb-stones').textContent = String(s.black.stones);
    $('sb-terr').textContent = String(s.black.territory);
    $('sb-total').textContent = formatNumRu(s.black.total);
    $('sw-stones').textContent = String(s.white.stones);
    $('sw-terr').textContent = String(s.white.territory);
    $('sw-komi').textContent = formatNumRu(s.white.komi);
    $('sw-total').textContent = formatNumRu(s.white.total);
    $('row-black').classList.toggle('is-winner', s.winner === BLACK);
    $('row-white').classList.toggle('is-winner', s.winner === WHITE);

    this._renderAll();
    this.openSheet('sheet-victory');
  }

  handleRematch() {
    this.closeSheet();
    const size = this.game.size;
    if (this.mode === 'online' && this.roomSync) {
      this._teardownActiveRun();
      this.hostColor = opponent(this.hostColor);
      this.myColor = this.isRoomHost ? this.hostColor : opponent(this.hostColor);
      this.game = new GoGame({ size, komi: defaultKomiForSize(size) });
      this._prevCaptures = { [BLACK]: 0, [WHITE]: 0 };
      this.roomSync.sendRematch(this.game.serialize(), this.hostColor);
      this._setWhisper('Новая партия. Цвета поменялись.', 'amber');
      this._persistSession();
      this._renderAll();
    } else if (this.mode === 'ai') {
      const nextColor = this.myColor ? opponent(this.myColor) : BLACK;
      this.startAIGame({ size, level: this.aiLevel, playerColor: nextColor });
    } else {
      this.startLocalGame({ size });
    }
  }

  enterReplay() {
    if (this.game.history.length === 0) return;
    this.replay.active = true;
    this.replay.index = this.game.history.length;
    $('replay-slider').max = String(this.game.history.length);
    $('replay-slider').value = String(this.replay.index);
    this._renderAll();
  }

  setReplayIndex(idx) {
    const max = this.game.history.length;
    this.replay.index = Math.max(0, Math.min(max, idx));
    $('replay-slider').value = String(this.replay.index);
    this.sound.playTick();
    this._renderAll();
  }

  exitReplay() {
    this.replay.active = false;
    this._renderAll();
  }

  // ------------------------------------------------------------------
  // UI Rendering
  // ------------------------------------------------------------------

  _defaultTurnWhisper() {
    if (this.mode === 'local') {
      return this.game.turn === BLACK ? RU_COPY.whispers.moveBlack : RU_COPY.whispers.moveWhite;
    }
    if (this.mode === 'ai') {
      return this._isMyTurn() ? RU_COPY.colors.yourTurn + '.' : RU_COPY.colors.senseiTurn + '…';
    }
    if (this.mode === 'online') {
      return this._isMyTurn() ? RU_COPY.colors.yourTurn + '.' : RU_COPY.colors.partnerTurn + '.';
    }
    return RU_COPY.whispers.ready;
  }

  _setWhisper(text, tone = 'neutral', resetMs = 0) {
    if (this._whisperResetTimer) {
      clearTimeout(this._whisperResetTimer);
      this._whisperResetTimer = null;
    }
    $('whisper-bar').dataset.tone = tone;
    $('whisper-text').textContent = text;
    if (resetMs > 0) {
      this._whisperResetTimer = setTimeout(() => {
        this._whisperResetTimer = null;
        if (this.game?.phase === 'playing') {
          this._setWhisper(this._defaultTurnWhisper(), this._isMyTurn() ? 'amber' : 'neutral');
        }
      }, resetMs);
    }
  }

  _showEmoteToast(text) {
    const el = $('emote-toast');
    if (this._emoteTimer) clearTimeout(this._emoteTimer);
    el.hidden = true;
    // Force animation restart cleanly
    void el.offsetWidth;
    el.textContent = text;
    el.hidden = false;
    this._emoteTimer = setTimeout(() => {
      el.hidden = true;
    }, 2650);
  }

  _renderAll() {
    this._renderTopBar();
    this._renderContextSlot();
    this._renderDock();
    this._renderBoard();
  }

  _renderTopBar() {
    const isOnline = this.mode === 'online';
    const isAI = this.mode === 'ai';
    const blackLabel = isAI
      ? (this.myColor === BLACK ? 'Ты' : 'Сэнсэй')
      : isOnline
        ? (this.myColor === BLACK ? 'Ты' : 'Партнёр')
        : RU_COPY.colors.black;
    const whiteLabel = isAI
      ? (this.myColor === WHITE ? 'Ты' : 'Сэнсэй')
      : isOnline
        ? (this.myColor === WHITE ? 'Ты' : 'Партнёр')
        : RU_COPY.colors.white;

    $('name-black').textContent = blackLabel;
    $('name-white').textContent = whiteLabel;

    const snap = this.replay.active ? this.game.getPositionAt(this.replay.index) : null;
    const caps = snap?.captures || this.game.captures;
    const turn = snap?.turn ?? this.game.turn;

    this._updateCapEl($('cap-black'), caps[BLACK] || 0, BLACK);
    this._updateCapEl($('cap-white'), caps[WHITE] || 0, WHITE);

    const activePlay = this.game.phase === 'playing' && !this.replay.active && this.mode !== 'hero';
    $('bowl-black').classList.toggle('is-turn', activePlay && turn === BLACK);
    $('bowl-white').classList.toggle('is-turn', activePlay && turn === WHITE);
    $('room-status-pill').hidden = !isOnline;
  }

  _updateCapEl(el, val, color) {
    el.textContent = String(val);
    if (val > (this._prevCaptures[color] || 0)) {
      el.classList.remove('is-bump');
      void el.offsetWidth;
      el.classList.add('is-bump');
      setTimeout(() => el.classList.remove('is-bump'), 280);
    }
    this._prevCaptures[color] = val;
  }

  _renderContextSlot() {
    const showConfirm = Boolean(this.pendingPoint) && !this.replay.active && this.game.phase === 'playing';
    const showDojo = this.mode === 'dojo' && !this.replay.active;
    const showScoring = this.game.phase === 'scoring' && !this.replay.active && this.mode !== 'dojo';
    const showReplay = this.replay.active;

    $('whisper-bar').hidden = showConfirm || showDojo || showScoring || showReplay;
    $('confirm-bar').hidden = !showConfirm;
    $('dojo-bar').hidden = !showDojo;
    $('scoring-bar').hidden = !showScoring;
    $('replay-bar').hidden = !showReplay;

    if (showDojo) {
      const lesson = DOJO_LESSONS[this.dojo.index];
      $('dojo-badge').textContent = RU_COPY.dojo.badge(lesson.stepNumber, lesson.totalSteps);
      $('dojo-title').textContent = lesson.title;
      if (!this.dojo.solved) {
        $('dojo-body').textContent = this.dojo.nudgeText
          || (this.dojo.hintShown ? lesson.hintText : lesson.prompt);
        $('btn-dojo-hint').hidden = false;
        $('btn-dojo-next').hidden = true;
      }
    }

    if (showScoring) this._renderScoringBar();

    if (showReplay) {
      $('replay-label').textContent = RU_COPY.whispers.replayMode(this.replay.index, this.game.history.length);
    }
  }

  _renderScoringBar() {
    const s = this.game.score();
    $('score-live-black').textContent = formatNumRu(s.black.total);
    $('score-live-white').textContent = formatNumRu(s.white.total);
    const btn = $('btn-score-agree');
    if (this.mode === 'online' && this.scoreSelfAccepted && !this.scorePeerAccepted) {
      btn.textContent = 'Ждём…';
      btn.disabled = true;
    } else {
      btn.textContent = 'Согласиться';
      btn.disabled = false;
    }
  }

  _renderDock() {
    const inGame = this.mode !== 'hero';
    const isPlaying = this.game.phase === 'playing' && !this.replay.active && inGame;
    const isDojo = this.mode === 'dojo';

    $('btn-hint').disabled = !isPlaying || this.aiThinking;
    $('btn-hint').classList.toggle('is-active', this.hints.length > 0);
    $('btn-undo').disabled = isDojo || !isPlaying || !this.game.canUndo();
    $('btn-pass').disabled = isDojo || !isPlaying || !this._isMyTurn() || this.aiThinking;
    $('btn-lenses').disabled = !inGame;
    $('btn-more').disabled = !inGame;
  }

  _renderBoard() {
    const viewSnapshot = this.replay.active ? this.game.getPositionAt(this.replay.index) : null;
    const isDojo = this.mode === 'dojo';
    const lesson = isDojo ? DOJO_LESSONS[this.dojo.index] : null;
    const showTerr = isDojo
      ? Boolean(this.dojo.solved && lesson?.highlightTerritory)
      : this.prefs.showTerritory;

    this.board.setState({
      game: this.game,
      starPoints: getStarPoints(this.game.size),
      theme: this.prefs.theme,
      interactive: !this.replay.active && this.mode !== 'hero' && !this.aiThinking,
      playerColor: this.mode === 'local' || this.mode === 'dojo' ? this.myColor : this.myColor,
      showLiberties: isDojo ? Boolean(lesson?.highlightLiberties) : this.prefs.showLiberties,
      showAtari: this.prefs.showAtari,
      showTerritory: showTerr,
      showCoords: this.prefs.showCoords,
      confirmMove: this.prefs.confirmMove,
      territoryMap: this.territoryMap,
      hints: isDojo ? [] : this.hints,
      selectedHintIndex: this.selectedHintIndex,
      dojoTargets: isDojo && !this.dojo.solved ? lesson.targetPoints : [],
      dojoHighlightLiberties: Boolean(isDojo && lesson?.highlightLiberties),
      viewSnapshot,
      ambientPulse: this.mode === 'hero',
    });
  }
}

window.addEventListener('DOMContentLoaded', () => {
  globalThis.__gobanApp = new GobanApp();
});

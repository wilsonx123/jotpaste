/* Jotpaste — a fully client-side paste board.
   All content lives in IndexedDB on this device; there is no server. */
(() => {
  'use strict';

  const DB_NAME = 'jotpaste';
  const DB_VERSION = 2; // bump this and add an `oldVersion < N` block in openDB() for schema changes
  const S_BOARDS = 'boards';
  const S_ITEMS = 'items';
  const KEY_ACTIVE = 'jotpaste:active';
  const KEY_THEME = 'jotpaste:theme';
  const CHANNEL = 'jotpaste-sync';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const byId = id => document.getElementById(id);
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `id-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = (name, cls = '') => `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
  const sessionId = uid();

  let db = null;
  let zCounter = 1;
  let viewerMode = false;
  let activeTextEditor = null;
  const urlCache = new Map();
  const expandedIds = new Set();
  const cardCache = new Map();
  const scrollMemory = new Map();
  const draggingIds = new Set();
  const pendingSaves = new Map();
  const state = { boards: [], items: [], activeId: null };

  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL) : null;
  function broadcast() {
    try { channel?.postMessage({ from: sessionId, type: 'data' }); } catch (_) { /* no sync available */ }
  }

  /* ------------------------------------------------------------------ *
   * IndexedDB (versioned migrations)
   * ------------------------------------------------------------------ */
  const reqP = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  function openDB() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = event => {
        const database = event.target.result;
        const tx = event.target.transaction;
        const oldVersion = event.oldVersion;

        if (oldVersion < 1) {
          if (!database.objectStoreNames.contains(S_BOARDS)) database.createObjectStore(S_BOARDS, { keyPath: 'id' });
          if (!database.objectStoreNames.contains(S_ITEMS)) {
            const store = database.createObjectStore(S_ITEMS, { keyPath: 'id' });
            store.createIndex('boardId', 'boardId', { unique: false });
          }
        }
        // v2: make sure the index exists even on databases created by older builds.
        if (oldVersion < 2 && database.objectStoreNames.contains(S_ITEMS)) {
          const store = tx.objectStore(S_ITEMS);
          if (!store.indexNames.contains('boardId')) store.createIndex('boardId', 'boardId', { unique: false });
        }
        // Future schema changes: add `if (oldVersion < 3) { ... }` here.
      };
      request.onsuccess = () => { db = request.result; resolve(db); };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('The database is open in another tab. Close other Jotpaste tabs and reload.'));
    });
  }

  const getAll = store => reqP(db.transaction(store, 'readonly').objectStore(store).getAll());
  const put = (store, value) => reqP(db.transaction(store, 'readwrite').objectStore(store).put(value));
  const remove = (store, key) => reqP(db.transaction(store, 'readwrite').objectStore(store).delete(key));

  // One transaction: a failed import can never leave a half-replaced database.
  function replaceAllData(boards, items) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction([S_BOARDS, S_ITEMS], 'readwrite');
      const boardStore = tx.objectStore(S_BOARDS);
      const itemStore = tx.objectStore(S_ITEMS);
      boardStore.clear();
      itemStore.clear();
      for (const board of boards) boardStore.put(board);
      for (const item of items) itemStore.put(item);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  function deleteBoardCascade(boardId) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction([S_BOARDS, S_ITEMS], 'readwrite');
      tx.objectStore(S_BOARDS).delete(boardId);
      const keysRequest = tx.objectStore(S_ITEMS).index('boardId').getAllKeys(boardId);
      keysRequest.onsuccess = () => {
        const store = tx.objectStore(S_ITEMS);
        for (const key of keysRequest.result) store.delete(key);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  function clearBoardItems(boardId) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(S_ITEMS, 'readwrite');
      const store = tx.objectStore(S_ITEMS);
      const keysRequest = store.index('boardId').getAllKeys(boardId);
      keysRequest.onsuccess = () => {
        for (const key of keysRequest.result) store.delete(key);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  /* ------------------------------------------------------------------ *
   * Helpers
   * ------------------------------------------------------------------ */
  const activeItems = () => state.items.filter(item => item.boardId === state.activeId);
  const activeBoard = () => state.boards.find(board => board.id === state.activeId);

  async function reloadState() {
    state.boards = (await getAll(S_BOARDS)).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    state.items = await getAll(S_ITEMS);
    zCounter = Math.max(1, ...state.items.map(item => Number(item.z) || 1));
    const saved = localStorage.getItem(KEY_ACTIVE);
    state.activeId = state.boards.some(board => board.id === saved) ? saved : (state.boards[0]?.id || null);
  }

  // Place the next card in the first free slot of the 4-column grid that is
  // fully inside the visible area: pasting after a scroll lands inside the
  // user's view, not far below old rows. The surface grows to fit.
  function nextPos() {
    const canvas = byId('canvas');
    const surface = byId('surface');
    const colW = 300;
    const rowH = 230;
    const occupied = activeItems().map(item => ({ x: Number(item.x) || 0, y: Number(item.y) || 0 }));
    const firstRow = Math.max(0, Math.ceil((Math.max(24, canvas.scrollTop + 24) - 24) / rowH));
    const firstCol = Math.max(0, Math.ceil(canvas.scrollLeft / colW));
    for (let row = firstRow; row < firstRow + 6; row += 1) {
      for (let col = firstCol; col < firstCol + 4; col += 1) {
        const x = Math.min(24 + col * colW, Math.max(24, surface.offsetWidth - colW));
        const y = 24 + row * rowH;
        const free = !occupied.some(pos => Math.abs(pos.x - x) < colW - 40 && Math.abs(pos.y - y) < rowH - 40);
        if (free) {
          if (y + 260 > surface.offsetHeight) surface.style.height = `${y + 400}px`;
          return { x, y };
        }
      }
    }
    // Pathological case: the scanned area is all taken — stack below it.
    const y = 24 + (firstRow + 6) * rowH;
    if (y + 260 > surface.offsetHeight) surface.style.height = `${y + 400}px`;
    return { x: Math.min(24 + firstCol * colW, Math.max(24, surface.offsetWidth - colW)), y };
  }

  function blobOf(item) {
    if (item.content instanceof Blob) return item.content;
    return new Blob([String(item.content ?? '')], { type: item.mime || 'text/plain;charset=utf-8' });
  }

  function urlOf(item) {
    if (!urlCache.has(item.id)) urlCache.set(item.id, URL.createObjectURL(blobOf(item)));
    return urlCache.get(item.id);
  }

  function revokeUrl(id) {
    const url = urlCache.get(id);
    if (url) {
      URL.revokeObjectURL(url);
      urlCache.delete(id);
    }
  }

  function formatBytes(value) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
    return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  }

  function timeAgo(value) {
    const timestamp = Number(value) || Date.now();
    const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
    if (seconds < 60) return 'just now';
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
    return new Date(timestamp).toLocaleDateString();
  }

  function textName(text) {
    const first = String(text).trim().split('\n')[0].replace(/\s+/g, ' ').slice(0, 36);
    return first || 'Text note';
  }

  // Find the first http(s) URL in a note, even if there is text around it.
  function asLink(value) {
    const match = String(value ?? '').match(/https?:\/\/[^\s<>"']+/i);
    if (!match) return null;
    const clean = match[0].replace(/[.,;:!?)\]}]+$/, '');
    try {
      const url = new URL(clean);
      return ['http:', 'https:'].includes(url.protocol) ? url : null;
    } catch (_) {
      return null;
    }
  }

  const slugify = value => String(value || '').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-|-$/g, '').slice(0, 40) || 'board';
  const dateStamp = () => new Date().toISOString().slice(0, 10);

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename || 'jotpaste-file';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  /* ------------------------------------------------------------------ *
   * Toasts and accessible modal dialogs
   * ------------------------------------------------------------------ */
  function toast(message, options = {}) {
    const element = document.createElement('div');
    element.className = 'toast' + (options.type === 'error' ? ' toast-error' : '');
    const text = document.createElement('span');
    text.className = 'toast-msg';
    text.textContent = message;
    element.appendChild(text);

    if (options.label) {
      const action = document.createElement('button');
      action.type = 'button';
      action.className = 'toast-action';
      action.textContent = options.label;
      action.addEventListener('click', () => { options.action?.(); element.remove(); });
      element.appendChild(action);
    }
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'toast-close';
    close.setAttribute('aria-label', 'Dismiss notification');
    close.innerHTML = icon('x');
    close.addEventListener('click', () => element.remove());
    element.appendChild(close);

    const container = byId('toasts');
    while (container.children.length >= 4) container.firstElementChild.remove();
    container.appendChild(element);
    setTimeout(() => element.remove(), options.label ? 6500 : 3500);
  }

  function modal({ title, message, actions }) {
    return new Promise(resolve => {
      const root = byId('modalRoot');
      root.innerHTML = `
        <div class="modal-backdrop">
          <div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
            <h2>${esc(title)}</h2>
            <p>${esc(message)}</p>
            <div class="modal-actions"></div>
          </div>
        </div>`;
      const bar = $('.modal-actions', root);
      const previousFocus = document.activeElement;
      const finish = value => {
        document.removeEventListener('keydown', onKeydown);
        root.innerHTML = '';
        if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
        resolve(value);
      };
      const onKeydown = event => {
        if (event.key === 'Escape') { finish(null); return; }
        if (event.key !== 'Tab') return;
        const focusable = Array.from(bar.querySelectorAll('button'));
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      };
      for (const action of actions) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn ' + (
          action.variant === 'danger' ? 'btn-danger' :
          action.variant === 'primary' ? 'btn-primary' : 'btn-ghost'
        );
        button.textContent = action.label;
        button.addEventListener('click', () => finish(action.value === undefined ? null : action.value));
        bar.appendChild(button);
      }
      $('.modal-backdrop', root).addEventListener('click', event => {
        if (event.target.classList.contains('modal-backdrop')) finish(null);
      });
      document.addEventListener('keydown', onKeydown);
      bar.firstElementChild?.focus();
    });
  }

  function applyTheme(theme) {
    const chosen = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = chosen;
    localStorage.setItem(KEY_THEME, chosen);
    const button = byId('themeBtn');
    if (button) {
      button.innerHTML = icon(chosen === 'dark' ? 'sun' : 'moon');
      const label = chosen === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
      button.setAttribute('aria-label', label);
      button.title = label;
    }
    $('meta[name="theme-color"]')?.setAttribute('content', chosen === 'dark' ? '#0b1120' : '#f8fafc');
  }

  /* ------------------------------------------------------------------ *
   * Boards
   * ------------------------------------------------------------------ */
  function itemCounts() {
    const counts = new Map();
    for (const item of state.items) counts.set(item.boardId, (counts.get(item.boardId) || 0) + 1);
    return counts;
  }

  function renderTabs() {
    const bar = byId('tabbar');
    bar.replaceChildren();
    const counts = itemCounts();
    for (const board of state.boards) {
      const count = counts.get(board.id) || 0;
      const isActive = board.id === state.activeId;
      const tab = document.createElement('div');
      tab.className = 'tab' + (isActive ? ' active' : '');
      tab.dataset.id = board.id;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', 'canvas');
      tab.setAttribute('aria-selected', String(isActive));
      tab.tabIndex = isActive ? 0 : -1;
      tab.innerHTML = `
        <span class="tab-icon">${icon('layers')}</span>
        <span class="tab-name" title="${esc(board.name)} — double-click or F2 to rename">${esc(board.name)}</span>
        <span class="tab-count">${count}</span>
        <button type="button" class="tab-rename-btn" aria-label="Rename board ${esc(board.name)}" title="Rename (F2)">${icon('pencil')}</button>
        <button type="button" class="tab-close" aria-label="Close board ${esc(board.name)}">${icon('x')}</button>`;

      tab.addEventListener('click', event => {
        if (event.target.closest('button')) return;
        switchBoard(board.id);
        // The tab was rebuilt by renderAll(); restore focus synchronously so a
        // following F2 / arrow keypress cannot be stolen by a pending rAF.
        $('#tabbar .tab.active')?.focus({ preventScroll: true });
      });
      $('.tab-close', tab).addEventListener('click', event => { event.stopPropagation(); deleteBoard(board); });
      $('.tab-rename-btn', tab).addEventListener('click', event => {
        event.stopPropagation();
        renameBoard(board, $('.tab-name', tab));
      });
      $('.tab-name', tab).addEventListener('dblclick', event => {
        event.stopPropagation();
        renameBoard(board, event.currentTarget);
      });
      bar.appendChild(tab);
    }
  }

  // Item counts change far more often than boards themselves; refresh just the
  // badges instead of rebuilding (and stealing focus from) the whole tab bar.
  function refreshTabCounts() {
    const counts = itemCounts();
    for (const tab of $$('#tabbar .tab')) {
      const badge = $('.tab-count', tab);
      if (badge) badge.textContent = counts.get(tab.dataset.id) || 0;
    }
  }

  function renameBoard(board, nameElement) {
    const input = document.createElement('input');
    input.className = 'tab-rename';
    input.value = board.name;
    input.setAttribute('aria-label', 'Board name');
    nameElement.replaceWith(input);
    input.focus();
    input.select();
    let finished = false;
    const commit = async save => {
      if (finished) return;
      finished = true;
      const name = input.value.trim();
      if (save && name && name !== board.name) {
        board.name = name;
        await put(S_BOARDS, board);
        broadcast();
      }
      renderTabs();
    };
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); commit(true); }
      else if (event.key === 'Escape') { event.preventDefault(); commit(false); }
    });
    input.addEventListener('blur', () => commit(true));
    input.addEventListener('click', event => event.stopPropagation());
  }

  async function switchBoard(id) {
    if (id === state.activeId) return;
    const canvas = byId('canvas');
    scrollMemory.set(state.activeId, { left: canvas.scrollLeft, top: canvas.scrollTop });
    state.activeId = id;
    localStorage.setItem(KEY_ACTIVE, id);
    renderAll();
    const saved = scrollMemory.get(id) || { left: 0, top: 0 };
    canvas.scrollLeft = saved.left;
    canvas.scrollTop = saved.top;
  }

  async function newBoard() {
    const used = new Set(state.boards.map(board => board.name));
    let number = state.boards.length + 1;
    while (used.has(`Board ${number}`)) number += 1;
    const board = { id: uid(), name: `Board ${number}`, createdAt: Date.now() };
    await put(S_BOARDS, board);
    state.boards.push(board);
    await switchBoard(board.id);
    broadcast();
    toast(`Created ${board.name}`);
  }

  async function deleteBoard(board) {
    const count = state.items.filter(item => item.boardId === board.id).length;
    const isLast = state.boards.length === 1;
    const confirmed = await modal({
      title: isLast ? 'Close the last board?' : `Close “${board.name}”?`,
      message: isLast
        ? `This board holds ${count} item${count === 1 ? '' : 's'}. A fresh empty board takes its place.`
        : `This removes the board and its ${count} item${count === 1 ? '' : 's'}. Other boards are unaffected.`,
      actions: [{ label: 'Cancel' }, { label: isLast ? 'Reset board' : 'Close board', variant: 'danger', value: true }]
    });
    if (!confirmed) return;

    for (const item of state.items.filter(item => item.boardId === board.id)) {
      revokeUrl(item.id);
      expandedIds.delete(item.id);
      const card = cardCache.get(item.id);
      if (card) { card.remove(); cardCache.delete(item.id); }
    }
    await deleteBoardCascade(board.id);
    state.boards = state.boards.filter(candidate => candidate.id !== board.id);
    state.items = state.items.filter(item => item.boardId !== board.id);

    if (!state.boards.length) {
      const fresh = { id: uid(), name: 'Board 1', createdAt: Date.now() };
      await put(S_BOARDS, fresh);
      state.boards.push(fresh);
    }
    state.activeId = state.boards[0].id;
    localStorage.setItem(KEY_ACTIVE, state.activeId);
    renderAll();
    broadcast();
    toast('Board closed');
  }

  /* ------------------------------------------------------------------ *
   * Cards (incremental rendering keeps media playing across updates)
   * ------------------------------------------------------------------ */
  function typeInfo(item) {
    const mime = item.mime || '';
    if (item.type === 'text') return { key: 'text', label: 'Text', icon: 'text' };
    if (mime.startsWith('image/')) return { key: 'image', label: 'Image', icon: 'image' };
    if (mime.startsWith('video/')) return { key: 'video', label: 'Video', icon: 'video' };
    if (mime.startsWith('audio/')) return { key: 'audio', label: 'Audio', icon: 'audio' };
    return { key: 'file', label: 'File', icon: 'file' };
  }

  function syncCard(card, item) {
    card.style.width = `${Math.max(180, Number(item.w) || 280)}px`;
    if (!draggingIds.has(item.id)) {
      card.style.transform = `translate3d(${Number(item.x) || 0}px, ${Number(item.y) || 0}px, 0)`;
    }
    card.style.zIndex = String(Number(item.z) || 1);
    const name = String(item.name ?? 'Untitled');
    const nameEl = $('.card-name', card);
    if (nameEl && nameEl.textContent !== name) { nameEl.textContent = name; nameEl.title = name; }
    const meta = $$('.card-meta span', card);
    if (meta[0]) meta[0].textContent = formatBytes(item.size);
    if (meta[1]) meta[1].textContent = timeAgo(item.createdAt);
    card.classList.toggle('expanded', expandedIds.has(item.id));
    if (!card.dataset.editing) card._refreshText?.();
    card.setAttribute('aria-label', `${typeInfo(item).label}: ${name}`);
  }

  function renderTextBody(body, card, item) {
    const full = String(item.content ?? '');
    const LIMIT = 20000;
    const preview = `${full.slice(0, LIMIT)}\n… (click to expand, double-click to edit)`;
    const pre = document.createElement('pre');
    pre.className = 'text-content';
    pre.title = 'Click to expand or collapse · Double-click to edit';
    // Keep huge pastes cheap to render; show the full text only when expanded.
    card._refreshText = () => {
      pre.textContent = (!card.classList.contains('expanded') && full.length > LIMIT) ? preview : full;
    };
    pre.addEventListener('click', () => {
      const expanded = card.classList.toggle('expanded');
      if (expanded) expandedIds.add(item.id);
      else expandedIds.delete(item.id);
      card._refreshText();
    });
    pre.addEventListener('dblclick', event => {
      // The element is replaced while this event bubbles; don't let the canvas
      // treat it as a double-click on empty space and open a second editor.
      event.stopPropagation();
      startTextEdit(card, item);
    });
    card._refreshText();

    const parts = [];
    const link = asLink(full);
    if (link) {
      const chip = document.createElement('a');
      chip.className = 'link-chip';
      chip.href = link.href;
      chip.target = '_blank';
      chip.rel = 'noopener noreferrer';
      chip.title = link.href;
      chip.innerHTML = `${icon('external')}<span>${esc(link.hostname)}${esc(link.pathname === '/' ? '' : link.pathname)}</span>`;
      chip.addEventListener('click', event => event.stopPropagation());
      parts.push(chip);
    }
    parts.push(pre);
    body.replaceChildren(...parts);
  }

  // Inline editor for existing text items. Enter saves, Shift+Enter is a newline,
  // Escape cancels, and clicking away saves.
  async function startTextEdit(card, item) {
    if (card.dataset.editing === '1') return;
    card.dataset.editing = '1';
    const body = $('.card-body', card);
    const input = document.createElement('textarea');
    input.className = 'text-editor-input';
    input.value = String(item.content ?? '');
    input.setAttribute('aria-label', `Edit ${item.name}`);
    body.replaceChildren(input);
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);

    let done = false;
    const finish = async save => {
      if (done) return;
      done = true;
      delete card.dataset.editing;
      const value = input.value.trim();
      if (save && value && value !== String(item.content ?? '')) {
        item.content = value;
        item.name = textName(value);
        item.size = new Blob([value]).size;
        try {
          await put(S_ITEMS, item);
          broadcast();
          toast('Text updated');
        } catch (error) {
          toast('Could not save the edit', { type: 'error' });
        }
      }
      renderTextBody(body, card, item);
      syncCard(card, item);
    };
    input.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); finish(false); }
      else if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); finish(true); }
    });
    input.addEventListener('blur', () => finish(true));
  }

  function createCard(item) {
    const info = typeInfo(item);
    const card = document.createElement('article');
    card.className = 'card';
    card.dataset.id = item.id;
    card.innerHTML = `
      <div class="card-head" tabindex="0" aria-label="Drag ${esc(item.name)}, or use the arrow keys to move">
        <span class="card-grip">${icon('grip')}</span>
        <span class="card-type">${icon(info.icon)} ${info.label}</span>
        <span class="card-name" title="${esc(item.name)}">${esc(item.name)}</span>
        <span class="card-actions">
          ${info.key === 'text' ? `<button type="button" class="icon-btn" data-act="edit" title="Edit text" aria-label="Edit ${esc(item.name)}">${icon('pencil')}</button>` : ''}
          <button type="button" class="icon-btn" data-act="copy" title="Copy" aria-label="Copy ${esc(item.name)}">${icon('copy')}</button>
          <button type="button" class="icon-btn" data-act="open" title="Open in a new tab" aria-label="Open ${esc(item.name)} in a new tab">${icon('external')}</button>
          <button type="button" class="icon-btn" data-act="download" title="Download" aria-label="Download ${esc(item.name)}">${icon('download')}</button>
          <button type="button" class="icon-btn danger" data-act="delete" title="Remove" aria-label="Remove ${esc(item.name)}">${icon('trash')}</button>
        </span>
      </div>
      <div class="card-body"></div>
      <div class="card-meta"><span></span><span></span></div>`;

    const body = $('.card-body', card);
    if (info.key === 'text') {
      renderTextBody(body, card, item);
    } else if (info.key === 'image') {
      const image = document.createElement('img');
      image.className = 'media';
      image.src = urlOf(item);
      image.alt = String(item.name);
      image.loading = 'lazy';
      body.appendChild(image);
    } else if (info.key === 'video' || info.key === 'audio') {
      const media = document.createElement(info.key);
      media.className = 'media';
      media.src = urlOf(item);
      media.controls = true;
      media.preload = 'metadata';
      body.appendChild(media);
    } else {
      const tile = document.createElement('div');
      tile.className = 'file-tile';
      const extension = (item.mime || 'unknown type').split('/').pop().toUpperCase();
      tile.innerHTML = `
        <span class="file-icon">${icon('file')}</span>
        <span class="file-info">
          <span class="file-name">${esc(item.name)}</span>
          <span class="file-sub">${esc(extension)} · ${formatBytes(item.size)}</span>
        </span>`;
      body.appendChild(tile);
    }

    for (const button of $$('.card-actions button', card)) {
      button.addEventListener('click', event => {
        event.stopPropagation();
        const action = button.dataset.act;
        if (action === 'edit') startTextEdit(card, item);
        else if (action === 'copy') copyItem(item);
        else if (action === 'open') openItem(item);
        else if (action === 'download') downloadItem(item);
        else if (action === 'delete') deleteItem(item);
      });
    }
    attachDrag(card, item);
    attachKeyboardMove(card, item);
    syncCard(card, item);
    return card;
  }

  function renderCanvas() {
    const layer = byId('items');
    const ids = new Set(state.items.map(item => item.id));

    for (const [id, card] of Array.from(cardCache)) {
      if (!ids.has(id)) {
        card.remove();
        cardCache.delete(id);
        expandedIds.delete(id);
      }
    }
    for (const item of state.items) {
      let card = cardCache.get(item.id);
      if (!card) {
        card = createCard(item);
        cardCache.set(item.id, card);
        layer.appendChild(card);
      }
      syncCard(card, item);
      const visible = item.boardId === state.activeId;
      card.hidden = !visible;
      if (!visible) for (const media of $$('video, audio', card)) media.pause();
    }

    const count = activeItems().length;
    byId('emptyState').hidden = count > 0;
    byId('statusCount').textContent = `${count} item${count === 1 ? '' : 's'} on this board · ${state.items.length} total`;
    refreshTabCounts();
  }

  function renderAll() {
    renderTabs();
    renderCanvas();
  }

  // Relative times ("2m ago") would otherwise stay frozen until the next render.
  function refreshTimestamps() {
    for (const [id, card] of cardCache) {
      if (card.hidden) continue;
      const item = state.items.find(candidate => candidate.id === id);
      const meta = $$('.card-meta span', card);
      if (item && meta[1]) meta[1].textContent = timeAgo(item.createdAt);
    }
  }

  function attachDrag(card, item) {
    const handle = $('.card-head', card);
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0 || event.target.closest('button')) return;
      event.preventDefault(); // stops text selection, but also stops native focus
      handle.focus({ preventScroll: true }); // so arrow-key moving works after a click
      handle.setPointerCapture(event.pointerId);
      const startX = event.clientX;
      const startY = event.clientY;
      const originX = Number(item.x) || 0;
      const originY = Number(item.y) || 0;
      bringToFront(card, item);
      draggingIds.add(item.id);
      card.classList.add('dragging');

      const onMove = moveEvent => {
        const surface = byId('surface');
        const maxX = Math.max(0, surface.offsetWidth - card.offsetWidth);
        const maxY = Math.max(0, surface.offsetHeight - card.offsetHeight);
        item.x = Math.min(Math.max(0, originX + moveEvent.clientX - startX), maxX);
        item.y = Math.min(Math.max(0, originY + moveEvent.clientY - startY), maxY);
        card.style.transform = `translate3d(${item.x}px, ${item.y}px, 0)`;
      };
      const onUp = async () => {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        card.classList.remove('dragging');
        draggingIds.delete(item.id);
        try { await put(S_ITEMS, item); broadcast(); }
        catch (error) { toast('Could not save the new position', { type: 'error' }); }
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });
  }

  function bringToFront(card, item) {
    zCounter += 1;
    item.z = zCounter;
    card.style.zIndex = String(item.z);
  }

  // Arrow-key moves can fire rapidly; coalesce the writes instead of one per keypress.
  function scheduleItemSave(item) {
    if (pendingSaves.has(item.id)) clearTimeout(pendingSaves.get(item.id));
    pendingSaves.set(item.id, setTimeout(async () => {
      pendingSaves.delete(item.id);
      try { await put(S_ITEMS, item); broadcast(); }
      catch (error) { toast('Could not save the new position', { type: 'error' }); }
    }, 180));
  }

  async function flushItemSave(item) {
    const timer = pendingSaves.get(item.id);
    if (!timer) return;
    clearTimeout(timer);
    pendingSaves.delete(item.id);
    try { await put(S_ITEMS, item); broadcast(); }
    catch (error) { toast('Could not save the new position', { type: 'error' }); }
  }

  // Keyboard alternative for dragging: focus a card header and use arrow keys.
  function attachKeyboardMove(card, item) {
    const handle = $('.card-head', card);
    handle.addEventListener('keydown', async event => {
      const step = event.shiftKey ? 48 : 12;
      const moves = {
        ArrowLeft: [-step, 0], ArrowRight: [step, 0],
        ArrowUp: [0, -step], ArrowDown: [0, step]
      };
      if (!moves[event.key]) return;
      event.preventDefault();
      const surface = byId('surface');
      const [dx, dy] = moves[event.key];
      item.x = Math.max(0, Math.min((Number(item.x) || 0) + dx, Math.max(0, surface.offsetWidth - card.offsetWidth)));
      item.y = Math.max(0, Math.min((Number(item.y) || 0) + dy, Math.max(0, surface.offsetHeight - card.offsetHeight)));
      card.style.transform = `translate3d(${item.x}px, ${item.y}px, 0)`;
      bringToFront(card, item);
      scheduleItemSave(item);
    });
    handle.addEventListener('blur', () => flushItemSave(item));
  }

  /* ------------------------------------------------------------------ *
   * Adding and acting on items
   * ------------------------------------------------------------------ */
  async function addText(text, position) {
    const clean = String(text ?? '').trim();
    if (!clean) return;
    const place = position || nextPos();
    const item = {
      id: uid(), boardId: state.activeId, type: 'text', name: textName(clean),
      mime: 'text/plain;charset=utf-8', size: new Blob([clean]).size, createdAt: Date.now(),
      content: clean, x: place.x, y: place.y, w: 280, z: ++zCounter
    };
    await put(S_ITEMS, item);
    state.items.push(item);
    renderCanvas();
    broadcast();
  }

  async function addBlob(blob, name, position) {
    const place = position || nextPos();
    const mime = blob.type || 'application/octet-stream';
    let type = 'file';
    let width = 260;
    if (mime.startsWith('image/')) {
      type = 'image';
      width = 300;
      try {
        const bitmap = await createImageBitmap(blob);
        width = Math.max(180, Math.round(bitmap.width * Math.min(1, 300 / bitmap.width)));
        bitmap.close();
      } catch (_) { /* keep default width */ }
    } else if (mime.startsWith('video/')) { type = 'video'; width = 320; }
    else if (mime.startsWith('audio/')) { type = 'audio'; width = 300; }

    const item = {
      id: uid(), boardId: state.activeId, type, name: name || 'Untitled',
      mime, size: blob.size, createdAt: Date.now(), content: blob,
      x: place.x, y: place.y, w: width, z: ++zCounter
    };
    await put(S_ITEMS, item);
    state.items.push(item);
    renderCanvas();
    broadcast();
  }

  // Double-click empty canvas: drop an inline text box exactly where you clicked.
  function openTextEditor(position) {
    if (activeTextEditor) activeTextEditor.remove();
    const editor = document.createElement('div');
    editor.className = 'card text-editor';
    editor.style.width = '300px';
    editor.style.transform = `translate3d(${position.x}px, ${position.y}px, 0)`;
    editor.innerHTML = `
      <div class="card-head" tabindex="0">
        <span class="card-grip">${icon('grip')}</span>
        <span class="card-type">${icon('text')} New note</span>
        <span class="card-name">Type your note</span>
        <span class="card-actions">
          <button type="button" class="icon-btn danger" data-act="cancel" title="Cancel" aria-label="Cancel new note">${icon('x')}</button>
        </span>
      </div>
      <div class="card-body"><textarea class="text-editor-input" placeholder="Type here…" aria-label="New note text"></textarea></div>
      <div class="card-meta"><span>Enter saves · Esc cancels</span></div>`;
    byId('items').appendChild(editor);
    activeTextEditor = editor;
    const input = $('.text-editor-input', editor);

    const close = () => {
      if (activeTextEditor === editor) activeTextEditor = null;
      editor.remove();
    };
    const save = async () => {
      const value = input.value.trim();
      close();
      if (value) await addText(value, position);
    };
    input.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); close(); }
      else if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); save(); }
    });
    input.addEventListener('blur', () => { if (activeTextEditor === editor) save(); });
    $('[data-act="cancel"]', editor).addEventListener('click', event => { event.stopPropagation(); close(); });
    input.focus();
  }

  function bindCanvasDoubleClick() {
    const canvas = byId('canvas');
    const surface = byId('surface');
    canvas.addEventListener('dblclick', event => {
      if (event.target.closest('.card, .text-editor, .empty-card, button, input, textarea')) return;
      const rect = surface.getBoundingClientRect();
      const position = {
        x: Math.min(Math.max(0, event.clientX - rect.left), Math.max(0, surface.offsetWidth - 320)),
        y: Math.max(0, event.clientY - rect.top)
      };
      if (position.y + 260 > surface.offsetHeight) surface.style.height = `${position.y + 400}px`;
      openTextEditor(position);
    });
  }

  async function copyItem(item) {
    try {
      if (item.type === 'text') {
        await navigator.clipboard.writeText(String(item.content ?? ''));
      } else {
        const blob = blobOf(item);
        const type = blob.type && blob.type !== 'application/octet-stream' ? blob.type : 'application/octet-stream';
        await navigator.clipboard.write([new ClipboardItem({ [type]: blob })]);
      }
      toast('Copied to clipboard');
    } catch (error) {
      const reason = item.type === 'text'
        ? 'Clipboard write was blocked'
        : 'This file type cannot be copied here';
      toast(`${reason} — try Download`, { type: 'error' });
    }
  }

  // Open a same-origin viewer tab: no dependency on the opener's blob URL lifetime.
  function openItem(item) {
    const url = `${location.pathname}?item=${encodeURIComponent(item.id)}`;
    // No window features here on purpose: "noopener" makes window.open return
    // null even when the tab opens, which would fake a "blocked" result.
    const tab = window.open(url, '_blank');
    if (!tab) {
      toast('Popup blocked — allow popups for this site', { type: 'error' });
    }
  }

  function downloadItem(item) {
    let name = String(item.name || 'jotpaste-file');
    if (item.type === 'text') {
      // A bare URL makes a terrible filename; use "link.txt" instead.
      if (/^https?:\/\//i.test(name.trim())) name = 'link';
      name = name.replace(/[\\/:*?"<>|]/g, '-').slice(0, 80);
      if (!/\.txt$/i.test(name)) name += '.txt';
    }
    downloadBlob(blobOf(item), name);
  }

  async function deleteItem(item) {
    await remove(S_ITEMS, item.id);
    state.items = state.items.filter(candidate => candidate.id !== item.id);
    revokeUrl(item.id);
    expandedIds.delete(item.id);
    renderCanvas();
    broadcast();
    toast(`Removed ${item.name}`, {
      label: 'Undo',
      action: async () => {
        if (!state.boards.some(board => board.id === item.boardId)) {
          toast('That board no longer exists', { type: 'error' });
          return;
        }
        await put(S_ITEMS, item);
        state.items.push(item);
        renderCanvas();
        broadcast();
        toast('Restored');
      }
    });
  }

  async function clearBoard() {
    const items = activeItems();
    if (!items.length) { toast('This board is already empty'); return; }
    const board = activeBoard();
    const confirmed = await modal({
      title: 'Clear this board?',
      message: `Remove all ${items.length} item${items.length === 1 ? '' : 's'} on “${board.name}”? You can undo straight after.`,
      actions: [{ label: 'Cancel' }, { label: 'Remove all', variant: 'danger', value: true }]
    });
    if (!confirmed) return;

    const removed = [...items];
    await clearBoardItems(state.activeId);
    state.items = state.items.filter(item => item.boardId !== state.activeId);
    for (const item of removed) {
      revokeUrl(item.id);
      expandedIds.delete(item.id);
      const card = cardCache.get(item.id);
      if (card) { card.remove(); cardCache.delete(item.id); }
    }
    renderCanvas();
    broadcast();
    toast(`Removed ${removed.length} item${removed.length === 1 ? '' : 's'}`, {
      label: 'Undo',
      action: async () => {
        const boardId = removed[0]?.boardId;
        if (!state.boards.some(board => board.id === boardId)) {
          toast('That board no longer exists', { type: 'error' });
          return;
        }
        for (const item of removed) { await put(S_ITEMS, item); state.items.push(item); }
        zCounter = Math.max(zCounter, ...removed.map(item => Number(item.z) || 1));
        renderCanvas();
        broadcast();
        toast('Restored');
      }
    });
  }

  /* ------------------------------------------------------------------ *
   * Export / import
   * ------------------------------------------------------------------ */
  function blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  async function dataURLToBlob(dataURL) {
    const response = await fetch(dataURL);
    return response.blob();
  }

  async function serializeItem(item) {
    const copy = { ...item };
    if (item.content instanceof Blob) {
      copy.content = await blobToDataURL(item.content);
      copy.encoding = 'dataURL';
    }
    return copy;
  }

  // Stream to disk where the File System Access API is available; otherwise
  // fall back to a Blob download. Either way only one file is encoded at a time.
  async function writeBackup(meta, boards, items, filename) {
    const build = async write => {
      await write(`{"app":"Jotpaste","format":1,"exportedAt":${JSON.stringify(meta.exportedAt)}`);
      await write(',"boards":' + JSON.stringify(boards));
      await write(',"items":[');
      for (let index = 0; index < items.length; index += 1) {
        const line = await serializeItem(items[index]);
        await write((index ? ',' : '') + JSON.stringify(line));
      }
      await write(']}');
    };

    if (window.showSaveFilePicker && window.isSecureContext) {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: filename,
          types: [{ description: 'Jotpaste backup', accept: { 'application/json': ['.json'] } }]
        });
        const writable = await handle.createWritable();
        await build(chunk => writable.write(chunk));
        await writable.close();
        toast('Backup saved');
        return;
      } catch (error) {
        if (error && error.name === 'AbortError') return;
        // Other failures fall through to the automatic download.
      }
    }
    const chunks = [];
    await build(chunk => { chunks.push(chunk); });
    downloadBlob(new Blob(chunks, { type: 'application/json' }), filename);
    toast('Backup downloaded');
  }

  async function chooseExport() {
    const choice = await modal({
      title: 'Export backup',
      message: `Download all ${state.boards.length} board${state.boards.length === 1 ? '' : 's'}, or only “${activeBoard()?.name || 'this board'}”?`,
      actions: [
        { label: 'Cancel' },
        { label: 'Current board', value: 'board' },
        { label: 'All boards', variant: 'primary', value: 'all' }
      ]
    });
    if (!choice) return;
    const boards = choice === 'board'
      ? state.boards.filter(board => board.id === state.activeId)
      : state.boards;
    const boardIds = new Set(boards.map(board => board.id));
    const items = state.items.filter(item => boardIds.has(item.boardId));
    const filename = choice === 'board'
      ? `jotpaste-${slugify(boards[0]?.name)}-${dateStamp()}.json`
      : `jotpaste-backup-${dateStamp()}.json`;
    try {
      await writeBackup({ exportedAt: new Date().toISOString() }, boards, items, filename);
      toast(`Exported ${boards.length} board${boards.length === 1 ? '' : 's'} / ${items.length} item${items.length === 1 ? '' : 's'}`);
    } catch (error) {
      toast(`Export failed: ${error?.message || 'unknown error'}`, { type: 'error' });
    }
  }

  function normalizeBoard(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 80) : '';
    const createdAt = Number(raw.createdAt);
    return {
      id: typeof raw.id === 'string' && raw.id ? raw.id : uid(),
      name: name || 'Imported board',
      createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : Date.now()
    };
  }

  async function normalizeItem(raw, boardIds) {
    if (!raw || typeof raw !== 'object') return null;
    const boardId = typeof raw.boardId === 'string' && boardIds.has(raw.boardId) ? raw.boardId : null;
    if (!boardId) return null;
    const type = ['text', 'image', 'video', 'audio', 'file'].includes(raw.type) ? raw.type : 'file';
    let content;
    if (type === 'text') {
      content = typeof raw.content === 'string' ? raw.content : String(raw.content ?? '');
    } else if (raw.encoding === 'dataURL' && typeof raw.content === 'string' && raw.content.startsWith('data:')) {
      try { content = await dataURLToBlob(raw.content); } catch (error) { return null; }
    } else {
      return null; // a file item without usable binary content is skipped
    }
    const num = value => { const n = Number(value); return Number.isFinite(n) ? n : null; };
    const x = num(raw.x), y = num(raw.y), w = num(raw.w), z = num(raw.z), size = num(raw.size), createdAt = num(raw.createdAt);
    const mime = typeof raw.mime === 'string' ? raw.mime.slice(0, 100) : (type === 'text' ? 'text/plain;charset=utf-8' : 'application/octet-stream');
    return {
      id: typeof raw.id === 'string' && raw.id ? raw.id : uid(),
      boardId,
      type,
      name: String(raw.name ?? 'Untitled').slice(0, 120) || 'Untitled',
      mime,
      size: size !== null && size >= 0 ? size : (content instanceof Blob ? content.size : new Blob([content]).size),
      createdAt: createdAt !== null && createdAt > 0 ? createdAt : Date.now(),
      content,
      x: x !== null ? Math.max(0, x) : 24,
      y: y !== null ? Math.max(0, y) : 24,
      w: w !== null ? Math.min(2000, Math.max(180, w)) : (type === 'text' ? 280 : 300),
      z: z !== null ? Math.max(1, z) : 1
    };
  }

  async function importFile(file) {
    let data;
    try { data = JSON.parse(await file.text()); }
    catch (error) { toast('That file is not valid JSON', { type: 'error' }); return; }
    if (!data || data.app !== 'Jotpaste' || !Array.isArray(data.boards) || !Array.isArray(data.items)) {
      toast('This is not a Jotpaste backup', { type: 'error' });
      return;
    }
    const mode = await modal({
      title: 'Import backup',
      message: `Found ${data.boards.length} board(s) and ${data.items.length} item(s). Merge with your current data, or replace everything?`,
      actions: [{ label: 'Cancel' }, { label: 'Merge', value: 'merge' }, { label: 'Replace all', variant: 'danger', value: 'replace' }]
    });
    if (!mode) return;

    try {
      const boards = [];
      const seenBoardIds = new Set();
      for (const raw of data.boards) {
        const board = normalizeBoard(raw);
        if (board && !seenBoardIds.has(board.id)) { seenBoardIds.add(board.id); boards.push(board); }
      }
      const boardIds = new Set(boards.map(board => board.id));
      const items = [];
      const seenItemIds = new Set();
      for (const raw of data.items) {
        const item = await normalizeItem(raw, boardIds);
        if (item && !seenItemIds.has(item.id)) { seenItemIds.add(item.id); items.push(item); }
      }
      if (!boards.length && data.boards.length) { toast('No usable boards in this backup', { type: 'error' }); return; }

      if (mode === 'replace') {
        for (const id of Array.from(urlCache.keys())) revokeUrl(id);
        expandedIds.clear();
        for (const card of cardCache.values()) card.remove();
        cardCache.clear();
        await replaceAllData(boards, items);
        state.boards = boards;
        state.items = items;
        state.activeId = boards[0]?.id || null;
      } else {
        const knownBoards = new Set(state.boards.map(board => board.id));
        for (const board of boards) if (!knownBoards.has(board.id)) await put(S_BOARDS, board);
        const knownItems = new Set(state.items.map(item => item.id));
        for (const item of items) if (!knownItems.has(item.id)) await put(S_ITEMS, item);
        state.boards = await getAll(S_BOARDS);
        state.items = await getAll(S_ITEMS);
        if (!state.boards.some(board => board.id === state.activeId)) {
          state.activeId = state.boards[0]?.id || null;
        }
      }
      if (!state.boards.length) {
        const fresh = { id: uid(), name: 'Board 1', createdAt: Date.now() };
        await put(S_BOARDS, fresh);
        state.boards.push(fresh);
        state.activeId = fresh.id;
      }
      state.boards.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      zCounter = Math.max(1, ...state.items.map(item => Number(item.z) || 1));
      localStorage.setItem(KEY_ACTIVE, state.activeId);
      renderAll();
      broadcast();
      toast(`Imported ${state.boards.length} board${state.boards.length === 1 ? '' : 's'} / ${state.items.length} item${state.items.length === 1 ? '' : 's'}`);
    } catch (error) {
      toast(`Import failed: ${error?.message || 'unknown error'}`, { type: 'error' });
    }
  }

  /* ------------------------------------------------------------------ *
   * Clipboard, drop, keyboard tabs and cross-tab sync
   * ------------------------------------------------------------------ */
  async function handlePaste(event) {
    if (event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable="true"]')) return;
    if (byId('modalRoot').firstElementChild) return;
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const files = Array.from(clipboard.items)
      .filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean);
    const text = clipboard.getData('text/plain');
    const hasTextFile = files.some(file => file.type === 'text/plain');
    if (!files.length && !text) return;
    event.preventDefault();

    let added = 0;
    if (text && !hasTextFile) { await addText(text); added += 1; }
    for (const file of files) {
      if (file.type === 'text/plain') {
        const content = await file.text();
        if (content.trim()) { await addText(content); added += 1; }
      } else {
        await addBlob(file, file.name || 'pasted-file');
        added += 1;
      }
    }
    if (added) toast(`Added ${added} item${added === 1 ? '' : 's'}`);
  }

  async function pasteFromClipboard() {
    if (!navigator.clipboard?.read) {
      toast('Click the canvas, then press Ctrl / ⌘ + V', { type: 'error' });
      byId('canvas').focus();
      return;
    }
    try {
      const clipboardItems = await navigator.clipboard.read();
      let added = 0;
      for (const clipboardItem of clipboardItems) {
        const type = clipboardItem.types.find(t => t.startsWith('image/')) ||
          clipboardItem.types.find(t => t.startsWith('video/')) ||
          clipboardItem.types.find(t => t === 'text/plain') || clipboardItem.types[0];
        if (!type) continue;
        const blob = await clipboardItem.getType(type);
        if (!blob) continue;
        if (type === 'text/plain' || blob.type.startsWith('text/')) {
          const content = await blob.text();
          if (content.trim()) { await addText(content); added += 1; }
        } else {
          await addBlob(blob, blob.name || 'clipboard-item');
          added += 1;
        }
      }
      toast(added ? `Added ${added} item${added === 1 ? '' : 's'}` : 'Clipboard is empty');
    } catch (error) {
      toast('Clipboard access blocked — click the canvas and press Ctrl / ⌘ + V', { type: 'error' });
      byId('canvas').focus();
    }
  }

  function bindDrop() {
    const canvas = byId('canvas');
    const surface = byId('surface');
    // Dropping a file anywhere outside the canvas would make the browser
    // navigate away from the app; swallow those drops instead.
    for (const type of ['dragover', 'drop']) {
      window.addEventListener(type, event => {
        if (!(event.target instanceof Element) || !event.target.closest('#canvas')) event.preventDefault();
      });
    }
    let depth = 0;
    canvas.addEventListener('dragenter', event => { event.preventDefault(); depth += 1; canvas.classList.add('drag-over'); });
    canvas.addEventListener('dragover', event => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; });
    canvas.addEventListener('dragleave', event => {
      event.preventDefault();
      depth -= 1;
      if (depth <= 0) { depth = 0; canvas.classList.remove('drag-over'); }
    });
    canvas.addEventListener('drop', async event => {
      event.preventDefault();
      depth = 0;
      canvas.classList.remove('drag-over');
      const rect = surface.getBoundingClientRect();
      let added = 0;
      for (const file of Array.from(event.dataTransfer.files || [])) {
        const position = {
          x: Math.max(0, event.clientX - rect.left - 120 + added * 24),
          y: Math.max(0, event.clientY - rect.top - 40 + added * 24)
        };
        if (file.type === 'text/plain') {
          const content = await file.text();
          if (content.trim()) { await addText(content, position); added += 1; }
        } else {
          await addBlob(file, file.name || 'dropped-file', position);
          added += 1;
        }
      }
      const text = event.dataTransfer.getData('text/plain');
      if (!added && text.trim()) {
        await addText(text, {
          x: Math.max(0, event.clientX - rect.left - 120),
          y: Math.max(0, event.clientY - rect.top - 40)
        });
        added += 1;
      }
      if (added) toast(`Added ${added} item${added === 1 ? '' : 's'}`);
    });
  }

  function handleTabKeydown(event) {
    if (event.target.closest('button')) return;
    const tab = event.target.closest('.tab');
    if (event.key === 'F2') {
      const board = tab && state.boards.find(candidate => candidate.id === tab.dataset.id);
      if (board) { event.preventDefault(); renameBoard(board, $('.tab-name', tab)); }
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      if (!tab) return;
      event.preventDefault();
      switchBoard(tab.dataset.id);
      return;
    }
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
    const current = state.boards.findIndex(board => board.id === state.activeId);
    if (current < 0) return;
    event.preventDefault();
    let next = current;
    if (event.key === 'ArrowRight') next = (current + 1) % state.boards.length;
    else if (event.key === 'ArrowLeft') next = (current - 1 + state.boards.length) % state.boards.length;
    else if (event.key === 'Home') next = 0;
    else next = state.boards.length - 1;
    switchBoard(state.boards[next].id);
    $('#tabbar .tab.active')?.focus({ preventScroll: true });
  }

  function bindEvents() {
    byId('newTabBtn').addEventListener('click', newBoard);
    byId('pasteBtn').addEventListener('click', pasteFromClipboard);
    byId('emptyPasteBtn').addEventListener('click', pasteFromClipboard);
    byId('importBtn').addEventListener('click', () => byId('importInput').click());
    byId('exportBtn').addEventListener('click', chooseExport);
    byId('clearBtn').addEventListener('click', clearBoard);
    byId('themeBtn').addEventListener('click', () => {
      applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    });
    byId('importInput').addEventListener('change', async event => {
      const file = event.target.files?.[0];
      if (file) await importFile(file);
      event.target.value = '';
    });
    byId('tabbar').addEventListener('keydown', handleTabKeydown);
    document.addEventListener('paste', handlePaste);
    bindDrop();
    bindCanvasDoubleClick();

    document.body.addEventListener('click', event => {
      if (!event.target.closest('button, input, textarea, [contenteditable="true"], .text-content, .card-head, .tab, .text-editor')) {
        byId('canvas').focus({ preventScroll: true });
      }
    });
    window.addEventListener('beforeunload', () => {
      for (const id of Array.from(urlCache.keys())) revokeUrl(id);
    });
    window.addEventListener('storage', event => {
      if (event.key === KEY_THEME && event.newValue) applyTheme(event.newValue);
      if (event.key === KEY_ACTIVE && event.newValue && event.newValue !== state.activeId &&
          state.boards.some(board => board.id === event.newValue)) {
        const canvas = byId('canvas');
        scrollMemory.set(state.activeId, { left: canvas.scrollLeft, top: canvas.scrollTop });
        state.activeId = event.newValue;
        renderAll();
        const saved = scrollMemory.get(state.activeId) || { left: 0, top: 0 };
        canvas.scrollLeft = saved.left;
        canvas.scrollTop = saved.top;
      }
    });
    setInterval(refreshTimestamps, 60000);
  }

  function bindSync() {
    if (!channel) return;
    channel.addEventListener('message', async event => {
      if (viewerMode || !event.data || event.data.from === sessionId || event.data.type !== 'data') return;
      try {
        await reloadState();
        renderAll();
        toast('Synced from another tab');
      } catch (error) {
        console.error('Sync failed', error);
      }
    });
  }

  /* ------------------------------------------------------------------ *
   * Standalone viewer tab (works after the opener is closed)
   * ------------------------------------------------------------------ */
  // Prefer the same-origin API (server-side fetch, no CORS). On plain static
  // hosting there is no API, so fall back to a direct best-effort fetch.
  // No third-party preview service is ever contacted.
  async function enrichLinkPreview(url, refs) {
    const fromDiskOrLocal = !location.hostname || ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
    const noApiHint = fromDiskOrLocal
      ? 'Run npm run pages:dev (or deploy to Cloudflare) to enable previews'
      : 'Rich preview needs a Cloudflare deployment — link only here';
    const fail = message => {
      if (refs.statusEl) {
        refs.statusEl.textContent = message;
        refs.statusEl.hidden = false;
      }
    };
    const apply = data => {
      if (!data || typeof data !== 'object') return;
      if (refs.statusEl) refs.statusEl.hidden = true;
      if (data.title) refs.titleEl.textContent = String(data.title).slice(0, 160);
      if (data.description) {
        refs.descEl.textContent = String(data.description).slice(0, 220);
        refs.descEl.hidden = false;
      }
      if (data.siteName) refs.hostEl.textContent = String(data.siteName).slice(0, 80);
      if (data.favicon && /^https?:\/\//i.test(data.favicon)) refs.faviconEl.src = data.favicon;
      if (data.image && /^https?:\/\//i.test(data.image)) {
        refs.imageEl.src = data.image;
        refs.imageEl.hidden = false;
      }
    };

    let apiAvailable = false;
    try {
      const response = await fetch(`/api/preview?url=${encodeURIComponent(url.href)}`, { credentials: 'omit' });
      apiAvailable = (response.headers.get('content-type') || '').includes('application/json');
      if (apiAvailable) {
        if (response.ok) {
          apply(await response.json());
          return;
        }
        fail('Preview unavailable for this site');
        return;
      }
    } catch (_) { /* no API on static hosting or file:// */ }

    if (url.protocol === 'http:' && location.protocol === 'https:') {
      fail(noApiHint);
      return;
    }
    try {
      const response = await fetch(url.href, { credentials: 'omit' });
      if (!response.ok) return;
      const documentText = await response.text();
      const doc = new DOMParser().parseFromString(documentText, 'text/html');
      const title = doc.querySelector('meta[property="og:title"]')?.getAttribute('content') ||
        doc.querySelector('title')?.textContent;
      const desc = doc.querySelector('meta[property="og:description"]')?.getAttribute('content') ||
        doc.querySelector('meta[name="description"]')?.getAttribute('content');
      apply({ title, description: desc });
    } catch (_) {
      fail(noApiHint);
    }
  }

  // Swapping the body must keep the SVG icon sprite and toast/modal hosts alive.
  function replaceViewerBody(html) {
    const keep = ['.icon-sprite', '#toasts', '#modalRoot']
      .map(selector => document.querySelector(selector))
      .filter(Boolean);
    document.body.innerHTML = html;
    document.body.prepend(...keep);
  }

  async function initViewer(id) {
    viewerMode = true;
    applyTheme(localStorage.getItem(KEY_THEME) ||
      (window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));

    const goBack = () => location.assign(location.pathname);
    const item = (await getAll(S_ITEMS)).find(candidate => candidate.id === id);
    if (!item) {
      replaceViewerBody(`
        <div class="viewer-missing">
          <h1>Item not found</h1>
          <p>This item may have been removed from the board.</p>
          <button id="viewerBackBtn" class="btn btn-primary">${icon('back')} Back to Jotpaste</button>
        </div>`);
      byId('viewerBackBtn').addEventListener('click', goBack);
      return;
    }

    const info = typeInfo(item);
    const linkUrl = info.key === 'text' ? asLink(item.content) : null;
    replaceViewerBody(`
      <div class="viewer">
        <header class="viewer-bar">
          <button id="viewerBackBtn" class="btn btn-ghost">${icon('back')} Back to board</button>
          <span class="viewer-title" title="${esc(item.name)}">${esc(info.label)} · ${esc(item.name)}</span>
          <span class="viewer-spacer"></span>
          ${linkUrl ? `<button id="viewerLinkBtn" class="btn btn-ghost">${icon('external')} Open link</button>` : ''}
          <button id="viewerCopyBtn" class="btn btn-primary">${icon('copy')} Copy</button>
          <button id="viewerDownloadBtn" class="btn btn-ghost">${icon('download')} Download</button>
        </header>
        <div id="viewerBody" class="viewer-body"></div>
      </div>`);

    const body = byId('viewerBody');
    if (info.key === 'text') {
      const wrap = document.createElement('div');
      wrap.className = 'viewer-text-wrap';
      if (linkUrl) {
        const preview = document.createElement('div');
        preview.className = 'link-preview';
        const image = document.createElement('img');
        image.className = 'link-image';
        image.alt = '';
        image.hidden = true;
        image.addEventListener('error', () => { image.hidden = true; });
        const favicon = document.createElement('img');
        favicon.className = 'link-favicon';
        favicon.src = new URL('/favicon.ico', linkUrl.origin).href;
        favicon.alt = '';
        favicon.addEventListener('error', () => favicon.remove());
        const details = document.createElement('div');
        details.className = 'link-preview-info';
        const host = document.createElement('div');
        host.className = 'link-host';
        host.textContent = linkUrl.hostname;
        const title = document.createElement('div');
        title.className = 'link-title';
        title.textContent = linkUrl.pathname === '/' ? linkUrl.origin : linkUrl.pathname;
        const desc = document.createElement('div');
        desc.className = 'link-desc';
        desc.hidden = true;
        const status = document.createElement('div');
        status.className = 'link-status';
        status.hidden = true;
        const anchor = document.createElement('a');
        anchor.className = 'link-preview-url';
        anchor.href = linkUrl.href;
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
        anchor.textContent = linkUrl.href;
        details.append(host, title, desc, anchor, status);
        preview.append(image, favicon, details);
        wrap.appendChild(preview);
        enrichLinkPreview(linkUrl, {
          hostEl: host, titleEl: title, descEl: desc, imageEl: image, faviconEl: favicon, statusEl: status,
        });
      }
      const pre = document.createElement('pre');
      pre.className = 'viewer-text';
      pre.textContent = String(item.content ?? '');
      wrap.appendChild(pre);
      body.appendChild(wrap);
    } else if (info.key === 'image') {
      const image = document.createElement('img');
      image.className = 'viewer-media';
      image.src = urlOf(item);
      image.alt = String(item.name);
      body.appendChild(image);
    } else if (info.key === 'video' || info.key === 'audio') {
      const media = document.createElement(info.key);
      media.className = 'viewer-media';
      media.src = urlOf(item);
      media.controls = true;
      body.appendChild(media);
    } else {
      const tile = document.createElement('div');
      tile.className = 'viewer-file';
      tile.innerHTML = `${icon('file')}<h2>${esc(item.name)}</h2><p>${formatBytes(item.size)} · preview not available</p>`;
      body.appendChild(tile);
    }
    byId('viewerBackBtn').addEventListener('click', goBack);
    byId('viewerCopyBtn').addEventListener('click', () => copyItem(item));
    byId('viewerDownloadBtn').addEventListener('click', () => downloadItem(item));
    if (linkUrl) {
      byId('viewerLinkBtn').addEventListener('click', () => {
        window.open(linkUrl.href, '_blank', 'noopener,noreferrer');
      });
    }
    document.addEventListener('keydown', event => { if (event.key === 'Escape') goBack(); });
    window.addEventListener('beforeunload', () => {
      for (const id of Array.from(urlCache.keys())) revokeUrl(id);
    });
  }

  function registerServiceWorker() {
    if ('serviceWorker' in navigator && location.protocol !== 'file:') {
      navigator.serviceWorker.register('./sw.js').catch(() => { /* offline support is optional */ });
    }
  }

  /* ------------------------------------------------------------------ *
   * Boot
   * ------------------------------------------------------------------ */
  async function init() {
    try {
      await openDB();
      registerServiceWorker();
      const viewId = new URLSearchParams(location.search).get('item');
      if (viewId) { await initViewer(viewId); return; }

      let boards = await getAll(S_BOARDS);
      if (!boards.length) {
        const board = { id: uid(), name: 'Board 1', createdAt: Date.now() };
        await put(S_BOARDS, board);
        boards = [board];
      }
      state.boards = boards.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      state.items = await getAll(S_ITEMS);
      zCounter = Math.max(1, ...state.items.map(item => Number(item.z) || 1));
      const savedActive = localStorage.getItem(KEY_ACTIVE);
      state.activeId = state.boards.some(board => board.id === savedActive) ? savedActive : state.boards[0].id;
      localStorage.setItem(KEY_ACTIVE, state.activeId);
      applyTheme(localStorage.getItem(KEY_THEME) ||
        (window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));

      bindSync();
      bindEvents();
      renderAll();
    } catch (error) {
      console.error(error);
      document.body.innerHTML = `
        <div style="padding:32px;font:14px system-ui, sans-serif;color:#e8eefc;background:#0b1120;min-height:100vh">
          <h1>Jotpaste could not start</h1>
          <p>Local storage is unavailable here: ${esc(error?.message || error)}</p>
          <p>Try a normal browser window (not private mode) on HTTPS or localhost.</p>
        </div>`;
    }
  }

  init();
})();

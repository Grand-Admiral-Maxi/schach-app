'use strict';
/* =====================================================================
   Schach-Fortschritt – Schritt 1 (Grundgerüst) + Schritt 2 (Wertungen)
   Aufbau dieser Datei:
   1. Datenstruktur (versioniert)    5. Seiten (Platzhalter, Einstellungen)
   2. Datenbank (IndexedDB)          6. Wertungen (Eingabe, Graphen, Start)
   3. Sicherung (Export/Import)      7. Navigation
   4. Hinweise & Sicherheitsabfrage
   ===================================================================== */

/* ---------- 1. Datenstruktur ----------
   DATA_SCHEMA_VERSION steht in jeder Sicherungsdatei. Ändert sich die
   Struktur später, erhöhen wir die Zahl und schreiben in migrate() eine
   Umwandlung – alte Sicherungen bleiben so lesbar.

   Jeder Datensatz hat: id (Text), createdAt, updatedAt (ISO-Zeitstempel).
   Datumsfelder sind Text im Format "JJJJ-MM-TT".

   accounts : { id, provider (lichess|chesscom), username, label, color }
              (Version 2: mehrere Online-Konten je Anbieter)
   ratings  : { id, type, date, value, source, accountId }
              type: dwz | elo | lichess_bullet | lichess_blitz | lichess_rapid | lichess_classical
                    | chesscom_bullet | chesscom_blitz | chesscom_rapid | chesscom_classical
              source: manual | lichess | chesscom | lichess_history (importierter Verlauf)
              accountId: nur bei Online-Wertungen (Verweis auf accounts.id), sonst leer
   games    : { id, date, tournament, opponent, opponentRating,
                color (white|black), result (win|draw|loss), opening, note }
   sessions : { id, date, goalId, minutes, count, note }
   goals    : { id, title, category (tactics|endgames|openings|analysis|strategy),
                kind (count|time|checklist), target, deadline, checklist:[{id,text,done}] }
   settings : { key, value }   (z. B. theme, lastBackupAt)
*/
const APP_ID = 'schach-fortschritt';
const DATA_SCHEMA_VERSION = 2;
const DB_NAME = 'schach-fortschritt';
const DB_VERSION = 2; // Version der IndexedDB-Struktur (Tabellen/Indizes)

const STORES = {
  accounts: { keyPath: 'id',  indexes: [['provider', 'provider']] },
  ratings:  { keyPath: 'id',  indexes: [['type', 'type'], ['date', 'date']] },
  games:    { keyPath: 'id',  indexes: [['date', 'date'], ['color', 'color']] },
  sessions: { keyPath: 'id',  indexes: [['date', 'date'], ['goalId', 'goalId']] },
  goals:    { keyPath: 'id',  indexes: [['category', 'category']] },
  settings: { keyPath: 'key', indexes: [] }
};
const STORE_LABELS = { accounts: 'Online-Konten', ratings: 'Wertungen', games: 'Partien', sessions: 'Trainingseinheiten', goals: 'Ziele', settings: 'Einstellungen' };

function newId() {
  return (crypto.randomUUID && crypto.randomUUID()) || (Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
}
function todayStr() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/* Wandelt eine ältere Sicherung auf die aktuelle Version um. Aktuell gibt es nur Version 1. */
function migrate(payload) {
  if (payload.schemaVersion === 1) {
    const d = payload.data;
    const settings = d.settings || [], ratings = d.ratings || [], accounts = d.accounts || [];
    const get = (k) => (settings.find((x) => x.key === k) || {}).value || '';
    for (const [provider, key, name] of [['lichess', 'lichessUser', 'Lichess'], ['chesscom', 'chesscomUser', 'Chess.com']]) {
      const hasRatings = ratings.some((r) => String(r.type).startsWith(provider + '_'));
      if (!get(key) && !hasRatings) continue;
      const acc = { id: newId(), provider, username: get(key), label: name, color: 0,
                    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      accounts.push(acc);
      ratings.forEach((r) => { if (String(r.type).startsWith(provider + '_') && !r.accountId) r.accountId = acc.id; });
    }
    d.accounts = accounts; d.ratings = ratings;
    d.settings = settings.filter((x) => x.key !== 'lichessUser' && x.key !== 'chesscomUser');
    payload.schemaVersion = 2;
  }
  return payload;
}

/* ---------- 2. Datenbank (IndexedDB) ---------- */
let dbPromise = null;
function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const [name, def] of Object.entries(STORES)) {
        const os = db.objectStoreNames.contains(name)
          ? req.transaction.objectStore(name)
          : db.createObjectStore(name, { keyPath: def.keyPath });
        for (const [idxName, idxPath] of def.indexes) {
          if (!os.indexNames.contains(idxName)) os.createIndex(idxName, idxPath);
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const txDone = (tx) => new Promise((res, rej) => {
  tx.oncomplete = () => res();
  tx.onerror = () => rej(tx.error);
  tx.onabort = () => rej(tx.error || new Error('Speichern abgebrochen'));
});

const DB = {
  async getAll(store) { const db = await openDb(); return reqP(db.transaction(store).objectStore(store).getAll()); },
  async count(store)  { const db = await openDb(); return reqP(db.transaction(store).objectStore(store).count()); },
  async get(store, key) { const db = await openDb(); return reqP(db.transaction(store).objectStore(store).get(key)); },
  async put(store, rec) {
    const db = await openDb(); const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(rec); await txDone(tx); return rec;
  },
  async remove(store, key) {
    const db = await openDb(); const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key); await txDone(tx);
  },
  /* Kopie aller Daten (für Export und Rückgängig) */
  async snapshot() {
    const db = await openDb(); const names = Object.keys(STORES);
    const tx = db.transaction(names); const out = {};
    await Promise.all(names.map(async (n) => { out[n] = await reqP(tx.objectStore(n).getAll()); }));
    return out;
  },
  /* Ersetzt ALLE Daten in einem Rutsch – ganz oder gar nicht */
  async replaceAll(data) {
    const db = await openDb(); const names = Object.keys(STORES);
    const tx = db.transaction(names, 'readwrite');
    try {
      for (const n of names) {
        const os = tx.objectStore(n); os.clear();
        (data[n] || []).forEach((rec) => os.put(rec));
      }
    } catch (err) {
      tx.abort(); // fehlerhafte Datei: nichts ändern, alte Daten bleiben
      throw new Error('Die Datei enthält beschädigte Einträge. Deine Daten wurden nicht verändert.');
    }
    await txDone(tx);
  }
};

async function getSetting(key, fallback = null) {
  const db = await openDb();
  const rec = await reqP(db.transaction('settings').objectStore('settings').get(key));
  return rec ? rec.value : fallback;
}
const setSetting = (key, value) => DB.put('settings', { key, value });

/* ---------- Farbschema ---------- */
async function applyTheme() {
  const t = await getSetting('theme', 'auto');
  const root = document.documentElement;
  if (t === 'light' || t === 'dark') root.dataset.theme = t; else delete root.dataset.theme;
  try { localStorage.setItem('theme', t); } catch (e) {}
  const dark = t === 'dark' || (t === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.querySelector('meta[name="theme-color"]').content = dark ? '#0e1719' : '#eef2f1';
}

/* ---------- 3. Sicherung: Export & Import ---------- */
async function exportBackup() {
  try {
    const now = new Date().toISOString();
    const data = await DB.snapshot();
    data.settings = data.settings.filter((s) => s.key !== 'lastBackupAt').concat({ key: 'lastBackupAt', value: now });
    const payload = { app: APP_ID, schemaVersion: DATA_SCHEMA_VERSION, exportedAt: now, data };
    const name = `schach-sicherung-${todayStr()}.json`;
    const file = new File([JSON.stringify(payload, null, 2)], name, { type: 'application/json' });

    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); await setSetting('lastBackupAt', now); showToast('Sicherung erstellt.'); return; }
      catch (e) { if (e.name === 'AbortError') return; /* sonst: normaler Download */ }
    }
    const url = URL.createObjectURL(file);
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    await setSetting('lastBackupAt', now);
    showToast('Sicherung erstellt.');
  } catch (err) {
    showToast('Sicherung fehlgeschlagen: ' + err.message);
  }
}

function validateBackup(p) {
  if (!p || typeof p !== 'object' || p.app !== APP_ID) throw new Error('Das ist keine Sicherungsdatei dieser App.');
  if (!Number.isInteger(p.schemaVersion)) throw new Error('Die Sicherungsdatei hat keine Versionsnummer.');
  if (p.schemaVersion > DATA_SCHEMA_VERSION) throw new Error('Die Sicherung stammt aus einer neueren App-Version. Bitte zuerst die App aktualisieren.');
  if (!p.data || typeof p.data !== 'object') throw new Error('Die Sicherungsdatei enthält keine Daten.');
}

async function importBackupFile(file) {
  try {
    let payload;
    try { payload = JSON.parse(await file.text()); } catch (e) { throw new Error('Die Datei ist kein gültiges JSON.'); }
    validateBackup(payload);
    payload = migrate(payload);
    const data = {};
    for (const n of Object.keys(STORES)) {
      const arr = payload.data[n] ?? [];
      if (!Array.isArray(arr)) throw new Error(`„${STORE_LABELS[n]}“ ist beschädigt.`);
      data[n] = arr;
    }
    const info = Object.keys(STORES).filter((n) => n !== 'settings').map((n) => `${data[n].length} ${STORE_LABELS[n]}`).join(', ');
    const ok = await confirmDialog({
      title: 'Sicherung einspielen?',
      text: `Die Datei enthält: ${info}. Alle aktuellen Daten in der App werden dadurch ersetzt. Du kannst es danach rückgängig machen.`,
      confirmLabel: 'Ersetzen', danger: true
    });
    if (!ok) return;
    const before = await DB.snapshot();
    await DB.replaceAll(data);
    await applyTheme(); renderRoute();
    showToast('Sicherung eingespielt.', { actionLabel: 'Rückgängig', onAction: async () => {
      await DB.replaceAll(before); await applyTheme(); renderRoute(); showToast('Wiederhergestellt.');
    }});
  } catch (err) {
    await confirmDialog({ title: 'Einspielen nicht möglich', text: err.message, confirmLabel: 'OK', hideCancel: true });
  }
}

async function deleteAllData() {
  const ok = await confirmDialog({
    title: 'Wirklich alles löschen?',
    text: 'Alle Wertungen, Partien, Trainingseinheiten, Ziele und Einstellungen werden gelöscht. Tipp: Erstelle vorher eine Sicherung.',
    confirmLabel: 'Alles löschen', danger: true
  });
  if (!ok) return;
  const before = await DB.snapshot();
  await DB.replaceAll({});
  await applyTheme(); renderRoute();
  showToast('Alle Daten gelöscht.', { duration: 10000, actionLabel: 'Rückgängig', onAction: async () => {
    await DB.replaceAll(before); await applyTheme(); renderRoute(); showToast('Wiederhergestellt.');
  }});
}

/* ---------- 4. Hinweise & Sicherheitsabfrage ---------- */
let toastTimer = null;
function showToast(text, { actionLabel, onAction, duration = 6000 } = {}) {
  const host = document.getElementById('toastHost');
  clearTimeout(toastTimer);
  host.innerHTML = '';
  const el = document.createElement('div'); el.className = 'toast'; el.setAttribute('role', 'status');
  const span = document.createElement('span'); span.textContent = text; el.appendChild(span);
  if (actionLabel) {
    const b = document.createElement('button'); b.textContent = actionLabel;
    b.onclick = async () => { host.innerHTML = ''; clearTimeout(toastTimer); try { await onAction(); } catch (e) { showToast('Fehler: ' + e.message); } };
    el.appendChild(b);
  }
  host.appendChild(el);
  toastTimer = setTimeout(() => { host.innerHTML = ''; }, duration);
}

function confirmDialog({ title, text, confirmLabel = 'OK', cancelLabel = 'Abbrechen', danger = false, hideCancel = false }) {
  return new Promise((resolve) => {
    const host = document.getElementById('modalHost');
    host.innerHTML = '';
    const m = document.createElement('div'); m.className = 'modal'; m.setAttribute('role', 'alertdialog'); m.setAttribute('aria-modal', 'true');
    const h = document.createElement('h2'); h.textContent = title;
    const p = document.createElement('p'); p.className = 'muted'; p.textContent = text;
    const actions = document.createElement('div'); actions.className = 'actions';
    const ok = document.createElement('button'); ok.className = 'btn' + (danger ? ' danger-solid' : ''); ok.textContent = confirmLabel;
    const close = (v) => { host.classList.remove('open'); host.innerHTML = ''; resolve(v); };
    ok.onclick = () => close(true);
    actions.appendChild(ok);
    if (!hideCancel) {
      const cancel = document.createElement('button'); cancel.className = 'btn secondary'; cancel.textContent = cancelLabel;
      cancel.onclick = () => close(false); actions.appendChild(cancel);
    }
    m.append(h, p, actions); host.appendChild(m); host.classList.add('open');
    host.onclick = (e) => { if (e.target === host && !hideCancel) close(false); };
    (hideCancel ? ok : actions.lastChild).focus();
  });
}

/* ---------- 5. Seiten ---------- */
const ICONS = {
  start:    '<path d="M3 11l9-8 9 8v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  ratings:  '<path d="M3 17l5-5 4 4 8-9"/><path d="M15 7h5v5"/>',
  games:    '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M12 3v18M3 12h18"/>',
  training: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
  stats:    '<path d="M5 20V10M12 20V4M19 20v-7"/>',
  gear:     '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  back:     '<path d="M15 5l-7 7 7 7"/>',
  plus:     '<path d="M12 5v14M5 12h14"/>'
};
const svg = (name) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

const ROUTES = {
  start:    { title: 'Start',     icon: 'start',    hint: 'Hier siehst du später deinen Streak, das Tagesziel, deine Wertungen und dringende Ziele.' },
  ratings:  { title: 'Wertungen', icon: 'ratings',  hint: 'Hier trägst du später DWZ, Elo, Lichess und Chess.com ein und siehst den Verlauf.' },
  games:    { title: 'Partien',   icon: 'games',    hint: 'Hier erfasst du später deine Turnierpartien und siehst deine Statistiken.' },
  training: { title: 'Training',  icon: 'training', hint: 'Hier legst du später Ziele an und erfasst deine Trainingseinheiten.' },
  stats:    { title: 'Statistik', icon: 'stats',    hint: 'Hier findest du später detaillierte Auswertungen zu allen deinen Daten.' },
  settings: { title: 'Einstellungen' }
};

function placeholderPage(r) {
  return `<section class="placeholder">
    <div class="badge">${svg(r.icon)}</div>
    <h2>${r.title}</h2>
    <p class="muted">${r.hint}</p>
    <p class="muted">Diese Seite wird in einem der nächsten Schritte gebaut.</p>
  </section>`;
}

async function settingsPage() {
  const theme = await getSetting('theme', 'auto');
  const last = await getSetting('lastBackupAt', null);
  const counts = {};
  for (const n of Object.keys(STORES)) counts[n] = await DB.count(n);
  const lastTxt = last ? new Date(last).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' }) : 'noch nie';
  await loadAccounts();
  const accountsHtml = accountsCache.length ? '<div class="acc-list">' + accountsCache.map((a) => `
    <div class="acc-row"><span class="dotc c${a.color || 0}"></span>
      <div class="acc-main"><strong>${PROVIDERS[a.provider].name}: ${a.label || a.username}</strong><span class="ts">${a.username || 'kein Benutzername'}</span></div>
      ${a.provider === 'lichess' ? `<button class="chip-btn" data-hist="${a.id}">Verlauf laden</button>` : ''}
      <button class="chip-btn" data-accedit="${a.id}">Ändern</button></div>`).join('') + '</div>'
    : '<p class="muted"><em>Noch kein Konto angelegt.</em></p>';
  const themeBtn = (v, label) => `<button data-theme-set="${v}" aria-pressed="${theme === v}">${label}</button>`;

  return `
    <h3 class="section-title">Darstellung</h3>
    <div class="card"><div class="seg">${themeBtn('auto', 'Automatisch')}${themeBtn('light', 'Hell')}${themeBtn('dark', 'Dunkel')}</div></div>

    <h3 class="section-title">Online-Konten</h3>
    <div class="card">
      <p class="muted">Du kannst bei Lichess und Chess.com mehrere Konten anlegen. Jedes Konto bekommt eine eigene Farbe in den Graphen.</p>
      ${accountsHtml}
      <button class="btn" id="btnAddAccount">Konto hinzufügen</button>
    </div>

    <h3 class="section-title">Sicherung</h3>
    <div class="card">
      <p class="muted">Letzte Sicherung: <strong>${lastTxt}</strong>. Die Datei kannst du in „Dateien“ oder iCloud Drive ablegen.</p>
      <button class="btn" id="btnExport">Sicherung erstellen</button>
      <button class="btn secondary" id="btnImport">Sicherung einspielen</button>
    </div>

    <h3 class="section-title">Gespeicherte Daten</h3>
    <div class="card"><ul class="stat-list">
      ${Object.keys(STORES).map((n) => `<li><span>${STORE_LABELS[n]}</span><strong>${counts[n]}</strong></li>`).join('')}
    </ul></div>

    <h3 class="section-title">Daten löschen</h3>
    <div class="card">
      <p class="muted">Einzelne Wertungen löschst du direkt auf der Seite „Wertungen“. Hier kannst du alles auf einmal löschen.</p>
      <button class="btn danger" id="btnDeleteAll">Alle Daten löschen</button>
    </div>
    <p class="muted" style="text-align:center">App-Version 7 · Datenversion ${DATA_SCHEMA_VERSION} · Alles bleibt auf diesem Gerät</p>`;
}

async function bindSettings() {
  document.getElementById('btnAddAccount').onclick = () => accountFlow(null);
  document.querySelectorAll('[data-accedit]').forEach((b) => b.onclick = () => accountFlow(accountsCache.find((a) => a.id === b.dataset.accedit)));
  document.querySelectorAll('[data-hist]').forEach((b) => b.onclick = () => historyFlow(accountsCache.find((a) => a.id === b.dataset.hist)));
  document.querySelectorAll('[data-theme-set]').forEach((b) => b.onclick = async () => {
    await setSetting('theme', b.dataset.themeSet); await applyTheme(); renderRoute();
  });
  document.getElementById('btnExport').onclick = async () => { await exportBackup(); renderRoute(); };
  document.getElementById('btnImport').onclick = () => document.getElementById('importInput').click();
  document.getElementById('btnDeleteAll').onclick = deleteAllData;
}

/* ---------- 6. Wertungen ---------- */
const RATING_TYPES = [
  { key: 'dwz',                label: 'DWZ',                     group: 'DWZ und Elo' },
  { key: 'elo',                label: 'Elo',                     group: 'DWZ und Elo' },
  { key: 'lichess_bullet',     label: 'Lichess Bullet',          group: 'Lichess' },
  { key: 'lichess_blitz',      label: 'Lichess Blitz',           group: 'Lichess' },
  { key: 'lichess_rapid',      label: 'Lichess Schnellschach',   group: 'Lichess' },
  { key: 'lichess_classical',  label: 'Lichess Klassisch',       group: 'Lichess' },
  { key: 'chesscom_bullet',    label: 'Chess.com Bullet',        group: 'Chess.com' },
  { key: 'chesscom_blitz',     label: 'Chess.com Blitz',         group: 'Chess.com' },
  { key: 'chesscom_rapid',     label: 'Chess.com Schnellschach', group: 'Chess.com' },
  { key: 'chesscom_classical', label: 'Chess.com Klassisch',     group: 'Chess.com' }
];
const RANGES = [
  { key: '1m', label: '1 Mon.', months: 1 }, { key: '3m', label: '3 Mon.', months: 3 },
  { key: '6m', label: '6 Mon.', months: 6 }, { key: '1y', label: '1 Jahr', months: 12 },
  { key: 'all', label: 'Alles' }
];
const MINUS = '\u2212';
const CHART_W = 340, CHART_H = 190;
let chartPoints = {};            // Punkte der Graphen (für Antippen)
const openLists = new Set();     // welche Eintragslisten aufgeklappt sind
let pendingFocusType = null;     // Karte, zu der nach dem Seitenwechsel gescrollt wird
let lastRatingType = 'dwz';

const typeLabel = (k) => (RATING_TYPES.find((t) => t.key === k) || { label: k }).label;
const parseDate = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const isDateStr = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(parseDate(s));
const fmtDate = (s) => parseDate(s).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
const fmtShort = (t) => new Date(t).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit' });
const fmtDelta = (n) => (n > 0 ? '+' + n : n < 0 ? MINUS + Math.abs(n) : '±0');
const deltaClass = (n) => (n > 0 ? 'up' : n < 0 ? 'down' : 'flat');

/* Farben der Linien: je Spielart ein Muster, je Konto eine Farbe */
const ACCOUNT_COLORS = [
  { name: 'Petrol',  light: '#1f6f78', dark: '#5cb8c1' },
  { name: 'Orange',  light: '#c0651f', dark: '#e9a35f' },
  { name: 'Violett', light: '#6c4fa1', dark: '#b39ddb' },
  { name: 'Grün',    light: '#3b7d57', dark: '#6fbf8e' },
  { name: 'Rot',     light: '#b4443a', dark: '#e5766b' },
  { name: 'Blau',    light: '#2f5fa8', dark: '#7fa8e6' }
];
/* Spielarten je Anbieter. dash = Strichmuster, damit man sie auch ohne Farbsehen unterscheidet */
const SPEEDS = [
  { key: 'bullet',    label: 'Bullet',        dash: '',        shade: 1.0 },
  { key: 'blitz',     label: 'Blitz',         dash: '7 4',     shade: 0.8 },
  { key: 'rapid',     label: 'Schnellschach', dash: '2 4',     shade: 0.62 },
  { key: 'classical', label: 'Klassisch',     dash: '10 3 2 3', shade: 0.46 }
];
const PROVIDERS = {
  lichess:  { name: 'Lichess',   speeds: ['bullet', 'blitz', 'rapid', 'classical'] },
  chesscom: { name: 'Chess.com', speeds: ['bullet', 'blitz', 'rapid'] }
};
const speedOf = (type) => SPEEDS.find((x) => type.endsWith('_' + x.key));
let accountsCache = [];

/* Alle Wertungen, sortiert nach Art und Datum */
async function loadRatings() {
  const all = await DB.getAll('ratings');
  const byType = {};
  for (const r of all) {
    if (!isDateStr(r.date) || !Number.isFinite(r.value)) continue;
    (byType[r.type] ||= []).push(r);
  }
  for (const list of Object.values(byType)) sortRatings(list);
  return byType;
}
function sortRatings(list) {
  list.sort((a, b) => a.date.localeCompare(b.date) || (a.createdAt || '').localeCompare(b.createdAt || ''));
  return list;
}
async function loadAccounts() {
  accountsCache = (await DB.getAll('accounts')).sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
  return accountsCache;
}
const accountName = (a) => `${PROVIDERS[a.provider].name} · ${a.label || a.username}`;

/* Bildet die Karten der Seite „Wertungen“:
   – DWZ und Elo: je eine Karte mit einer Linie
   – je Online-Konto: eine Karte, darin eine Linie pro Spielart */
async function buildGroups() {
  const all = await DB.getAll('ratings'); await loadAccounts();
  const valid = all.filter((r) => isDateStr(r.date) && Number.isFinite(r.value));
  const groups = [];
  for (const t of RATING_TYPES.filter((x) => x.key === 'dwz' || x.key === 'elo')) {
    const list = sortRatings(valid.filter((r) => r.type === t.key));
    if (list.length) groups.push({ id: t.key, title: t.label, subtitle: '', series: [{ key: t.key, label: t.label, dash: '', color: 0, shade: 1, list }] });
  }
  for (const acc of accountsCache) {
    const col = acc.color || 0;
    const series = PROVIDERS[acc.provider].speeds.map((sp) => {
      const info = SPEEDS.find((x) => x.key === sp);
      const list = sortRatings(valid.filter((r) => r.accountId === acc.id && r.type === acc.provider + '_' + sp));
      return { key: acc.provider + '_' + sp, label: info.label, dash: info.dash, color: col, shade: info.shade, list };
    }).filter((x) => x.list.length);
    if (series.length) groups.push({ id: 'acc-' + acc.id, title: accountName(acc), subtitle: acc.username, account: acc, series });
  }
  return groups;
}

function rangeStart(key) {
  const r = RANGES.find((x) => x.key === key);
  if (!r || !r.months) return null;
  const d = new Date(); d.setHours(0, 0, 0, 0); d.setMonth(d.getMonth() - r.months);
  return d.getTime();
}

function ratingStats(list, rKey) {
  const start = rangeStart(rKey);
  const last = list[list.length - 1];
  const inRange = start === null ? list : list.filter((e) => parseDate(e.date).getTime() >= start);
  // Trend nur aus den Einträgen im gewählten Zeitraum
  const first = inRange[0] || null;
  const change = inRange.length > 1 ? inRange[inRange.length - 1].value - first.value : null;
  const max = list.reduce((m, e) => (e.value > m.value ? e : m), list[0]);
  return { last, first, change, max };
}

function niceStep(span, ticks) {
  const raw = span / ticks, mag = Math.pow(10, Math.floor(Math.log10(raw))), n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
}

/* Verlaufsgraph als SVG – ohne fremde Bibliothek, funktioniert offline.
   Zeichnet eine oder mehrere Linien (series) in dasselbe Diagramm. */
function chartSvg(series, rKey, label) {
  const W = CHART_W, H = CHART_H, ml = 40, mr = 14, mt = 14, mb = 28;
  const pw = W - ml - mr, ph = H - mt - mb;
  const startT = rangeStart(rKey);
  const d0 = new Date(); d0.setHours(0, 0, 0, 0); const todayT = d0.getTime();
  const lines = series.map((s) => ({ s, pts: s.list.map((e) => ({ t: parseDate(e.date).getTime(), v: e.value, date: e.date }))
                      .filter((p) => startT === null || p.t >= startT) })).filter((x) => x.pts.length);
  if (!lines.length) return { html: '<div class="chart-empty muted">Keine Einträge in diesem Zeitraum.</div>', pts: [] };
  const allPts = lines.flatMap((l) => l.pts);
  const tMin = Math.min(...allPts.map((p) => p.t)), tMax = Math.max(...allPts.map((p) => p.t));

  let t0, t1;
  if (startT === null) { t0 = tMin; t1 = tMax; if (t0 === t1) { t0 -= 3 * 864e5; t1 += 3 * 864e5; } }
  else { t0 = startT; t1 = Math.max(todayT, tMax); }

  const vals = allPts.map((p) => p.v);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = (hi - lo) * 0.2 || 10; lo -= pad; hi += pad;
  const step = Math.max(1, niceStep(hi - lo, 3));
  const yMin = Math.floor(lo / step) * step, yMax = Math.ceil(hi / step) * step;
  const xOf = (t) => ml + ((t - t0) / (t1 - t0)) * pw;
  const yOf = (v) => mt + (1 - (v - yMin) / (yMax - yMin)) * ph;
  allPts.forEach((p) => { p.x = xOf(p.t); p.y = yOf(p.v); });

  let grid = '';
  for (let v = yMin; v <= yMax + 1e-9; v += step) {
    const y = yOf(v).toFixed(1);
    grid += `<line class="gl" x1="${ml}" x2="${W - mr}" y1="${y}" y2="${y}"/><text class="ax" x="${ml - 6}" y="${(+y + 3.5).toFixed(1)}" text-anchor="end">${Math.round(v)}</text>`;
  }
  const yb = H - 8;
  let xl = `<text class="ax" x="${ml}" y="${yb}" text-anchor="start">${fmtShort(t0)}</text><text class="ax" x="${W - mr}" y="${yb}" text-anchor="end">${fmtShort(t1)}</text>`;
  if (t1 - t0 > 20 * 864e5) xl += `<text class="ax" x="${ml + pw / 2}" y="${yb}" text-anchor="middle">${fmtShort((t0 + t1) / 2)}</text>`;

  const single = lines.length === 1;
  const base = (mt + ph).toFixed(1);
  let body = '';
  lines.forEach(({ s, pts }, i) => {
    const cls = `c${s.color || 0}`;
    const line = pts.map((p, k) => (k ? 'L' : 'M') + p.x.toFixed(1) + ' ' + p.y.toFixed(1)).join(' ');
    if (single) body += `<path class="ar ${cls}" d="${line} L${pts[pts.length - 1].x.toFixed(1)} ${base} L${pts[0].x.toFixed(1)} ${base} Z"/>`;
    body += `<path class="ln ${cls}" style="opacity:${single ? 1 : (0.55 + 0.45 * s.shade).toFixed(2)}" ${s.dash ? `stroke-dasharray="${s.dash}"` : ''} d="${line}"/>`;
    if (pts.length <= 40) body += pts.map((p) => `<circle class="pt ${cls}" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${single ? 3.5 : 2.6}"/>`).join('');
  });
  // Flache Punktliste für Antippen: jeder Punkt kennt seine Linie
  const flat = lines.flatMap(({ s, pts }) => pts.map((p) => ({ ...p, label: s.label, color: s.color || 0 })));
  const lastP = flat.reduce((m, p) => (p.t >= m.t ? p : m), flat[0]);

  const legend = single ? '' : `<div class="legend">` + lines.map(({ s }) =>
    `<span class="lg"><svg width="30" height="10" viewBox="0 0 30 10" aria-hidden="true"><line class="ln c${s.color || 0}" x1="1" x2="29" y1="5" y2="5" ${s.dash ? `stroke-dasharray="${s.dash}"` : ''}/></svg>${s.label}</span>`).join('') + `</div>`;

  const html = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Verlauf ${label}">${grid}${xl}${body}
    <circle class="mk c${lastP.color}" cx="${lastP.x.toFixed(1)}" cy="${lastP.y.toFixed(1)}" r="5.5"/></svg>
    ${legend}<div class="readout">${single ? '' : lastP.label + ', '}${fmtDate(lastP.date)}: <strong>${lastP.v}</strong></div>`;
  return { html, pts: flat, multi: !single };
}

async function ratingsPage() {
  const groups = await buildGroups();
  const rKey = await getSetting('ratingsRange', 'all');
  chartPoints = {};
  const fetchBtn = `<button class="btn secondary FETCHCLS" data-fetch>Online-Wertungen abrufen</button>`;
  if (!groups.length) {
    return `<section class="placeholder">
      <div class="badge">${svg('ratings')}</div>
      <h2>Noch keine Wertungen</h2>
      <p class="muted">Trage deine erste Wertung ein. Für Lichess und Chess.com legst du zuerst unter Einstellungen ein Konto an.</p>
      <button class="btn" id="btnAddRating">Wertung eintragen</button>
      ${fetchBtn.replace('FETCHCLS', '')}
    </section>`;
  }
  const chips = RANGES.map((r) => `<button data-range="${r.key}" aria-pressed="${r.key === rKey}">${r.label}</button>`).join('');
  const cards = groups.map((g) => {
    const ch = chartSvg(g.series, rKey, g.title);
    chartPoints[g.id] = ch.pts;
    const tiles = g.series.map((sr) => {
      const st = ratingStats(sr.list, rKey);
      const multi = g.series.length > 1;
      return `<div class="tile-row">${multi ? `<div class="tr-name"><svg width="26" height="10" viewBox="0 0 26 10" aria-hidden="true"><line class="ln c${sr.color || 0}" x1="1" x2="25" y1="5" y2="5" ${sr.dash ? `stroke-dasharray="${sr.dash}"` : ''}/></svg>${sr.label}</div>` : ''}
        <div class="tiles">
          <div class="tile"><span class="tl">Aktuell</span><strong class="big">${st.last.value}</strong><span class="ts">${fmtDate(st.last.date)}</span></div>
          <div class="tile"><span class="tl">Veränderung</span><strong class="big ${st.change === null ? 'flat' : deltaClass(st.change)}">${st.change === null ? '–' : fmtDelta(st.change)}</strong><span class="ts">${st.change === null ? 'zu wenig Einträge' : rKey === 'all' ? 'gesamt' : 'seit ' + fmtDate(st.first.date)}</span></div>
          <div class="tile"><span class="tl">Höchstwert</span><strong class="big">${st.max.value}</strong><span class="ts">${fmtDate(st.max.date)}</span></div>
        </div></div>`;
    }).join('');
    const lists = g.series.map((sr) => {
      const rows = [...sr.list].reverse().map((e, i, arr) => {
        const prev = arr[i + 1], d = prev ? e.value - prev.value : null;
        return `<button class="rrow" data-edit="${e.id}"><span>${fmtDate(e.date)}${e.source === 'lichess_history' ? ' <em class="imp">importiert</em>' : ''}</span><strong>${e.value}</strong><span class="delta ${d === null ? 'flat' : deltaClass(d)}">${d === null ? '' : fmtDelta(d)}</span></button>`;
      }).join('');
      const k = g.id + '|' + sr.key;
      return `<details data-type="${k}"${openLists.has(k) ? ' open' : ''}><summary>${g.series.length > 1 ? sr.label + ': ' : ''}Einträge (${sr.list.length})</summary><div class="rrows">${rows}</div></details>`;
    }).join('');
    return `<section class="card rcard" id="rcard-${g.id}" data-type="${g.id}">
      <div class="rcard-head"><div><h2>${g.title}</h2>${g.subtitle ? `<span class="ts">${g.subtitle}</span>` : ''}</div>
        <button class="icon-btn sm" data-add="${g.series[0].key}" data-acc="${g.account ? g.account.id : ''}" aria-label="Eintrag für ${g.title} hinzufügen">${svg('plus')}</button></div>
      ${tiles}
      <div class="chart-wrap">${ch.html}</div>
      ${lists}
    </section>`;
  }).join('');
  return `${fetchBtn.replace('FETCHCLS', 'fetch-btn')}
    <div class="seg small" role="group" aria-label="Zeitraum">${chips}</div>${cards}`;
}

function bindRatings() {
  const top = document.getElementById('btnAddTop'); if (top) top.onclick = () => ratingFlow({});
  const empty = document.getElementById('btnAddRating'); if (empty) empty.onclick = () => ratingFlow({});
  document.querySelectorAll('[data-fetch]').forEach((b) => b.onclick = fetchOnlineRatings);
  document.querySelectorAll('[data-range]').forEach((b) => b.onclick = async () => {
    await setSetting('ratingsRange', b.dataset.range); refreshView();
  });
  document.querySelectorAll('[data-add]').forEach((b) => b.onclick = () => ratingFlow({ presetType: b.dataset.add, presetAccount: b.dataset.acc || null }));
  document.querySelectorAll('[data-edit]').forEach((b) => b.onclick = async () => {
    const rec = await DB.get('ratings', b.dataset.edit); if (rec) ratingFlow({ record: rec });
  });
  document.querySelectorAll('details[data-type]').forEach((d) => d.addEventListener('toggle', () => {
    if (d.open) openLists.add(d.dataset.type); else openLists.delete(d.dataset.type);
  }));
  document.querySelectorAll('.rcard').forEach(bindChart);
}

/* Antippen/Wischen im Graphen zeigt den Wert des nächsten Punktes */
function bindChart(card) {
  const el = card.querySelector('svg.chart'); if (!el) return;
  const pts = chartPoints[card.dataset.type] || [];
  const mk = el.querySelector('.mk'), out = card.querySelector('.readout');
  const multi = new Set(pts.map((p) => p.label)).size > 1;
  const pick = (ev) => {
    const r = el.getBoundingClientRect(), vx = ((ev.clientX - r.left) / r.width) * CHART_W;
    const vy = ((ev.clientY - r.top) / r.height) * CHART_H;
    let best = pts[0], bd = Infinity;
    for (const p of pts) { const dd = Math.abs(p.x - vx) + Math.abs(p.y - vy) * 0.35; if (dd < bd) { bd = dd; best = p; } }
    mk.setAttribute('cx', best.x.toFixed(1)); mk.setAttribute('cy', best.y.toFixed(1));
    mk.setAttribute('class', 'mk c' + best.color);
    out.innerHTML = `${multi ? best.label + ', ' : ''}${fmtDate(best.date)}: <strong>${best.v}</strong>`;
  };
  el.addEventListener('pointerdown', pick);
  el.addEventListener('pointermove', (e) => { if (e.pointerType === 'touch' || e.buttons) pick(e); });
}

/* Eingabe-Fenster zum Eintragen und Bearbeiten */
function ratingSheet({ record, presetType, presetAccount }) {
  return new Promise((resolve) => {
    const host = document.getElementById('modalHost'); host.innerHTML = '';
    document.getElementById('toastHost').innerHTML = '';
    const groups = [...new Set(RATING_TYPES.map((t) => t.group))];
    const opts = groups.map((g) => `<optgroup label="${g}">` +
      RATING_TYPES.filter((t) => t.group === g).map((t) => `<option value="${t.key}">${t.label}</option>`).join('') + '</optgroup>').join('');
    const f = document.createElement('form'); f.className = 'modal'; f.noValidate = true;
    f.innerHTML = `<h2>${record ? 'Eintrag bearbeiten' : 'Wertung eintragen'}</h2>
      <label class="field"><span>Wertungsart</span><select name="type">${opts}</select></label>
      <label class="field" data-accfield hidden><span>Konto</span><select name="account"></select></label>
      <label class="field"><span>Datum</span><input type="date" name="date" max="${todayStr()}"></label>
      <label class="field"><span>Wertung</span><input type="number" name="rating" inputmode="numeric" min="0" max="4000" step="1" placeholder="z. B. 1500"></label>
      <p class="field-error" role="alert" hidden></p>
      <div class="actions">
        <button class="btn" type="submit">Speichern</button>
        <button class="btn secondary" type="button" data-cancel>Abbrechen</button>
        ${record ? '<button class="btn danger" type="button" data-delete>Eintrag löschen</button>' : ''}
      </div>`;
    const el = f.elements;
    el.type.value = presetType || 'dwz';
    const syncAcc = () => {
      const m = /^(lichess|chesscom)_/.exec(el.type.value), fld = f.querySelector('[data-accfield]');
      if (!m) { fld.hidden = true; return; }
      const list = accountsCache.filter((a) => a.provider === m[1]);
      el.account.innerHTML = list.map((a) => `<option value="${a.id}">${accountName(a)}</option>`).join('') || '<option value="">Kein Konto angelegt</option>';
      const want = (record && record.accountId) || presetAccount;
      if (want && list.some((a) => a.id === want)) el.account.value = want;
      fld.hidden = false;
    };
    el.type.onchange = syncAcc; syncAcc();
    el.date.value = record ? record.date : todayStr();
    el.rating.value = record ? record.value : '';
    const close = (v) => { host.classList.remove('open'); host.innerHTML = ''; resolve(v); };
    f.onsubmit = (e) => {
      e.preventDefault();
      const raw = el.rating.value.trim(), n = Number(raw), date = el.date.value;
      let err = '';
      if (!isDateStr(date)) err = 'Bitte ein Datum wählen.';
      else if (date > todayStr()) err = 'Das Datum liegt in der Zukunft.';
      else if (raw === '' || !Number.isInteger(n) || n < 0 || n > 4000) err = 'Bitte eine ganze Zahl von 0 bis 4000 eingeben.';
      else if (/^(lichess|chesscom)_/.test(el.type.value) && !el.account.value) err = 'Lege zuerst unter Einstellungen ein Konto an.';
      if (err) { const p = f.querySelector('.field-error'); p.textContent = err; p.hidden = false; return; }
      close({ action: 'save', type: el.type.value, date, value: n, accountId: /^(lichess|chesscom)_/.test(el.type.value) ? el.account.value : null });
    };
    f.querySelector('[data-cancel]').onclick = () => close(null);
    const del = f.querySelector('[data-delete]'); if (del) del.onclick = () => close({ action: 'delete' });
    host.appendChild(f); host.classList.add('open'); host.onclick = null;
    if (!record) el.rating.focus();
  });
}

async function ratingFlow({ record = null, presetType = null, presetAccount = null }) {
  try {
    await loadAccounts();
    const res = await ratingSheet({ record, presetType: presetType || (record && record.type) || lastRatingType, presetAccount });
    if (!res) return;
    if (res.action === 'delete') {
      const ok = await confirmDialog({
        title: 'Eintrag löschen?',
        text: `${typeLabel(record.type)}${record.accountId ? ' (' + (accountsCache.find((a) => a.id === record.accountId) || { username: '?' }).username + ')' : ''}: ${record.value} am ${fmtDate(record.date)} wird gelöscht.`,
        confirmLabel: 'Löschen', danger: true
      });
      if (!ok) return;
      await DB.remove('ratings', record.id); await refreshView();
      showToast('Eintrag gelöscht.', { actionLabel: 'Rückgängig', onAction: async () => {
        await DB.put('ratings', record); await refreshView(); showToast('Wiederhergestellt.');
      }});
      return;
    }
    const now = new Date().toISOString();
    const rec = record
      ? { ...record, type: res.type, date: res.date, value: res.value, accountId: res.accountId, updatedAt: now }
      : { id: newId(), type: res.type, date: res.date, value: res.value, accountId: res.accountId, source: 'manual', createdAt: now, updatedAt: now };
    await DB.put('ratings', rec);
    lastRatingType = res.type;
    await refreshView(); showToast('Eintrag gespeichert.');
  } catch (err) {
    showToast('Speichern nicht möglich: ' + err.message);
  }
}

/* ---------- Konten verwalten ---------- */
function accountSheet(acc) {
  return new Promise((resolve) => {
    const host = document.getElementById('modalHost'); host.innerHTML = '';
    const used = acc ? acc.color : (accountsCache.length % ACCOUNT_COLORS.length);
    const f = document.createElement('form'); f.className = 'modal'; f.noValidate = true;
    f.innerHTML = `<h2>${acc ? 'Konto ändern' : 'Konto hinzufügen'}</h2>
      <label class="field"><span>Anbieter</span><select name="provider" ${acc ? 'disabled' : ''}><option value="lichess">Lichess</option><option value="chesscom">Chess.com</option></select></label>
      <label class="field"><span>Benutzername</span><input name="username" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="z. B. MagnusCarlsen"></label>
      <label class="field"><span>Bezeichnung (optional)</span><input name="label" placeholder="z. B. Hauptkonto"></label>
      <span class="lbl">Farbe im Graphen</span>
      <div class="swatches" role="group">${ACCOUNT_COLORS.map((c, i) => `<button type="button" class="sw c${i}" data-color="${i}" aria-label="${c.name}" aria-pressed="${i === used}"></button>`).join('')}</div>
      <p class="field-error" role="alert" hidden></p>
      <div class="actions"><button class="btn" type="submit">Speichern</button>
      <button class="btn secondary" type="button" data-cancel>Abbrechen</button>
      ${acc ? '<button class="btn danger" type="button" data-delete>Konto löschen</button>' : ''}</div>`;
    const el = f.elements; let color = used;
    if (acc) { el.provider.value = acc.provider; el.username.value = acc.username; el.label.value = acc.label || ''; }
    const close = (v) => { host.classList.remove('open'); host.innerHTML = ''; resolve(v); };
    f.querySelectorAll('[data-color]').forEach((b) => b.onclick = () => {
      color = +b.dataset.color; f.querySelectorAll('[data-color]').forEach((x) => x.setAttribute('aria-pressed', x === b));
    });
    f.onsubmit = (e) => {
      e.preventDefault();
      const username = el.username.value.trim().replace(/^@/, '');
      const prov = acc ? acc.provider : el.provider.value;
      let err = '';
      if (!username) err = 'Bitte einen Benutzernamen eingeben.';
      else if (!/^[A-Za-z0-9_-]{2,40}$/.test(username)) err = 'Der Benutzername darf nur Buchstaben, Ziffern, _ und - enthalten.';
      else if (accountsCache.some((a) => a.provider === prov && a.username.toLowerCase() === username.toLowerCase() && (!acc || a.id !== acc.id))) err = 'Dieses Konto gibt es schon.';
      if (err) { const p = f.querySelector('.field-error'); p.textContent = err; p.hidden = false; return; }
      close({ action: 'save', provider: prov, username, label: el.label.value.trim(), color });
    };
    f.querySelector('[data-cancel]').onclick = () => close(null);
    const del = f.querySelector('[data-delete]'); if (del) del.onclick = () => close({ action: 'delete' });
    host.appendChild(f); host.classList.add('open'); host.onclick = null;
  });
}

async function accountFlow(acc) {
  try {
    await loadAccounts();
    const res = await accountSheet(acc);
    if (!res) return;
    if (res.action === 'delete') {
      const ratings = (await DB.getAll('ratings')).filter((r) => r.accountId === acc.id);
      const ok = await confirmDialog({
        title: 'Konto löschen?',
        text: `${accountName(acc)} und alle ${ratings.length} zugehörigen Wertungen werden gelöscht.`,
        confirmLabel: 'Löschen', danger: true
      });
      if (!ok) return;
      const db = await openDb(), tx = db.transaction(['accounts', 'ratings'], 'readwrite');
      tx.objectStore('accounts').delete(acc.id); ratings.forEach((r) => tx.objectStore('ratings').delete(r.id)); await txDone(tx);
      await renderRoute();
      showToast('Konto gelöscht.', { duration: 10000, actionLabel: 'Rückgängig', onAction: async () => {
        const db2 = await openDb(), tx2 = db2.transaction(['accounts', 'ratings'], 'readwrite');
        tx2.objectStore('accounts').put(acc); ratings.forEach((r) => tx2.objectStore('ratings').put(r)); await txDone(tx2);
        await renderRoute(); showToast('Wiederhergestellt.');
      }});
      return;
    }
    const now = new Date().toISOString();
    await DB.put('accounts', acc
      ? { ...acc, username: res.username, label: res.label, color: res.color, updatedAt: now }
      : { id: newId(), provider: res.provider, username: res.username, label: res.label, color: res.color, createdAt: now, updatedAt: now });
    await renderRoute(); showToast('Konto gespeichert.');
  } catch (err) { showToast('Speichern nicht möglich: ' + err.message); }
}

/* ---------- Online-Wertungen von Lichess und Chess.com ---------- */
const ONLINE = {
  lichess: {
    url: (u) => `https://lichess.org/api/user/${u}`,
    // 0 gespielte Partien = nur Startwert, den übernehmen wir nicht
    read: (j) => PROVIDERS.lichess.speeds.filter((k) => j.perfs?.[k]?.games > 0)
      .map((k) => ({ type: 'lichess_' + k, value: j.perfs[k].rating }))
  },
  chesscom: {
    url: (u) => `https://api.chess.com/pub/player/${u.toLowerCase()}/stats`,
    // Chess.com hat kein „Klassisch“, nur Bullet, Blitz und Schnellschach
    read: (j) => PROVIDERS.chesscom.speeds.filter((k) => j['chess_' + k]?.last)
      .map((k) => ({ type: 'chesscom_' + k, value: j['chess_' + k].last.rating }))
  }
};

async function fetchJson(url) {
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    let res;
    try { res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' }); }
    catch (e) { throw new Error('keine Verbindung. Prüfe dein Internet.'); }
    if (res.status === 404) throw new Error('Benutzername nicht gefunden.');
    if (res.status === 429) throw new Error('zu viele Anfragen. Warte eine Minute.');
    if (!res.ok) throw new Error('Fehler ' + res.status + '. Versuche es später.');
    return await res.json();
  } finally { clearTimeout(timer); }
}

/* Speichert den aktuellen Wert, wenn er sich geändert hat. Ein Tag = höchstens ein Abruf-Eintrag je Konto und Spielart. */
async function saveOnlineRating(acc, type, value) {
  const list = sortRatings((await DB.getAll('ratings')).filter((e) => e.accountId === acc.id && e.type === type));
  const today = todayStr(), now = new Date().toISOString();
  const todays = list.find((e) => e.date === today && e.source === acc.provider);
  const latest = todays || list[list.length - 1];
  if (latest && latest.value === value) return 'unverändert';
  await DB.put('ratings', todays
    ? { ...todays, value, updatedAt: now }
    : { id: newId(), type, date: today, value, source: acc.provider, accountId: acc.id, createdAt: now, updatedAt: now });
  return 'gespeichert';
}

let fetching = false;
async function fetchOnlineRatings() {
  if (fetching) return;
  fetching = true;
  try {
    const accs = (await loadAccounts()).filter((a) => a.username);
    if (!accs.length) {
      await confirmDialog({ title: 'Kein Konto angelegt', text: 'Lege zuerst unter Start, Zahnrad, Online-Konten ein Konto an.', confirmLabel: 'OK', hideCancel: true });
      return;
    }
    showToast('Wertungen werden abgerufen …', { duration: 60000 });
    const lines = [];
    for (const a of accs) {
      lines.push(accountName(a) + ':');
      try {
        const found = ONLINE[a.provider].read(await fetchJson(ONLINE[a.provider].url(encodeURIComponent(a.username))));
        if (!found.length) lines.push('  keine Wertungen gefunden.');
        for (const f of found) {
          if (!Number.isFinite(f.value)) continue;
          lines.push(`  ${speedOf(f.type).label}: ${f.value} (${await saveOnlineRating(a, f.type, f.value)})`);
        }
      } catch (err) { lines.push('  ' + err.message); }
    }
    document.getElementById('toastHost').innerHTML = '';
    await refreshView();
    await confirmDialog({ title: 'Online-Wertungen', text: lines.join('\n'), confirmLabel: 'OK', hideCancel: true });
  } finally { fetching = false; }
}

/* ---------- Verlauf von Lichess nachladen (nur Lichess) ----------
   Lichess liefert höchstens einen Wert pro Tag: [Jahr, Monat ab 0, Tag, Wertung].
   Wir wählen daraus Stützpunkte im gewählten Abstand und markieren sie als „importiert“. */
const STEPS = [
  { key: 'day',     label: 'Täglich',        months: 0 },
  { key: 'month',   label: 'Monatlich',      months: 1 },
  { key: 'quarter', label: 'Alle 3 Monate',  months: 3 }
];
const pad2 = (n) => String(n).padStart(2, '0');
const ymd = (y, m, d) => `${y}-${pad2(m + 1)}-${pad2(d)}`;

/* Wählt je Zeitabschnitt den letzten bekannten Wert (Monatsende bzw. Quartalsende) */
function pickPoints(points, months) {
  if (!months) return points;
  const out = new Map();
  for (const p of points) {
    const idx = Math.floor((p.y * 12 + p.m) / months);
    out.set(idx, p);                     // spätere Einträge überschreiben frühere
  }
  return [...out.values()];
}

async function importLichessHistory(acc, stepKey, rKey) {
  const step = STEPS.find((x) => x.key === stepKey) || STEPS[1];
  const data = await fetchJson(`https://lichess.org/api/user/${encodeURIComponent(acc.username)}/rating-history`);
  const since = rangeStart(rKey);
  const wanted = PROVIDERS.lichess.speeds; // Lichess liefert die Namen klein geschrieben
  const existing = (await DB.getAll('ratings')).filter((e) => e.accountId === acc.id);
  const have = new Set(existing.map((e) => e.type + '|' + e.date));
  const now = new Date().toISOString(), toAdd = [], lines = [];
  for (const entry of data) {
    const sp = String(entry.name).toLowerCase();
    if (!wanted.includes(sp) || !Array.isArray(entry.points) || !entry.points.length) continue;
    let pts = entry.points.map(([y, m, d, v]) => ({ y, m, d, v }))
      .filter((p) => Number.isFinite(p.v) && (since === null || new Date(p.y, p.m, p.d).getTime() >= since));
    pts.sort((a, b) => ymd(a.y, a.m, a.d).localeCompare(ymd(b.y, b.m, b.d)));
    pts = pickPoints(pts, step.months);
    let n = 0;
    for (const p of pts) {
      const date = ymd(p.y, p.m, p.d), type = 'lichess_' + sp;
      if (have.has(type + '|' + date)) continue;      // keine Doppelten, nichts Vorhandenes überschreiben
      toAdd.push({ id: newId(), type, date, value: p.v, source: 'lichess_history', accountId: acc.id, createdAt: now, updatedAt: now });
      have.add(type + '|' + date); n++;
    }
    const days = entry.points.length;
    lines.push(`${SPEEDS.find((x) => x.key === sp).label}: ${days} Tage von Lichess, ${pts.length} ausgewählt, ${n} neu`);
  }
  if (toAdd.length) {
    const db = await openDb(), tx = db.transaction('ratings', 'readwrite');
    toAdd.forEach((rec) => tx.objectStore('ratings').put(rec)); await txDone(tx);
  }
  return { added: toAdd.length, lines, ids: toAdd.map((x) => x.id) };
}

async function historyFlow(acc) {
  const res = await historySheet(acc);
  if (!res) return;
  try {
    showToast('Verlauf wird geladen …', { duration: 60000 });
    const out = await importLichessHistory(acc, res.step, res.range);
    document.getElementById('toastHost').innerHTML = '';
    await refreshView();
    const ids = out.ids;
    if (!out.added) {
      // Genau anzeigen, woran es liegt
      await confirmDialog({ title: 'Keine neuen Punkte', text: `Konto: ${acc.username}\n` + (out.lines.join('\n') || 'Lichess hat keine passende Spielart geliefert.'), confirmLabel: 'OK', hideCancel: true });
      return;
    }
    showToast(`${out.added} Punkte importiert.`, { duration: 12000, actionLabel: 'Rückgängig', onAction: async () => {
      const db = await openDb(), tx = db.transaction('ratings', 'readwrite');
      ids.forEach((id) => tx.objectStore('ratings').delete(id)); await txDone(tx); await refreshView(); showToast('Import rückgängig gemacht.');
    } });
  } catch (err) {
    document.getElementById('toastHost').innerHTML = '';
    await confirmDialog({ title: 'Import nicht möglich', text: err.message, confirmLabel: 'OK', hideCancel: true });
  }
}

function historySheet(acc) {
  return new Promise((resolve) => {
    const host = document.getElementById('modalHost'); host.innerHTML = '';
    const f = document.createElement('form'); f.className = 'modal';
    const seg = (name, items, cur) => `<div class="seg small" role="group">${items.map((i) => `<button type="button" data-${name}="${i.key}" aria-pressed="${i.key === cur}">${i.label}</button>`).join('')}</div>`;
    const ranges = [{ key: 'all', label: 'Alles' }, { key: '1y', label: '1 Jahr' }, { key: '6m', label: '6 Mon.' }, { key: '3m', label: '3 Mon.' }];
    let step = 'month', range = 'all';
    f.innerHTML = `<h2>Verlauf laden</h2>
      <p class="muted">Holt frühere Wertungen von <strong>${acc.username}</strong> bei Lichess. Sie werden als „importiert“ markiert, vorhandene Einträge bleiben unverändert.</p>
      <span class="lbl">Abstand der Punkte</span>${seg('step', STEPS, step)}
      <span class="lbl">Zeitraum</span>${seg('range', ranges, range)}
      <div class="actions"><button class="btn" type="submit">Verlauf laden</button><button class="btn secondary" type="button" data-cancel>Abbrechen</button></div>`;
    const close = (v) => { host.classList.remove('open'); host.innerHTML = ''; resolve(v); };
    f.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-step],button[data-range]'); if (!b) return;
      const name = b.dataset.step ? 'step' : 'range';
      f.querySelectorAll(`[data-${name}]`).forEach((x) => x.setAttribute('aria-pressed', x === b));
      if (name === 'step') step = b.dataset.step; else range = b.dataset.range;
    });
    f.onsubmit = (e) => { e.preventDefault(); close({ step, range }); };
    f.querySelector('[data-cancel]').onclick = () => close(null);
    host.appendChild(f); host.classList.add('open'); host.onclick = null;
  });
}

/* Startseite: aktuelle Wertungen als Karten (Trend immer über die gesamte Zeit) */
async function startPage() {
  const groups = await buildGroups();
  const cards = [];
  for (const g of groups) for (const sr of g.series) {
    const list = sr.list, last = list[list.length - 1];
    const d = list.length > 1 ? last.value - list[0].value : null;
    const title = g.account ? `${sr.label}` : sr.label;
    cards.push(`<a class="start-card" href="#/ratings" data-goto="${g.id}">
      <span class="tl">${g.account ? g.title : ''}</span><span class="tl strong">${title}</span>
      <span class="vrow"><strong class="big">${last.value}</strong>${d === null ? '' : `<span class="delta ${deltaClass(d)}">${fmtDelta(d)}</span>`}</span>
      <span class="ts">${d === null ? '' : 'Trend gesamt, '}Stand ${fmtDate(last.date)}</span></a>`);
  }
  let html = '';
  if (cards.length) html += `<h3 class="section-title">Aktuelle Wertungen</h3><div class="cards-grid">${cards.join('')}</div>`;
  else html += `<div class="card"><h2>Deine Wertungen</h2><p class="muted">Trage deine erste Wertung ein, dann erscheint sie hier als Karte.</p><a class="btn" href="#/ratings">Zu den Wertungen</a></div>`;
  html += `<div class="card"><h2>Bald hier</h2><p class="muted">Streak, Tagesziel und deine dringendsten Ziele kommen in späteren Schritten.</p></div>`;
  return html;
}
function bindStart() {
  document.querySelectorAll('[data-goto]').forEach((a) => a.onclick = () => { pendingFocusType = a.dataset.goto; });
}

async function refreshView() {
  const v = document.getElementById('view'), y = v.scrollTop;
  await renderRoute(); v.scrollTop = y;
}

/* ---------- 7. Navigation ---------- */
function currentRoute() {
  const key = (location.hash.replace(/^#\//, '') || 'start');
  return ROUTES[key] ? key : 'start';
}

async function renderRoute() {
  const key = currentRoute(); const r = ROUTES[key];
  const top = document.getElementById('topbar'); const view = document.getElementById('view');

  if (key === 'settings') {
    top.innerHTML = `<a class="back" href="#/start">${svg('back')}Zurück</a><h1>${r.title}</h1><span style="width:var(--tap)"></span>`;
    view.innerHTML = await settingsPage(); bindSettings();
  } else {
    top.innerHTML = `<h1>${r.title}</h1>` + (key === 'start'
      ? `<a class="icon-btn" href="#/settings" aria-label="Einstellungen">${svg('gear')}</a>`
      : key === 'ratings' ? `<button class="icon-btn" id="btnAddTop" aria-label="Wertung eintragen">${svg('plus')}</button>` : '');
    if (key === 'start') { view.innerHTML = await startPage(); bindStart(); }
    else if (key === 'ratings') { view.innerHTML = await ratingsPage(); bindRatings(); }
    else view.innerHTML = placeholderPage(r);
  }
  document.querySelectorAll('.tab').forEach((t) => {
    if (t.dataset.route === key) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
  });
}

function buildTabs() {
  document.querySelectorAll('.tab').forEach((t) => {
    const k = t.dataset.route;
    t.innerHTML = svg(ROUTES[k].icon) + `<span>${ROUTES[k].title}</span>`;
  });
}

window.addEventListener('hashchange', async () => {
  await renderRoute();
  const view = document.getElementById('view'); view.scrollTop = 0;
  if (pendingFocusType) {
    const card = document.getElementById('rcard-' + pendingFocusType);
    if (card) card.scrollIntoView({ block: 'start' });
    pendingFocusType = null;
  }
});
document.getElementById('importInput').addEventListener('change', (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (f) importBackupFile(f);
});

/* Einmalig: alte Benutzernamen-Einstellungen (Version 1) in Konten umwandeln */
async function upgradeLocalData() {
  const snap = await DB.snapshot();
  const hasOld = snap.settings.some((x) => x.key === 'lichessUser' || x.key === 'chesscomUser');
  const orphan = snap.ratings.some((x) => /^(lichess|chesscom)_/.test(x.type) && !x.accountId);
  if (!hasOld && !orphan) return;
  const m = migrate({ app: APP_ID, schemaVersion: 1, data: snap });
  await DB.replaceAll(m.data);
}

async function init() {
  buildTabs();
  try {
    await openDb(); await upgradeLocalData(); await applyTheme(); await renderRoute();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); // bittet iOS, die Daten nicht automatisch zu löschen
  } catch (err) {
    document.getElementById('view').innerHTML = `<div class="card"><h2>Speicher nicht verfügbar</h2><p class="muted">${err.message}. Bitte öffne die App nicht im privaten Modus von Safari.</p></div>`;
  }
  if ('serviceWorker' in navigator) {
    const hadController = !!navigator.serviceWorker.controller;
    // Neue App-Version erkannt: Seite einmal automatisch neu laden
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController) location.reload(); });
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}
init();

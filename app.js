'use strict';
/* =====================================================================
   Schach-Fortschritt – Schritt 1: Grundgerüst, Design, Datenspeicherung
   Aufbau dieser Datei:
   1. Datenstruktur (versioniert)    4. Hinweise & Sicherheitsabfrage
   2. Datenbank (IndexedDB)          5. Seiten (Platzhalter, Einstellungen)
   3. Sicherung (Export/Import)      6. Navigation & Start
   ===================================================================== */

/* ---------- 1. Datenstruktur ----------
   DATA_SCHEMA_VERSION steht in jeder Sicherungsdatei. Ändert sich die
   Struktur später, erhöhen wir die Zahl und schreiben in migrate() eine
   Umwandlung – alte Sicherungen bleiben so lesbar.

   Jeder Datensatz hat: id (Text), createdAt, updatedAt (ISO-Zeitstempel).
   Datumsfelder sind Text im Format "JJJJ-MM-TT".

   ratings  : { id, type, date, value, source }
              type: dwz | elo | lichess_blitz | lichess_rapid | lichess_classical
                    | chesscom_blitz | chesscom_rapid | chesscom_daily
              source: manual | lichess | chesscom
   games    : { id, date, tournament, opponent, opponentRating,
                color (white|black), result (win|draw|loss), opening, note }
   sessions : { id, date, goalId, minutes, count, note }
   goals    : { id, title, category (tactics|endgames|openings|analysis|strategy),
                kind (count|time|checklist), target, deadline, checklist:[{id,text,done}] }
   settings : { key, value }   (z. B. theme, lastBackupAt)
*/
const APP_ID = 'schach-fortschritt';
const DATA_SCHEMA_VERSION = 1;
const DB_NAME = 'schach-fortschritt';
const DB_VERSION = 1; // Version der IndexedDB-Struktur (Tabellen/Indizes)

const STORES = {
  ratings:  { keyPath: 'id',  indexes: [['type', 'type'], ['date', 'date']] },
  games:    { keyPath: 'id',  indexes: [['date', 'date'], ['color', 'color']] },
  sessions: { keyPath: 'id',  indexes: [['date', 'date'], ['goalId', 'goalId']] },
  goals:    { keyPath: 'id',  indexes: [['category', 'category']] },
  settings: { keyPath: 'key', indexes: [] }
};
const STORE_LABELS = { ratings: 'Wertungen', games: 'Partien', sessions: 'Trainingseinheiten', goals: 'Ziele', settings: 'Einstellungen' };

function newId() {
  return (crypto.randomUUID && crypto.randomUUID()) || (Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
}
function todayStr() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/* Wandelt eine ältere Sicherung auf die aktuelle Version um. Aktuell gibt es nur Version 1. */
function migrate(payload) {
  // Beispiel für später:
  // if (payload.schemaVersion === 1) { ...Daten umbauen...; payload.schemaVersion = 2; }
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
    for (const n of names) {
      const os = tx.objectStore(n); os.clear();
      (data[n] || []).forEach((rec) => os.put(rec));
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
    await setSetting('lastBackupAt', new Date().toISOString());
    const payload = {
      app: APP_ID, schemaVersion: DATA_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(), data: await DB.snapshot()
    };
    const name = `schach-sicherung-${todayStr()}.json`;
    const file = new File([JSON.stringify(payload, null, 2)], name, { type: 'application/json' });

    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); showToast('Sicherung erstellt.'); return; }
      catch (e) { if (e.name === 'AbortError') return; /* sonst: normaler Download */ }
    }
    const url = URL.createObjectURL(file);
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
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

async function addTestEntry() {
  const now = new Date().toISOString();
  await DB.put('ratings', { id: newId(), type: 'lichess_blitz', date: todayStr(), value: 1500, source: 'manual', createdAt: now, updatedAt: now });
  renderRoute(); showToast('Testeintrag gespeichert.');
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
  back:     '<path d="M15 5l-7 7 7 7"/>'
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
  const themeBtn = (v, label) => `<button data-theme-set="${v}" aria-pressed="${theme === v}">${label}</button>`;

  return `
    <h3 class="section-title">Darstellung</h3>
    <div class="card"><div class="seg">${themeBtn('auto', 'Automatisch')}${themeBtn('light', 'Hell')}${themeBtn('dark', 'Dunkel')}</div></div>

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

    <h3 class="section-title">Testen & Löschen</h3>
    <div class="card">
      <p class="muted">Der Testeintrag hilft dir, Sicherung und Rückgängig auszuprobieren. Er verschwindet mit „Alle Daten löschen“.</p>
      <button class="btn secondary" id="btnTest">Testeintrag hinzufügen</button>
      <button class="btn danger" id="btnDeleteAll">Alle Daten löschen</button>
    </div>
    <p class="muted" style="text-align:center">Datenversion ${DATA_SCHEMA_VERSION} · Alles bleibt auf diesem Gerät</p>`;
}

async function bindSettings() {
  document.querySelectorAll('[data-theme-set]').forEach((b) => b.onclick = async () => {
    await setSetting('theme', b.dataset.themeSet); await applyTheme(); renderRoute();
  });
  document.getElementById('btnExport').onclick = async () => { await exportBackup(); renderRoute(); };
  document.getElementById('btnImport').onclick = () => document.getElementById('importInput').click();
  document.getElementById('btnTest').onclick = addTestEntry;
  document.getElementById('btnDeleteAll').onclick = deleteAllData;
}

/* ---------- 6. Navigation ---------- */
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
      ? `<a class="icon-btn" href="#/settings" aria-label="Einstellungen">${svg('gear')}</a>` : '');
    view.innerHTML = placeholderPage(r);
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

window.addEventListener('hashchange', () => { renderRoute(); document.getElementById('view').scrollTop = 0; });
document.getElementById('importInput').addEventListener('change', (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (f) importBackupFile(f);
});

async function init() {
  buildTabs();
  try {
    await openDb(); await applyTheme(); await renderRoute();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); // bittet iOS, die Daten nicht automatisch zu löschen
  } catch (err) {
    document.getElementById('view').innerHTML = `<div class="card"><h2>Speicher nicht verfügbar</h2><p class="muted">${err.message}. Bitte öffne die App nicht im privaten Modus von Safari.</p></div>`;
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
}
init();

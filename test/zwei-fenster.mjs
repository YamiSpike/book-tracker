// Zwei offene Fenster (App + Browser-Tab, zwei Tabs) teilen sich eine IndexedDB und einen
// localStorage. Bis v3.16 schrieb jedes Fenster seinen ganzen Stand aus dem Arbeitsspeicher
// zurueck, sogar beim blossen Schliessen: Buecher aus dem anderen Fenster waren weg.
//
// Laeuft den ECHTEN Code: js/store.js und js/cloud.js ganz, die Schreibwege aus js/app.js,
// dahinter api/sync.js mit dem Upstash-Mock. Gegenprobe am alten Stand:
//   node test/zwei-fenster.mjs origin/main      (muss FEHLER melden)
import fs from 'node:fs';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { startMock } from './helpers/upstash-mock.mjs';

const STAND = process.argv[2] || '';
const lies = (f) => (STAND
  ? execFileSync('git', ['show', STAND + ':' + f], { encoding: 'utf8', maxBuffer: 1e8 })
  : fs.readFileSync(f, 'utf8'));
const STORE = lies('js/store.js'), CLOUD = lies('js/cloud.js'), APP = lies('js/app.js'), LZ = lies('js/vendor/lz-string.min.js');

const mock = await startMock();
process.env.UPSTASH_REDIS_REST_URL = mock.url;
process.env.UPSTASH_REDIS_REST_TOKEN = 'testtoken';
process.env.JWT_SECRET = 'test-secret-nur-fuer-diesen-lauf';
const BASE = pathToFileURL(process.cwd() + '/').href;
const sync = (await import(BASE + 'api/sync.js')).default;
const { makeToken } = await import(BASE + 'api/_lib.js');

let ok = 0, bad = 0;
const pruefe = (n, b, i) => (b ? (ok++, console.log('  [ok] ' + n)) : (bad++, console.log('  [FEHLER] ' + n + (i ? '  -> ' + i : ''))));
const schlaf = (ms) => new Promise((r) => setTimeout(r, ms));

// ── IndexedDB-Nachbau ─────────────────────────────────────────────────────
// Wichtig ist, was der echte Speicher garantiert: Schreib-Transaktionen auf derselben Ablage
// laufen NACHEINANDER, auch ueber Fenster hinweg, und ein Abbruch macht alles rueckgaengig.
function gemeinsamerSpeicher() {
  const g = { werte: new Map(), schlange: Promise.resolve(), voll: false, tot: false, leseFehler: false, ls: new Map(), fenster: [], schreibvorgaenge: 0 };
  g.titel = () => JSON.parse(g.werte.get('bk_books') || '[]').filter((b) => !b.deleted).map((b) => b.id).sort().join(',');
  g.buch = (id) => JSON.parse(g.werte.get('bk_books') || '[]').find((b) => b.id === id);
  return g;
}
function indexedDBFuer(g, f) {
  const tick = () => new Promise((r) => setTimeout(r, 1));
  return {
    open() {
      const req = {};
      const verb = {
        objectStoreNames: { contains: () => true }, close() {},
        transaction() {
          if (f.verbindungTot > 0) { f.verbindungTot--; throw Object.assign(new Error('Connection to Indexed Database server lost'), { name: 'InvalidStateError' }); }
          const tx = {}, auftraege = [], kopie = new Map();
          let beendet = false;
          const antrag = (tu) => { const q = {}; auftraege.push({ q, tu }); return q; };
          const ablage = {
            get: (k) => antrag(() => { if (g.leseFehler) throw new Error('lesen'); return kopie.has(k) ? kopie.get(k) : g.werte.get(k); }),
            put: (v, k) => antrag(() => { if (g.voll) throw Object.assign(new Error('voll'), { name: 'QuotaExceededError' }); kopie.set(k, v); g.schreibvorgaenge++; return k; }),
          };
          ablage.delete = (k) => antrag(() => { kopie.set(k, undefined); });
          tx.objectStore = () => ablage;
          tx.commit = () => { tx.festgeschrieben = true; };
          g.schlange = g.schlange.then(async () => {
            await tick();
            while (auftraege.length && !beendet) {
              const { q, tu } = auftraege.shift();
              // Fenster zu: Rueckrufe laufen nicht mehr. Nur wer schon alles beauftragt und
              // mit commit() abgeschlossen hat, wird noch geschrieben. Chromium schreibt beim Schliessen
              // auch ohne commit() fertig, was schon beauftragt ist (g.schreibtFertig, im echten Browser belegt).
              if (f.zu && !tx.festgeschrieben && !g.schreibtFertig) { beendet = true; return; }
              try { q.result = tu(); } catch (e) { q.error = e; beendet = true; if (!f.zu) { q.onerror && q.onerror({}); tx.onerror && tx.onerror({}); tx.onabort && tx.onabort({}); } return; }
              if (!f.zu) { try { q.onsuccess && q.onsuccess({}); } catch (e) { beendet = true; tx.onabort && tx.onabort({}); return; } }
              await tick();
            }
            for (const [k, v] of kopie) g.werte.set(k, v);
            if (!f.zu) tx.oncomplete && tx.oncomplete({});
          });
          return tx;
        },
      };
      setTimeout(() => { req.result = verb; req.onsuccess && req.onsuccess({}); }, 1);
      return req;
    },
  };
}

const teil = (n) => {
  const a = APP.indexOf('function ' + n + '('); if (a < 0) throw new Error('fehlt in app.js: ' + n);
  let i = APP.indexOf('{', a), t = 0;
  for (; i < APP.length; i++) { if (APP[i] === '{') t++; if (APP[i] === '}' && !--t) break; }
  return APP.slice(a, i + 1);
};
const zwischen = (von, bis) => { const a = APP.indexOf(von), b = APP.indexOf(bis, a); return a < 0 || b < 0 ? '' : APP.slice(a, b); };
const PAGEHIDE = (/window\.addEventListener\('pagehide'[^\n]*/.exec(APP) || [''])[0];
const ANSCHLUSS = zwischen('// ── Anschluss andere Fenster', '// ── Ende Anschluss');

async function fenster(g, { konto = null, kanal = true, idb = true } = {}) {
  const f = { hoerer: {}, dHoerer: {}, toasts: [], gemalt: 0, zu: false, verbindungTot: 0, halt: null, anfragen: [] };
  const setLs = (k, v) => { const alt = g.ls.has(k) ? g.ls.get(k) : null; if (v === null) g.ls.delete(k); else { if (g.lsVoll) throw Object.assign(new Error('quota'), { name: 'QuotaExceededError' }); g.ls.set(k, String(v)); } for (const a of g.fenster) if (a !== f && !a.zu) (a.hoerer.storage || []).forEach((h) => setTimeout(() => h({ key: k, oldValue: alt, newValue: v }), 1)); };
  const localStorage = { getItem: (k) => (g.ls.has(k) ? g.ls.get(k) : null), setItem: (k, v) => setLs(k, String(v)), removeItem: (k) => setLs(k, null), get length() { return g.ls.size; }, key: (i) => [...g.ls.keys()][i] ?? null };
  const doc = { readyState: 'complete', visibilityState: 'visible', addEventListener: (t, h) => { (f.dHoerer[t] = f.dHoerer[t] || []).push(h); }, getElementById: () => null };
  class Kanal { constructor() { f.kanal = this; } postMessage(d) { for (const a of g.fenster) if (a !== f && !a.zu && a.kanal) setTimeout(() => a.kanal.onmessage && a.kanal.onmessage({ data: d }), 1); } close() {} }
  const ctx = { localStorage, document: doc, indexedDB: idb ? indexedDBFuer(g, f) : undefined, BroadcastChannel: kanal ? Kanal : undefined,
    setTimeout: (h, ms) => setTimeout(() => { if (!f.zu) h(); }, ms), clearTimeout, setInterval: () => 0, clearInterval, Promise, JSON, Date, Math, console,
    addEventListener: (t, h) => { (f.hoerer[t] = f.hoerer[t] || []).push(h); }, toast: (t) => f.toasts.push(t),
    fetch: async (url, opt = {}) => {
      const u = new URL(url, 'http://test.local'), hdr = { 'x-real-ip': '9.9.9.9' };
      for (const [k, v] of Object.entries(opt.headers || {})) hdr[k.toLowerCase()] = v;
      f.anfragen.push((opt.method || 'GET') + ' ' + hdr.authorization.slice(-6));
      const r = { code: 200 }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.setHeader = () => r;
      await sync({ method: opt.method || 'GET', headers: hdr, query: Object.fromEntries(u.searchParams), body: opt.body ? JSON.parse(opt.body) : {} }, r);
      if (f.halt) await f.halt(opt.method || 'GET');
      return { status: r.code, ok: r.code < 300, json: async () => r.body };
    } };
  ctx.window = ctx; vm.createContext(ctx);
  g.fenster.push(f);
  if (konto) { g.ls.set('bk_cloud_token', konto.token); g.ls.set('bk_cloud_email', konto.email); }
  vm.runInContext(LZ, ctx); vm.runInContext(STORE, ctx); await ctx.HonStore.ready;
  // Der Start-Abgleich von cloud.js liefe gegen den Testaufbau: erst nach dem Laden anmelden
  const merk = [g.ls.get('bk_cloud_token'), g.ls.get('bk_cloud_email')]; g.ls.delete('bk_cloud_token'); g.ls.delete('bk_cloud_email');
  vm.runInContext(CLOUD, ctx); await schlaf(3); if (merk[0]) { g.ls.set('bk_cloud_token', merk[0]); g.ls.set('bk_cloud_email', merk[1]); }
  ctx.gemalt = () => { f.gemalt++; };
  vm.runInContext("var LS_BOOKS='bk_books',_booksCache=null,_byId=null,_libCache=null,_keySet=null,sharedData=null,recoBuiltFor='';"
    + 'function detailAuffrischen(){} function refreshAll(){gemalt();} function statusDates(){return {};}\n'
    + [...(APP.includes('function stempel(') ? ['stempel'] : []), 'booksRaw', 'loadBooks', 'invalidateBooks', 'saveBooks', 'upsertBook', 'patchBook', 'deleteBooksByIds'].map(teil).join('\n')
    + "\nwindow.BKCloudOnChange=function(){invalidateBooks();refreshAll();};\n" + PAGEHIDE + '\n' + ANSCHLUSS, ctx);
  f.neu = (id, mehr) => ctx.upsertBook({ id, title: 'T ' + id, authors: ['A'], ...mehr }, 'read');
  f.aendere = (id, p) => ctx.patchBook(id, p);
  f.loesche = (id) => ctx.deleteBooksByIds([id]);
  f.sicht = () => ctx.loadBooks().filter((b) => !b.deleted).map((b) => b.id).sort().join(',');
  f.buch = (id) => ctx.loadBooks().find((b) => b.id === id);
  f.ereignis = (t) => (f.hoerer[t] || []).forEach((h) => h({}));
  f.sichtbar = (s) => { doc.visibilityState = s; (f.dHoerer.visibilitychange || []).forEach((h) => h({})); };
  f.schliesse = () => { doc.visibilityState = 'hidden'; (f.dHoerer.visibilitychange || []).forEach((h) => h({})); f.ereignis('pagehide'); f.zu = true; };
  f.sync = () => ctx.BKCloud.syncNow({}); f.cloud = ctx.BKCloud; f.store = ctx.HonStore; f.ctx = ctx;
  return f;
}
// Nie feste Zeiten raten: Windows-Zeitgeber laufen in 15-ms-Schritten. Erst die Speicherverzoegerung
// (250 ms) abwarten, dann bis keine Transaktion mehr dazukommt.
const still = async (g) => { for (;;) { const s = g.schlange; await s; await schlaf(45); if (s === g.schlange) return; } };
const gespeichert = async (g) => { await schlaf(290); await still(g); };
const mit = async (...ids) => { const g = gemeinsamerSpeicher(); const f = await fenster(g); for (const i of ids) f.neu(i); await gespeichert(g); f.zu = true; g.fenster.length = 0; return g; };

console.log('Zwei Fenster' + (STAND ? ' (Stand ' + STAND + ')' : ''));
// 1 ── Der gemeldete Fehler
{ const g = await mit('a'), f1 = await fenster(g), f2 = await fenster(g); f2.neu('b'); await gespeichert(g); f1.neu('c'); await gespeichert(g);
  pruefe('Buch aus Fenster 2 ueberlebt eine Aenderung in Fenster 1', g.titel() === 'a,b,c', g.titel());
  pruefe('beide Fenster zeigen alle drei Buecher', f1.sicht() === 'a,b,c' && f2.sicht() === 'a,b,c', f1.sicht() + ' | ' + f2.sicht()); }
{ const g = await mit('a'), f1 = await fenster(g), f2 = await fenster(g); f2.neu('b'); await gespeichert(g); g.schreibtFertig = true; f1.schliesse(); await still(g);
  pruefe('altes Fenster nur schliessen loescht nichts', g.titel() === 'a,b', g.titel()); }
{ const g = await mit('a'), f1 = await fenster(g, { kanal: false }), f2 = await fenster(g, { kanal: false }); f2.neu('b'); await gespeichert(g); f1.neu('c'); await gespeichert(g);
  pruefe('ohne BroadcastChannel (alte Browser) geht auch nichts verloren', g.titel() === 'a,b,c', g.titel()); }
// 2 ── Gleichzeitig, geaendert, geloescht
{ const g = await mit('a'), f1 = await fenster(g), f2 = await fenster(g); f1.neu('x'); f2.neu('y'); await gespeichert(g);
  pruefe('beide im selben Augenblick: beide Buecher da', g.titel() === 'a,x,y' && f1.sicht() === 'a,x,y' && f2.sicht() === 'a,x,y', g.titel() + ' | ' + f1.sicht() + ' | ' + f2.sicht()); }
{ const g = await mit('a', 'b'), f1 = await fenster(g), f2 = await fenster(g); f2.aendere('a', { note: 'aus 2' }); f1.aendere('b', { note: 'aus 1' }); await gespeichert(g);
  pruefe('Notizen an verschiedenen Buechern bleiben beide', g.buch('a').note === 'aus 2' && g.buch('b').note === 'aus 1', JSON.stringify([g.buch('a').note, g.buch('b').note])); }
{ const g = await mit('a'), f1 = await fenster(g), f2 = await fenster(g); f1.aendere('a', { note: 'alt' }); await schlaf(5); f2.aendere('a', { note: 'neu' }); await gespeichert(g);
  pruefe('dasselbe Buch zweimal geaendert: die juengere Aenderung gilt', g.buch('a').note === 'neu' && f1.buch('a').note === 'neu', g.buch('a').note); }
{ const g = await mit('a', 'b'), f1 = await fenster(g), f2 = await fenster(g); f2.loesche('a'); await gespeichert(g); f1.neu('c'); await gespeichert(g);
  pruefe('Loeschen ohne Konto haelt, das andere Fenster holt es nicht zurueck', g.titel() === 'b,c', g.titel()); }
{ const g = await mit('a'), f1 = await fenster(g), f2 = await fenster(g); f1.neu('u'); await schlaf(255); f1.neu('v'); f2.neu('w'); await gespeichert(g);
  pruefe('Aenderung waehrend des laufenden Schreibens geht nicht verloren', g.titel() === 'a,u,v,w' && f1.sicht() === 'a,u,v,w', g.titel() + ' | ' + f1.sicht()); }
{ const g = await mit('a', 'b'), f1 = await fenster(g), f2 = await fenster(g); f2.store.clearBooks(); await still(g); f1.neu('c'); await gespeichert(g);
  pruefe('Alles loeschen gilt auch im anderen Fenster', g.titel() === 'c', g.titel()); }
{ const g = await mit('a', 'b'), f1 = await fenster(g); f1.neu('c'); await schlaf(251); f1.store.clearBooks(); f1.ctx.invalidateBooks(); await gespeichert(g);
  pruefe('Alles loeschen waehrend eines laufenden Schreibens bleibt leer', g.titel() === '' && f1.sicht() === '', g.titel() + ' | ' + f1.sicht()); }
// 3 ── Schliessen kurz nach einer Eingabe
{ const g = await mit('a'), f1 = await fenster(g); f1.neu('b'); await schlaf(20); f1.schliesse(); await still(g); const neu = await fenster(g);
  pruefe('Buch eintragen und sofort schliessen: beim naechsten Start da', neu.sicht() === 'a,b' && g.titel() === 'a,b', neu.sicht() + ' | ' + g.titel()); }
{ const g = await mit('a'), f1 = await fenster(g), vorher = g.schreibvorgaenge; g.schreibtFertig = true; f1.sichtbar('hidden'); f1.sichtbar('visible'); f1.schliesse(); await still(g);
  pruefe('ohne eigene Aenderung schreibt ein Fenster nichts', g.schreibvorgaenge === vorher, (g.schreibvorgaenge - vorher) + ' Schreibvorgaenge'); }
// 4 ── Fenster war eingefroren und hat die Nachricht verpasst
{ const g = await mit('a'), f1 = await fenster(g), f2 = await fenster(g); f1.kanal && (f1.kanal.onmessage = null); f2.neu('b'); await gespeichert(g); f1.sichtbar('visible'); await still(g);
  pruefe('beim Zurueckkehren zeigt das Fenster den neuen Stand', f1.sicht() === 'a,b' && f1.gemalt > 0, f1.sicht()); }
{ const g = await mit('a'), f1 = await fenster(g), f2 = await fenster(g); f1.sichtbar('hidden'); const n = f1.gemalt; f2.neu('b'); await gespeichert(g); const verdeckt = f1.gemalt - n; f1.sichtbar('visible'); await still(g);
  pruefe('verdecktes Fenster zeichnet erst beim Zurueckkehren neu', verdeckt === 0 && f1.gemalt > n && f1.sicht() === 'a,b', verdeckt + ' / ' + (f1.gemalt - n)); }
// 5 ── Update-Tag: ein Fenster laeuft noch mit v3.16 und schreibt blind
if (!STAND) {
  const g = await mit('a'), f1 = await fenster(g); f1.neu('b'); f1.aendere('a', { note: 'frisch' }); await gespeichert(g);
  g.werte.set('bk_books', JSON.stringify([{ id: 'a', title: 'T a', updatedAt: 1 }]));   // altes Fenster schliesst
  f1.sichtbar('visible'); await still(g);
  pruefe('blindes Zurueckschreiben durch ein altes v3.16-Fenster wird repariert', g.titel() === 'a,b' && g.buch('a').note === 'frisch' && f1.sicht() === 'a,b', g.titel() + ' | ' + f1.sicht()); }
if (!STAND) {
  const g = await mit('a'), f1 = await fenster(g); f1.neu('b'); await gespeichert(g);
  g.werte.set('bk_books', JSON.stringify([{ id: 'a', title: 'T a', updatedAt: 1 }])); f1.zu = true;   // altes Fenster schliesst, danach die App
  const f2 = await fenster(g); pruefe('altes v3.16-Fenster und danach die App geschlossen: beim naechsten Start repariert', f2.sicht() === 'a,b', f2.sicht()); }
// Ein Fenster verschwindet mit offener Eingabe, waehrend das andere gerade schreibt (jeder Zeitpunkt)
{ let schlecht = 0, bsp = ''; await Promise.all([0, 2, 4, 6, 8, 12, 20, 40].map(async (ms) => { const g = await mit('a'), f1 = await fenster(g), f2 = await fenster(g); f1.neu('x'); await schlaf(244 + ms); f2.neu('y'); f2.schliesse(); await gespeichert(g);
    if (g.titel() !== 'a,x,y' || f1.sicht() !== 'a,x,y') { schlecht++; bsp = ms + ' ms: ' + g.titel() + ' | ' + f1.sicht(); } }));
  pruefe('verschwindendes Fenster ueberschreibt das andere nicht, und das andere uebernimmt seine Eingabe', schlecht === 0, schlecht + ' von 8, ' + bsp); }
{ const g = await mit('a'); const n = await fenster(g, { idb: false }); n.neu('notfall'); await gespeichert(g); n.zu = true; const f = await fenster(g);
  pruefe('Start ohne IndexedDB: dort Eingetragenes kommt beim naechsten Start dazu', f.sicht() === 'a,notfall', f.sicht()); }
{ const g = await mit('a'), f = await fenster(g); f.aendere('a', { updatedAt: 0 }); g.fenster.length = 1; const v = f.buch('a').updatedAt; f.ctx.loadBooks()[0].updatedAt = v + 36e5; f.aendere('a', { note: 'n' });
  pruefe('Uhr ging vor: die spaetere Aenderung bekommt trotzdem den juengeren Stempel', f.buch('a').updatedAt > v + 36e5, String(f.buch('a').updatedAt - v)); }
{ const g = await mit('a'), f = await fenster(g); g.lsVoll = true; g.schreibtFertig = true; f.neu('b'); f.schliesse(); g.lsVoll = false; await still(g); const n = await fenster(g);
  pruefe('localStorage voll und sofort geschlossen: beim naechsten Start da', n.sicht() === 'a,b', n.sicht()); }
// 6 ── Speicher voll, Verbindung weg, Lesefehler
{ const g = await mit('a'), f1 = await fenster(g); g.voll = true; f1.neu('b'); await gespeichert(g); const warnung = f1.toasts.at(-1) || ''; g.voll = false; f1.sichtbar('visible'); await still(g);
  pruefe('Speicher voll: die App sagt es', /nicht gespeichert/i.test(warnung), JSON.stringify(f1.toasts));
  pruefe('danach wieder Platz: das Buch wird nachgetragen', g.titel() === 'a,b', g.titel()); }
{ const g = await mit('a'), f1 = await fenster(g); f1.verbindungTot = 1; f1.neu('b'); await gespeichert(g);
  pruefe('Datenbankverbindung verloren (iOS): neu verbunden und gespeichert', g.titel() === 'a,b', g.titel()); }
{ const g = await mit('a', 'b'); g.leseFehler = true; const f1 = await fenster(g); g.leseFehler = false; f1.neu('c'); await gespeichert(g);
  pruefe('Lesefehler beim Start: die Sammlung wird nicht ueberschrieben', g.titel() === 'a,b,c', g.titel()); }
{ const g = gemeinsamerSpeicher(); g.ls.set('bk_books', '[]'); const f1 = await fenster(g, { idb: false }), f2 = await fenster(g, { idb: false }); f2.neu('b'); await gespeichert(g); f1.neu('c'); await gespeichert(g);
  const da = JSON.parse(g.ls.get('bk_books')).map((b) => b.id).sort().join(','); pruefe('ohne IndexedDB (localStorage): beide Buecher bleiben', da === 'b,c', da); }

// 7 ── Mit Cloud-Konto
const konto = (n) => { const email = n + '@example.com'; mock.db.set('user:' + email, { typ: 'string', val: JSON.stringify({ email, hash: 'x', pwdAt: 0 }) }); return { email, token: makeToken(email, 0) }; };
const inCloud = async (k) => { const g = gemeinsamerSpeicher(), f = await fenster(g, { konto: k }); await f.sync(); f.zu = true; return f.sicht(); };
{ const k = konto('eins'), g = await mit('a'), f1 = await fenster(g, { konto: k }), f2 = await fenster(g); await f1.sync(); f2.neu('b'); await gespeichert(g); await f2.sync(); f1.neu('c'); await f1.sync(); await gespeichert(g);
  const c = await inCloud(k); pruefe('mit Konto: Geraet und Cloud haben alle Buecher', g.titel() === 'a,b,c' && c === 'a,b,c', g.titel() + ' | Cloud ' + c); }
{ const k = konto('zwei'), g = await mit('a'), f1 = await fenster(g, { konto: k }), f2 = await fenster(g); await f1.sync(); await f2.sync(); f2.neu('b'); await gespeichert(g); await f2.sync(); f1.schliesse(); await still(g); f2.schliesse(); await schlaf(20);
  g.fenster.length = 0; const f3 = await fenster(g), vorSync = f3.sicht(); await f3.sync(); pruefe('mit Konto: altes Fenster schliessen, App neu oeffnen', vorSync === 'a,b' && f3.sicht() === 'a,b', vorSync + ' -> ' + f3.sicht()); }
{ const A = konto('alt'), B = konto('neu'), g = await mit('a'), f1 = await fenster(g, { konto: A }), f2 = await fenster(g); await f1.sync();
  { const gb = await mit('bb'), fb = await fenster(gb, { konto: B }); await fb.sync(); }
  { const ga = await mit('geheimA'), fa = await fenster(ga, { konto: A }); await fa.sync(); }
  g.ls.set('bk_cloud_token', A.token); g.ls.set('bk_cloud_email', A.email);
  let los; const tor = new Promise((r) => { los = r; }); f1.halt = (m) => (m === 'GET' ? tor : null); const lauf = f1.sync().catch((e) => e); await schlaf(20);
  g.ls.set('bk_cloud_token', B.token); g.ls.set('bk_cloud_email', B.email); los(); await lauf; f1.halt = null;
  const nachWechsel = f1.anfragen.filter((x) => x.startsWith('POST') && x.endsWith(B.token.slice(-6))).length;
  const direkt = await inCloud(B); pruefe('nichts aus dem Cloud-Bestand des alten Kontos landet im neuen', !direkt.includes('geheimA'), direkt);
  await f2.sync(); await f1.sync(); const c = await inCloud(B);
  pruefe('Konto im anderen Fenster gewechselt: laufender Abgleich schreibt nichts ins neue Konto', nachWechsel === 0, nachWechsel + ' Schreibanfragen');
  pruefe('danach ist die Sammlung des neuen Kontos vollstaendig', c.includes('bb'), c); }
{ const k = konto('raus'), g = await mit('a'), f1 = await fenster(g, { konto: k }); await f1.sync(); const neu = makeToken(k.email, Date.now() + 5000);
  mock.db.set('user:' + k.email, { typ: 'string', val: JSON.stringify({ email: k.email, hash: 'x', pwdAt: Date.now() }) });
  let los; const tor = new Promise((r) => { los = r; }); f1.halt = () => tor; const lauf = f1.sync().catch((e) => e); await schlaf(20); g.ls.set('bk_cloud_token', neu); los(); await lauf;
  pruefe('abgelaufene Sitzung in Fenster 1 meldet die neue Anmeldung aus Fenster 2 nicht ab', g.ls.get('bk_cloud_token') === neu, String(g.ls.get('bk_cloud_token')).slice(-6)); }

console.log('\n' + ok + ' ok, ' + bad + ' Fehler');
console.log(bad ? 'ZWEI-FENSTER FEHLER' : 'ZWEI-FENSTER OK');
process.exit(bad ? 1 : 0);

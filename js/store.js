/* ============================================================
   Hon 本 · Bücher Tracker — Persistenz-Speicher (v3)
   Bücher liegen in IndexedDB statt localStorage:
     - localStorage ist auf ~5 MB begrenzt → bei ~10.000 Titeln voll.
     - IndexedDB fasst Hunderte MB → große Sammlungen laufen stabil.
   Ein RAM-Spiegel (mem) erlaubt der App weiterhin SYNCHRONEN Zugriff.
   Uralt-Browser ohne IndexedDB fallen automatisch auf localStorage zurück.

   Mehrere Fenster (seit v3.17): App und Browser-Tab teilen sich EINE Datenbank, aber
   jedes Fenster hat seinen eigenen Spiegel. Bis v3.16 schrieb jedes Fenster seinen ganzen
   Spiegel blind zurück, auch beim bloßen Schließen — Bücher aus dem anderen Fenster waren
   weg. Jetzt gilt:
     - Geschrieben wird nur, was dieses Fenster seit dem letzten gemeinsamen Stand
       (basis) selbst geändert hat, Buch für Buch, in EINER Transaktion mit dem Lesen.
     - Verschwindet ein Fenster mit offenen Änderungen, legt es genau diese Änderungen als
       Notiz in den localStorage (sofort fertig, auch wenn die Seite danach stirbt). Wer als
       Nächstes schreibt oder startet, arbeitet sie ein. Blind geschrieben wird nie.
     - Nach dem Schreiben bekommen die anderen Fenster Bescheid und lesen neu.
   ============================================================ */
(function (global) {
  'use strict';

  var DB_NAME = 'hon-store', STORE = 'kv', DB_VER = 1;
  var KEY = 'bk_books';
  // Zweitschrift: derselbe Text, geschrieben nur ab v3.17. Weicht KEY davon ab, hat ein noch offenes
  // Fenster mit v3.16 blind zurückgeschrieben — was dort fehlt, war ihm unbekannt, nicht gelöscht.
  var KOPIE = 'bk_books_zweitschrift';
  // Notizen verschwundener Fenster, je Fenster eine. Bewusst ohne „bk_": Das lüde cloud.js hoch.
  var NOTIZ = 'hon_offen_', MEINE = NOTIZ + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  var SCHREIB_PAUSE = 250;

  var db = null, useIDB = false, persistTimer = null, kanal = null;
  var mem = null;        // was dieses Fenster zeigt
  var basis = '[]';      // letzter Stand, den dieses Fenster mit der Datenbank geteilt hat
  var stand = 0;         // zählt jede eigene Änderung
  var notizStand = -1;   // stand, bis zu dem die eigene Notiz reicht (-1: keine)
  var juengste = 0;      // jüngster Zeitstempel vor dem letzten „Alles löschen" (für die Löschmarke in cloud.js)
  // Notiz, die nicht in den localStorage passt (Import tausender Bücher)
  var GROSS = 'hon_offen_gross';
  var runde = 0;         // zählt bei „Alles löschen" hoch: ältere Schreibvorgänge verfallen

  function openDB() {
    return new Promise(function (resolve) {
      if (!global.indexedDB) { resolve(null); return; }
      var req;
      try { req = global.indexedDB.open(DB_NAME, DB_VER); }
      catch (e) { resolve(null); return; }
      req.onupgradeneeded = function () {
        try { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE); } catch (e) {}
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { resolve(null); };
      req.onblocked = function () { resolve(null); };
    });
  }

  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) {} }

  // ───── Zusammenführen ─────
  function alsListe(s) {
    try { var a = JSON.parse(s); return Array.isArray(a) ? a : null; } catch (e) { return null; }
  }
  function juenger(x, y) { return (x.updatedAt || 0) > (y.updatedAt || 0); }
  // id → { b: Buch, t: Text }. Doppelte Kennungen: der jüngere Eintrag zählt (wie mergeBooks in cloud.js).
  function verzeichnis(liste) {
    var v = Object.create(null);
    liste.forEach(function (b) {
      if (!b || !b.id) return;
      if (v[b.id] && juenger(v[b.id].b, b)) return;
      v[b.id] = { b: b, t: JSON.stringify(b) };
    });
    return v;
  }
  // Drei Stände: b = gemeinsamer Ausgangspunkt, m = dieses Fenster, f = Datenbank.
  // Je Buch gilt die Seite, die es seit b geändert hat; haben beide, die jüngere Änderung.
  // Gelöscht (fehlt) gegen geändert: das Buch bleibt.
  // blind = f stammt von einem v3.16-Fenster: Fehlendes und Älteres dort zählt nicht.
  function zusammenfuehren(bText, mText, fText, blind) {
    if (fText === mText || fText === bText) return mText;
    if (mText === bText && !blind) return fText;
    var mListe = alsListe(mText), fListe = alsListe(fText);
    if (!fListe) return mText;
    if (!mListe) return fText;
    var B = verzeichnis(alsListe(bText) || []), M = verzeichnis(mListe), F = verzeichnis(fListe);
    var aus = [], fertig = Object.create(null);
    function entscheide(id) {
      if (fertig[id]) return;
      fertig[id] = 1;
      var b = B[id], m = M[id], f = F[id];
      var bt = b && b.t, mt = m && m.t, ft = f && f.t, w;
      if (mt === ft) w = m;
      else if (mt === bt) w = (blind && m && (!f || juenger(m.b, f.b))) ? m : f;
      else if (ft === bt) w = m;
      else if (!m || !f) w = m || f;
      else w = juenger(f.b, m.b) ? f : m;
      if (w) aus.push(w.b);
    }
    mListe.forEach(function (b) { if (b && b.id) entscheide(b.id); });
    fListe.forEach(function (b) { if (b && b.id) entscheide(b.id); });
    return JSON.stringify(aus);
  }

  // ───── Meldungen an app.js ─────
  // beiFremd: ein anderes Fenster hat etwas geändert (Zwischenspeicher verwerfen, neu zeichnen).
  // beiFehler: eigene Änderungen ließen sich nicht speichern.
  function rufe(name) { try { if (typeof api[name] === 'function') api[name](); } catch (e) {} }
  function setzeSpiegel(neu) { if (neu !== mem) { mem = neu; rufe('beiFremd'); } }
  function offen() { return mem !== basis; }

  // Nach einem gelungenen Austausch: neu ist jetzt der gemeinsame Stand. Hat der Nutzer
  // inzwischen (seit eigen) weitergearbeitet, bleibt das obenauf und wird nachgeschrieben.
  function uebernehmen(eigen, neu, bisStand) {
    var weiter = mem !== eigen;
    var spiegel = weiter ? zusammenfuehren(eigen, mem, neu, false) : neu;
    basis = neu;
    if (notizStand >= 0 && notizStand <= bisStand) { lsDel(MEINE); notizStand = -1; }
    setzeSpiegel(spiegel);
    if (weiter && offen()) planen();
  }
  function sagBescheid() { try { if (kanal) kanal.postMessage('neu'); } catch (e) {} }

  // ───── Notizen ─────
  // { b: Bücher vorher, m: Bücher nachher } — nur die Bücher, die dieses Fenster geändert hat.
  function notieren() {
    if (notizStand === stand) return;
    var B = verzeichnis(alsListe(basis) || []), M = verzeichnis(alsListe(mem) || []), b = [], m = [];
    Object.keys(B).forEach(function (id) { if (!M[id] || M[id].t !== B[id].t) b.push(B[id].b); });
    Object.keys(M).forEach(function (id) { if (!B[id] || M[id].t !== B[id].t) m.push(M[id].b); });
    var text = JSON.stringify({ b: b, m: m });
    if (lsSet(MEINE, text)) { notizStand = stand; return; }
    // Passt nicht hinein: in die Datenbank, unter eigenem Schlüssel und ohne vorher zu lesen. Beauftragt
    // und abgeschlossen ist das sofort, auch wenn die Seite gleich stirbt.
    try {
      var tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(text, GROSS);
      if (tx.commit) tx.commit();
      sagBescheid();
    } catch (e) {}
  }
  function alsNotiz(t) {
    var n = null;
    try { n = JSON.parse(t); } catch (e) {}
    return n && Array.isArray(n.b) && Array.isArray(n.m) ? n : null;
  }
  // Alles, was andere Fenster hinterlassen haben: Notizen und eine Sammlung im localStorage
  // (aus der Zeit vor IndexedDB oder aus einem Start, bei dem IndexedDB gesperrt war).
  function fremdeNotizen() {
    var aus = [];
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k || k === MEINE || (k !== KEY && k.indexOf(NOTIZ) !== 0)) continue;
        var t = lsGet(k), n = k === KEY ? { b: [], m: alsListe(t) || [] } : alsNotiz(t);
        if (n) aus.push({ k: k, t: t, b: n.b, m: n.m });
      }
    } catch (e) {}
    return aus;
  }

  // ───── IndexedDB ─────
  // Lesen, zusammenführen und schreiben in einer Transaktion: Die Datenbank lässt Schreib-
  // Transaktionen nacheinander laufen, auch die aus anderen Fenstern. Dazwischen kommt niemand.
  function austauschen(zweiterVersuch) {
    var r = runde;
    return new Promise(function (resolve) {
      var tx, eigen, neu, bisStand, notizen = [], geschrieben = false;
      try { tx = db.transaction(STORE, 'readwrite'); }
      catch (e) {
        // iOS trennt die Verbindung im Hintergrund („Connection to Indexed Database server lost")
        if (zweiterVersuch) { resolve(false); return; }
        openDB().then(function (o) {
          if (!o) { resolve(false); return; }
          db = o; austauschen(true).then(resolve);
        });
        return;
      }
      var ablage = tx.objectStore(STORE);
      var rk = ablage.get(KOPIE), rg = ablage.get(GROSS), rb = ablage.get(KEY);
      rb.onsuccess = function () {
        if (r !== runde) return;               // inzwischen „Alles löschen": dieser Stand gilt nicht mehr
        var da = rb.result, kopie = rk.result, wahr = typeof da === 'string' ? da : '[]';
        if (typeof kopie === 'string' && kopie !== wahr) wahr = zusammenfuehren(kopie, kopie, wahr, true);
        notizen = fremdeNotizen();
        var gross = rg.result ? alsNotiz(rg.result) : null;
        if (rg.result) ablage.delete(GROSS);
        notizen.concat(gross || []).forEach(function (n) { wahr = zusammenfuehren(JSON.stringify(n.b), JSON.stringify(n.m), wahr, false); });
        eigen = mem; bisStand = stand;
        neu = zusammenfuehren(basis, eigen, wahr, false);
        if (neu !== da || neu !== kopie) {
          geschrieben = true;
          ablage.put(neu, KEY); ablage.put(neu, KOPIE);
        }
      };
      tx.oncomplete = function () {
        if (r === runde && neu !== undefined) {
          // Nur was unverändert dalag: Ein noch lebendes Fenster kann inzwischen neu notiert haben
          notizen.forEach(function (n) { if (lsGet(n.k) === n.t) lsDel(n.k); });
          uebernehmen(eigen, neu, bisStand);
        }
        if (geschrieben) sagBescheid();
        resolve(true);
      };
      tx.onerror = function () { resolve(false); };
      tx.onabort = function () { resolve(false); };
    });
  }

  // ───── Ersatz ohne IndexedDB ─────
  function austauschenLs() {
    var da = lsGet(KEY), eigen = mem;
    var neu = da == null ? eigen : zusammenfuehren(basis, eigen, da, false);
    if (neu !== da && !lsSet(KEY, neu)) return false;
    uebernehmen(eigen, neu, stand);
    return true;
  }

  // Eigene Änderungen abgeben und fremde holen. Liefert false, wenn der Speicher nicht mitspielt.
  function abgleichen() {
    clearTimeout(persistTimer);
    if (useIDB) return austauschen().then(melde);
    return Promise.resolve(melde(austauschenLs()));
  }
  function melde(ok) { if (!ok && offen()) rufe('beiFehler'); return ok; }
  function planen() { clearTimeout(persistTimer); persistTimer = setTimeout(abgleichen, SCHREIB_PAUSE); }

  // Beim Start: DB öffnen, Bücher laden, Hinterlassenes einarbeiten
  function laden() {
    return new Promise(function (resolve) {
      try {
        var tx = db.transaction(STORE, 'readonly'), ablage = tx.objectStore(STORE);
        var rk = ablage.get(KOPIE), rg = ablage.get(GROSS), rb = ablage.get(KEY);
        tx.oncomplete = function () { resolve({ buecher: rb.result, kopie: rk.result, gross: rg.result }); };
        tx.onerror = tx.onabort = function () { resolve(null); };
      } catch (e) { resolve(null); }
    });
  }
  var ready = openDB().then(function (opened) {
    db = opened; useIDB = !!db;
    if (!useIDB) { mem = basis = lsGet(KEY) || '[]'; return; }
    return laden().then(function (d) {
      var da = d && d.buecher;
      mem = basis = typeof da === 'string' ? da : '[]';
      if (typeof da === 'string' && (d.kopie === undefined || d.kopie === da) && !d.gross && !fremdeNotizen().length) return;
      // Auch „nicht lesbar" (d === null) kommt hier an. basis und mem sind dann leer, also gilt beim
      // nächsten gelungenen Austausch der Stand der Datenbank, er wird nicht überschrieben.
      return austauschen();
    });
  }).catch(function () {
    if (mem == null) mem = basis = lsGet(KEY) || '[]';
  });

  // Synchroner RAM-Zugriff (App-Cache-Ebene)
  function getRaw() { return mem == null ? '[]' : mem; }

  // Synchron im RAM setzen, Persistenz gedrosselt async
  function setRaw(str) { mem = str; stand++; planen(); return true; }

  // Sofort persistieren (Fenster wird verdeckt oder geschlossen) — gibt Promise zurück.
  // Ohne eigene offene Änderung wird NICHTS geschrieben.
  function flush() {
    clearTimeout(persistTimer);
    if (mem == null || !offen()) return Promise.resolve(true);
    if (useIDB) notieren();
    return abgleichen();
  }

  // Bücher komplett entfernen (für „Alles löschen"). Der einzige Weg, der ohne Lesen schreibt —
  // hier ist genau das gemeint. commit() schließt ab, auch wenn die Seite gleich verschwindet.
  function clearBooks() {
    runde++; stand++;
    clearTimeout(persistTimer);
    (alsListe(mem) || []).forEach(function (b) { juengste = Math.max(juengste, Number(b && b.updatedAt) || 0); });
    mem = '[]';
    lsDel(MEINE); notizStand = -1;
    fremdeNotizen().forEach(function (n) { lsDel(n.k); });
    if (!useIDB) { basis = '[]'; return Promise.resolve(lsSet(KEY, '[]')); }
    var r = runde, bisStand = stand;
    return new Promise(function (resolve) {
      try {
        var tx = db.transaction(STORE, 'readwrite'), ablage = tx.objectStore(STORE);
        ablage.put('[]', KEY); ablage.put('[]', KOPIE); ablage.delete(GROSS);
        // basis zieht erst nach, wenn das Leeren wirklich steht
        tx.oncomplete = function () { if (r === runde) uebernehmen('[]', '[]', bisStand); sagBescheid(); resolve(true); };
        tx.onerror = tx.onabort = function () { resolve(false); };
        if (tx.commit) tx.commit();
      } catch (e) { resolve(false); }
    }).then(function (ok) { return ok || abgleichen(); });
  }

  function backend() { return useIDB ? 'indexeddb' : 'localstorage'; }

  // ───── Andere Fenster ─────
  function fremdGemeldet() { ready.then(abgleichen); }
  try {
    if (global.BroadcastChannel) { kanal = new global.BroadcastChannel('hon-buecher'); kanal.onmessage = fremdGemeldet; }
  } catch (e) { kanal = null; }
  if (global.addEventListener) {
    global.addEventListener('storage', function (ev) {
      // Eine Notiz (oder Sammlung) im localStorage ist neu — auch die eines gerade geschlossenen Fensters
      if (!ev || !ev.key || ev.newValue == null || (ev.key !== KEY && ev.key.indexOf(NOTIZ) !== 0)) return;
      fremdGemeldet();
    });
    // Aus dem Zurück-Speicher des Browsers geholt: Nachrichten von unterwegs fehlen
    global.addEventListener('pageshow', function (ev) { if (ev && ev.persisted) fremdGemeldet(); });
  }
  if (global.document && global.document.addEventListener) {
    global.document.addEventListener('visibilitychange', function () {
      if (global.document.visibilityState === 'hidden') flush(); else fremdGemeldet();
    });
  }

  var api = global.HonStore = {
    ready: ready,
    getRaw: getRaw,
    setRaw: setRaw,
    flush: flush,
    abgleichen: abgleichen,
    clearBooks: clearBooks,
    juengste: function () { return juengste; },
    backend: backend,
    beiFremd: null,
    beiFehler: null
  };
})(window);

/* ============================================================
   Cloud-Sync für Hon 本 · Bücher Tracker
   Gleiches Backend-Prinzip wie Nihongo-/Japan-App (Vercel Serverless + Upstash):
     - E-Mail/Passwort-Konto (geteilt mit den anderen Apps → ein Login)
     - Bücherdaten getrennt unter data:books:<email>
     - Passwort-Wiederherstellung per Code ODER E-Mail
     - Multi-Device: anmelden → Daten kommen zurück
   Speichert NUR Nutzerdaten (bk_-Keys), keine Caches/Token.
   ============================================================ */
(function (global) {
  'use strict';

  var TOKEN_KEY = 'bk_cloud_token', EMAIL_KEY = 'bk_cloud_email';
  var API = '/api';                 // same-origin (Vercel)
  var APP = 'books';                // Namespace gegen die anderen App-Daten
  var PUSH_DEBOUNCE = 2500, POLL_MS = 8000;

  // Diese Keys NIE in die Cloud (Caches, Token, Versions-Marker)
  // bk_wipe_acct bleibt lokal: der Lösch-Marker bk_wipe SELBST geht in die Cloud
  // (er ist ja die Weitergabe), aber zu welchem Konto er gehört, ist eine reine
  // Gerätefrage — siehe wipe() und mergeApply().
  var BLOCK = new Set([
    TOKEN_KEY, EMAIL_KEY, 'bk_app_version', 'bk_cloud_lastsync', 'bk_search_cache', 'bk_wipe_acct',
    // Gerätewerte: Schalter „Spotlight und Blasen trotzdem zeigen" (seit v3.12) und Testschalter der Fehlermeldung
    'bk_glas_immer', 'bk_fehler_test',
    // Mit welchen Konten dieses Gerät schon abgeglichen hat (siehe schonHier)
    'bk_sync_konten',
    // Zu jedem Upload berechnet, nie gespeichert (siehe collectData)
    'bk_stand',
    // Die laufende Lese-Session gehört zu diesem Gerät. Bis v3.16 lud sie mit hoch: Nach dem Beenden
    // holte der nächste Abgleich sie zurück, und die Zeit seit dem Start wurde noch einmal gezählt.
    'bk_active_session'
  ]);
  // Eine Löschmarke aus Konto A hat in Konto B nichts verloren: Dort hielten sie Bs Geräte für
  // „gerade überall gelöscht" und leerten die Sammlung.
  function bleibtHier(k) { return BLOCK.has(k) || (k === 'bk_wipe' && lsGet('bk_wipe_acct') !== (getEmail() || '')); }
  var PREFIX = ['bk_'];

  // ───── State ─────
  var pushTimer = null, lastHash = null, lastSyncAt = 0, started = false;
  // Delta-Sync: Snapshot der Feld-Hashes nach dem letzten erfolgreichen Push.
  // Damit erkennt pushDelta(), WELCHE Sammlungen sich geändert haben, und lädt
  // nur diese hoch (statt jedes Mal alles). null = noch kein Voll-Push passiert.
  var lastFields = null;
  // Hat in dieser Sitzung schon EIN erfolgreicher Abgleich mit der Cloud stattgefunden?
  // Vorher darf nicht gepusht werden: sonst wird der lokale Stand maßgeblich, ohne je
  // mit der Cloud verglichen worden zu sein — und ein Voll-Push entfernt serverseitig
  // alles, was lokal fehlt. Genau das passierte, wenn der Start-Sync scheiterte
  // (offline gestartet, 5xx, langsame Verbindung): das Intervall pushte trotzdem.
  var erstSyncOk = false;

  // ───── Helfer ─────
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) {} }

  function getToken() { return lsGet(TOKEN_KEY); }
  function getEmail() { return lsGet(EMAIL_KEY); }
  function isLoggedIn() { return !!getToken(); }
  function store(j) { if (j && j.token) { lsSet(TOKEN_KEY, j.token); lsSet(EMAIL_KEY, j.email || ''); } }
  // lastFields MUSS mit weg: es ist der Feld-Schnappschuss des ABGEMELDETEN Kontos.
  // Bleibt er stehen, bildet pushDelta() beim naechsten Konto ein Delta dagegen —
  // hat sich lokal nichts geaendert, wird gar nichts hochgeladen (die Oberflaeche
  // meldet trotzdem Erfolg), und die remove-Liste kann im neuen Konto Felder
  // loeschen, die nur das alte hatte.
  function logout() { lsDel(TOKEN_KEY); lsDel(EMAIL_KEY); lastHash = null; lastFields = null; erstSyncOk = false; lastSyncAt = 0; refreshStatusLine(); }

  function fnv(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0; }
    return h.toString(16);
  }
  // Feld-für-Feld-Hashes eines Datensatzes (für Delta-Erkennung).
  function fieldHashes(data) {
    var o = {};
    if (data) Object.keys(data).forEach(function (k) { o[k] = fnv(typeof data[k] === 'string' ? data[k] : JSON.stringify(data[k])); });
    return o;
  }

  // ───── Datensammlung / -anwendung ─────
  function collectData() {
    var out = {};
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k || bleibtHier(k)) continue;
        var ok = false;
        for (var p = 0; p < PREFIX.length; p++) { if (k.indexOf(PREFIX[p]) === 0) { ok = true; break; } }
        if (!ok) continue;
        out[k] = localStorage.getItem(k);
      }
    } catch (e) {}
    // Bücher liegen seit v2 in IndexedDB (nicht mehr in localStorage) → aus dem Store holen.
    // Seit v2.1 komprimiert übertragen (bk_books_lz): ~16× kleiner → große Sammlungen bleiben unter dem 4-MB-Limit.
    var raw = booksGetRaw();
    if (raw != null) {
      var lz = compressBooks(raw);
      if (lz != null) out['bk_books_lz'] = lz;
      else out['bk_books'] = raw; // Fallback ohne LZString
    }
    // Welche Löschung dieser Stand schon kennt. Ist sie älter als bk_wipe in der Cloud, war der Upload
    // beim Löschen noch unterwegs und kam danach an: Sein Inhalt ist der von vor der Löschung.
    out['bk_stand'] = String(eigeneMarke());
    return out;
  }
  function booksGetRaw() { return global.HonStore ? global.HonStore.getRaw() : lsGet('bk_books'); }
  function booksSetRaw(str) { if (global.HonStore) global.HonStore.setRaw(str); else lsSet('bk_books', str); }
  function booksClear() { if (global.HonStore && global.HonStore.clearBooks) global.HonStore.clearBooks(); else lsDel('bk_books'); }
  function compressBooks(str) {
    try { if (global.LZString) return 'lz:' + global.LZString.compressToUTF16(str); } catch (e) {}
    return null;
  }
  function decompressBooks(v) {
    try {
      if (typeof v !== 'string') return null;
      if (v.indexOf('lz:') === 0 && global.LZString) return global.LZString.decompressFromUTF16(v.slice(3));
    } catch (e) {}
    return null;
  }

  // Wertweises Mergen ohne Datenverlust:
  //  Arrays → Vereinigung (dedupliziert, Reihenfolge der Cloud, damit alle Geräte denselben Text haben) · Objekte → remote-Basis, lokal gewinnt · sonst lokal behalten
  function mergeValue(lv, rv) {
    var lj, rj;
    try { lj = JSON.parse(lv); } catch (e) { lj = undefined; }
    try { rj = JSON.parse(rv); } catch (e) { rj = undefined; }
    if (Array.isArray(lj) && Array.isArray(rj)) {
      var seen = Object.create(null), out = [];
      rj.concat(lj).forEach(function (x) { var s = JSON.stringify(x); if (!seen[s]) { seen[s] = 1; out.push(x); } });
      return JSON.stringify(out);
    }
    if (lj && rj && typeof lj === 'object' && typeof rj === 'object') {
      return JSON.stringify(Object.assign({}, rj, lj));
    }
    return lv; // primitive/String: aktuelles Gerät hat Vorrang
  }

  // Bücher-Liste speziell mergen: gleiche Buch-ID → Eintrag mit jüngstem updatedAt gewinnt
  function mergeBooks(lv, rv) {
    var lj, rj;
    try { lj = JSON.parse(lv); } catch (e) { lj = null; }
    try { rj = JSON.parse(rv); } catch (e) { rj = null; }
    if (!Array.isArray(lj) || !Array.isArray(rj)) return mergeValue(lv, rv);
    var map = Object.create(null);
    rj.concat(lj).forEach(function (b) {
      if (!b || !b.id) return;
      var prev = map[b.id];
      var d = prev ? (b.updatedAt || 0) - (prev.updatedAt || 0) : 1;
      // Gleichstand mit verschiedenem Inhalt: überall dieselbe Seite wählen, sonst schieben zwei
      // Geräte ihre Fassung abwechselnd hoch
      if (d > 0 || (d === 0 && JSON.stringify(b) > JSON.stringify(prev))) map[b.id] = b;
    });
    // Gelöschte (Tombstones mit deleted:true) bleiben erhalten, damit Löschungen syncen
    return JSON.stringify(Object.keys(map).map(function (k) { return map[k]; }));
  }

  // Datenschlüssel, die ein „Alles löschen" betreffen
  var DATA_KEYS = ['bk_books', 'bk_sessions', 'bk_achievements', 'bk_active_session'];

  // Nur, was nach dem Zeitpunkt t entstand: Bücher nach updatedAt, Lese-Sessions nach ihrem Ende
  function nurNachher(raw, t) {
    try { return JSON.stringify(JSON.parse(raw).filter(function (x) { return x && (x.updatedAt || x.end || x.start || 0) > t; })); } catch (e) { return '[]'; }
  }
  // Hat dieses Gerät mit dem angemeldeten Konto schon einmal abgeglichen?
  function kontenHier() { try { var a = JSON.parse(lsGet('bk_sync_konten')); return Array.isArray(a) ? a : null; } catch (e) { return null; } }
  function schonHier() {
    var a = kontenHier();
    return a ? a.indexOf(fnv(getEmail() || '')) >= 0 : !!lsGet('bk_cloud_lastsync');   // ohne Liste: Gerät kommt von v3.16
  }
  function kontoMerken() {
    var a = kontenHier() || [], h = fnv(getEmail() || '');
    if (a.indexOf(h) < 0) lsSet('bk_sync_konten', JSON.stringify(a.concat(h).slice(-20)));
  }

  // Wert aus der Cloud als Text. Upstash liefert Hash-Werte JSON-geparst zurück,
  // lokal liegt aber alles als String — hier wieder zusammenführen.
  function alsText(v) {
    if (typeof v === 'string') return v;
    if (v == null) return null;
    try { return JSON.stringify(v); } catch (e) { return null; }
  }

  // Löschmarke dieses Geräts, sofern sie zum angemeldeten Konto gehört
  function eigeneMarke() {
    var k = lsGet('bk_wipe_acct');
    return k && k === getEmail() ? (parseInt(lsGet('bk_wipe') || '0', 10) || 0) : 0;
  }
  // Liefert { changed, marke }: marke ist eine neue Löschmarke, die der Aufrufer erst einträgt, wenn die
  // gelöschten Bücher auch in der Datenbank weg sind. Stirbt die App dazwischen, gilt die Löschung beim
  // nächsten Start noch als neu — umgekehrt kämen die Bücher überall zurück.
  function mergeApply(remote) {
    if (!remote || typeof remote !== 'object') return { changed: false, marke: 0 };
    var changed = false;

    // Lösch-Marker: Wurde die Sammlung auf EINEM Gerät gelöscht, gilt das überall.
    // Ohne diesen Check holt der Merge die gelöschten Daten sofort wieder zurück.
    var rWipe = parseInt(remote['bk_wipe'] || '0', 10) || 0;
    // Der lokale Marker zählt nur, wenn er zu DIESEM Konto gehört. Sonst würde eine
    // Löschung in Konto A beim Anmelden in Konto B dessen Cloud-Sammlung verwerfen.
    // Marker ohne Kontonotiz stammen aus einer Version vor v3.7 — die wurden damals
    // auch ohne Anmeldung gesetzt und sind deshalb nicht vertrauenswürdig.
    var lWipe = eigeneMarke();
    var marke = Math.max(rWipe, lWipe), neu = rWipe > lWipe;
    // Auf einem anderen Gerät gelöscht → hier löschen, was ÄLTER ist als die Löschung.
    // Hat dieses Gerät mit dem Konto noch nie abgeglichen, betrifft sie seine Bücher nicht.
    if (neu && schonHier()) {
      booksSetRaw(nurNachher(booksGetRaw(), marke));
      DATA_KEYS.forEach(function (k) {
        if (k === 'bk_books') return;
        var rest = k === 'bk_sessions' ? nurNachher(lsGet(k), marke) : '[]';
        if (rest === '[]') lsDel(k); else lsSet(k, rest);
      });
      changed = true;
    }
    // Was in der Cloud liegt, wird normalerweise GANZ übernommen: Beim Löschen wurde sie geleert, alles
    // dort kam später dazu. Bis v3.16 wurde auch das verworfen und der leere Stand hochgeladen — ein
    // neues Gerät leerte so beim Anmelden die ganze Sammlung.
    // Ausnahme: Der Stand in der Cloud kennt die jüngste Löschung nicht, weil sie hier offline geschah
    // oder ein älterer Upload sie überholt hat. Dann zählt nur, was nach ihr eingetragen wurde.
    // Ohne bk_stand (Upload von v3.16) gilt der Stand als aktuell.
    var veraltet = (remote['bk_stand'] == null ? rWipe : parseInt(remote['bk_stand'], 10) || 0) < marke;

    // Bücher separat behandeln (liegen im Store, evtl. komprimiert als bk_books_lz)
    {
      var remoteBooks = null;
      // alsText(): Upstash parst JSON-fähige Hash-Werte beim Lesen automatisch —
      // der Voll-Blob '[]' kommt als ARRAY zurück, nicht als String. Der lz:-Blob
      // ist kein gültiges JSON und bleibt String, der unkomprimierte Fallback aber
      // nicht: ohne diese Normalisierung landete die Sammlung aus der Cloud dort
      // nie im Store. Die übrigen Schlüssel unten machen das längst genauso.
      var rlz = alsText(remote['bk_books_lz']);
      var rbk = alsText(remote['bk_books']);
      if (rlz != null) {
        remoteBooks = decompressBooks(rlz);
        // Scheitert das Entpacken — LZString fehlt, weil js/vendor/lz-string.min.js
        // nicht geladen wurde —, ist das ein LESEFEHLER, nicht „die Cloud ist leer".
        // Einfach weiterzumachen hieße: den Cloud-Stand verwerfen und ihn gleich
        // darauf per Voll-Push mit dem lokalen zu überschreiben. Die gesamte
        // Sammlung wäre weg. Deshalb hier abbrechen — laut.
        if (remoteBooks == null) {
          leseFehler = true;
          throw new Error('Cloud-Daten konnten nicht entpackt werden. Sync gestoppt, damit nichts überschrieben wird — bitte die App neu laden.');
        }
      } else if (rbk != null) remoteBooks = rbk;
      if (remoteBooks != null && veraltet) remoteBooks = nurNachher(remoteBooks, marke);
      if (remoteBooks != null) {
        var lvb = booksGetRaw();
        if (lvb == null || lvb === '[]' || lvb === '') { booksSetRaw(remoteBooks); changed = true; }
        else if (lvb !== remoteBooks) {
          var mb = mergeBooks(lvb, remoteBooks);
          if (mb !== lvb) { booksSetRaw(mb); changed = true; }
        }
      }
    }

    Object.keys(remote).forEach(function (k) {
      if (BLOCK.has(k) || k === 'bk_books' || k === 'bk_books_lz' || k === 'bk_wipe') return;
      var rv = alsText(remote[k]); if (rv == null) return;
      if (veraltet && DATA_KEYS.indexOf(k) >= 0) {
        rv = k === 'bk_sessions' ? nurNachher(rv, marke) : '[]';
        if (rv === '[]') return;
      }
      var lv = lsGet(k);
      if (lv === null) { if (lsSet(k, rv)) changed = true; return; }
      if (lv === rv) return;
      var m = mergeValue(lv, rv);
      if (m !== lv && lsSet(k, m)) changed = true;
    });
    return { changed: changed, marke: neu ? marke : 0 };
  }

  // Sammlung überall löschen: Marker setzen und den (leeren) Stand hochschieben — OHNE vorher zu pullen,
  // sonst würden die Cloud-Daten sofort wieder hereingemerged.
  function wipe() {
    DATA_KEYS.forEach(function (k) { if (k === 'bk_books') booksClear(); else lsDel(k); });
    // Jünger als die letzte Marke und als jedes gelöschte Buch, auch wenn die Uhr falsch geht oder ging
    var now = Math.max(Date.now(), eigeneMarke() + 1, ((global.HonStore && global.HonStore.juengste && global.HonStore.juengste()) || 0) + 1);
    // Der Lösch-Marker existiert AUSSCHLIESSLICH, um die Löschung an die anderen
    // Geräte desselben Kontos weiterzugeben. Ohne Konto gibt es nichts weiterzugeben —
    // und ein gesetzter Marker wäre eine Falle: beim späteren Anmelden gewinnt in
    // mergeApply() der Zweig lWipe > rWipe, die Cloud-Sammlung wird verworfen und
    // gleich darauf mit dem leeren Stand überschrieben. Ein lokales „Alles löschen"
    // hätte damit die Sammlung in der Cloud mitgerissen. Deshalb: erst prüfen, dann setzen.
    if (!isLoggedIn()) return Promise.resolve(true);
    lsSet('bk_wipe', String(now));
    // Zu WELCHEM Konto der Marker gehört. Ohne diese Notiz würde eine Löschung in
    // Konto A beim Anmelden in Konto B dessen Cloud-Sammlung verwerfen.
    lsSet('bk_wipe_acct', String(getEmail() || ''));
    lastHash = lightHash();             // Bücher jetzt leer, aber bk_wipe gesetzt
    return push(collectData());         // überschreibt den kompletten Datensatz
  }

  // ───── Netz ─────
  function authReq(path, body) {
    return fetch(API + '/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (json) {
        if (!res.ok) throw new Error(json.error || 'Verbindungsfehler. Bitte später erneut.');
        return json;
      });
    });
  }

  // Verlangt ein Token in der Antwort — sonst ist es kein gültiger Login (z.B. SPA-Fallback liefert HTML)
  function needToken(j) { if (!j || !j.token) throw new Error('Cloud-Sync nicht erreichbar. Bitte später erneut.'); store(j); return j; }
  function register(email, password) { return authReq('register', { email: email, password: password }).then(needToken); }
  function login(email, password) { return authReq('login', { email: email, password: password }).then(needToken); }
  function recoverWithCode(email, code, newPassword) { return authReq('recover', { action: 'code', email: email, code: code, newPassword: newPassword }).then(needToken); }
  function requestEmailReset(email) { return authReq('recover', { action: 'request', email: email }); }
  function resetWithEmailCode(email, code, newPassword) { return authReq('recover', { action: 'email', email: email, code: code, newPassword: newPassword }).then(needToken); }

  // ───── Antwort-Prüfung & 429-Pause ─────
  // /api/sync ist seit v3.4 rate-limitiert. Ein 429 darf NICHT stillschweigend
  // als Erfolg durchgehen — sonst meldet die Statuszeile „Synchronisiert ✓",
  // obwohl nichts übertragen wurde. Nach einem 429 wird kurz pausiert, statt
  // weiter gegen die Grenze zu laufen (gleiches Muster wie die Google-Books-
  // Schleuse in app.js: ist das Kontingent erschöpft, hilft nur Warten).
  var syncPauseBis = 0;
  var PAUSE_TEXT = 'Zu viele Sync-Anfragen — bitte eine Minute warten.';
  // Gesetzt, wenn der Cloud-Stand nicht LESBAR war. Dann darf auch nicht mehr
  // geschrieben werden: ein Push würde den unlesbaren, aber intakten Stand in der
  // Cloud durch den lokalen ersetzen. Nur ein Neuladen hebt das auf.
  var leseFehler = false;
  var LESE_TEXT = 'Cloud-Daten sind hier nicht lesbar — Sync gestoppt. Bitte die App neu laden.';
  function syncPausiert() { return Date.now() < syncPauseBis; }
  // t = Token, mit dem gefragt wurde. Hat sich inzwischen ein anderes Fenster neu angemeldet,
  // gilt die Absage nur dem alten Token — die neue Anmeldung bleibt stehen.
  function pruefeAntwort(res, t) {
    if (res.status === 401) { if (getToken() === t) { logout(); if (typeof global.BKCloudHinweis === 'function') global.BKCloudHinweis('☁️ Sitzung abgelaufen. Melde dich bitte neu an, sonst wird nichts mehr abgeglichen.'); } throw new Error('Sitzung abgelaufen — bitte neu anmelden.'); }
    if (res.status === 429) { syncPauseBis = Date.now() + 60000; throw new Error(PAUSE_TEXT); }
    // Alles andere ebenfalls melden statt still false zurückzugeben. Vorher liefen
    // genau die Fehler durch, die bei großen Sammlungen auftreten — 413 „zu groß"
    // und 503 „nicht eingerichtet" —, und die Statuszeile schrieb „Synchronisiert ✓".
    // Der Nutzer hielt seine Sammlung für gesichert, während in der Cloud der letzte
    // erfolgreiche Stand lag.
    if (res.status === 413) throw new Error('Sammlung zu groß für den Cloud-Sync. Bitte Duplikate entfernen (⚙️ Mehr).');
    if (res.status === 503) throw new Error('Cloud-Sync ist gerade nicht erreichbar.');
    if (!res.ok) throw new Error('Cloud-Sync fehlgeschlagen (HTTP ' + res.status + ').');
    return res;
  }

  // Ein Upload ist erst gelungen, wenn UNSER Server es bestätigt. Eine fremde Seite mit Status 200
  // (Hotel-WLAN) galt bis v3.16 als Erfolg.
  // marke = bk_wipe beim Absenden. Wurde inzwischen (hier oder im anderen Fenster) alles gelöscht, kam
  // dieser Upload womöglich NACH dem leeren Stand an und hat ihn überschrieben: noch einmal leeren.
  function bestaetigt(res, t, marke) {
    pruefeAntwort(res, t);
    return res.json().catch(function () { return null; }).then(function (j) {
      if (!j || j.ok !== true) throw new Error('Cloud-Antwort unlesbar. Später erneut versuchen.');
      if (lsGet('bk_wipe') === marke || getToken() !== t) return false;
      return fensterAbgleich().then(function () { return push(collectData()); });
    });
  }

  function pull() {
    var t = getToken(); if (!t) return Promise.resolve(null);
    if (leseFehler) return Promise.reject(new Error(LESE_TEXT));
    if (syncPausiert()) return Promise.reject(new Error(PAUSE_TEXT));
    return fetch(API + '/sync?app=' + APP, { headers: { Authorization: 'Bearer ' + t } }).then(function (res) {
      pruefeAntwort(res, t);
      // Eine unlesbare Antwort ist KEINE leere Cloud. Früher wurde daraus {} → data null →
      // „Cloud leer" → Voll-Push, der die Cloud-Sammlung überschrieb (Hydra-Chaos 01.12.2026).
      // Nur ein ausdrückliches {"data":null} heißt: für dieses Konto liegt noch nichts.
      return res.json().catch(function () { return null; }).then(function (j) {
        if (!j || typeof j !== 'object' || !('data' in j)) throw new Error('Cloud-Antwort unlesbar. Später erneut versuchen.');
        return j.data || null;
      });
    });
  }

  // VOLL-Push: kompletter Datensatz. Migriert serverseitig den alten Blob und
  // setzt den Delta-Snapshot (lastFields), damit danach nur noch Deltas gehen.
  function push(data) {
    var t = getToken(); if (!t) return Promise.resolve(false);
    if (leseFehler) return Promise.reject(new Error(LESE_TEXT));
    if (syncPausiert()) return Promise.reject(new Error(PAUSE_TEXT));
    var sent = data || collectData(), marke = lsGet('bk_wipe');
    return fetch(API + '/sync?app=' + APP, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t },
      body: JSON.stringify({ data: sent })
    }).then(function (res) { return bestaetigt(res, t, marke); }).then(function (nochmal) {
      if (nochmal) return true;         // der zweite Upload hat lastFields schon gesetzt
      lastFields = fieldHashes(sent); lastSyncAt = Date.now(); lsSet('bk_cloud_lastsync', String(lastSyncAt)); refreshStatusLine();
      return true;
    });
  }

  // DELTA-Push: nur geänderte Sammlungen (patch) + entfernte (remove) hochladen.
  // Vor dem ersten erfolgreichen Voll-Push (lastFields==null) wird voll gepusht,
  // damit die Server-Migration + ein vollständiger Ausgangsstand garantiert sind.
  // remote = der eben abgeholte Cloud-Stand. Verglichen wird bei Listen (Bücher, Sessions) mit IHM,
  // nicht mit dem eigenen letzten Upload: Hat ein anderes Gerät dazwischen überschrieben, fehlte
  // sonst ein Buch in der Cloud, und dieses Gerät meldete weiter Erfolg. Einstellungen bleiben beim
  // alten Vergleich — dort gewinnt jedes Gerät für sich, sie wanderten sonst endlos hin und her.
  function pushDelta(remote) {
    var t = getToken(); if (!t) return Promise.resolve(false);
    if (leseFehler) return Promise.reject(new Error(LESE_TEXT));
    if (syncPausiert()) return Promise.reject(new Error(PAUSE_TEXT));
    var cur = collectData();
    if (!lastFields || !remote) return push(cur);
    var marke = lsGet('bk_wipe'), ch = fieldHashes(cur), patch = {}, remove = [], any = false;
    Object.keys(cur).forEach(function (k) {
      var rv = alsText(remote[k]);
      if (rv == null) delete lastFields[k];
      else if (k === 'bk_books_lz' || k === 'bk_wipe' || cur[k].charAt(0) === '[') lastFields[k] = fnv(rv);
    });
    Object.keys(cur).forEach(function (k) { if (k !== 'bk_stand' && lastFields[k] !== ch[k]) { patch[k] = cur[k]; any = true; } });
    // Hier gelöscht, dort (aus einem überholenden Upload) noch da
    DATA_KEYS.forEach(function (k) { if (k !== 'bk_books' && !BLOCK.has(k) && k in remote && !(k in cur)) lastFields[k] = 'weg'; });
    var daten = remote['bk_stand'] != null && (parseInt(remote['bk_stand'], 10) || 0) < eigeneMarke();
    Object.keys(lastFields).forEach(function (k) { if (!(k in cur)) { remove.push(k); any = true; } });
    // Sammlung, Sessions, Löschmarke und bk_stand reisen immer ZUSAMMEN. Ginge bk_stand allein hoch,
    // bescheinigte er einem inzwischen angekommenen alten Bestand eines anderen Geräts, aktuell zu sein.
    var GRUPPE = ['bk_books_lz', 'bk_books', 'bk_sessions', 'bk_achievements', 'bk_wipe', 'bk_stand'];
    if (daten || GRUPPE.some(function (k) { return k in patch || remove.indexOf(k) >= 0; })) {
      any = true;
      GRUPPE.forEach(function (k) {
        if (k in cur) patch[k] = cur[k];
        else if (remove.indexOf(k) < 0) remove.push(k);
      });
    }
    if (!any) return Promise.resolve(true); // nichts geändert
    return fetch(API + '/sync?app=' + APP, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t },
      body: JSON.stringify({ patch: patch, remove: remove })
    }).then(function (res) { return bestaetigt(res, t, marke); }).then(function (nochmal) {
      if (nochmal) return true;
      lastFields = ch; lastSyncAt = Date.now(); lsSet('bk_cloud_lastsync', String(lastSyncAt)); refreshStatusLine();
      return true;
    });
  }

  // Leichter Änderungs-Hash über die ROH-Daten (ohne Kompression) — für die Änderungs-Erkennung.
  // So wird nicht bei jedem 8-Sekunden-Tick die ganze Sammlung komprimiert, sondern nur beim echten Push.
  function lightHash() {
    var parts = booksGetRaw() || '';
    try {
      var keys = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k || bleibtHier(k)) continue;
        for (var p = 0; p < PREFIX.length; p++) { if (k.indexOf(PREFIX[p]) === 0) { keys.push(k); break; } }
      }
      keys.sort();
      for (var j = 0; j < keys.length; j++) parts += '\x00' + keys[j] + '=' + localStorage.getItem(keys[j]);
    } catch (e) {}
    return fnv(parts);
  }

  // Pull + Merge; bei Änderung Push + UI-Refresh über Callback (kein Reload nötig)
  // Nie zwei Abgleiche gleichzeitig: Intervall, Sichtbarkeitswechsel und der Knopf
  // „Jetzt synchronisieren" teilen sich einen laufenden Abgleich, statt parallel
  // denselben Stand zu holen und gegeneinander hochzuschieben.
  var laufenderSync = null, laufendesKonto = null;
  function syncNow(opts) {
    if (laufenderSync) {
      if (laufendesKonto === getEmail()) return laufenderSync;
      // Der laufende gehört noch zum vorigen Konto: abwarten, dann für das neue
      return laufenderSync.catch(function () {}).then(function () { return syncNow(opts); });
    }
    laufendesKonto = getEmail();
    laufenderSync = syncNowEinmal(opts);
    var fertig = function () { laufenderSync = null; };
    laufenderSync.then(fertig, fertig);
    return laufenderSync;
  }
  // Zu welchem Konto lastFields, lastHash und erstSyncOk gehören. Token und E-Mail liegen im
  // localStorage, den sich alle Fenster teilen: Meldet sich ein anderes Fenster um, sind diese
  // drei hier noch vom alten Konto.
  var syncKonto = null;
  // Erst holen, was andere Fenster gespeichert haben — sonst lüde dieses hier einen Stand hoch,
  // dem deren Bücher fehlen, oder brächte dort Gelöschtes zurück.
  function fensterAbgleich() {
    if (!global.HonStore || !global.HonStore.abgleichen) return Promise.resolve(true);
    // Antwortet die Datenbank nie (iOS nach dem Einfrieren), darf der Cloud-Abgleich nicht bis zum
    // nächsten Neuladen stehen bleiben
    return new Promise(function (ja, nein) {
      var uhr = setTimeout(function () { nein(new Error('Der Speicher antwortet nicht. Später erneut versuchen.')); }, 10000);
      global.HonStore.abgleichen().then(function (ok) { clearTimeout(uhr); ja(ok); }, nein);
    });
  }
  function syncNowEinmal(opts) {
    opts = opts || {};
    var konto = getEmail(), marke = eigeneMarke(), remote;
    if (konto !== syncKonto) { lastFields = null; lastHash = null; erstSyncOk = false; lastSyncAt = 0; syncKonto = konto; }
    return pull().then(function (r) { remote = r; return fensterAbgleich(); }).then(function () {
      // Antwort für Konto A, inzwischen ist B angemeldet: nichts davon einarbeiten oder hochladen
      if (getEmail() !== konto) throw new Error('Das Konto wurde in einem anderen Fenster gewechselt. Bitte noch einmal synchronisieren.');
      // Inzwischen hat ein anderes Fenster alles gelöscht oder eine fremde Löschung eingetragen: Der
      // Bestand hier kann noch der von vorher sein. Von vorn, dann ist er frisch gelesen.
      if (eigeneMarke() !== marke) return syncNowEinmal(opts);
      var erg = mergeApply(remote), changed = erg.changed;
      // Ab hier ist der Cloud-Stand nachweislich gelesen und eingearbeitet — erst
      // jetzt darf gepusht werden. mergeApply wirft bei unlesbaren Daten, dann
      // bleibt die Sperre stehen.
      erstSyncOk = true;
      // lastHash erst NACH erfolgreichem Push fortschreiben. Vorher stand er schon hier:
      // scheiterte der erste Push (503, 429, Netz), hielt scheduledPush() den Stand für
      // hochgeladen und versuchte es nie wieder (Hydra-Chaos 01.12.2026).
      // pushDelta: beim ersten Mal (lastFields==null) voll (Migration/Baseline),
      // danach nur geänderte Sammlungen → Gesamtdaten dürfen die 4-MB-Blob-Grenze
      // überschreiten, solange jede EINZELNE Sammlung darunter bleibt.
      // Der Rückruf MUSS hier stehen, nicht erst nach dem Push: mergeApply() hat die
      // zusammengeführte Sammlung bereits in den Speicher geschrieben, und der Rückruf
      // ist es, der den RAM-Cache von app.js verwirft (invalidateBooks). Bleibt er aus,
      // arbeitet die App mit dem alten Array weiter — und das nächste saveBooks()
      // schreibt die frisch eingemergten Bücher wieder weg, auf diesem Gerät UND beim
      // nächsten erfolgreichen Push auch in der Cloud.
      // Bis v3.3 fiel das kaum auf, weil pushDelta() bei Ablehnung nur false lieferte.
      // Seit der ehrlichen 429-Behandlung in v3.4 wirft es — damit wurde aus einer
      // theoretischen Lücke ein erreichbarer Datenverlust.
      if (changed && typeof global.BKCloudOnChange === 'function') {
        try { global.BKCloudOnChange(); } catch (e) {}
      }
      // Eingearbeitetes erst mit den anderen Fenstern teilen, dann hochladen
      return (changed ? fensterAbgleich() : Promise.resolve(true)).then(function (ok) {
        if (getEmail() !== konto) throw new Error('Das Konto wurde in einem anderen Fenster gewechselt. Bitte noch einmal synchronisieren.');
        if (eigeneMarke() !== marke) return syncNowEinmal(opts);
        if (erg.marke) {
          if (ok === false) throw new Error('Der Speicher ist voll oder gesperrt. Die Löschung wird später nachgeholt.');
          // Kontonotiz mitschreiben, sonst gilt die Marke beim nächsten Abgleich als fremd
          lsSet('bk_wipe', String(erg.marke)); lsSet('bk_wipe_acct', String(konto || ''));
        }
        kontoMerken();
        var stand = lightHash();
        return pushDelta(remote).then(function (ok) {
          if (ok) lastHash = stand;
          return { changed: changed };
        });
      });
    });
  }

  function scheduledPush() {
    if (!isLoggedIn()) return;
    if (!erstSyncOk) return;          // siehe erstSyncOk — nie vor dem ersten Abgleich
    clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      var h = lightHash();
      if (h === lastHash) return;               // nichts geändert → nicht komprimieren, nicht pushen
      // Vor dem Hochladen IMMER erst abholen und zusammenführen (syncNow = pull → merge → push).
      // Die Sammlung liegt in der Cloud als EIN Feld (bk_books_lz); ein reiner Push ersetzt es
      // komplett. Vorher holte ein offenes Gerät nach dem Start nie wieder ab — Gerät B schob
      // seinen Stand ohne das Buch hoch, das Gerät A inzwischen angelegt hatte, und es fehlte
      // in der Cloud (Hydra 01.12.2026).
      abgleichen();
    }, PUSH_DEBOUNCE);
  }
  // Ohne eigene Änderung trotzdem regelmäßig abholen, damit ein offenes Gerät sieht, was
  // die anderen eingetragen haben — aber nur im Vordergrund und nicht bei jedem 8-s-Takt.
  var PULL_MS = 60000, letzterAbgleich = 0;
  function abholenFaellig() {
    return document.visibilityState !== 'hidden' && Date.now() - letzterAbgleich >= PULL_MS;
  }
  function abgleichen() {
    letzterAbgleich = Date.now();
    return syncNow({}).catch(function () {});
  }

  // ───── Status-Zeile (im Einstellungen-Panel) ─────
  function statusText() {
    if (!isLoggedIn()) return 'Nicht verbunden — Daten nur auf diesem Gerät.';
    var when = lastSyncAt ? ' · zuletzt ' + new Date(lastSyncAt).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }) : '';
    return '☁️ Verbunden als ' + (getEmail() || '') + when;
  }
  function refreshStatusLine() {
    var el = document.getElementById('cloud-status-line');
    if (el) { el.textContent = statusText(); el.style.color = isLoggedIn() ? '#34d399' : '#aaa'; }
    var btn = document.getElementById('cloud-open-btn');
    if (btn) btn.textContent = isLoggedIn() ? '☁️ Cloud-Sync verwalten' : '☁️ Cloud-Sync & Konto einrichten';
  }

  // ───── Modal-UI ─────
  var elModal = null, view = 'auth', authMode = 'login', forgotMode = 'code', emailSent = false, busy = false;

  function h(tag, attrs, kids) {
    var e = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === 'style') e.style.cssText = attrs[k];
      else if (k === 'class') e.className = attrs[k];
      else if (k.indexOf('on') === 0 && typeof attrs[k] === 'function') e.addEventListener(k.slice(2), attrs[k]);
      else e.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (c) { if (c != null) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  }

  // Jeder Weg zu (Kreuz, Tippen daneben, closeModal von außen) läuft hier durch. Steht ein
  // Wiederherstellungs-Code ungesichert offen, kommt erst die Rückfrage: Der Code erscheint
  // nur dieses eine Mal (Nutzerauftrag 20.12.2026, Vorlage code-sichern).
  function codeUngesichert() { return !!elModal && (view === 'recovery' || view === 'recovery-frage') && !codeGesichert; }
  // Neuladen, Zurück oder Tab schließen bei offenem Code: Browser-Rückfrage. Die eigenen Knöpfe
  // (Update, Neu laden) fragen über zumCode(); F5 und Wischen kamen daran vorbei (Hydra Books 20.12.).
  // iOS zeigt diese Rückfrage nicht — dort bleibt das Fenster selbst die Sicherung.
  window.addEventListener('beforeunload', function (ev) {
    if (codeUngesichert()) { ev.preventDefault(); ev.returnValue = ''; }
  });
  function closeModal(ev, zwingend) {
    if (!elModal) return;
    if (zwingend !== true && codeUngesichert()) { frageZiel = 'schliessen'; view = 'recovery-frage'; renderModal(); return; }
    elModal.remove(); elModal = null; recoveryCodeShown = null;
  }

  function modalAufbauen() {
    var card = h('div', { style: cardCss(), onclick: function (e) { e.stopPropagation(); } });
    elModal = h('div', { id: 'cloud-modal', style: overlayCss(), onclick: closeModal }, [card]);
    elModal._card = card;
    document.body.appendChild(elModal);
  }
  function openModal() {
    if (codeUngesichert()) return;   // offener, ungesicherter Code bleibt stehen
    closeModal(null, true);
    view = isLoggedIn() ? 'account' : 'auth'; emailSent = false; busy = false; lastMsg = null;
    modalAufbauen();
    renderModal();
  }

  function renderModal() {
    if (!elModal) return;
    var card = elModal._card; card.innerHTML = '';
    card.appendChild(h('button', { style: 'position:absolute;top:10px;right:12px;background:none;border:none;color:#aaa;font-size:20px;cursor:pointer;line-height:1', onclick: closeModal, 'aria-label': 'Schließen' }, ['✕']));
    card.appendChild(h('div', { style: 'font-size:15px;font-weight:800;margin:0 0 4px;color:#f5c96b' }, ['☁️ Cloud-Sync']));
    card.appendChild(h('div', { style: 'font-size:11px;color:#999;margin-bottom:14px' }, ['Bücher sichern & auf mehreren Geräten nutzen. Gleiches Konto wie in der Nihongo- und Japan-App.']));
    if (view === 'account') renderAccount(card);
    else if (view === 'forgot') renderForgot(card);
    else if (view === 'recovery') renderRecovery(card);
    else if (view === 'recovery-frage') renderRecoveryFrage(card);
    else renderAuth(card);
  }

  function msgBox(m) {
    if (!m) return null;
    return h('div', { style: 'margin-top:10px;padding:8px 10px;border-radius:9px;font-size:11.5px;line-height:1.4;background:' + (m.ok ? 'rgba(52,211,153,.12);color:#34d399;border:1px solid rgba(52,211,153,.3)' : 'rgba(244,63,94,.12);color:#fb7185;border:1px solid rgba(244,63,94,.3)') }, [m.text]);
  }

  var lastMsg = null;
  function setMsg(m) { lastMsg = m; renderModal(); }

  // — Angemeldet —
  function renderAccount(card) {
    card.appendChild(h('div', { style: 'display:flex;align-items:center;gap:9px;padding:11px;border-radius:11px;background:rgba(52,211,153,.1);border:1px solid rgba(52,211,153,.25);margin-bottom:12px' }, [
      h('span', { style: 'font-size:20px' }, ['☁️']),
      h('div', { style: 'min-width:0;flex:1' }, [
        h('div', { style: 'font-size:12px;font-weight:800;color:#34d399' }, ['Cloud-Sync aktiv']),
        h('div', { style: 'font-size:10.5px;color:#9bb3ad;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, [getEmail() || '']),
        h('div', { style: 'font-size:10px;color:#7f96a0;margin-top:2px' }, [lastSyncAt ? ('Zuletzt synchronisiert: ' + new Date(lastSyncAt).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })) : 'Noch nicht synchronisiert'])
      ])
    ]));
    var row = h('div', { style: 'display:flex;gap:8px' }, [
      h('button', { style: btnCss('rgba(16,185,129,.4)', 'rgba(16,185,129,.12)', '#34d399', busy), onclick: function () {
        if (busy) return; busy = true; setMsg({ ok: true, text: 'Synchronisiere…' });
        syncNow({}).then(function () { busy = false; setMsg({ ok: true, text: 'Synchronisiert ✓' }); }).catch(function (e) { busy = false; setMsg({ ok: false, text: e.message }); });
      } }, [busy ? '…' : '🔄 Jetzt synchronisieren']),
      h('button', { style: btnCss('rgba(255,255,255,.18)', 'transparent', '#ccc', false), onclick: function () { logout(); view = 'auth'; lastMsg = null; renderModal(); } }, ['Abmelden'])
    ]);
    card.appendChild(row);
    card.appendChild(h('div', { style: 'font-size:10px;color:#888;margin-top:10px;line-height:1.5' }, ['Deine Bücher werden automatisch im Hintergrund gesichert. Auf einem neuen Gerät einfach anmelden — die Sammlung kommt zurück.']));
    var mb = msgBox(lastMsg); if (mb) card.appendChild(mb);
  }

  // Passwort-Feld mit Auge zum Ein-/Ausblenden
  function pwField(ph, ac) {
    var input = h('input', { type: 'password', placeholder: ph, autocomplete: ac, style: inputCss() + ';margin-bottom:0;padding-right:42px' });
    var btn = h('button', { type: 'button', 'aria-label': 'Passwort anzeigen', style: 'position:absolute;right:6px;top:50%;transform:translateY(-50%);background:none;border:none;cursor:pointer;font-size:16px;line-height:1;padding:4px;color:#bbb;-webkit-tap-highlight-color:transparent' }, ['👁']);
    btn.addEventListener('click', function () {
      var show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.textContent = show ? '🙈' : '👁';
      btn.setAttribute('aria-label', show ? 'Passwort verbergen' : 'Passwort anzeigen');
    });
    return { wrap: h('div', { style: 'position:relative;margin-bottom:9px' }, [input, btn]), input: input };
  }

  // — Anmelden / Registrieren —
  function renderAuth(card) {
    var tabs = h('div', { style: 'display:flex;gap:6px;margin-bottom:12px;background:rgba(255,255,255,.05);padding:4px;border-radius:10px' },
      [['login', 'Anmelden'], ['register', 'Registrieren']].map(function (t) {
        var on = authMode === t[0];
        return h('button', { style: 'flex:1;padding:7px;border-radius:7px;border:none;cursor:pointer;font-size:12px;font-weight:700;background:' + (on ? 'linear-gradient(135deg,#d97706,#92400e)' : 'transparent') + ';color:' + (on ? '#fff' : '#999'), onclick: function () { authMode = t[0]; lastMsg = null; renderModal(); } }, [t[1]]);
      }));
    card.appendChild(tabs);
    var email = h('input', { type: 'email', placeholder: 'E-Mail', autocomplete: 'email', style: inputCss() });
    var pwf = pwField('Passwort (mind. 6 Zeichen)', authMode === 'register' ? 'new-password' : 'current-password');
    var pw = pwf.input;
    if (lastVals.email) email.value = lastVals.email;
    card.appendChild(email); card.appendChild(pwf.wrap);
    var submit = h('button', { style: primaryBtnCss(busy), onclick: function () {
      if (busy) return; lastVals.email = email.value;
      var e = email.value.trim(), p = pw.value;
      busy = true; setMsg({ ok: true, text: 'Bitte warten…' });
      var modus = authMode;   // gemerkt: das Fenster kann während der Anfrage geschlossen werden
      var op = modus === 'register' ? register(e, p) : login(e, p);
      op.then(function (j) {
        // Der Code zuerst, der Sync danach: Er wird nur dieses eine Mal geliefert. Vorher kam er
        // erst nach syncNow() — scheiterte der Sync, fiel die Kette ins catch und der Code war
        // still verloren; wer in der Wartezeit schloss, verlor ihn ebenso (Hydra AniVault 20.12., F1).
        if (modus === 'register' && j.recoveryCode) { busy = false; codeAnzeigen(j.recoveryCode, 'Konto erstellt'); return; }
        return syncNow({}).then(function () { return null; }, function (f) { return f; }).then(function (f) {
          busy = false;
          view = 'account'; lastMsg = f ? { ok: false, text: 'Angemeldet, aber noch nicht synchronisiert: ' + f.message } : { ok: true, text: 'Angemeldet & synchronisiert ✓' }; renderModal(); refreshStatusLine();
        });
      }).catch(function (err) { busy = false; setMsg({ ok: false, text: err.message }); });
    } }, [busy ? 'Bitte warten…' : (authMode === 'login' ? 'Anmelden' : 'Konto erstellen')]);
    pw.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit.click(); });
    card.appendChild(submit);
    if (authMode === 'login')
      card.appendChild(h('button', { style: 'width:100%;margin-top:9px;background:none;border:none;cursor:pointer;font-size:11px;font-weight:600;color:#fca5a5', onclick: function () { view = 'forgot'; forgotMode = 'code'; lastMsg = null; emailSent = false; renderModal(); } }, ['Passwort vergessen?']));
    var mb = msgBox(lastMsg); if (mb) card.appendChild(mb);
  }

  // ───── Wiederherstellungs-Code zeigen und sichern ─────
  // Zustand in Variablen, nicht im DOM: renderModal baut die Karte bei jeder Meldung neu.
  var recoveryCodeShown = null, recoveryStand = 'Konto erstellt', codeGesichert = false, frageZiel = 'weiter';
  // Feste Linien-Symbole (kein Nutzertext, darum innerHTML unbedenklich)
  var SYMBOL = {
    kopieren: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>',
    datei: '<path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/>',
    teilen: '<circle cx="18" cy="5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="m8.2 10.8 7.6-4.4M8.2 13.2l7.6 4.4"/>'
  };
  function symbol(name) {
    var s = document.createElement('span');
    s.setAttribute('aria-hidden', 'true');
    s.style.cssText = 'display:block;color:#f5c96b;line-height:0';
    s.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + SYMBOL[name] + '</svg>';
    return s;
  }
  // Zeigt den Code — auch wenn das Fenster in der Wartezeit geschlossen wurde: dann geht es
  // wieder auf. Danach läuft der erste Sync im Hintergrund; sein Ausgang steht in codeSyncStand.
  var codeSyncStand = 'laeuft', codeSyncFehler = null;
  function codeAnzeigen(code, stand) {
    if (!elModal) { modalAufbauen(); emailSent = false; }
    recoveryCodeShown = code; recoveryStand = stand; codeGesichert = false; view = 'recovery'; lastMsg = null; renderModal();
    refreshStatusLine();
    codeSyncStand = 'laeuft'; codeSyncFehler = null;
    syncNow({}).then(function () { codeSyncStand = 'ok'; }, function (f) { codeSyncStand = 'fehler'; codeSyncFehler = f; }).then(function () {
      refreshStatusLine();
      // Steht schon die Kontoansicht mit „wird synchronisiert“, die Meldung nachziehen
      if (elModal && view === 'account' && lastMsg && lastMsg.syncWartet) { lastMsg = syncMeldung(); renderModal(); }
    });
  }
  function syncMeldung() {
    if (codeSyncStand === 'ok') return { ok: true, text: 'Cloud-Sync ist aktiv ✓' };
    if (codeSyncStand === 'fehler') return { ok: false, text: 'Angemeldet, aber noch nicht synchronisiert: ' + (codeSyncFehler && codeSyncFehler.message || 'unbekannter Fehler') };
    return { ok: true, text: 'Wird synchronisiert…', syncWartet: true };
  }
  function codeVerlassen(ziel) {
    recoveryCodeShown = null;
    if (ziel === 'schliessen') { closeModal(null, true); refreshStatusLine(); return; }
    view = 'account'; lastMsg = syncMeldung(); renderModal(); refreshStatusLine();
  }
  // Für den Update-Knopf (js/update.js): statt neu zu laden zurück zum Code, mit Hinweis im Fenster
  function zumCode() {
    if (!codeUngesichert()) return false;
    view = 'recovery'; setMsg({ ok: false, text: 'Sichere zuerst deinen Code, dann aktualisieren.' });
    return true;
  }
  function renderRecovery(card) {
    var CS = window.CodeSichern, code = recoveryCodeShown || '', opt = { email: getEmail() || '', app: 'Hon Bücher Tracker' };
    card.appendChild(h('div', { style: 'font-size:12px;color:#34d399;font-weight:700;margin-bottom:6px' }, ['✓ ' + recoveryStand]));
    card.appendChild(h('div', { style: 'font-size:11.5px;color:#ddd;line-height:1.5;margin-bottom:10px' }, ['Mit diesem Code setzt du dein Passwort zurück, falls du es vergisst. Du siehst ihn nur dieses eine Mal — sichere ihn jetzt.']));
    card.appendChild(h('div', { 'class': 'c-code', style: 'font-family:monospace;font-size:20px;font-weight:800;letter-spacing:3px;text-align:center;padding:14px;border-radius:11px;background:rgba(255,255,255,.06);border:1px dashed rgba(245,201,107,.5);color:#fff;user-select:all;-webkit-user-select:all' }, [code]));
    var knopfCss = 'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;min-height:64px;padding:8px 4px;border-radius:10px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.05);color:#f6efe6;cursor:pointer;font-size:12px;font-weight:700;font-family:inherit';
    var aktionen = [['kopieren', 'Kopieren'], ['datei', 'Als Datei']];
    if (CS && CS.teilenMoeglich()) aktionen.push(['teilen', 'Teilen']);
    card.appendChild(h('div', { style: 'display:grid;grid-template-columns:repeat(' + aktionen.length + ',minmax(0,1fr));gap:8px;margin-top:12px' }, aktionen.map(function (a) {
      return h('button', { type: 'button', 'class': 'c-akt', 'data-akt': a[0], style: knopfCss, onclick: function () {
        if (!CS) { setMsg({ ok: false, text: 'Markiere den Code und kopiere ihn von Hand.' }); return; }
        if (a[0] === 'kopieren') CS.kopieren(code).then(function (ok) { setMsg(ok ? { ok: true, text: 'Code kopiert. Füg ihn jetzt an einem sicheren Ort ein.' } : { ok: false, text: 'Kopieren hat nicht geklappt. Markiere den Code und kopiere ihn von Hand.' }); });
        // Ein Download meldet der Seite keinen Erfolg (iOS-Home-Bildschirm-Apps schon gar nicht) → Haken bleibt bei der Person
        else if (a[0] === 'datei') setMsg(CS.dateiSpeichern(code, opt) ? { ok: true, text: 'Datei prüfen, dann den Haken setzen.' } : { ok: false, text: 'Speichern hat nicht geklappt.' });
        else CS.teilen(code, opt).then(function (r) { if (r === 'ok') { codeGesichert = true; renderModal(); } else if (r === 'nein') setMsg({ ok: false, text: 'Teilen hat nicht geklappt.' }); });
      } }, [symbol(a[0]), a[1]]);
    })));
    var haken = h('input', { type: 'checkbox', 'class': 'c-gesichert', style: 'width:20px;height:20px;margin:0;accent-color:#d97706;flex:none' });
    haken.checked = codeGesichert;
    haken.addEventListener('change', function () { codeGesichert = haken.checked; });
    card.appendChild(h('label', { style: 'display:flex;align-items:center;gap:10px;min-height:44px;margin-top:10px;font-size:12.5px;color:#f6efe6;cursor:pointer' }, [haken, 'Ich habe den Code gesichert']));
    card.appendChild(h('button', { type: 'button', 'class': 'c-fertig', style: primaryBtnCss(false) + ';margin-top:6px', onclick: function () {
      if (codeGesichert) codeVerlassen('weiter'); else { frageZiel = 'weiter'; view = 'recovery-frage'; renderModal(); }
    } }, ['Fertig']));
    var mb = msgBox(lastMsg); if (mb) card.appendChild(mb);
  }
  function renderRecoveryFrage(card) {
    card.appendChild(h('div', { style: 'font-size:14px;font-weight:800;color:#f6efe6;margin:4px 0 8px' }, ['Ohne Sicherung schließen?']));
    card.appendChild(h('div', { style: 'font-size:12px;color:#ddd;line-height:1.5' }, ['Du siehst den Code danach nie wieder. Ohne ihn kann dich ein vergessenes Passwort aus dem Konto aussperren.']));
    card.appendChild(h('button', { type: 'button', 'class': 'c-zurueck', style: primaryBtnCss(false) + ';margin-top:14px', onclick: function () { view = 'recovery'; lastMsg = null; renderModal(); } }, ['Zurück zum Code']));
    card.appendChild(h('button', { type: 'button', 'class': 'c-trotzdem', style: btnCss('rgba(255,255,255,.2)', 'transparent', '#ccc', false) + ';width:100%;margin-top:8px;padding:11px', onclick: function () { codeVerlassen(frageZiel); } }, ['Trotzdem schließen']));
  }

  // — Passwort vergessen —
  function renderForgot(card) {
    var tabs = h('div', { style: 'display:flex;gap:6px;margin-bottom:12px;background:rgba(255,255,255,.05);padding:4px;border-radius:10px' },
      [['code', 'Mit Code'], ['email', 'Per E-Mail']].map(function (t) {
        var on = forgotMode === t[0];
        return h('button', { style: 'flex:1;padding:7px;border-radius:7px;border:none;cursor:pointer;font-size:11.5px;font-weight:700;background:' + (on ? 'linear-gradient(135deg,#d97706,#92400e)' : 'transparent') + ';color:' + (on ? '#fff' : '#999'), onclick: function () { forgotMode = t[0]; lastMsg = null; emailSent = false; renderModal(); } }, [t[1]]);
      }));
    card.appendChild(tabs);
    var email = h('input', { type: 'email', placeholder: 'E-Mail', autocomplete: 'email', style: inputCss(), value: lastVals.email || '' });
    card.appendChild(email);

    if (forgotMode === 'code') {
      var code = h('input', { type: 'text', placeholder: 'Wiederherstellungs-Code', autocapitalize: 'characters', style: inputCss() });
      var npwf = pwField('Neues Passwort (mind. 6 Zeichen)', 'new-password'); var npw = npwf.input;
      card.appendChild(code); card.appendChild(npwf.wrap);
      card.appendChild(h('button', { style: primaryBtnCss(busy), onclick: function () {
        if (busy) return; busy = true; setMsg({ ok: true, text: 'Prüfe…' });
        recoverWithCode(email.value.trim(), code.value, npw.value).then(function (j) {
          // Wie beim Registrieren: der neue Code zuerst, der Sync danach im Hintergrund.
          if (j.recoveryCode) { busy = false; codeAnzeigen(j.recoveryCode, 'Neues Passwort gesetzt'); return; }
          return syncNow({}).then(function () { return null; }, function (f) { return f; }).then(function (f) {
            busy = false;
            view = 'account'; lastMsg = f ? { ok: false, text: 'Passwort neu gesetzt, aber noch nicht synchronisiert: ' + f.message } : { ok: true, text: 'Passwort neu gesetzt ✓' }; renderModal(); refreshStatusLine();
          });
        }).catch(function (e) { busy = false; setMsg({ ok: false, text: e.message }); });
      } }, ['Passwort zurücksetzen']));
    } else {
      if (!emailSent) {
        card.appendChild(h('button', { style: primaryBtnCss(busy), onclick: function () {
          if (busy) return; busy = true; setMsg({ ok: true, text: 'Sende Code…' });
          requestEmailReset(email.value.trim()).then(function (r) {
            busy = false; lastVals.email = email.value.trim();
            if (r && r.mailReady === false) setMsg({ ok: false, text: 'E-Mail-Versand ist nicht aktiviert. Bitte nutze den Wiederherstellungs-Code.' });
            else { emailSent = true; setMsg({ ok: true, text: 'Falls die E-Mail existiert, ist ein 6-stelliger Code unterwegs. Kommt keiner an, nimm deinen Wiederherstellungs-Code.' }); }
          }).catch(function (e) { busy = false; setMsg({ ok: false, text: e.message }); });
        } }, ['Code per E-Mail senden']));
      } else {
        var ecode = h('input', { type: 'text', inputmode: 'numeric', placeholder: '6-stelliger Code', style: inputCss() });
        var enpwf = pwField('Neues Passwort (mind. 6 Zeichen)', 'new-password'); var enpw = enpwf.input;
        card.appendChild(ecode); card.appendChild(enpwf.wrap);
        card.appendChild(h('button', { style: primaryBtnCss(busy), onclick: function () {
          if (busy) return; busy = true; setMsg({ ok: true, text: 'Prüfe…' });
          resetWithEmailCode(email.value.trim(), ecode.value, enpw.value).then(function (j) {
            // Der Server ersetzt beim Zurücksetzen auch den Wiederherstellungs-Code. Früher
            // wurde der neue hier nie gezeigt — der alte galt nicht mehr, ohne dass man es merkte
            // (Hydra Zoa 19.12.2026, Q9). Darum wie beim Weg „Mit Code“ anzeigen — zuerst, Sync danach.
            if (j && j.recoveryCode) { busy = false; codeAnzeigen(j.recoveryCode, 'Neues Passwort gesetzt'); return; }
            return syncNow({}).then(function () { return null; }, function (f) { return f; }).then(function (f) {
              busy = false; view = 'account';
              lastMsg = f ? { ok: false, text: 'Passwort neu gesetzt, aber noch nicht synchronisiert: ' + f.message } : { ok: true, text: 'Passwort neu gesetzt ✓' };
              renderModal(); refreshStatusLine();
            });
          }).catch(function (e) { busy = false; setMsg({ ok: false, text: e.message }); });
        } }, ['Passwort zurücksetzen']));
      }
    }
    card.appendChild(h('button', { style: 'width:100%;margin-top:9px;background:none;border:none;color:#fca5a5;cursor:pointer;font-size:11px;font-weight:600', onclick: function () { view = 'auth'; lastMsg = null; renderModal(); } }, ['← Zurück zur Anmeldung']));
    var mb = msgBox(lastMsg); if (mb) card.appendChild(mb);
  }

  var lastVals = {};

  // ───── Styles ─────
  // z-index 100065: über dem Update-Banner (100060). Vorher lag das Banner darüber und fing im
  // Querformat die Tipps auf „Konto erstellen“ ab — im Code-Fenster auch auf Haken und „Fertig“.
  // Unter „Was ist neu“ und den Glas-Ebenen (100070+, nehmen keine Tipps an).
  function overlayCss() { return 'position:fixed;inset:0;z-index:100065;background:rgba(10,7,5,.66);-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:16px;-webkit-tap-highlight-color:transparent'; }
  function cardCss() { return 'position:relative;width:100%;max-width:340px;max-height:88vh;overflow:auto;background:rgba(28,21,16,.98);border:1px solid rgba(245,201,107,.28);border-radius:16px;padding:18px;box-shadow:0 24px 64px rgba(0,0,0,.6);font-family:var(--font-ui,system-ui,sans-serif)'; }
  function inputCss() { return 'width:100%;box-sizing:border-box;margin-bottom:9px;padding:11px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.05);color:#fff;font-size:13px;font-family:inherit;outline:none'; }
  function primaryBtnCss(b) { return 'width:100%;padding:11px;border-radius:11px;border:none;background:' + (b ? '#444' : 'linear-gradient(135deg,#d97706,#92400e)') + ';color:#fff;cursor:' + (b ? 'default' : 'pointer') + ';font-size:13px;font-weight:800;font-family:inherit'; }
  function btnCss(bd, bg, col, b) { return 'flex:1;padding:9px;border-radius:10px;border:1px solid ' + bd + ';background:' + bg + ';color:' + col + ';cursor:' + (b ? 'default' : 'pointer') + ';font-size:12px;font-weight:700;font-family:inherit'; }

  // ───── Auto-Sync-Lebenszyklus ─────
  function start() {
    if (started) return; started = true;
    try { lastSyncAt = parseInt(lsGet('bk_cloud_lastsync') || '0', 10) || 0; } catch (e) {}
    refreshStatusLine();
    if (isLoggedIn()) {
      abgleichen();
    }
    setInterval(function () {
      // Scheiterte der Start-Abgleich, wird er hier WIEDERHOLT statt einfach zu
      // pushen. Vorher rief das Intervall trotz des Namens POLL_MS nur scheduledPush() —
      // ein offline gestarteter Tab schob seinen ungeprüften Stand in die Cloud,
      // sobald das Netz zurückkam.
      if (isLoggedIn() && !erstSyncOk && !leseFehler) {
        abgleichen();
        refreshStatusLine();
        return;
      }
      // Regelmäßig abholen, was andere Geräte eingetragen haben (siehe PULL_MS).
      if (isLoggedIn() && erstSyncOk && !leseFehler && abholenFaellig()) {
        abgleichen().then(refreshStatusLine);
        return;
      }
      scheduledPush();
      refreshStatusLine();
    }, POLL_MS);
    document.addEventListener('visibilitychange', function () {
      if (!isLoggedIn() || !erstSyncOk || leseFehler) return;
      if (document.visibilityState === 'hidden') {
        // Beim Wegwechseln nur abgleichen, wenn es etwas hochzuladen gibt —
        // auch hier erst abholen und zusammenführen, nie blind überschreiben.
        if (lightHash() !== lastHash) abgleichen();
      } else {
        // Zurück im Vordergrund: sofort holen, was andere Geräte inzwischen geändert haben.
        abgleichen().then(refreshStatusLine);
      }
    });
  }

  // ───── Export ─────
  global.BKCloud = {
    openModal: openModal, closeModal: closeModal, codeUngesichert: codeUngesichert, zumCode: zumCode,
    isLoggedIn: isLoggedIn, getEmail: getEmail, logout: logout,
    wipe: wipe,
    syncNow: syncNow, statusText: statusText, refreshStatusLine: refreshStatusLine,
    start: start
  };

  // Auto-Sync erst starten, wenn der IndexedDB-Speicher geladen ist — sonst würde der erste
  // Push eine noch leere Sammlung hochladen und die Cloud-Daten überschreiben (Datenverlust!).
  function boot() {
    var ready = (global.HonStore && global.HonStore.ready) ? global.HonStore.ready : Promise.resolve();
    ready.then(start, start);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})(window);

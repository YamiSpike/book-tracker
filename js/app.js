/* ============================================================
   Hon 本 · Bücher Tracker — App-Logik
   Suche: Google Books API (kein Key nötig)
   Sammlung: localStorage 'bk_books' → Cloud-Sync via js/cloud.js
   Empfehlungen: Profil aus Genres/Autor·innen/Bewertungen der Sammlung
   ============================================================ */
(function () {
  'use strict';

  // Interner Werkzeugkasten für die ausgelagerten Teilmodule (js/app-*.js).
  // Befüllt wird er am Ende dieser Datei; dort steht auch, wer was braucht.
  // Kein Build-Schritt, keine ES-Module — die Teilmodule sind klassische
  // <script src>-Dateien, die nach app.js geladen werden. Weil app.js erst bei
  // DOMContentLoaded startet (also nach ALLEN Skripten), ist die Reihenfolge
  // zwischen den Teilmodulen untereinander unkritisch.
  var HIntern = window.HonIntern = window.HonIntern || {};

  var LS_BOOKS = 'bk_books', LS_SETTINGS = 'bk_settings';
  var GB = 'https://www.googleapis.com/books/v1/volumes';

  // ───── Storage ─────
  // Performance: Bücher werden EINMAL geparst und im RAM gehalten (bei 10.000+ Einträgen
  // ist wiederholtes JSON.parse der Haupt-Bremsklotz). Cache wird bei jeder Schreib-/Sync-Aktion invalidiert.
  var _booksCache = null, _byId = null, _libCache = null, _keySet = null;
  // Bücher werden von js/store.js gehalten (IndexedDB, mit localStorage-Fallback).
  // getRaw()/setRaw() sind synchron (RAM-Spiegel) — die Persistenz läuft async im Hintergrund.
  function booksRaw() {
    if (window.HonStore) return window.HonStore.getRaw();
    try { return localStorage.getItem(LS_BOOKS) || '[]'; } catch (e) { return '[]'; }
  }
  function loadBooks() {
    if (_booksCache) return _booksCache;
    try { var a = JSON.parse(booksRaw()); _booksCache = Array.isArray(a) ? a : []; }
    catch (e) { _booksCache = []; }
    return _booksCache;
  }
  function invalidateBooks() { _booksCache = null; _byId = null; _libCache = null; _keySet = null; }
  // bookKey-Set der Sammlung (gecacht) — schnelle „schon vorhanden?"-Prüfung bei Suchergebnissen
  function libKeySet() {
    if (_keySet) return _keySet;
    _keySet = Object.create(null);
    lib().forEach(function (x) { _keySet[bookKey(x)] = 1; });
    return _keySet;
  }
  // Zeitstempel für eine Änderung: nie älter als der vorhandene. Ging die Uhr des Geräts einmal vor,
  // verlor sonst jede spätere Änderung beim Abgleich gegen ihren eigenen alten Stand. Und nie älter als
  // das letzte „Alles löschen" (bk_wipe), sonst gälte das neue Buch als mitgelöscht.
  function stempel(b) {
    var marke = 0;
    try { marke = Number(localStorage.getItem('bk_wipe')) || 0; } catch (e) {}
    return Math.max(Date.now(), (Number(b && b.updatedAt) || 0) + 1, marke + 1);
  }
  function saveBooks(list) {
    // Geteilte Sammlung eines Freundes: nichts davon darf in die eigene
    if (sharedData) { toast('👀 Nur-Lese-Ansicht — Änderungen sind hier deaktiviert.'); return false; }
    _booksCache = list; _byId = null; _libCache = null; _keySet = null;
    try {
      var str = JSON.stringify(list);
      if (window.HonStore) { window.HonStore.setRaw(str); }
      else { localStorage.setItem(LS_BOOKS, str); }
      return true;
    } catch (e) {
      // Nur ohne HonStore erreichbar; sonst meldet HonStore.beiFehler (unten), was nicht gespeichert wurde
      toast('⚠️ Speicher voll! Bitte Duplikate entfernen (⚙️ Mehr → Duplikate) oder Cloud-Sync nutzen.');
      return false;
    }
  }
  // ID-Index für O(1)-Zugriff statt linearer Suche (findInLib)
  function bookIndex() {
    if (_byId) return _byId;
    _byId = Object.create(null);
    var all = loadBooks();
    for (var i = 0; i < all.length; i++) {
      var b = all[i];
      if (b && b.id && !b.deleted) _byId[b.id] = b;
    }
    return _byId;
  }
  // v1.4: Read-only-Modus für geteilte Sammlungen (?share=…)
  var sharedData = null;

  // aktive Bücher (ohne Lösch-Tombstones, die nur für den Sync existieren) — Ergebnis gecacht
  function lib() {
    if (sharedData) return sharedData;
    if (_libCache) return _libCache;
    // Einträge ohne Titel werden ausgeblendet — nicht gelöscht. Ein solcher Satz ist
    // nicht darstellbar und nicht identifizierbar, und JEDER Render-Pfad greift auf
    // b.title zu (coverHtml, die Warteschlange, Serien, das Detail-Modal). Ein
    // einziger unvollständiger Eintrag riss vorher die ganze Startseite mit
    // („Cannot read properties of undefined (reading 'slice')"). Er bleibt im
    // Speicher, damit ein späterer Abgleich ihn noch reparieren kann.
    _libCache = loadBooks().filter(function (b) { return b && !b.deleted && b.title; });
    return _libCache;
  }

  function loadSettings() {
    try { return JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}') || {}; } catch (e) { return {}; }
  }
  function saveSettings(s) { try { localStorage.setItem(LS_SETTINGS, JSON.stringify(s)); } catch (e) {} }

  // ───── v1.4: Lese-Sessions (Timer) ─────
  var LS_SESSIONS = 'bk_sessions', LS_ACTIVE = 'bk_active_session', LS_ACH = 'bk_achievements';
  function loadSessions() {
    try { var a = JSON.parse(localStorage.getItem(LS_SESSIONS) || '[]'); return Array.isArray(a) ? a : []; }
    catch (e) { return []; }
  }
  function saveSessions(a) { try { localStorage.setItem(LS_SESSIONS, JSON.stringify(a)); } catch (e) {} }

  // Lese-Termine je Buch (für Challenge + Re-Read): readDates = [ts, ...]
  function readDatesOf(b) {
    if (Array.isArray(b.readDates) && b.readDates.length) return b.readDates;
    return b.finishedAt ? [b.finishedAt] : [];
  }

  // ───── Helfer ─────
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  // Alle Meldungen teilen sich ein Feld. Eine Warnung vor Datenverlust darf dabei nicht untergehen:
  // Verdrängt sie eine andere Meldung, kommt sie danach zurück.
  var toastTimer = null, offeneWarnung = '';
  function toast(msg, ms, istWarnung) {
    var t = $('toast'); if (!t) return;
    if (istWarnung) offeneWarnung = msg;
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      if (offeneWarnung && offeneWarnung !== msg) { toast(offeneWarnung, 9000, true); return; }
      offeneWarnung = ''; t.hidden = true;
    }, ms || 2200);
  }
  function starsTxt(r) {
    r = r || 0; var s = '';
    for (var i = 1; i <= 5; i++) s += i <= r ? '★' : '☆';
    return s;
  }
  var STATUS_LBL = { read: '✓ Gelesen', reading: '📖 Lese gerade', want: '🔖 Will lesen', dnf: '🚫 Abgebrochen' };
  var FORMAT_LBL = { print: '📕 Print', ebook: '📱 E-Book', audio: '🎧 Hörbuch' };

  // ───── Buchreihen-Erkennung (aus dem Titel) ─────
  function seriesOf(b) {
    var t = b.title || '';
    var m = t.match(/^(.*?)[\s:–—-]*(?:Band|Bd\.?|Vol\.?|Volume|Teil|Tome|#)\s*(\d+)/i);
    if (m && m[1].trim().length > 1) return { name: m[1].trim().replace(/[.,:;·–—-]+\s*$/, ''), num: parseInt(m[2], 10) };
    m = t.match(/^(.{3,}?)\s+(\d{1,3})$/); // z.B. "Naruto 12"
    if (m) return { name: m[1].trim(), num: parseInt(m[2], 10) };
    return null;
  }

  function fmtDate(ts) {
    return ts ? new Date(ts).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '';
  }

  // ───── Google-Books-Normalisierung ─────
  function normVolume(v) {
    var vi = v.volumeInfo || {};
    var img = (vi.imageLinks && (vi.imageLinks.thumbnail || vi.imageLinks.smallThumbnail)) || '';
    if (img) img = img.replace(/^http:/, 'https:');
    var isbn = '';
    (vi.industryIdentifiers || []).forEach(function (x) {
      if (x.type === 'ISBN_13') isbn = x.identifier;
      else if (x.type === 'ISBN_10' && !isbn) isbn = x.identifier;
    });
    return {
      id: v.id,
      title: vi.title || 'Ohne Titel',
      authors: vi.authors || [],
      cover: img,
      year: (vi.publishedDate || '').slice(0, 4),
      pages: vi.pageCount || 0,
      categories: vi.categories || [],
      desc: vi.description || '',
      lang: vi.language || '',
      isbn: isbn,
      publisher: vi.publisher || '',
      gRating: vi.averageRating || 0
    };
  }

  /* v3.2: Google Books hat ein striktes, IP-bezogenes Kontingent (ohne Key).
     Ist es erschöpft, antwortet der Dienst für längere Zeit mit HTTP 429 —
     Wiederholen hilft dann NICHT, es vervielfacht nur die Anfragen und lässt
     die App auf Antworten warten, die ohnehin nicht kommen. Deshalb:
       · Mindestabstand zwischen zwei Google-Anfragen (verhindert das Auslösen),
       · nach einem 429 wird Google für eine Weile übersprungen (Ruhephase).
     Die anderen Quellen (Open Library, DNB, AniList) laufen unbeeinträchtigt
     weiter, dadurch bleiben Ergebnisse vollständig statt in Fehlern zu enden. */
  var GB_ABSTAND = 260;          // ms zwischen zwei Google-Anfragen
  var GB_RUHE = 10 * 60 * 1000;  // nach einem 429 so lange nicht erneut fragen
  var _gbLetzte = 0, _gbSchlange = Promise.resolve(), _gbGesperrtBis = 0;
  function gbAktiv() { return Date.now() >= _gbGesperrtBis; }
  function gbFetch(url) {
    if (!gbAktiv()) return Promise.reject(new Error('Google Books pausiert (Kontingent)'));
    var ergebnis = _gbSchlange.then(function () {
      var warten = Math.max(0, GB_ABSTAND - (Date.now() - _gbLetzte));
      return warten ? new Promise(function (r) { setTimeout(r, warten); }) : null;
    }).then(function () {
      if (!gbAktiv()) throw new Error('Google Books pausiert (Kontingent)');
      _gbLetzte = Date.now();
      return fetch(url).then(function (r) {
        if (r.status === 429) {
          _gbGesperrtBis = Date.now() + GB_RUHE;
          throw new Error('Google Books: Kontingent erschöpft — pausiert');
        }
        if (!r.ok) throw new Error('Google Books nicht erreichbar (' + r.status + ')');
        return r.json();
      });
    });
    // Die Warteschlange selbst darf NIE im Fehlerzustand bleiben, sonst würde eine
    // einzige abgelehnte Anfrage alle nachfolgenden mitreißen.
    _gbSchlange = ergebnis.catch(function () { });
    return ergebnis;
  }

  function gbSearch(q, maxResults) {
    var url = GB + '?q=' + encodeURIComponent(q) + '&maxResults=' + (maxResults || 20) + '&printType=books';
    return gbFetch(url).then(function (j) {
      return (j.items || []).map(normVolume).filter(function (b) { return b.title; });
    });
  }

  // Open Library als zweite Quelle (kein Kontingent-Limit, CORS-frei).
  // Query-Syntax übersetzen: inauthor:"X" → author:"X", subject bleibt.
  function olSearch(q, maxResults) {
    var olq = q.replace(/inauthor:/g, 'author:');
    var url = 'https://openlibrary.org/search.json?q=' + encodeURIComponent(olq)
      + '&limit=' + (maxResults || 20)
      + '&fields=key,title,author_name,first_publish_year,cover_i,number_of_pages_median,subject,language,ratings_average,isbn';
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error('Open Library nicht erreichbar (' + r.status + ')');
      return r.json();
    }).then(function (j) {
      return (j.docs || []).map(function (d) {
        return {
          id: String(d.key || '').replace('/works/', 'ol-'),
          olKey: d.key || '',
          title: d.title || '',
          authors: d.author_name || [],
          cover: d.cover_i ? ('https://covers.openlibrary.org/b/id/' + d.cover_i + '-M.jpg') : '',
          year: d.first_publish_year ? String(d.first_publish_year) : '',
          pages: d.number_of_pages_median || 0,
          categories: (d.subject || []).slice(0, 4),
          desc: '',
          lang: (d.language || [])[0] || '',
          isbn: (d.isbn || [])[0] || '',
          gRating: d.ratings_average ? Math.round(d.ratings_average * 10) / 10 : 0
        };
      }).filter(function (b) { return b.title; });
    });
  }

  // Deutsche Nationalbibliothek (SRU, MARC21-XML) — Pflichtexemplar: JEDES deutsche Buch.
  // Kein Key, kein Kontingent, CORS offen. Cover über den offiziellen MVB-Cover-Dienst.
  function dnbSearch(q, maxResults) {
    var plain = q.replace(/(inauthor|subject|author):/g, '').replace(/"/g, '').trim();
    if (!plain) return Promise.resolve([]);
    var url = 'https://services.dnb.de/sru/dnb?version=1.1&operation=searchRetrieve'
      + '&query=' + encodeURIComponent('WOE="' + plain + '"')
      + '&recordSchema=MARC21-xml&maximumRecords=' + Math.min(maxResults || 15, 15);
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error('DNB nicht erreichbar (' + r.status + ')');
      return r.text();
    }).then(function (xml) {
      var doc = new DOMParser().parseFromString(xml, 'application/xml');
      var recs = doc.getElementsByTagNameNS('http://www.loc.gov/MARC21/slim', 'record');
      var out = [];
      function df(rec, tag, code) {
        var fields = rec.querySelectorAll('datafield[tag="' + tag + '"]');
        var vals = [];
        for (var i = 0; i < fields.length; i++) {
          var sf = fields[i].querySelectorAll('subfield[code="' + code + '"]');
          for (var k = 0; k < sf.length; k++) vals.push(sf[k].textContent.trim());
        }
        return vals;
      }
      for (var i = 0; i < recs.length; i++) {
        var rec = recs[i];
        var title = (df(rec, '245', 'a')[0] || '').replace(/\s*[/:;]\s*$/, '');
        if (!title) continue;
        var sub = (df(rec, '245', 'b')[0] || '').replace(/\s*[/:;]\s*$/, '');
        var ctrl = rec.querySelectorAll('controlfield[tag="001"]');
        var id = 'dnb-' + ((ctrl[0] && ctrl[0].textContent.trim()) || (title + i));
        var isbn = (df(rec, '020', 'a')[0] || '').replace(/[^0-9Xx]/g, '');
        var year = ((df(rec, '264', 'c')[0] || df(rec, '260', 'c')[0] || '').match(/\d{4}/) || [''])[0];
        var pages = parseInt(((df(rec, '300', 'a')[0] || '').match(/\d+/) || ['0'])[0], 10) || 0;
        var authors = df(rec, '100', 'a').concat(df(rec, '700', 'a')).slice(0, 3)
          .map(function (a) { return a.replace(/,\s*$/, '').split(',').reverse().join(' ').trim(); });
        out.push({
          id: id,
          title: sub ? (title + ' — ' + sub) : title,
          authors: authors,
          cover: isbn ? ('https://portal.dnb.de/opac/mvb/cover?isbn=' + isbn) : '',
          year: year,
          pages: pages,
          categories: df(rec, '650', 'a').slice(0, 3),
          desc: '',
          lang: 'de',
          isbn: isbn,
          gRating: 0
        });
      }
      return out;
    });
  }

  // ───── Manga- und Zeitschriften-Quellen (AniList, Jikan, DNB, Verlage) → js/app-quellen.js ─────
  // Weiterleitungen, damit jede Aufrufstelle unten unveraendert bleibt.
  function alRelated() { return HIntern.alRelated.apply(null, arguments); }
  function alSearch() { return HIntern.alSearch.apply(null, arguments); }
  function jikanSearch() { return HIntern.jikanSearch.apply(null, arguments); }
  function searchBooks() { return HIntern.searchBooks.apply(null, arguments); }
  function searchMagazines() { return HIntern.searchMagazines.apply(null, arguments); }
  function searchMangas() { return HIntern.searchMangas.apply(null, arguments); }

  // Titel+Autor-Schlüssel zum Duplikat-Erkennen (gleiche Bücher haben oft mehrere Volume-IDs)
  function bookKey(b) {
    // Defensiv gegen unvollständige Datensätze: ein Grabstein oder ein schlampiger
    // Import hat weder title noch authors. Vorher warf b.authors[0] hier einen
    // TypeError, der die ganze Trefferliste abbrach — für einen Schlüssel, der
    // nur zum Duplikat-Erkennen dient, ist das ein absurd hoher Preis.
    var autor = (Array.isArray(b.authors) && b.authors[0]) || '';
    return (String(b.title || '') + '|' + autor).toLowerCase().replace(/[^a-zäöüß0-9|]/g, '');
  }
  function inLib(b) {
    if (bookIndex()[b.id]) return true;
    return !!libKeySet()[bookKey(b)];
  }
  function findInLib(id) {
    return bookIndex()[id] || null;
  }

  // ───── Sammlung ändern ─────
  // Lese-Tagebuch: Statuswechsel setzt Start-/Enddatum automatisch
  function statusDates(existing, status, now) {
    var p = {};
    if (status === 'reading' && !(existing && existing.startedAt)) p.startedAt = now;
    // v3: gelesen/abgebrochen → raus aus der „Als Nächstes"-Warteschlange,
    // sonst müsste man jeden fertigen Titel von Hand austragen
    if ((status === 'read' || status === 'dnf') && existing && existing.tbrPos > 0) p.tbrPos = 0;
    if (status === 'read') {
      if (!(existing && existing.startedAt)) p.startedAt = now;
      if (!(existing && existing.finishedAt)) p.finishedAt = now;
      var rd = existing ? readDatesOf(existing).slice() : [];
      if (!rd.length) rd.push((existing && existing.finishedAt) || now);
      p.readDates = rd;
    }
    return p;
  }
  function upsertBook(b, status) {
    if (sharedData) { toast('👀 Nur-Lese-Ansicht — Änderungen sind hier deaktiviert.'); return; }
    var all = loadBooks();
    var idx = all.findIndex(function (x) { return x.id === b.id; });
    var now = Date.now();
    if (idx >= 0) {
      var vorher = all[idx];
      var st = status || vorher.status;
      // War der Eintrag ein Grabstein, fehlen ihm Titel, Autor·in und Cover —
      // deleteBooksByIds() streicht sie beim Löschen weg und lässt nur
      // { id, deleted, updatedAt } stehen. Dann muss der frisch aus der Suche
      // stammende Datensatz die Grundlage sein. Sonst entsteht ein sichtbarer
      // Eintrag ohne Titel, und die nächste Suche wirft in bookKey() über
      // b.authors[0] einen TypeError — die Trefferliste bleibt dann leer.
      var basis = vorher.deleted ? Object.assign({}, b, { id: vorher.id }) : vorher;
      all[idx] = Object.assign({}, basis, statusDates(vorher, st, now), { status: st, deleted: false, updatedAt: stempel(vorher) });
    } else {
      var st2 = status || 'read';
      all.push(Object.assign({}, b, statusDates(null, st2, now), { status: st2, rating: 0, note: '', progress: 0, tags: [], quotes: [], addedAt: now, updatedAt: stempel(null) }));
    }
    saveBooks(all);
    refreshAll();
    try { if (window.Glas) window.Glas.blasen(); } catch (e) { /* Zierde */ }
  }
  function patchBook(id, patch) {
    if (sharedData) { toast('👀 Nur-Lese-Ansicht — Änderungen sind hier deaktiviert.'); return; }
    var all = loadBooks();
    var idx = all.findIndex(function (x) { return x.id === id; });
    if (idx < 0) return;
    all[idx] = Object.assign({}, all[idx], patch, { updatedAt: stempel(all[idx]) });
    saveBooks(all);
    refreshAll();
  }
  function removeBook(id) {
    // Tombstone statt echtem Löschen → Löschung überlebt den Multi-Device-Merge
    patchBook(id, { deleted: true });
  }

  // ───── Karten-Rendering ─────
  // Cover-Ausfälle zentral abfangen. Früher hing an jedem <img> ein
  // onerror="…"-Attribut — eine strenge Content-Security-Policy verbietet solche
  // Inline-Handler. 'error' steigt nicht auf, deshalb Capture-Phase.
  var COVER_ERSATZ = {
    buch:   { klasse: 'cover-fallback', innen: '<div class="big">📕</div>' },
    serie:  { klasse: 'cover-fallback', innen: '<div class="big">📚</div>' },
    detail: { klasse: 'cover-fallback', innen: '📕' },
    rollen: { klasse: 'cover-fallback rollen', innen: '📕' }
  };
  document.addEventListener('error', function (e) {
    var img = e.target;
    if (!img || img.tagName !== 'IMG') return;
    var cfg = COVER_ERSATZ[img.getAttribute('data-fallback')];
    if (!cfg || !img.parentNode) return;
    // Dem Service Worker sagen, dass dieses Cover kaputt ist. Er kann das selbst
    // nicht erkennen: <img> lädt no-cors, und eine opaque Antwort verrät ihren
    // Status nicht — auch ein 404 sieht dort aus wie ein Bild. Ohne diese Meldung
    // bliebe die Fehlantwort dauerhaft im Cover-Cache liegen, selbst wenn sich die
    // Quelle längst erholt hat.
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.controller && img.src) {
        navigator.serviceWorker.controller.postMessage({ type: 'COVER_KAPUTT', url: img.src });
      }
    } catch (err) {}
    var d = document.createElement('div');
    d.className = cfg.klasse;
    d.innerHTML = cfg.innen;          // feste Zeichenketten von oben, keine Fremddaten
    img.parentNode.replaceChild(d, img);
  }, true);

  function coverHtml(b) {
    if (b.cover) return '<img class="cover" loading="lazy" width="200" height="300" src="' + esc(b.cover) + '" alt="" data-fallback="buch" />';
    return '<div class="cover-fallback"><div class="big">📕</div><div class="t">' + esc(b.title.slice(0, 46)) + '</div></div>';
  }
  function cardHtml(b, opts) {
    opts = opts || {};
    var own = findInLib(b.id) || (inLib(b) ? b : null);
    var chip = '';
    if (opts.showStatus && own && own.status) {
      chip = '<span class="status-chip ' + esc(own.status) + '">' + esc(STATUS_LBL[own.status] || '') + '</span>';
    }
    var mark = (!opts.showStatus && own) ? '<span class="in-lib" title="In deiner Sammlung">✓</span>' : '';
    var stars = (own && own.rating) ? '<div class="stars">' + starsTxt(own.rating) + '</div>' : '';
    var reason = opts.reason ? '<span class="reco-reason">' + esc(opts.reason) + '</span>' : '';
    // Lese-Fortschritt als Balken auf der Karte
    var prog = '';
    if (own && own.status === 'reading' && own.progress > 0 && (own.pages || 0) > 0) {
      var pct = Math.min(100, Math.round(own.progress / own.pages * 100));
      prog = '<div class="card-progress" title="Seite ' + own.progress + ' von ' + own.pages + '"><i style="width:' + pct + '%"></i><span>' + pct + '%</span></div>';
    }
    var kind = b.kind === 'manga' ? '<span class="kind-chip" title="Manga">🎌</span>'
      : b.kind === 'magazin' ? '<span class="kind-chip" title="Zeitschrift">📰</span>' : '';
    var sel = opts.selectable ? '<span class="sel-check" aria-hidden="true">✓</span>' : '';
    return '<article class="card' + (opts.selectable ? ' selectable' : '') + '" data-id="' + esc(b.id) + '" data-src="' + esc(opts.src || 'lib') + '">'
      + sel + chip + mark + kind + coverHtml(b)
      + reason
      + '<div class="meta"><div class="title">' + esc(b.title) + '</div>'
      + '<div class="author">' + esc(b.authors.join(', ') || '–') + '</div>' + stars + prog + '</div></article>';
  }

  // ───── Tabs ─────
  var currentTab = 'home';
  function switchTab(name) {
    currentTab = name;
    document.querySelectorAll('.tab').forEach(function (t) { t.classList.toggle('active', t.dataset.tab === name); });
    document.querySelectorAll('.view').forEach(function (v) { v.classList.toggle('active', v.id === 'view-' + name); });
    if (name === 'home') renderHome();
    if (name === 'sammlung') renderLib();
    if (name === 'tipps') renderReco(false);
    if (name === 'stats') renderStats();
    try { window.scrollTo({ top: 0 }); } catch (e) {}
  }

  // ───── Start ─────
  function renderHome() {
    var books = lib();
    var read = books.filter(function (b) { return b.status === 'read'; });
    var reading = books.filter(function (b) { return b.status === 'reading'; });
    var pages = read.reduce(function (s, b) { return s + (Number(b.pages) || 0); }, 0);
    var hero = $('homeHero');
    var hour = new Date().getHours();
    var greet = hour < 11 ? 'Guten Morgen' : hour < 18 ? 'Willkommen zurück' : 'Guten Abend';

    // Lese-Challenge: Ring mit Jahresfortschritt
    var goal = parseInt(loadSettings().goal, 10) || 0;
    var yr = new Date().getFullYear();
    // Zählt auch Re-Reads: jeder Lese-Abschluss im laufenden Jahr = 1 Punkt
    var doneThisYear = 0;
    read.forEach(function (b) {
      var rd = readDatesOf(b);
      if (!rd.length && b.addedAt) rd = [b.addedAt];
      rd.forEach(function (ts) { if (new Date(ts).getFullYear() === yr) doneThisYear++; });
    });
    var ringHtml = '';
    if (goal > 0) {
      var pct = Math.min(1, doneThisYear / goal);
      var C = 2 * Math.PI * 34; // Umfang bei r=34
      ringHtml = '<div class="challenge-ring" role="img" aria-label="Lese-Challenge: ' + doneThisYear + ' von ' + goal + ' Büchern">'
        + '<svg viewBox="0 0 80 80"><circle class="ring-bg" cx="40" cy="40" r="34"/>'
        + '<circle class="ring-fg" cx="40" cy="40" r="34" stroke-dasharray="' + C.toFixed(1) + '" stroke-dashoffset="' + (C * (1 - pct)).toFixed(1) + '"/></svg>'
        + '<div class="ring-txt"><b>' + doneThisYear + '</b><span>/' + goal + '</span></div>'
        + '<div class="ring-lbl">🎯 Challenge ' + yr + (doneThisYear >= goal ? ' — geschafft! 🎉' : '') + '</div>'
        + '</div>';
    } else {
      ringHtml = '<button class="btn-ghost ring-set" id="goalSetBtn">🎯 Lese-Ziel für ' + yr + ' setzen</button>';
    }

    hero.innerHTML = '<span class="hero-kanji">本</span>'
      + '<div class="hero-flex"><div class="hero-main">'
      + '<h2>' + greet + ', Leseratte!</h2>'
      + '<p>Deine persönliche Bibliothek — gesichert in der Cloud.</p>'
      + '<div class="hero-stats">'
      + '<div class="hero-stat"><b>' + read.length + '</b><span>gelesen</span></div>'
      + '<div class="hero-stat"><b>' + reading.length + '</b><span>am Lesen</span></div>'
      + '<div class="hero-stat"><b>' + pages.toLocaleString('de-DE') + '</b><span>Seiten</span></div>'
      + '</div></div>'
      + ringHtml + '</div>';
    var gsb = document.getElementById('goalSetBtn');
    if (gsb) gsb.addEventListener('click', function () { switchTab('settings'); var gi = $('setGoal'); if (gi) gi.focus(); });

    // Zitat des Tages (deterministisch pro Tag aus allen gespeicherten Zitaten)
    var allQuotes = [];
    books.forEach(function (b) { (b.quotes || []).forEach(function (q) { allQuotes.push({ q: q.text, from: b.title }); }); });
    var qSec = $('homeQuoteSection');
    if (qSec) {
      if (allQuotes.length) {
        var dayIdx = Math.floor(Date.now() / 86400000) % allQuotes.length;
        var qq = allQuotes[dayIdx];
        qSec.hidden = false;
        $('homeQuote').innerHTML = '<span class="quote-mark">„</span>' + esc(qq.q) + '"'
          + '<div class="quote-src">— aus „' + esc(qq.from) + '"</div>';
      } else qSec.hidden = true;
    }

    $('homeEmpty').hidden = books.length > 0;

    $('homeReadingSection').hidden = reading.length === 0;
    $('homeReading').innerHTML = reading.slice(0, 6).map(function (b) { return cardHtml(b, { showStatus: true }); }).join('');

    renderTbr();

    var recent = books.slice().sort(function (a, b) { return (b.addedAt || 0) - (a.addedAt || 0); }).slice(0, 6);
    $('homeRecentSection').hidden = recent.length === 0;
    $('homeRecent').innerHTML = recent.map(function (b) { return cardHtml(b, { showStatus: true }); }).join('');

    // v1.4: Erscheinungs-Radar — Wunschbücher, die erst in der Zukunft erscheinen
    var radarSec = $('homeRadarSection');
    if (radarSec) {
      var upcoming = books.filter(function (b) {
        return b.status === 'want' && parseInt(b.year, 10) > yr;
      });
      radarSec.hidden = upcoming.length === 0;
      $('homeRadar').innerHTML = upcoming.slice(0, 6).map(function (b) {
        return cardHtml(b, { showStatus: false, reason: '📅 erscheint ' + esc(b.year), src: 'lib' });
      }).join('');
    }

    var tipSec = $('homeTipSection');
    if (books.length > 0 && lastReco.length > 0) {
      tipSec.hidden = false;
      $('homeTip').innerHTML = lastReco.slice(0, 3).map(function (r) { return cardHtml(r.book, { src: 'reco', reason: r.reason }); }).join('');
    } else if (books.length > 0) {
      tipSec.hidden = true;
      // Empfehlungen still im Hintergrund vorwärmen
      buildReco().then(function () { if (currentTab === 'home') renderHome(); }).catch(function () {});
    } else {
      tipSec.hidden = true;
    }
  }

  /* ══ v3-C: „Als Nächstes" — geordnete Lese-Warteschlange ══
     wishPrio war nur ein Ja/Nein-Bit. Bei 800+ Bänden mit Serienlücken ist
     „welcher Band ist als Nächstes dran" die häufigste Frage — die beantwortet
     eine echte Reihenfolge (tbrPos) plus Auto-Vorschlag aus laufenden Reihen.
     Hoch/Runter-Buttons statt Drag&Drop: auf iOS-Safari ist DnD unzuverlässig. */
  function tbrList() {
    return lib().filter(function (b) { return b.tbrPos > 0; })
      .sort(function (a, b) { return a.tbrPos - b.tbrPos; });
  }
  function tbrAdd(id) {
    var cur = tbrList();
    if (cur.some(function (b) { return b.id === id; })) { toast('Steht schon in der Liste.'); return; }
    var max = cur.length ? cur[cur.length - 1].tbrPos : 0;
    patchBook(id, { tbrPos: max + 1 });
  }
  // Positionen nach jeder Änderung wieder auf 1..n normalisieren (EIN saveBooks)
  function tbrReorder(id, dir) {
    var cur = tbrList();
    var i = cur.findIndex(function (b) { return b.id === id; });
    var j = i + dir;
    if (i < 0 || j < 0 || j >= cur.length) return;
    var tmp = cur[i]; cur[i] = cur[j]; cur[j] = tmp;
    var pos = Object.create(null);
    cur.forEach(function (b, n) { pos[b.id] = n + 1; });
    var all = loadBooks();
    for (var k = 0; k < all.length; k++) if (pos[all[k].id]) all[k] = Object.assign({}, all[k], { tbrPos: pos[all[k].id], updatedAt: stempel(all[k]) });
    saveBooks(all);
    renderTbr();
  }
  // Vorschläge: nächster Band jeder Reihe, die gerade gelesen wird, dann ⭐-Wunschtitel
  function tbrSuggest() {
    var books = lib();
    var inList = Object.create(null);
    tbrList().forEach(function (b) { inList[b.id] = 1; });
    var picks = [];
    // 1) Nächster Band einer Reihe, von der du gerade einen Band liest oder gelesen hast
    var readingSeries = Object.create(null);
    books.forEach(function (b) {
      if (b.status !== 'reading' && b.status !== 'read') return;
      var s = seriesOf(b); if (!s) return;
      var k = normTitleKey(s.name);
      if (!readingSeries[k] || s.num > readingSeries[k]) readingSeries[k] = s.num;
    });
    books.forEach(function (b) {
      if (inList[b.id] || b.status === 'read' || b.status === 'reading' || b.status === 'dnf') return;
      var s = seriesOf(b); if (!s) return;
      var k = normTitleKey(s.name);
      if (readingSeries[k] && s.num === readingSeries[k] + 1) picks.push({ b: b, why: '📚 nächster Band' });
    });
    // 2) Wunschtitel mit ⭐-Priorität
    books.forEach(function (b) {
      if (inList[b.id] || picks.some(function (p) { return p.b.id === b.id; })) return;
      if (b.status === 'want' && b.wishPrio) picks.push({ b: b, why: '⭐ Priorität' });
    });
    // 3) Karteileichen: liegt am längsten auf „Will lesen"
    if (picks.length < 5) {
      books.filter(function (b) {
        return b.status === 'want' && !inList[b.id] && !picks.some(function (p) { return p.b.id === b.id; });
      }).sort(function (a, b) { return (a.addedAt || 0) - (b.addedAt || 0); })
        .slice(0, 5 - picks.length)
        .forEach(function (b) { picks.push({ b: b, why: '🕰️ liegt am längsten' }); });
    }
    return picks.slice(0, 8);
  }
  function renderTbr() {
    var sec = $('homeTbrSection'), box = $('homeTbr');
    if (!sec || !box) return;
    var list = tbrList();
    var t = tsundoku();
    // Sektion nur zeigen, wenn es eine Liste gibt ODER es überhaupt Wunschtitel gäbe
    if (!list.length && !t.count) { sec.hidden = true; return; }
    sec.hidden = false;

    var sub = $('tbrSub');
    if (sub) {
      sub.innerHTML = list.length
        ? list.length + ' in der Warteschlange · dein Stapel: <b>' + t.count.toLocaleString('de-DE') + ' Titel</b>'
          + (t.pages ? ' · ' + t.pages.toLocaleString('de-DE') + ' Seiten ≈ <b>' + Math.round(t.hours) + ' Lesestunden</b>' : '')
          + (t.spent ? ' · ' + money(t.spent) + ' investiert' : '')
        : 'Noch leer — tippe auf ✨ Vorschlagen, dann füllt sich die Liste aus deinen Reihen.';
    }
    if (!list.length) {
      box.innerHTML = '<p class="muted" style="font-size:13px">'
        + (t.oldest ? '🕰️ Am längsten unangetastet: <b>' + esc(t.oldest.title.slice(0, 50)) + '</b>'
            + (t.oldest.addedAt ? ' (seit ' + fmtDate(t.oldest.addedAt) + ')' : '') : '')
        + '</p>';
      return;
    }
    box.innerHTML = list.map(function (b, i) {
      var s = seriesOf(b);
      return '<div class="tbr-item" data-tbr="' + esc(b.id) + '">'
        + '<span class="tbr-pos">' + (i + 1) + '</span>'
        + (b.cover ? '<img class="tbr-cover" loading="lazy" width="34" height="50" src="' + esc(b.cover) + '" alt="" />' : '<span class="tbr-cover fallback">📕</span>')
        + '<span class="tbr-meta"><b>' + esc(b.title.slice(0, 60)) + '</b>'
        + '<span class="muted">' + esc((b.authors || [])[0] || '') + (Number(b.pages) > 0 ? ' · ' + Number(b.pages) + ' S.' : '') + (s ? ' · Band ' + s.num : '') + '</span></span>'
        + '<span class="tbr-btns">'
        + '<button class="tbr-b" data-tbrup="' + esc(b.id) + '" aria-label="Nach oben"' + (i === 0 ? ' disabled' : '') + '>▲</button>'
        + '<button class="tbr-b" data-tbrdown="' + esc(b.id) + '" aria-label="Nach unten"' + (i === list.length - 1 ? ' disabled' : '') + '>▼</button>'
        + '<button class="tbr-b danger" data-tbrdel="' + esc(b.id) + '" aria-label="Aus der Liste">✕</button>'
        + '</span></div>';
    }).join('');

    box.querySelectorAll('[data-tbrup]').forEach(function (el) {
      el.addEventListener('click', function (e) { e.stopPropagation(); tbrReorder(el.dataset.tbrup, -1); });
    });
    box.querySelectorAll('[data-tbrdown]').forEach(function (el) {
      el.addEventListener('click', function (e) { e.stopPropagation(); tbrReorder(el.dataset.tbrdown, 1); });
    });
    box.querySelectorAll('[data-tbrdel]').forEach(function (el) {
      el.addEventListener('click', function (e) {
        e.stopPropagation();
        patchBook(el.dataset.tbrdel, { tbrPos: 0 });
        toast('Aus der Liste genommen');
        renderTbr();
      });
    });
    // Klick auf die Zeile öffnet das Buch
    box.querySelectorAll('.tbr-item').forEach(function (el) {
      el.addEventListener('click', function () {
        var b = findInLib(el.dataset.tbr);
        if (b) openDetail(b);
      });
    });
  }
  function openTbrSuggest() {
    var picks = tbrSuggest();
    if (!picks.length) {
      toast('✨ Nichts zu ergänzen — markiere Wunschtitel mit ⭐ oder lies eine Reihe weiter.');
      return;
    }
    var m = document.createElement('div');
    m.className = 'admin-modal';
    m.innerHTML = '<div class="admin-card"><div class="admin-head">✨ Als Nächstes vorschlagen</div>'
      + '<p class="admin-sub">Antippen zum Auswählen — ausgewählte Titel kommen ans Ende deiner Liste.</p>'
      + '<div class="tbr-suggest">' + picks.map(function (p) {
          return '<label class="tbr-sug"><input type="checkbox" checked data-sug="' + esc(p.b.id) + '" />'
            + '<span><b>' + esc(p.b.title.slice(0, 52)) + '</b><span class="muted"> ' + p.why + '</span></span></label>';
        }).join('') + '</div>'
      + '<div class="admin-btns"><button class="btn-primary" id="sugOk">Übernehmen</button>'
      + '<button class="btn-ghost" id="sugCancel">Abbrechen</button></div></div>';
    document.body.appendChild(m);
    m.addEventListener('click', function (e) { if (e.target === m) m.remove(); });
    m.querySelector('#sugCancel').addEventListener('click', function () { m.remove(); });
    m.querySelector('#sugOk').addEventListener('click', function () {
      var ids = [];
      m.querySelectorAll('[data-sug]').forEach(function (cb) { if (cb.checked) ids.push(cb.dataset.sug); });
      if (ids.length) {
        // EIN saveBooks für alle — nicht n einzelne patchBook-Schreibvorgänge
        var start = tbrList().length;
        var pos = Object.create(null);
        ids.forEach(function (id, i) { pos[id] = start + i + 1; });
        var all = loadBooks();
        for (var k = 0; k < all.length; k++) if (pos[all[k].id]) all[k] = Object.assign({}, all[k], { tbrPos: pos[all[k].id], updatedAt: stempel(all[k]) });
        saveBooks(all);
        toast('📋 ' + ids.length + ' Titel in die Liste übernommen ✓');
        refreshAll();
      }
      m.remove();
    });
  }

  // ───── Suche ─────
  var lastSearch = [];
  var lastSimilar = [];    // v1.6: „Ähnliche finden"-Ergebnisse im Detail
  var lastRelated = [];    // v3: AniList-Verwandtschaft (Spin-offs, Sequels, Empfehlungen)
  var searchMode = 'buch'; // 'buch' | 'manga' | 'magazin'
  var pendingIssn = '';    // v2.11: per ISSN-Scan vorbefüllte Zeitschrift (für „Manuell erfassen")

  // v2.11: Konfiguration je Suchmodus (Untertitel, Platzhalter, Schnellfilter-Chips)
  var MODE_CFG = {
    buch: {
      sub: 'Titel, Autor·in oder ISBN — 3 Quellen parallel: Google Books · Open Library · Deutsche Nationalbibliothek',
      ph: 'z. B. „Der Herr der Ringe" oder „Haruki Murakami"…',
      chips: [['subject:fiction bestseller', 'Romane'], ['subject:fantasy', 'Fantasy'], ['subject:thriller', 'Thriller'],
        ['subject:science fiction', 'Sci-Fi'], ['subject:biography', 'Biografien'], ['subject:history', 'Geschichte'], ['subject:self-help', 'Ratgeber']]
    },
    manga: {
      sub: 'Titel oder Genre — 3 Quellen: AniList · MyAnimeList (Jikan) · deutsche Verlagsausgaben',
      ph: 'z. B. „One Piece" oder „Junji Ito"…',
      chips: [['One Piece', 'One Piece'], ['action', 'Action'], ['romance', 'Romance'], ['fantasy', 'Fantasy'],
        ['comedy', 'Comedy'], ['slice of life', 'Slice of Life'], ['horror', 'Horror']]
    },
    magazin: {
      sub: 'Titel, Verlag oder ISSN — Google Books (Periodika) · deutsche Zeitschriften-Verlage · DNB (ISSN)',
      ph: 'z. B. „Der Spiegel", „GEO" oder „Landlust"…',
      chips: [['Der Spiegel', 'Spiegel'], ['GEO', 'GEO'], ['Stern', 'Stern'], ['Landlust', 'Landlust'],
        ['National Geographic', 'National Geographic'], ['Computer', 'Computer'], ['LEGO', 'Kinder/Comic']]
    }
  };

  // v2.11: Suchmodus setzen (Untertitel, Platzhalter, Chips, aktiver Mode-Chip) — von
  // Klick-Handler UND ISSN-Scan genutzt, damit beide Wege konsistent bleiben.
  function setSearchMode(mode) {
    if (!MODE_CFG[mode]) return;
    searchMode = mode;
    // Eine vorgemerkte Scan-ISSN gilt nur für den Zeitschriften-Modus — beim
    // Wechsel zu Buch/Manga verwerfen, damit das manuelle Formular später nicht
    // fälschlich als Zeitschrift mit veralteter ISSN vorbelegt wird.
    if (mode !== 'magazin') pendingIssn = '';
    var row = $('searchModeRow');
    if (row) row.querySelectorAll('.mode-chip').forEach(function (x) { x.classList.toggle('active', x.dataset.mode === mode); });
    var sub = $('searchSub'); if (sub) sub.textContent = MODE_CFG[mode].sub;
    var inp = $('searchInput'); if (inp) inp.placeholder = MODE_CFG[mode].ph;
    // Scannen bleibt in jedem Modus möglich (ISBN → Buch/Manga, ISSN/EAN-977 → Zeitschrift)
    var scan = $('scanBtn'); if (scan) scan.style.display = '';
    var qc = $('quickChips');
    if (qc) qc.innerHTML = MODE_CFG[mode].chips.map(function (c) {
      return '<button class="chip" data-q="' + esc(c[0]) + '">' + esc(c[1]) + '</button>';
    }).join('');
  }

  function doSearch(q) {
    q = (q || '').trim();
    if (!q) return;
    var grid = $('searchGrid');
    $('searchEmpty').hidden = true;
    grid.innerHTML = '<div class="skeleton-grid"><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div></div>';
    var runner = searchMode === 'manga' ? searchMangas(q, 20)
      : searchMode === 'magazin' ? searchMagazines(q, 20)
        : searchBooks(q, 20);
    runner.then(function (items) {
      // Duplikate (gleicher Titel+Autor) zusammenfassen
      var seen = {}, out = [];
      items.forEach(function (b) { var k = bookKey(b); if (!seen[k]) { seen[k] = 1; out.push(b); } });
      lastSearch = out;
      if (!out.length) {
        grid.innerHTML = '';
        $('searchEmpty').hidden = false;
        $('searchEmpty').innerHTML = '<div class="big">🤷</div><p>Nichts gefunden für „' + esc(q) + '".</p><p class="muted">Versuche einen anderen Titel oder Autor·in.</p>';
        return;
      }
      grid.innerHTML = out.map(function (b) { return cardHtml(b, { src: 'search' }); }).join('');
    }).catch(function (e) {
      grid.innerHTML = '';
      $('searchEmpty').hidden = false;
      $('searchEmpty').innerHTML = '<div class="big">📡</div><p>Suche fehlgeschlagen.</p><p class="muted">' + esc(e.message) + '</p>';
    });
  }

  // ───── Sammlung ─────
  function renderLib() {
    var books = lib();
    $('libBadge').textContent = books.length;
    var st = $('filterStatus').value, ge = $('filterGenre').value, tg = $('filterTag').value, sort = $('sortLib').value;
    var kd = $('filterKind') ? $('filterKind').value : '';
    var vl = $('filterPublisher') ? $('filterPublisher').value : '';
    var lc = $('filterLoc') ? $('filterLoc').value : '';

    // Verlags-Filter-Optionen (v1.5)
    var pubs = {};
    books.forEach(function (b) { if (b.publisher) pubs[b.publisher] = 1; });
    var psel = $('filterPublisher'), pcur = psel ? psel.value : '';
    if (psel) {
      psel.innerHTML = '<option value="">Alle Verlage</option>' + Object.keys(pubs).sort().map(function (p) {
        return '<option value="' + esc(p) + '"' + (p === pcur ? ' selected' : '') + '>🏢 ' + esc(p) + '</option>';
      }).join('');
      psel.style.display = Object.keys(pubs).length ? '' : 'none';
    }
    // Typ-Filter nur zeigen, wenn gemischte Typen (Mangas/Zeitschriften) dabei sind
    var hasSpecial = books.some(function (b) { return b.kind === 'manga' || b.kind === 'magazin'; });
    if ($('filterKind')) $('filterKind').style.display = hasSpecial ? '' : 'none';

    // Genre-Filter-Optionen aktuell halten
    var genres = {};
    books.forEach(function (b) { (b.categories || []).forEach(function (c) { genres[c.split('/')[0].trim()] = 1; }); });
    var sel = $('filterGenre'), cur = sel.value;
    sel.innerHTML = '<option value="">Alle Genres</option>' + Object.keys(genres).sort().map(function (g) {
      return '<option value="' + esc(g) + '"' + (g === cur ? ' selected' : '') + '>' + esc(g) + '</option>';
    }).join('');

    // Regal-/Tag-Filter-Optionen
    var tags = {};
    books.forEach(function (b) { (b.tags || []).forEach(function (t) { tags[t] = 1; }); });
    var tsel = $('filterTag'), tcur = tsel.value;
    tsel.innerHTML = '<option value="">Alle Regale/Tags</option>' + Object.keys(tags).sort().map(function (t) {
      return '<option value="' + esc(t) + '"' + (t === tcur ? ' selected' : '') + '>🏷️ ' + esc(t) + '</option>';
    }).join('');
    tsel.style.display = Object.keys(tags).length ? '' : 'none';

    // v3: Standort-Filter („Wo steht Band 42?") — nur zeigen wenn Standorte vergeben sind
    var locs = {};
    books.forEach(function (b) { if (b.loc) locs[b.loc] = (locs[b.loc] || 0) + 1; });
    var lsel = $('filterLoc'), lcur = lsel ? lsel.value : '';
    var lentCount = books.filter(function (b) { return b.lentTo; }).length;
    if (lsel) {
      lsel.innerHTML = '<option value="">Alle Standorte</option>'
        + Object.keys(locs).sort().map(function (l) {
            return '<option value="' + esc(l) + '"' + (l === lcur ? ' selected' : '') + '>📍 ' + esc(l) + ' (' + locs[l] + ')</option>';
          }).join('')
        + (lentCount ? '<option value="lent"' + (lcur === 'lent' ? ' selected' : '') + '>🤝 Verliehen (' + lentCount + ')</option>' : '')
        + '<option value="none"' + (lcur === 'none' ? ' selected' : '') + '>❔ Ohne Standort</option>';
      lsel.style.display = (Object.keys(locs).length || lentCount) ? '' : 'none';
    }

    // v1.4: Live-Suche in der eigenen Sammlung (Titel, Autor·in, Notizen, Zitate, Tags)
    var q = ($('libSearch') ? $('libSearch').value : '').trim().toLowerCase();
    var out = books.filter(function (b) {
      if (st && b.status !== st) return false;
      if (ge && !(b.categories || []).some(function (c) { return c.split('/')[0].trim() === ge; })) return false;
      if (tg && !(b.tags || []).some(function (t) { return t === tg; })) return false;
      if (kd === 'manga' && b.kind !== 'manga') return false;
      if (kd === 'magazin' && b.kind !== 'magazin') return false;
      if (kd === 'buch' && (b.kind === 'manga' || b.kind === 'magazin')) return false;
      if (vl && b.publisher !== vl) return false;
      if (lc === 'lent' && !b.lentTo) return false;
      if (lc === 'none' && b.loc) return false;
      if (lc && lc !== 'lent' && lc !== 'none' && b.loc !== lc) return false;
      if (q) {
        var hay = (b.title + ' ' + (b.authors || []).join(' ') + ' ' + (b.note || '') + ' '
          + (b.publisher || '') + ' ' + (b.loc || '') + ' ' + (b.lentTo || '') + ' '
          + (b.tags || []).join(' ') + ' ' + (b.quotes || []).map(function (x) { return x.text; }).join(' ')).toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
    out.sort(function (a, b) {
      if (sort === 'title') return a.title.localeCompare(b.title, 'de');
      if (sort === 'author') return (a.authors[0] || '').localeCompare(b.authors[0] || '', 'de');
      if (sort === 'rating') return (b.rating || 0) - (a.rating || 0);
      if (sort === 'publisher') return (a.publisher || 'zzz').localeCompare(b.publisher || 'zzz', 'de');
      if (sort === 'year') return (parseInt(b.year, 10) || 0) - (parseInt(a.year, 10) || 0);
      if (sort === 'pages') return (b.pages || 0) - (a.pages || 0);
      return (b.addedAt || 0) - (a.addedAt || 0);
    });

    // v2.2: Serien-Ansicht — Bände einer Reihe zu einer Kachel zusammenfassen
    var items = out, isSeries = false;
    if (libViewMode === 'series') {
      items = groupIntoSeries(out);
      isSeries = true;
    }

    // Treffer-Zähler (wichtig bei großen Sammlungen)
    var cnt = $('libCount');
    if (cnt) {
      var base = out.length === books.length
        ? books.length.toLocaleString('de-DE') + ' Titel'
        : out.length.toLocaleString('de-DE') + ' von ' + books.length.toLocaleString('de-DE') + ' Titeln';
      if (isSeries) {
        var realSeries = items.filter(function (x) { return x && x.series; }).length;
        cnt.textContent = realSeries.toLocaleString('de-DE') + ' Reihen · ' + base;
      } else cnt.textContent = base;
    }
    // Virtualisiert rendern: nur die erste Charge, Rest per Infinite Scroll (hält das DOM klein → flüssig bei 10.000+)
    libFiltered = items;
    libIsSeries = isSeries;
    libShown = 0;
    var grid = $('libGrid');
    grid.innerHTML = '<div id="libSentinel" style="grid-column:1/-1;height:1px"></div>';
    // disconnect() vor observe(): der Observer hält sonst jeden weggeworfenen Sentinel
    // (ein Node pro Re-Render/Such-Tastendruck) dauerhaft fest → schleichendes Memory-Leak
    if (libObserver) { libObserver.disconnect(); libObserver.observe($('libSentinel')); }
    renderLibChunk();
    $('emptyLib').hidden = books.length > 0;
  }

  // v2.2: Reihen bilden. Bücher mit erkannter Serie → Gruppe; alles andere bleibt als Einzeltitel.
  function groupIntoSeries(list) {
    var groups = Object.create(null), order = [];
    var singles = [];
    list.forEach(function (b) {
      var s = seriesOf(b);
      if (s && b.kind === 'manga') {
        var key = normTitleKey(s.name);
        if (!groups[key]) { groups[key] = { series: true, name: s.name, items: [], cover: '' }; order.push(key); }
        groups[key].items.push(b);
        if (!groups[key].cover && b.cover) groups[key].cover = b.cover;
      } else {
        singles.push(b);
      }
    });
    var out = [];
    order.forEach(function (k) {
      var g = groups[k];
      if (g.items.length < 2) { out.push(g.items[0]); return; } // Einzelband → normale Buchkarte
      // Bände + Lücken berechnen
      var nums = g.items.map(function (b) { var s = seriesOf(b); return s ? s.num : 0; }).filter(function (n) { return n > 0; });
      nums.sort(function (a, b) { return a - b; });
      var max = nums.length ? nums[nums.length - 1] : g.items.length;
      var have = Object.create(null); nums.forEach(function (n) { have[n] = 1; });
      var missing = [];
      for (var n = 1; n <= max; n++) if (!have[n]) missing.push(n);
      g.count = g.items.length;
      g.readCount = g.items.filter(function (b) { return b.status === 'read'; }).length;
      g.missing = missing;
      g.maxBand = max;
      out.push(g);
    });
    // Einzeltitel anhängen
    return out.concat(singles);
  }

  function seriesCardHtml(g) {
    var cover = g.cover
      ? '<img class="cover" loading="lazy" width="200" height="300" src="' + esc(g.cover) + '" alt="" data-fallback="serie" />'
      : '<div class="cover-fallback"><div class="big">📚</div><div class="t">' + esc(g.name.slice(0, 40)) + '</div></div>';
    var missingBadge = g.missing && g.missing.length
      ? '<span class="series-badge missing">' + g.missing.length + ' fehlen</span>'
      : '<span class="series-badge full">komplett</span>';
    return '<article class="card series-card" data-series="' + esc(normTitleKey(g.name)) + '">'
      + '<span class="stack-chip">📚 ' + g.count + '</span>' + missingBadge
      + cover
      + '<div class="meta"><div class="title">' + esc(g.name) + '</div>'
      + '<div class="author">' + g.readCount + ' / ' + g.count + ' gelesen · bis Band ' + g.maxBand + '</div></div></article>';
  }

  // ───── Virtualisiertes Sammlungs-Rendering ─────
  var libFiltered = [], libShown = 0, LIB_BATCH = 48, libObserver = null;
  var libViewMode = 'single', libIsSeries = false; // 'single' | 'series'
  function renderLibChunk() {
    var sentinel = $('libSentinel');
    if (!sentinel) return;
    var end = Math.min(libShown + LIB_BATCH, libFiltered.length);
    var html = '';
    for (var i = libShown; i < end; i++) {
      var it = libFiltered[i];
      html += (it && it.series) ? seriesCardHtml(it) : cardHtml(it, { showStatus: true, selectable: selectMode });
    }
    sentinel.insertAdjacentHTML('beforebegin', html);
    libShown = end;
    // Auswahl-Markierungen nach dem Nachrendern wiederherstellen
    if (selectMode) markSelectedCards();
    if (libShown >= libFiltered.length) sentinel.style.display = 'none';
    else sentinel.style.display = '';
  }
  function loadMoreLib() {
    if (libShown >= libFiltered.length) return;
    renderLibChunk();
    // Auf großen Bildschirmen ggf. mehrere Chargen, bis der Sentinel aus dem Vorlade-Bereich ist
    var s = $('libSentinel');
    if (s && libShown < libFiltered.length) {
      var r = s.getBoundingClientRect();
      if (r.top < window.innerHeight + 700) requestAnimationFrame(loadMoreLib);
    }
  }
  function initLibObserver() {
    if (!('IntersectionObserver' in window)) return;
    libObserver = new IntersectionObserver(function (entries) {
      if (entries.some(function (e) { return e.isIntersecting; })) loadMoreLib();
    }, { rootMargin: '700px 0px' });
  }

  // ───── v1.7: Duplikat-Erkennung & -Verwaltung ─────
  // Verschiedene Apps schreiben denselben Titel unterschiedlich:
  //   „Naruto, Vol. 5" / „Naruto Band 5" / „Naruto 5"  → alle ergeben „naruto 5"
  //   „Kishimoto, Masashi" / „Masashi Kishimoto"       → beide ergeben „kishimoto masashi"
  // Die Bandnummer bleibt erhalten, damit Band 5 und Band 6 NICHT verschmelzen.
  function normTitleKey(t) {
    var s = String(t || '').toLowerCase();
    s = s.replace(/[·:;,\-–—_\/\\|()\[\]{}"'`„“”«»&]/g, ' ');
    s = s.replace(/\b(bd|band|baende|bände|vol|volume|nr|no|teil|tome|ausgabe|issue|chapter|kapitel)\b\.?/g, ' ');
    s = s.replace(/#/g, ' ');
    s = s.replace(/[^a-z0-9äöüß]+/g, ' ');
    return s.replace(/\s+/g, ' ').trim();
  }
  function normAuthorKey(a) {
    var s = String(a || '').toLowerCase().replace(/[^a-zäöüß\s]/g, ' ');
    return s.split(/\s+/).filter(Boolean).sort().join(' ');
  }
  function normIsbnKey(i) {
    var s = String(i || '').replace(/[^0-9Xx]/g, '').toUpperCase();
    return (s.length === 10 || s.length === 13) ? s : '';
  }

  // Union-Find: Einträge, die sich EINEN Schlüssel teilen (ISBN oder Titel[+Autor]),
  // landen in derselben Gruppe — auch wenn nur eine Quelle eine ISBN geliefert hat.
  function findDuplicateGroups(mode) {
    var books = lib();
    var n = books.length;
    var parent = new Array(n);
    for (var i = 0; i < n; i++) parent[i] = i;
    function find(x) { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; }
    function union(a, b) { a = find(a); b = find(b); if (a !== b) parent[b] = a; }

    var byKey = Object.create(null);
    function addKey(k, idx) {
      if (!k) return;
      if (byKey[k] !== undefined) union(byKey[k], idx);
      else byKey[k] = idx;
    }
    for (var j = 0; j < n; j++) {
      var b = books[j];
      var isbn = normIsbnKey(b.isbn);
      var t = normTitleKey(b.title);
      var a = normAuthorKey((b.authors || [])[0]);
      if (isbn) addKey('i:' + isbn, j);
      if (t) {
        // „locker": Titel allein genügt. „streng": Titel + Autor (autorlose Einträge nur per Titel).
        if (mode === 'loose' || !a) addKey('t:' + t, j);
        else addKey('ta:' + t + '|' + a, j);
      }
    }
    var groups = Object.create(null);
    for (var k = 0; k < n; k++) {
      var r = find(k);
      (groups[r] = groups[r] || []).push(books[k]);
    }
    var out = [];
    Object.keys(groups).forEach(function (g) {
      if (groups[g].length > 1) {
        // „Besten" Eintrag zum Behalten zuerst: mit Cover + Bewertung + Fortschritt, dann ältester
        groups[g].sort(function (x, y) {
          var sx = (x.cover ? 4 : 0) + (x.rating ? 2 : 0) + (x.progress ? 1 : 0);
          var sy = (y.cover ? 4 : 0) + (y.rating ? 2 : 0) + (y.progress ? 1 : 0);
          if (sy !== sx) return sy - sx;
          return (x.addedAt || 0) - (y.addedAt || 0);
        });
        out.push(groups[g]);
      }
    });
    return out;
  }

  // Hart löschen wenn keine Cloud aktiv (spart Platz), sonst Tombstone (überlebt Sync)
  function deleteBooksByIds(ids) {
    if (!ids.length) return 0;
    var idSet = Object.create(null);
    ids.forEach(function (id) { idSet[id] = 1; });
    var cloudActive = false;
    // Auch abgemeldet: Hat dieses Gerät je abgeglichen, kämen die Bücher sonst beim nächsten Anmelden zurück
    try { cloudActive = !!(localStorage.getItem('bk_cloud_token') || localStorage.getItem('bk_cloud_lastsync')); } catch (e) {}
    var all = loadBooks(), n = 0, out = [];
    for (var i = 0; i < all.length; i++) {
      var b = all[i];
      if (idSet[b.id] && !b.deleted) {
        n++;
        if (cloudActive) out.push({ id: b.id, deleted: true, updatedAt: stempel(b) });
        // ohne Cloud: Eintrag komplett weglassen
      } else out.push(b);
    }
    return saveBooks(out) ? n : 0;
  }

  function openDupModal() {
    var m = document.createElement('div');
    m.className = 'admin-modal';
    document.body.appendChild(m);
    m.addEventListener('click', function (e) { if (e.target === m) m.remove(); });

    // Beide Modi vorab berechnen, damit du siehst welcher greift
    var strictGroups = findDuplicateGroups('strict');
    var looseGroups = findDuplicateGroups('loose');
    function totalOf(gs) { return gs.reduce(function (s, g) { return s + (g.length - 1); }, 0); }
    var mode = totalOf(strictGroups) > 0 ? 'strict' : 'loose';

    function render() {
      var groups = mode === 'strict' ? strictGroups : looseGroups;
      var total = totalOf(groups);
      var modeRow = '<div class="dup-modes">'
        + '<button class="chip' + (mode === 'strict' ? ' active' : '') + '" data-mode="strict">Streng: Titel + Autor·in (' + totalOf(strictGroups).toLocaleString('de-DE') + ')</button>'
        + '<button class="chip' + (mode === 'loose' ? ' active' : '') + '" data-mode="loose">Locker: nur Titel (' + totalOf(looseGroups).toLocaleString('de-DE') + ')</button>'
        + '</div>';

      if (!groups.length) {
        m.innerHTML = '<div class="admin-card"><div class="admin-head">🧹 Duplikate</div>'
          + modeRow
          + '<p class="admin-sub">In diesem Modus keine Duplikate gefunden. Probier „Locker" — das erkennt auch Titel, die zwei Apps unterschiedlich schreiben.</p>'
          + '<div class="admin-btns"><button class="btn-ghost" id="dupClose">Schließen</button></div></div>';
      } else {
        var preview = groups.slice(0, 40).map(function (g) {
          var keep = g[0], dups = g.slice(1);
          return '<div class="dup-group"><div class="dup-keep">✓ behalten: <b>' + esc(keep.title) + '</b>'
            + (keep.authors && keep.authors[0] ? ' <span class="muted">· ' + esc(keep.authors[0]) + '</span>' : '') + '</div>'
            + '<div class="dup-remove">✕ entfernt: ' + dups.map(function (d) { return esc(d.title); }).slice(0, 3).join(' · ')
            + (dups.length > 3 ? ' … (' + dups.length + ')' : '') + '</div></div>';
        }).join('');
        m.innerHTML = '<div class="admin-card"><div class="admin-head">🧹 Duplikate gefunden</div>'
          + modeRow
          + '<p class="admin-sub"><b>' + groups.length.toLocaleString('de-DE') + '</b> Titel mehrfach vorhanden — insgesamt <b>' + total.toLocaleString('de-DE') + '</b> Duplikate. Je Titel bleibt <b>ein</b> Exemplar (mit Cover/Bewertung/Fortschritt bevorzugt).</p>'
          + '<div class="dup-list">' + preview + (groups.length > 40 ? '<div class="muted" style="padding:8px 0">… und ' + (groups.length - 40).toLocaleString('de-DE') + ' weitere Gruppen</div>' : '') + '</div>'
          + '<div class="admin-btns"><button class="btn-primary" id="dupGo">' + total.toLocaleString('de-DE') + ' Duplikate entfernen</button>'
          + '<button class="btn-ghost" id="dupClose">Abbrechen</button></div></div>';
      }

      m.querySelector('#dupClose').addEventListener('click', function () { m.remove(); });
      m.querySelectorAll('.dup-modes .chip').forEach(function (btn) {
        btn.addEventListener('click', function () { mode = btn.dataset.mode; render(); });
      });
      var go = m.querySelector('#dupGo');
      if (go) go.addEventListener('click', function () {
        // Frisch bilden: Hat ein anderes Fenster inzwischen ein Exemplar gelöscht, wäre sonst auch das letzte weg
        var gs = findDuplicateGroups(mode);
        var ids = [];
        gs.forEach(function (g) { g.slice(1).forEach(function (b) { ids.push(b.id); }); });
        var n = deleteBooksByIds(ids);
        m.remove();
        recoBuiltFor = '';
        refreshAll();
        toast('🧹 ' + n.toLocaleString('de-DE') + ' Duplikate entfernt ✓');
      });
    }
    render();
  }

  // ───── v1.7: Fehlende Cover automatisch nachladen ─────
  var coverAbort = false;
  // Prüft per Bild-Ladung, ob ein Cover unter der URL existiert (kein CORS-Problem bei <img>)
  function coverExists(url) {
    return new Promise(function (resolve) {
      var img = new Image();
      var done = false;
      var t = setTimeout(function () { if (!done) { done = true; resolve(false); } }, 8000);
      img.onload = function () { if (!done) { done = true; clearTimeout(t); resolve(img.naturalWidth > 2 && img.naturalHeight > 2); } };
      img.onerror = function () { if (!done) { done = true; clearTimeout(t); resolve(false); } };
      img.src = url;
    });
  }
  // Titel für die Cover-Suche bereinigen — erkennt deutsche, englische, romaji UND japanische
  // Titel sowie Sonderzeichen. Band-/Ausgabe-Angaben werden entfernt, damit der reine Serientitel
  // gesucht wird (AniList/Google finden das Cover dann über alle Sprachvarianten & Synonyme).
  function coverSearchTitle(b) {
    var orig = String(b.title || '');
    var t = orig;
    // Deko-/Sonderzeichen entfernen, die AniList-Suchen stören (Sterne, Herzen, Kreuze, Tilde …)
    t = t.replace(/[★☆♥♡❤†‡※◆◇▲△●○„“”«»»…~≪≫✦✧♪]/g, ' ');
    // Klammer-Zusätze wie „(Manga)", „[Neuausgabe]", „（完全版）" wegnehmen
    t = t.replace(/[\(\[（【][^\)\]）】]*[\)\]）】]/g, ' ');
    // Ausgaben-/Editions-Zusätze entfernen (deutsch/englisch/japanisch)
    t = t.replace(/\b(?:Massiv|Deluxe|Perfect|Complete|Ultimate|Master|Maximum|Big|Collectors?|Omnibus|Neuausgabe|Gesamtausgabe|Sammelband|Hardcover|Softcover|Digital|完全版|新装版)\b\s*(?:Edition|Ausgabe)?/gi, ' ');
    // evtl. übrig gebliebenes eigenständiges „Edition"/„Ausgabe"
    t = t.replace(/\b(?:Edition|Ausgabe)\b/gi, ' ');
    // „… Band 5", „Vol. 3", „Nr. 12", „#7", „, Vol. 2", „巻", „第X巻" am Ende entfernen
    t = t.replace(/[\s:·,\-–—#]*\b(?:Band|Bd|Vol|Volume|Teil|Tome|Nr|No|Ausgabe|Issue|Chapter|Kapitel)\b\.?\s*\d+.*$/i, '');
    t = t.replace(/\s*第?\s*\d+\s*巻.*$/, '');
    // „Naruto 5" / „ワンピース 3" → Serientitel; nur die reine End-Nummer weg
    t = t.replace(/[\s·\-–—#:]+\d{1,4}\s*$/, '');
    // Mehrfache Trenner/Leerzeichen glätten
    t = t.replace(/[\-–—_]+/g, ' ').replace(/\s+/g, ' ').trim();
    // Zu kurz geworden? Original ohne reine Endnummer nehmen
    if (t.length < 2) t = orig.replace(/[\s#]+\d{1,4}\s*$/, '').trim();
    return t || orig.trim();
  }
  function hasJapanese(s) { return /[぀-ヿ㐀-鿿ｦ-ﾟ]/.test(String(s || '')); }

  // Cover über Buch-Quellen (Open Library ISBN + Titel, dann Google Books mehrsprachig)
  function findBookCover(b) {
    var isbn = (b.isbn || '').replace(/[^0-9Xx]/g, '');
    var chain = Promise.resolve('');
    if (isbn.length >= 10) {
      var url = 'https://covers.openlibrary.org/b/isbn/' + isbn + '-M.jpg?default=false';
      chain = coverExists(url).then(function (ok) { return ok ? ('https://covers.openlibrary.org/b/isbn/' + isbn + '-M.jpg') : ''; });
    }
    return chain.then(function (found) {
      if (found) return found;
      var title = coverSearchTitle(b);
      var q = (title + ' ' + ((b.authors || [])[0] || '')).trim();
      if (!q) return '';
      // Open Library (CORS-frei, kein Kontingent)
      return fetch('https://openlibrary.org/search.json?q=' + encodeURIComponent(q) + '&limit=3&fields=cover_i')
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) {
          var doc = (j && j.docs || []).find(function (d) { return d.cover_i; });
          if (doc) return 'https://covers.openlibrary.org/b/id/' + doc.cover_i + '-M.jpg';
          // Google Books als letzter Versuch (erkennt auch japanische/englische Titel)
          var gq = isbn.length >= 10 ? ('isbn:' + isbn) : q;
          // v3.2: ebenfalls über die Google-Schleuse — der Cover-Nachlader läuft
          // sonst bei jedem Titel ins selbe Kontingent-Limit
          return gbFetch(GB + '?q=' + encodeURIComponent(gq) + '&maxResults=3&printType=books')
            .then(function (j2) {
              var items = (j2 && j2.items) || [];
              for (var i = 0; i < items.length; i++) {
                var il = items[i].volumeInfo && items[i].volumeInfo.imageLinks;
                var c = il && (il.thumbnail || il.smallThumbnail);
                if (c) return c.replace(/^http:/, 'https:');
              }
              return '';
            }).catch(function () { return ''; });
        }).catch(function () { return ''; });
    });
  }

  // Cover für einen MANGA: AniList (findet romaji/englisch/japanisch/Synonyme) → Jikan/MAL → Buch-Quellen
  function findMangaCover(b) {
    var q = coverSearchTitle(b);
    if (!q) return findBookCover(b);
    return alSearch(q, 4).then(function (items) {
      var hit = (items || []).find(function (x) { return x.cover; });
      if (hit) return hit.cover;
      return jikanSearch(q, 4).then(function (items2) {
        var h2 = (items2 || []).find(function (x) { return x.cover; });
        return h2 ? h2.cover : findBookCover(b);
      }).catch(function () { return findBookCover(b); });
    }).catch(function () {
      return jikanSearch(q, 4).then(function (items3) {
        var h3 = (items3 || []).find(function (x) { return x.cover; });
        return h3 ? h3.cover : findBookCover(b);
      }).catch(function () { return findBookCover(b); });
    });
  }

  // Cover-Quelle je nach Typ wählen. Mangas (oder japanische Titel) zuerst über AniList/Jikan.
  function findCover(b) {
    if (b.kind === 'manga' || hasJapanese(b.title)) return findMangaCover(b);
    return findBookCover(b);
  }

  // ───── v2.14: Rate-limitierte Cover-Suche pro SERIE (behebt die 429-Sturm-Ursache) ─────
  // AniList erlaubt ~90 Anfragen/Minute. Bei 800 Bänden parallel → 429-Sturm → nur ~25 % Treffer.
  // Da AniList/MAL pro SERIE ein Cover haben, fragen wir nur EINMAL pro Serie — gedrosselt + mit Retry.
  var _snLast = 0, _snQueue = Promise.resolve();
  function seriesCoverCache() { try { return JSON.parse(localStorage.getItem('bk_series_covers') || '{}') || {}; } catch (e) { return {}; } }
  function saveSeriesCoverCache(c) { try { localStorage.setItem('bk_series_covers', JSON.stringify(c)); } catch (e) {} }

  // Ein gedrosselter AniList-Aufruf (750 ms Mindestabstand) mit 429-Retry; gibt Cover-URL oder '' zurück.
  function alCoverThrottled(title, tries) {
    tries = tries || 0;
    _snQueue = _snQueue.then(function () {
      var wait = Math.max(0, 750 - (nowMs() - _snLast));
      return new Promise(function (res) { setTimeout(res, wait); });
    }).then(function () {
      _snLast = nowMs();
      var gql = 'query($s:String){Page(perPage:5){media(search:$s,type:MANGA,sort:SEARCH_MATCH){coverImage{large extraLarge}}}}';
      return fetch('https://graphql.anilist.co', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ query: gql, variables: { s: title } })
      }).then(function (r) {
        if (r.status === 429) return { retry: true };
        if (!r.ok) return { cover: '' };
        return r.json().then(function (j) {
          var media = (((j.data || {}).Page || {}).media || []);
          for (var i = 0; i < media.length; i++) {
            var ci = media[i].coverImage;
            var c = ci && (ci.extraLarge || ci.large);
            if (c) return { cover: c };
          }
          return { cover: '' };
        });
      }).catch(function () { return { cover: '' }; });
    });
    return _snQueue.then(function (r) {
      if (r && r.retry && tries < 5) {
        return new Promise(function (res) { setTimeout(res, 1500 * (tries + 1)); }).then(function () { return alCoverThrottled(title, tries + 1); });
      }
      return (r && r.cover) || '';
    });
  }
  function nowMs() { try { return Date.now(); } catch (e) { return 0; } }

  // Jikan-Fallback (auch gedrosselt über dieselbe Queue)
  function jikanCoverThrottled(title, tries) {
    tries = tries || 0;
    _snQueue = _snQueue.then(function () {
      var wait = Math.max(0, 900 - (nowMs() - _snLast));
      return new Promise(function (res) { setTimeout(res, wait); });
    }).then(function () {
      _snLast = nowMs();
      return fetch('https://api.jikan.moe/v4/manga?q=' + encodeURIComponent(title) + '&limit=5&sfw=true')
        .then(function (r) {
          if (r.status === 429) return { retry: true };
          if (!r.ok) return { cover: '' };
          return r.json().then(function (j) {
            var d = (j.data || []);
            for (var i = 0; i < d.length; i++) {
              var im = d[i].images && d[i].images.jpg;
              var c = im && (im.large_image_url || im.image_url);
              if (c) return { cover: c };
            }
            return { cover: '' };
          });
        }).catch(function () { return { cover: '' }; });
    });
    return _snQueue.then(function (r) {
      if (r && r.retry && tries < 4) {
        return new Promise(function (res) { setTimeout(res, 2000 * (tries + 1)); }).then(function () { return jikanCoverThrottled(title, tries + 1); });
      }
      return (r && r.cover) || '';
    });
  }
  // Cover gesammelt anwenden (EIN saveBooks pro Block — nicht pro Buch, sonst O(n²) beim Speichern)
  function applyCovers(coverMap) {
    var all = loadBooks(), changed = false;
    for (var i = 0; i < all.length; i++) {
      if (coverMap[all[i].id] && !all[i].cover) {
        all[i] = Object.assign({}, all[i], { cover: coverMap[all[i].id], updatedAt: stempel(all[i]) });
        changed = true;
      }
    }
    if (changed) saveBooks(all);
  }
  // Cover in coverMap auf alle passenden Bücher (per id) anwenden — EIN saveBooks am Ende.
  function applyCoverMapAll(coverMap) {
    var all = loadBooks(), changed = false;
    for (var i = 0; i < all.length; i++) {
      var url = coverMap[all[i].id];
      if (url && !all[i].cover) { all[i] = Object.assign({}, all[i], { cover: url, updatedAt: stempel(all[i]) }); changed = true; }
    }
    if (changed) saveBooks(all);
  }

  // v2.14: Cover-Nachlader gruppiert nach SERIE → nur EINE Suche pro Serie (statt pro Band),
  // gedrosselt + mit 429-Retry + persistentem Serien-Cache. Behebt die niedrige Trefferquote bei großen Manga-Sammlungen.
  function reloadMissingCovers() {
    var missing = lib().filter(function (b) { return !b.cover && (b.isbn || b.title); });
    if (!missing.length) { toast('Alle Einträge haben schon ein Cover ✨'); return; }
    coverAbort = false;

    // Nach Serien-Schlüssel gruppieren (normTitleKey entfernt Band/Vol/Nr → gleiche Serie = ein Schlüssel)
    var groups = Object.create(null), order = [];
    missing.forEach(function (b) {
      var isManga = b.kind === 'manga' || hasJapanese(b.title);
      var stitle = coverSearchTitle(b);
      // normTitleKey entfernt lateinische Füllwörter — bei CJK-Titeln gibt es aber LEER zurück
      // (alle japanischen Titel würden sonst zum selben Key kollabieren!). Fallback: bereinigter Titel.
      var base = normTitleKey(stitle);
      if (!base) base = stitle.toLowerCase().replace(/\s+/g, ' ').trim();
      var key = (isManga ? 'm:' : 'b:') + base;
      if (!groups[key]) { groups[key] = { key: key, title: stitle, isManga: isManga, books: [], anyIsbn: '' }; order.push(key); }
      groups[key].books.push(b);
      if (!groups[key].anyIsbn && b.isbn) groups[key].anyIsbn = b.isbn;
    });
    var totalSeries = order.length, totalBooks = missing.length;
    var cache = seriesCoverCache();

    var m = document.createElement('div');
    m.className = 'admin-modal';
    m.innerHTML = '<div class="admin-card"><div class="admin-head">🖼️ Cover werden geladen…</div>'
      + '<p class="admin-sub" id="coverProg">0 / ' + totalSeries.toLocaleString('de-DE') + ' Reihen · 0 Cover</p>'
      + '<p class="muted" id="coverSub" style="font-size:11px;margin:-6px 0 8px">' + totalBooks.toLocaleString('de-DE') + ' Titel in ' + totalSeries.toLocaleString('de-DE') + ' Reihen — gedrosselt gegen API-Limits</p>'
      + '<div class="cover-bar"><i id="coverBarFill"></i></div>'
      + '<div class="admin-btns"><button class="btn-ghost" id="coverStop">Stopp &amp; speichern</button></div></div>';
    document.body.appendChild(m);
    m.querySelector('#coverStop').addEventListener('click', function () { coverAbort = true; });

    var gi = 0, coversFound = 0, pending = {};
    function flush() { applyCoverMapAll(pending); pending = {}; }
    function upd() {
      var p = m.querySelector('#coverProg'), bar = m.querySelector('#coverBarFill');
      if (p) p.textContent = gi.toLocaleString('de-DE') + ' / ' + totalSeries.toLocaleString('de-DE') + ' Reihen · ' + coversFound.toLocaleString('de-DE') + ' Cover';
      if (bar) bar.style.width = Math.round(gi / totalSeries * 100) + '%';
    }
    function finish() {
      flush(); saveSeriesCoverCache(cache);
      if (m.parentNode) m.remove();
      recoBuiltFor = '';
      refreshAll();
      toast('🖼️ ' + coversFound.toLocaleString('de-DE') + ' Cover ergänzt' + (coverAbort ? ' (abgebrochen)' : '') + ' ✓');
    }
    // Cover für eine Serie beschaffen: Cache → AniList → Jikan → (Buch-Quellen bei ISBN)
    function coverForGroup(g) {
      if (cache[g.key]) return Promise.resolve(cache[g.key]);
      var chain = g.isManga
        ? alCoverThrottled(g.title).then(function (c) { return c || jikanCoverThrottled(g.title); })
        : Promise.resolve('');
      return chain.then(function (c) {
        if (c) return c;
        // Fallback: Buch-Quellen (OL/Google) — nutzt ISBN falls vorhanden, sonst Titel
        return findBookCover({ title: g.title, isbn: g.anyIsbn, authors: (g.books[0] && g.books[0].authors) || [] });
      });
    }
    function step() {
      if (coverAbort || gi >= order.length) { finish(); return; }
      var g = groups[order[gi]];
      coverForGroup(g).then(function (url) {
        if (url) {
          cache[g.key] = url;
          g.books.forEach(function (b) { pending[b.id] = url; coversFound++; });
        }
        gi++;
        upd();
        if (gi % 10 === 0) { flush(); saveSeriesCoverCache(cache); }
        step();
      });
    }
    upd();
    step();
  }

  // DB komplett leeren (mit Sicherheitsabfrage)
  function openResetModal() {
    var m = document.createElement('div');
    m.className = 'admin-modal';
    var cloudActive = false;
    try { cloudActive = !!localStorage.getItem('bk_cloud_token'); } catch (e) {}
    m.innerHTML = '<div class="admin-card"><div class="admin-head">🗑️ Komplette Sammlung löschen</div>'
      + '<p class="admin-sub">Das entfernt <b>alle</b> Bücher, Mangas, Zeitschriften, Notizen, Zitate, Sessions und Erfolge auf diesem Gerät '
      + (cloudActive ? '<b>und in der Cloud</b> (also auf allen Geräten)' : '') + '. Das kann nicht rückgängig gemacht werden.</p>'
      + '<p class="admin-sub">Tippe zum Bestätigen <b>LÖSCHEN</b> ein:</p>'
      + '<input id="resetConfirm" class="admin-input" type="text" autocapitalize="characters" placeholder="LÖSCHEN" />'
      + '<div class="admin-btns"><button class="btn-danger" id="resetGo" disabled>Endgültig löschen</button>'
      + '<button class="btn-ghost" id="resetClose">Abbrechen</button></div></div>';
    document.body.appendChild(m);
    m.addEventListener('click', function (e) { if (e.target === m) m.remove(); });
    m.querySelector('#resetClose').addEventListener('click', function () { m.remove(); });
    var inp = m.querySelector('#resetConfirm'), go = m.querySelector('#resetGo');
    inp.addEventListener('input', function () { go.disabled = inp.value.trim().toUpperCase() !== 'LÖSCHEN'; });
    go.addEventListener('click', function () {
      // Bücher liegen in IndexedDB → über den Store leeren
      if (window.HonStore && window.HonStore.clearBooks) { window.HonStore.clearBooks(); }
      else { try { localStorage.removeItem('bk_books'); } catch (e) {} }
      ['bk_sessions', 'bk_achievements', 'bk_active_session', 'bk_last_reminder', 'bk_search_cache'].forEach(function (k) {
        try { localStorage.removeItem(k); } catch (e) {}
      });
      invalidateBooks();
      m.remove();
      recoBuiltFor = '';
      refreshAll();
      // BKCloud.wipe() setzt den Lösch-Marker und überschreibt die Cloud OHNE vorher zu pullen.
      // (syncNow würde die Daten zuerst wieder hereinmergen — genau das war der Fehler.)
      if (window.BKCloud && window.BKCloud.wipe) {
        window.BKCloud.wipe().then(function () {
          toast(cloudActive ? '🗑️ Sammlung überall gelöscht (auch in der Cloud).' : '🗑️ Sammlung komplett gelöscht.');
        }).catch(function () {
          toast('🗑️ Lokal gelöscht — Cloud konnte nicht erreicht werden, wird beim nächsten Sync geleert.');
        });
      } else {
        toast('🗑️ Sammlung komplett gelöscht.');
      }
    });
  }

  // ───── Empfehlungs-Engine ─────
  var lastReco = [];        // [{book, reason, score}]
  var recoBuiltFor = '';    // Hash der Sammlung, für die Empfehlungen gebaut wurden

  function profileOf(books) {
    // Gewicht: Bewertung (1-5, unbewertet = 3) · gelesen zählt voll, "will lesen" halb
    var cats = {}, auths = {};
    books.forEach(function (b) {
      var w = (b.rating || 3) * (b.status === 'want' ? 0.5 : 1);
      (b.categories || []).forEach(function (c) {
        var g = c.split('/')[0].trim(); if (!g) return;
        cats[g] = (cats[g] || 0) + w;
      });
      (b.authors || []).forEach(function (a) { if (a) auths[a] = (auths[a] || 0) + w; });
    });
    function top(o, n) {
      return Object.keys(o).sort(function (a, b) { return o[b] - o[a]; }).slice(0, n);
    }
    return { cats: top(cats, 3), auths: top(auths, 2), catW: cats, authW: auths };
  }

  function buildReco() {
    var books = lib();
    if (!books.length) { lastReco = []; return Promise.resolve([]); }
    var hash = books.map(function (b) { return b.id + ':' + (b.rating || 0); }).sort().join(',');
    if (hash === recoBuiltFor && lastReco.length) return Promise.resolve(lastReco);

    var p = profileOf(books);
    var queries = [];
    p.auths.forEach(function (a) { queries.push({ q: 'inauthor:"' + a + '"', reason: 'Weil du ' + a + ' liest' }); });
    p.cats.forEach(function (c) { queries.push({ q: 'subject:"' + c + '"', reason: 'Weil du gern „' + c + '" liest' }); });
    // Manga-Profil: Lieblings-Genres deiner Mangas → AniList-Empfehlungen
    var mangas = books.filter(function (b) { return b.kind === 'manga'; });
    if (mangas.length) {
      var mg = {};
      mangas.forEach(function (b) {
        var w = (b.rating || 3);
        (b.categories || []).forEach(function (c) {
          var g = (c.split('/')[1] || '').trim();
          if (g) mg[g] = (mg[g] || 0) + w;
        });
      });
      Object.keys(mg).sort(function (a, b2) { return mg[b2] - mg[a]; }).slice(0, 2).forEach(function (g) {
        queries.push({ q: g, reason: 'Weil du Mangas („' + g + '") liest', manga: true });
      });
    }
    if (!queries.length) {
      // Sammlung ohne Genre-/Autor-Daten → Titel-basiert suchen
      var t = books[0].title.split(' ').slice(0, 3).join(' ');
      queries.push({ q: t, reason: 'Ähnlich wie „' + books[0].title + '"' });
    }

    /* v3.2: Nicht mehr ALLE Anfragen auf einmal. Jede Query fächert intern in
       3 Quellen auf — bei 7 Queries waren das über 40 gleichzeitige Anfragen,
       von denen Google Books praktisch alle mit 429 ablehnte. Mit begrenzter
       Gleichzeitigkeit bleibt die Last niedrig, ohne dass es spürbar länger dauert
       (die kritische Quelle drosselt zusätzlich gbFetch). */
    var GLEICHZEITIG = 3;
    var eingesammelt = [], naechste = 0;
    function arbeiter() {
      if (naechste >= queries.length) return Promise.resolve();
      var Q = queries[naechste++];
      return (Q.manga ? searchMangas(Q.q, 10) : searchBooks(Q.q, 12))
        .then(function (items) {
          eingesammelt.push(items.map(function (b) { return { book: b, reason: Q.reason }; }));
        })
        .catch(function () { eingesammelt.push([]); })
        .then(arbeiter);
    }
    var laufer = [];
    for (var w = 0; w < Math.min(GLEICHZEITIG, queries.length); w++) laufer.push(arbeiter());

    return Promise.all(laufer).then(function () { return eingesammelt; }).then(function (results) {
      var seen = {}, out = [];
      results.forEach(function (list) {
        list.forEach(function (r) {
          var b = r.book, k = bookKey(b);
          if (seen[k] || seen[b.id]) return;
          if (inLib(b)) return;                       // schon in der Sammlung
          if (!b.cover && !b.desc) return;            // zu magere Einträge aussortieren
          seen[k] = 1; seen[b.id] = 1;
          // Score: Genre-/Autor-Übereinstimmung mit Profil + Google-Rating
          var score = b.gRating || 0;
          (b.categories || []).forEach(function (c) { score += (p.catW[c.split('/')[0].trim()] || 0) * 0.4; });
          (b.authors || []).forEach(function (a) { score += (p.authW[a] || 0) * 0.6; });
          out.push({ book: b, reason: r.reason, score: score });
        });
      });
      out.sort(function (a, b) { return b.score - a.score; });
      lastReco = out.slice(0, 18);
      recoBuiltFor = hash;
      return lastReco;
    });
  }

  function renderReco(force) {
    var books = lib();
    var grid = $('recoGrid'), empty = $('recoEmpty'), loading = $('recoLoading');
    if (!books.length) { grid.innerHTML = ''; empty.hidden = false; loading.hidden = true; return; }
    empty.hidden = true;
    if (force) { recoBuiltFor = ''; }
    var p = profileOf(books);
    $('recoSub').textContent = 'Dein Profil: ' + (p.cats.length ? p.cats.join(' · ') : '–')
      + (p.auths.length ? ' — Autor·innen: ' + p.auths.join(', ') : '');
    grid.innerHTML = ''; loading.hidden = false;
    buildReco().then(function (recos) {
      loading.hidden = true;
      if (!recos.length) {
        empty.hidden = false;
        empty.innerHTML = '<div class="big">📡</div><p>Gerade keine Empfehlungen gefunden.</p><p class="muted">Versuche es später erneut.</p>';
        return;
      }
      grid.innerHTML = recos.map(function (r) { return cardHtml(r.book, { src: 'reco', reason: r.reason }); }).join('');
    }).catch(function () {
      loading.hidden = true;
      empty.hidden = false;
      empty.innerHTML = '<div class="big">📡</div><p>Empfehlungen konnten nicht geladen werden.</p>';
    });
  }

  // ───── Statistik, Besitz, Lese-Tempo, Tsundoku → js/app-statistik.js ─────
  // Weiterleitungen, damit jede Aufrufstelle unten unveraendert bleibt.
  function allLocations() { return HIntern.allLocations.apply(null, arguments); }
  function dnfHtml() { return HIntern.dnfHtml.apply(null, arguments); }
  function exportQuoteImage() { return HIntern.exportQuoteImage.apply(null, arguments); }
  function forecastHtml() { return HIntern.forecastHtml.apply(null, arguments); }
  function formatRowHtml() { return HIntern.formatRowHtml.apply(null, arguments); }
  function journalHtml() { return HIntern.journalHtml.apply(null, arguments); }
  function money() { return HIntern.money.apply(null, arguments); }
  function ownershipHtml() { return HIntern.ownershipHtml.apply(null, arguments); }
  function parsePrice() { return HIntern.parsePrice.apply(null, arguments); }
  function quotesHtml() { return HIntern.quotesHtml.apply(null, arguments); }
  function renderStats() { return HIntern.renderStats.apply(null, arguments); }
  function shopLinksHtml() { return HIntern.shopLinksHtml.apply(null, arguments); }
  function tsundoku() { return HIntern.tsundoku.apply(null, arguments); }

  // ───── Detail-Modal ─────
  var modalBook = null, modalStand = '';
  function openDetail(b) {
    modalBook = b;
    var own = findInLib(b.id);
    modalStand = own ? JSON.stringify(own) : '';
    var m = $('modal'), inner = $('modalInner');
    var facts = [];
    if (b.kind === 'manga') {
      facts.push('🎌 Manga');
      if (b.volumes) facts.push(b.volumes + ' Bände');
      if (b.chapters) facts.push(b.chapters + ' Kapitel');
    }
    if (b.kind === 'magazin') {
      facts.push('📰 Zeitschrift');
      if (b.issue) facts.push('Ausgabe ' + b.issue);
      if (b.issn) facts.push('ISSN ' + b.issn);
    }
    if (b.publisher) facts.push('🏢 ' + b.publisher);
    if (own && own.format && FORMAT_LBL[own.format]) facts.push(FORMAT_LBL[own.format]);
    if (b.year) facts.push(b.year);
    if (b.pages) facts.push(b.pages + ' Seiten');
    // Manga-Kategorien heißen „Manga / Genre" → Genre zeigen, nicht dreimal „Manga"
    (b.categories || []).slice(0, 3).forEach(function (c) {
      var parts = c.split('/');
      facts.push((b.kind === 'manga' ? parts[parts.length - 1] : parts[0]).trim());
    });
    if (b.gRating) facts.push('★ ' + b.gRating);
    var ser = seriesOf(b);
    if (ser) facts.push('📚 ' + ser.name + ' · Band ' + ser.num);
    if (own && own.startedAt) facts.push('▶ ' + fmtDate(own.startedAt));
    if (own && own.finishedAt) facts.push('✓ ' + fmtDate(own.finishedAt));
    if (own && own.status === 'dnf' && own.dnfReason) facts.push('🚫 ' + own.dnfReason);

    var statusRow = sharedData ? '' : ['read', 'reading', 'want', 'dnf'].map(function (s) {
      var on = own && own.status === s;
      // „Abgebrochen" nur zeigen, wenn schon in Sammlung (kein Erst-Status)
      if (s === 'dnf' && !own) return '';
      return '<button class="status-btn' + (on ? ' active ' + s : '') + '" data-status="' + s + '">' + STATUS_LBL[s] + '</button>';
    }).join('');
    // v1.4: kontextabhängige Aktionen
    if (own && own.status === 'reading') {
      var act = activeSess();
      statusRow += (act && act.bookId === b.id)
        ? '<button class="status-btn active read" data-timer="stop">■ Session beenden</button>'
        : '<button class="status-btn" data-timer="start">▶ Jetzt lesen</button>';
    }
    if (own && own.status === 'read') {
      var n = readDatesOf(own).length;
      statusRow += '<button class="status-btn" data-reread="1">🔁 Nochmal gelesen' + (n > 1 ? ' (×' + n + ')' : '') + '</button>';
    }
    if (own && own.status === 'want') {
      statusRow += '<button class="status-btn' + (own.wishPrio ? ' active' : '') + '" data-prio="1">' + (own.wishPrio ? '⭐ Hohe Priorität' : '☆ Priorität setzen') + '</button>';
    }
    // v3: in die „Als Nächstes"-Warteschlange (für alles Ungelesene sinnvoll)
    if (own && own.status !== 'read') {
      statusRow += '<button class="status-btn' + (own.tbrPos > 0 ? ' active' : '') + '" data-tbrtoggle="1">'
        + (own.tbrPos > 0 ? '📋 Platz ' + own.tbrPos + ' — entfernen' : '📋 Als Nächstes') + '</button>';
    }

    var stars = '';
    for (var i = 1; i <= 5; i++) {
      stars += '<button class="star' + (own && own.rating >= i ? ' on' : '') + '" data-rate="' + i + '" aria-label="' + i + ' Sterne">' + (own && own.rating >= i ? '★' : '☆') + '</button>';
    }

    inner.innerHTML =
      '<div class="detail-hero">'
      + (b.cover ? '<img width="110" height="165" src="' + esc(b.cover) + '" alt="" data-fallback="detail" />' : '<div class="cover-fallback">📕</div>')
      + '<div class="titles"><h2>' + esc(b.title) + '</h2>'
      + '<div class="author">' + esc(b.authors.join(', ') || 'Unbekannt') + '</div>'
      + '<div class="facts">' + facts.map(function (f) { return '<span class="fact-pill">' + esc(f) + '</span>'; }).join('') + '</div>'
      + (own ? '<button class="btn-ghost cover-load-btn" id="coverLoadBtn" style="margin-top:8px">' + (b.cover ? '🖼️ Anderes Cover suchen' : '🖼️ Cover online laden') + '</button>' : '')
      + '</div></div>'
      + '<div class="detail-actions"><div class="status-btns">' + statusRow
      + (own ? '<button class="status-btn danger" data-remove="1">🗑️ Entfernen</button>' : '')
      + '</div></div>'
      + (own ? '<div class="rate-row" aria-label="Bewertung">' + stars + '</div>'
        + (own.status === 'reading' && (own.pages || 0) > 0
          ? '<div class="progress-edit"><label for="progInput">📖 Aktuelle Seite:</label>'
            + '<input id="progInput" type="number" min="0" max="' + own.pages + '" value="' + (own.progress || 0) + '" inputmode="numeric" />'
            + '<span class="progress-pct">' + Math.min(100, Math.round((own.progress || 0) / own.pages * 100)) + '% von ' + own.pages + '</span></div>'
          : '')
        + forecastHtml(own)
        + formatRowHtml(own)
        + dnfHtml(own)
        + ownershipHtml(own)
        + '<div class="tags-edit"><label for="tagsInput">🏷️ Regale/Tags (Komma-getrennt):</label>'
          + '<input id="tagsInput" type="text" placeholder="z. B. Klassiker, Urlaub 2026" value="' + esc((own.tags || []).join(', ')) + '" /></div>'
        + '<div style="padding:8px 18px 0"><textarea class="note-area" id="noteArea" placeholder="Deine Notizen zu diesem Buch…">' + esc(own.note || '') + '</textarea></div>'
        + quotesHtml(own)
        + journalHtml(own)
        : '')
      + shopLinksHtml(b)
      + '<div class="detail-body">'
      + (b.desc ? '<h3>Beschreibung</h3><div class="desc">' + esc(b.desc.replace(/<[^>]+>/g, ' ')).slice(0, 2200) + '</div>' : '<p class="muted" style="margin-top:14px">Keine Beschreibung verfügbar.</p>')
      + '<div class="similar-block"><button class="btn-ghost" id="similarBtn">🔗 Ähnliche ' + (b.kind === 'manga' ? 'Mangas' : 'Bücher') + ' finden</button><div id="similarGrid" class="grid" style="margin-top:12px"></div></div>'
      // v3: Verwandte Werke — findet Spin-offs/Sequels, die das Titel-Parsing nicht erkennt
      + (b.kind === 'manga'
        ? '<div class="similar-block"><button class="btn-ghost" id="relBtn">🧬 Gehört dazu (Spin-offs &amp; Fortsetzungen)</button><div id="relBox" style="margin-top:12px"></div></div>'
        : '')
      + '</div>';

    m.hidden = false;
    document.body.style.overflow = 'hidden';

    // Status-Buttons
    inner.querySelectorAll('.status-btn[data-status]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var s = btn.dataset.status;
        upsertBook(b, s);
        if (s === 'dnf') {
          // v3: Grund wird jetzt unten per Chips erfasst (auswertbar) — kein prompt() mehr,
          // das auf iOS-PWA ohnehin unschön ist. Seite beim Abbruch aus dem Fortschritt vorbelegen.
          var c0 = findInLib(b.id) || {};
          if (!c0.dnfPage && c0.progress > 0) patchBook(b.id, { dnfPage: c0.progress });
          toast('🚫 Abgebrochen — Grund unten auswählen');
        } else {
          toast(STATUS_LBL[s] + ' — gespeichert ✓');
        }
        openDetail(b); // neu rendern (zeigt jetzt Sterne/Notiz)
      });
    });
    // v1.6: Format
    inner.querySelectorAll('.format-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var cur = findInLib(b.id);
        var f = (cur && cur.format === btn.dataset.format) ? '' : btn.dataset.format;
        patchBook(b.id, { format: f });
        openDetail(b);
      });
    });
    var rm = inner.querySelector('[data-remove]');
    if (rm) rm.addEventListener('click', function () {
      removeBook(b.id);
      toast('Aus der Sammlung entfernt');
      closeDetail();
    });
    // v1.4: Timer / Re-Read / Priorität
    var ts = inner.querySelector('[data-timer]');
    if (ts) ts.addEventListener('click', function () {
      if (ts.dataset.timer === 'stop') stopSession(); else startSession(b.id);
      openDetail(b);
    });
    var rr = inner.querySelector('[data-reread]');
    if (rr) rr.addEventListener('click', function () {
      var cur = findInLib(b.id);
      var rd = readDatesOf(cur).concat([Date.now()]);
      patchBook(b.id, { readDates: rd, finishedAt: Date.now(), progress: 0 });
      toast('🔁 Nochmal gelesen — zählt für die Challenge!');
      checkAchievements();
      openDetail(b);
    });
    // v3: Warteschlangen-Schalter
    var tq = inner.querySelector('[data-tbrtoggle]');
    if (tq) tq.addEventListener('click', function () {
      var cur = findInLib(b.id) || {};
      if (cur.tbrPos > 0) { patchBook(b.id, { tbrPos: 0 }); toast('Aus der Warteschlange genommen'); }
      else { tbrAdd(b.id); toast('📋 In „Als Nächstes" eingereiht ✓'); }
      openDetail(b);
    });
    var pr = inner.querySelector('[data-prio]');
    if (pr) pr.addEventListener('click', function () {
      var cur = findInLib(b.id);
      patchBook(b.id, { wishPrio: !(cur && cur.wishPrio) });
      toast(cur && cur.wishPrio ? 'Priorität entfernt' : '⭐ Hohe Priorität — das Zufallsrad bevorzugt dieses Buch');
      openDetail(b);
    });
    inner.querySelectorAll('.star').forEach(function (st) {
      st.addEventListener('click', function () {
        var r = parseInt(st.dataset.rate, 10);
        var cur = findInLib(b.id);
        patchBook(b.id, { rating: (cur && cur.rating === r) ? 0 : r });
        openDetail(b);
      });
    });
    var na = inner.querySelector('#noteArea');
    var notizVorher = (own && own.note) || '';
    if (na) na.addEventListener('change', function () {
      var da = findInLib(b.id), neu = na.value;
      if (!da) { toast('Nicht gespeichert: Dieses Buch wurde an anderer Stelle gelöscht.'); return; }
      var dort = da.note || '';
      // Inzwischen woanders geändert: beide Texte behalten statt den anderen zu überschreiben
      if (dort !== notizVorher && dort !== neu) {
        neu = !neu ? dort : dort + (notizVorher && neu.indexOf(notizVorher) === 0 ? neu.slice(notizVorher.length) : '\n\n' + neu);
        na.value = neu;
      }
      notizVorher = neu;
      patchBook(b.id, { note: neu }); toast('Notiz gespeichert ✓');
    });
    // Zitat/Tagebuch-Eintrag am INHALT wiederfinden: Die Position stimmt nicht mehr, wenn ein anderes
    // Fenster inzwischen einen Eintrag gelöscht hat.
    function ohne(liste, eintrag) {
      var t = JSON.stringify(eintrag), i = (liste || []).findIndex(function (x) { return JSON.stringify(x) === t; });
      return i < 0 ? null : liste.slice(0, i).concat(liste.slice(i + 1));
    }

    // v3: Besitz — Standort, Verleih, Preis, Kaufdatum
    var locIn = inner.querySelector('#ownLoc');
    if (locIn) locIn.addEventListener('change', function () {
      patchBook(b.id, { loc: locIn.value.trim().slice(0, 60) });
      toast(locIn.value.trim() ? '📍 Standort gespeichert ✓' : 'Standort entfernt');
    });
    var lentIn = inner.querySelector('#ownLent');
    if (lentIn) lentIn.addEventListener('change', function () {
      var who = lentIn.value.trim().slice(0, 60);
      var cur = findInLib(b.id) || {};
      // Datum nur beim ERSTEN Verleihen setzen, sonst bliebe die Dauer nicht erhalten
      patchBook(b.id, who ? { lentTo: who, lentAt: cur.lentAt || Date.now() } : { lentTo: '', lentAt: 0 });
      toast(who ? '🤝 Als verliehen vermerkt ✓' : '📗 Wieder da ✓');
      openDetail(b);
    });
    var prIn = inner.querySelector('#ownPrice');
    if (prIn) prIn.addEventListener('change', function () {
      var v = parsePrice(prIn.value);
      patchBook(b.id, { price: v });
      toast(v > 0 ? '💰 ' + money(v) + ' gespeichert ✓' : 'Preis entfernt');
    });
    var boIn = inner.querySelector('#ownBought');
    if (boIn) boIn.addEventListener('change', function () {
      var t = boIn.value ? new Date(boIn.value + 'T12:00:00').getTime() : 0;
      patchBook(b.id, { boughtAt: isFinite(t) ? t : 0 });
      toast(t ? '🗓️ Kaufdatum gespeichert ✓' : 'Kaufdatum entfernt');
    });

    // v3: DNF-Gründe (Chips zum Umschalten) + Seite + Freitext
    inner.querySelectorAll('[data-dnftag]').forEach(function (ch) {
      ch.addEventListener('click', function () {
        var cur = findInLib(b.id) || {};
        var tags = (cur.dnfTags || []).slice();
        var t = ch.dataset.dnftag;
        var i = tags.indexOf(t);
        if (i >= 0) tags.splice(i, 1); else tags.push(t);
        patchBook(b.id, { dnfTags: tags });
        ch.classList.toggle('active', i < 0);
      });
    });
    var dnfP = inner.querySelector('#dnfPageIn');
    if (dnfP) dnfP.addEventListener('change', function () {
      var v = parseInt(dnfP.value, 10);
      patchBook(b.id, { dnfPage: (isFinite(v) && v >= 0) ? v : 0 });
      toast('Gespeichert ✓');
    });
    var dnfR = inner.querySelector('#dnfReasonIn');
    if (dnfR) dnfR.addEventListener('change', function () {
      patchBook(b.id, { dnfReason: dnfR.value.trim().slice(0, 200) });
      toast('Gespeichert ✓');
    });

    // v2.6: Cover für DIESEN Titel online nachladen (falls der Batch-Nachlader es nicht schaffte)
    var clBtn = inner.querySelector('#coverLoadBtn');
    if (clBtn) clBtn.addEventListener('click', function () {
      clBtn.disabled = true; clBtn.textContent = '🔎 Suche Cover…';
      findCover(b).then(function (url) {
        if (url) {
          b.cover = url;
          patchBook(b.id, { cover: url });
          toast('🖼️ Cover gefunden ✓');
          openDetail(b);
        } else {
          clBtn.disabled = false; clBtn.textContent = '😕 Kein Cover gefunden — erneut?';
        }
      }).catch(function () {
        clBtn.disabled = false; clBtn.textContent = '📡 Fehlgeschlagen — erneut?';
      });
    });

    // v3: Verwandte Werke via AniList (Sequel/Prequel/Spin-off + Empfehlungen)
    var relBtn = inner.querySelector('#relBtn');
    if (relBtn) relBtn.addEventListener('click', function () {
      var box = inner.querySelector('#relBox');
      relBtn.disabled = true; relBtn.textContent = '🧬 Suche verwandte Werke…';
      // Serientitel ohne Bandnummer suchen — „One Piece Band 5" findet sonst nichts
      alRelated(coverSearchTitle(b)).then(function (res) {
        relBtn.style.display = 'none';
        var html = '';
        if (res.relations.length) {
          lastRelated = res.relations.map(function (r) { return r.book; });
          html += '<p class="section-sub" style="margin:0 0 8px">Zur selben Welt gehören:</p><div class="grid">'
            + res.relations.map(function (r) {
                return cardHtml(r.book, { src: 'related', reason: r.label + (inLib(r.book) ? ' · ✓ hast du' : '') });
              }).join('') + '</div>';
        }
        if (res.recos.length) {
          var fresh = res.recos.filter(function (x) { return !inLib(x); }).slice(0, 6);
          if (fresh.length) {
            lastRelated = (lastRelated || []).concat(fresh);
            html += '<p class="section-sub" style="margin:14px 0 8px">Leser·innen mochten außerdem:</p><div class="grid">'
              + fresh.map(function (x) { return cardHtml(x, { src: 'related' }); }).join('') + '</div>';
          }
        }
        box.innerHTML = html || '<p class="muted">Keine verwandten Werke gefunden.</p>';
      }).catch(function () {
        relBtn.disabled = false; relBtn.textContent = '📡 Fehlgeschlagen — erneut?';
      });
    });

    // v1.6: „Ähnliche finden" — quellenbasiert per Autor·in bzw. Genre
    var simBtn = inner.querySelector('#similarBtn');
    if (simBtn) simBtn.addEventListener('click', function () {
      var grid = inner.querySelector('#similarGrid');
      simBtn.disabled = true; simBtn.textContent = 'Suche…';
      var isManga = b.kind === 'manga';
      var author = (b.authors || [])[0];
      var genre = (b.categories || [])[0];
      var q, reasonKind;
      if (isManga) { q = genre ? (genre.split('/').pop().trim()) : b.title.split(' ')[0]; reasonKind = 'manga'; }
      else if (author) { q = 'inauthor:"' + author + '"'; }
      else if (genre) { q = 'subject:"' + genre.split('/')[0].trim() + '"'; }
      else { q = b.title.split(' ').slice(0, 3).join(' '); }
      var run = isManga ? searchMangas(q, 12) : searchBooks(q, 12);
      run.then(function (items) {
        simBtn.style.display = 'none';
        var out = items.filter(function (x) { return bookKey(x) !== bookKey(b) && !inLib(x); }).slice(0, 6);
        lastSimilar = out;
        if (!out.length) { grid.innerHTML = '<p class="muted" style="grid-column:1/-1">Keine ähnlichen Titel gefunden.</p>'; return; }
        grid.innerHTML = out.map(function (x) { return cardHtml(x, { src: 'similar' }); }).join('');
      }).catch(function () {
        simBtn.disabled = false; simBtn.textContent = '🔗 Erneut versuchen';
      });
    });

    // Lese-Fortschritt (Seite)
    var pi = inner.querySelector('#progInput');
    if (pi) pi.addEventListener('change', function () {
      var v = Math.max(0, Math.min(own.pages || 9999, parseInt(pi.value, 10) || 0));
      var patch = { progress: v };
      // Letzte Seite erreicht → als gelesen markieren
      if (own.pages && v >= own.pages) { patch.status = 'read'; patch.finishedAt = Date.now(); toast('🎉 Buch beendet — als „Gelesen" markiert!'); }
      else toast('Fortschritt gespeichert: Seite ' + v + ' ✓');
      patchBook(b.id, patch);
      openDetail(b);
    });

    // Tags/Regale
    var ti = inner.querySelector('#tagsInput');
    if (ti) ti.addEventListener('change', function () {
      var tags = ti.value.split(',').map(function (t) { return t.trim(); }).filter(Boolean).slice(0, 12);
      patchBook(b.id, { tags: tags });
      toast('Tags gespeichert ✓');
    });

    // Zitate
    var qa = inner.querySelector('#quoteAddBtn');
    if (qa) qa.addEventListener('click', function () {
      var inp = inner.querySelector('#quoteInput');
      var txt = (inp.value || '').trim();
      if (!txt) return;
      var cur = findInLib(b.id);
      var qs = (cur && cur.quotes || []).concat([{ text: txt.slice(0, 500), addedAt: Date.now() }]);
      patchBook(b.id, { quotes: qs });
      toast('Zitat gespeichert ✓');
      openDetail(b);
    });
    inner.querySelectorAll('.quote-del').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var cur = findInLib(b.id);
        var qs = cur && ohne(cur.quotes, own.quotes[parseInt(btn.dataset.qi, 10)]);
        if (qs) patchBook(b.id, { quotes: qs });
        openDetail(b);
      });
    });
    // v1.7: Zitat als Bild teilen
    inner.querySelectorAll('.quote-img').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var cur = findInLib(b.id);
        var q = (cur && cur.quotes || [])[parseInt(btn.dataset.qimg, 10)];
        if (q) exportQuoteImage(q.text, b.title, (b.authors || [])[0] || '');
      });
    });

    // v1.7: Lesetagebuch
    var ja = inner.querySelector('#journalAddBtn');
    if (ja) ja.addEventListener('click', function () {
      var pageEl = inner.querySelector('#journalPage'), txtEl = inner.querySelector('#journalText');
      var txt = (txtEl.value || '').trim();
      var page = parseInt(pageEl.value, 10) || 0;
      if (!txt && !page) { toast('Bitte Seite oder einen Gedanken eintragen.'); return; }
      var cur = findInLib(b.id);
      var jr = (cur && cur.journal || []).concat([{ date: Date.now(), page: page, text: txt.slice(0, 400) }]);
      var patch = { journal: jr };
      // Seite gleich als Fortschritt übernehmen, wenn plausibel
      if (page > 0 && page <= (b.pages || 99999) && cur && cur.status === 'reading') patch.progress = page;
      patchBook(b.id, patch);
      toast('📓 Tagebuch-Eintrag gespeichert');
      openDetail(b);
    });
    inner.querySelectorAll('.journal-del').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var cur = findInLib(b.id);
        var jr = cur && ohne(cur.journal, own.journal[parseInt(btn.dataset.ji, 10)]);
        if (jr) patchBook(b.id, { journal: jr });
        openDetail(b);
      });
    });

    // Open-Library-Bücher: Beschreibung lazy nachladen (steckt im Works-Endpoint)
    // olKey kommt normalerweise aus der Open-Library-Antwort ("/works/OL123W"),
    // wird aber im Buch gespeichert und landet über einen JSON-Import auch
    // ungeprüft aus fremden Dateien hier. Deshalb auf die Form festnageln, bevor
    // er an den Host geklebt wird — sonst ließe sich die Adresse umbiegen.
    var olPfad = /^\/[A-Za-z0-9_\/-]{1,80}$/.test(String(b.olKey || '')) ? b.olKey : '';
    if (!b.desc && olPfad) {
      fetch('https://openlibrary.org' + olPfad + '.json')
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (w) {
          if (!w || modalBook !== b) return;
          var d = w.description && (typeof w.description === 'string' ? w.description : w.description.value);
          if (!d) return;
          b.desc = d;
          var body = inner.querySelector('.detail-body');
          if (body) body.innerHTML = '<h3>Beschreibung</h3><div class="desc">' + esc(d.replace(/<[^>]+>/g, ' ')).slice(0, 2200) + '</div>';
          var own2 = findInLib(b.id);
          if (own2) patchBook(b.id, { desc: d });
        }).catch(function () {});
    }
  }
  // Ein anderes Fenster oder Gerät hat das offene Buch geändert: neu zeichnen — außer hier wird gerade
  // geschrieben. Dann führt der Speicherweg der Notiz beide Fassungen zusammen.
  function detailAuffrischen() {
    if (!modalBook || $('modal').hidden || !modalStand) return;
    var inner = $('modalInner'), feld = document.activeElement;
    if (feld && inner.contains(feld) && /^(INPUT|TEXTAREA|SELECT)$/.test(feld.tagName)) return;
    if (['#quoteInput', '#journalText'].some(function (s) { var el = inner.querySelector(s); return el && el.value.trim(); })) return;
    var own = findInLib(modalBook.id);
    if (!own) { closeDetail(); toast('Dieses Buch wurde an anderer Stelle gelöscht.'); return; }
    if (JSON.stringify(own) !== modalStand) openDetail(own);
  }
  function closeDetail() {
    $('modal').hidden = true;
    modalBook = null;
    document.body.style.overflow = '';
  }

  // Klick auf Karten (Delegation)
  document.addEventListener('click', function (e) {
    var card = e.target.closest('.card');
    if (!card) return;
    // Serien-Kachel → Bände-Übersicht
    if (card.classList.contains('series-card')) { openSeriesModal(card.dataset.series); return; }
    var id = card.dataset.id, src = card.dataset.src;
    // Auswahl-Modus (nur in der Sammlung): Karte markieren statt öffnen
    if (selectMode && src === 'lib') { toggleSelect(id, card); return; }
    var b = null;
    if (src === 'search') b = lastSearch.find(function (x) { return x.id === id; });
    else if (src === 'reco') { var r = lastReco.find(function (x) { return x.book.id === id; }); b = r && r.book; }
    else if (src === 'similar') b = lastSimilar.find(function (x) { return x.id === id; });
    else if (src === 'related') b = lastRelated.find(function (x) { return x.id === id; });
    else b = findInLib(id);
    if (b) openDetail(findInLib(id) || b);
  });

  // ───── v2.2: Serien-Detail (Bände-Übersicht + fehlende Bände) ─────
  function openSeriesModal(key) {
    var members = lib().filter(function (b) { var s = seriesOf(b); return s && b.kind === 'manga' && normTitleKey(s.name) === key; });
    if (!members.length) return;
    members.sort(function (a, b) { return (seriesOf(a).num || 0) - (seriesOf(b).num || 0); });
    var name = seriesOf(members[0]).name;
    var nums = members.map(function (b) { return seriesOf(b).num || 0; }).filter(function (n) { return n > 0; });
    var max = nums.length ? Math.max.apply(null, nums) : members.length;
    var have = Object.create(null); nums.forEach(function (n) { have[n] = 1; });
    var missing = []; for (var n = 1; n <= max; n++) if (!have[n]) missing.push(n);
    var readCount = members.filter(function (b) { return b.status === 'read'; }).length;

    var m = document.createElement('div');
    m.className = 'admin-modal';
    var bandList = members.map(function (b) {
      var s = seriesOf(b);
      var st = b.status === 'read' ? '✓' : b.status === 'reading' ? '📖' : '🔖';
      return '<button class="band-item" data-open="' + esc(b.id) + '"><span class="band-no">' + (s.num || '?') + '</span>'
        + '<span class="band-status">' + st + '</span></button>';
    }).join('');
    m.innerHTML = '<div class="admin-card"><div class="admin-head">📚 ' + esc(name) + '</div>'
      + '<p class="admin-sub"><b>' + members.length + '</b> Bände · <b>' + readCount + '</b> gelesen · bis Band ' + max + '</p>'
      + (missing.length
        ? '<div class="series-missing-box">📕 Dir fehlen: <b>Band ' + missing.join(', ') + '</b>'
          + '<div class="series-missing-actions"><a class="shop-link amazon" href="https://www.amazon.de/s?k=' + encodeURIComponent(name + ' Band ' + missing[0]) + '&i=stripbooks" target="_blank" rel="noopener noreferrer">🛒 Amazon</a>'
          + '<a class="shop-link thalia" href="https://www.thalia.de/suche?sq=' + encodeURIComponent(name + ' Band ' + missing[0]) + '" target="_blank" rel="noopener noreferrer">📖 Thalia</a></div></div>'
        : '<div class="series-full-box">✓ Reihe vollständig (Band 1–' + max + ')</div>')
      + '<div class="band-grid">' + bandList + '</div>'
      + '<div class="admin-btns"><button class="btn-ghost" id="seriesClose">Schließen</button></div></div>';
    document.body.appendChild(m);
    m.addEventListener('click', function (e) { if (e.target === m) m.remove(); });
    m.querySelector('#seriesClose').addEventListener('click', function () { m.remove(); });
    m.querySelectorAll('.band-item').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var b = findInLib(btn.dataset.open);
        if (b) { m.remove(); openDetail(b); }
      });
    });
  }

  // ───── v2.2: Mehrfachauswahl & Bulk-Aktionen ─────
  var selectMode = false, selectedIds = Object.create(null), selectedCount = 0;
  function markSelectedCards() {
    document.querySelectorAll('#libGrid .card.selectable').forEach(function (c) {
      c.classList.toggle('selected', !!selectedIds[c.dataset.id]);
    });
  }
  function toggleSelect(id, card) {
    if (selectedIds[id]) { delete selectedIds[id]; selectedCount--; card.classList.remove('selected'); }
    else { selectedIds[id] = 1; selectedCount++; card.classList.add('selected'); }
    updateBulkBar();
  }
  function enterSelectMode() {
    selectMode = true; selectedIds = Object.create(null); selectedCount = 0;
    libViewMode = 'single';
    var vt = $('viewToggle'); if (vt) vt.style.display = 'none';
    $('selectBtn').textContent = '✕ Auswahl beenden';
    renderLib(); updateBulkBar();
  }
  function exitSelectMode() {
    selectMode = false; selectedIds = Object.create(null); selectedCount = 0;
    var vt = $('viewToggle'); if (vt) vt.style.display = '';
    $('selectBtn').textContent = '☑️ Auswählen';
    var bar = $('bulkBar'); if (bar) bar.remove();
    syncBottomOverlay();
    renderLib();
  }
  function updateBulkBar() {
    var bar = $('bulkBar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'bulkBar'; bar.className = 'bulk-bar';
      document.body.appendChild(bar);
    }
    bar.innerHTML = '<span class="bulk-count">' + selectedCount + ' ausgewählt</span>'
      + '<button class="bulk-act" data-bulk="read">✓ Gelesen</button>'
      + '<button class="bulk-act" data-bulk="want">🔖 Will lesen</button>'
      + '<button class="bulk-act" data-bulk="tag">🏷️ Tag</button>'
      // v3: Standort + Preis nur per Bulk realistisch — 800 Bände einzeln wäre niemandem zumutbar
      + '<button class="bulk-act" data-bulk="loc">📍 Standort</button>'
      + '<button class="bulk-act" data-bulk="price">💰 Preis</button>'
      + '<button class="bulk-act danger" data-bulk="delete">🗑️</button>';
    bar.querySelectorAll('.bulk-act').forEach(function (btn) {
      btn.addEventListener('click', function () { doBulk(btn.dataset.bulk); });
    });
    syncBottomOverlay();
  }
  function selectedIdList() { return Object.keys(selectedIds); }
  function doBulk(action) {
    var ids = selectedIdList();
    if (!ids.length) { toast('Nichts ausgewählt.'); return; }
    if (sharedData) { toast('👀 Nur-Lese-Ansicht — Änderungen sind hier deaktiviert.'); return; }
    if (action === 'read' || action === 'want') {
      var all = loadBooks(), idset = Object.create(null);
      ids.forEach(function (i) { idset[i] = 1; });
      for (var k = 0; k < all.length; k++) if (idset[all[k].id]) all[k] = Object.assign({}, all[k], { status: action, updatedAt: stempel(all[k]) });
      saveBooks(all);
      toast('✓ ' + ids.length + ' Titel auf „' + STATUS_LBL[action] + '" gesetzt');
      exitSelectMode();
    } else if (action === 'tag') {
      var tag = window.prompt('Tag/Regal für ' + ids.length + ' Titel:');
      if (tag == null) return;
      tag = tag.trim(); if (!tag) return;
      var all2 = loadBooks(), idset2 = Object.create(null);
      ids.forEach(function (i) { idset2[i] = 1; });
      for (var k2 = 0; k2 < all2.length; k2++) if (idset2[all2[k2].id]) {
        var tags = (all2[k2].tags || []).slice();
        if (tags.indexOf(tag) < 0) tags.push(tag);
        all2[k2] = Object.assign({}, all2[k2], { tags: tags, updatedAt: stempel(all2[k2]) });
      }
      saveBooks(all2);
      toast('🏷️ „' + tag + '" zu ' + ids.length + ' Titeln hinzugefügt');
      exitSelectMode();
    } else if (action === 'loc') {
      // v3: Standort für viele Bände auf einmal — der einzig realistische Weg bei großen Reihen
      var known = Object.keys(allLocations()).sort();
      var loc = window.prompt('Standort für ' + ids.length + ' Titel'
        + (known.length ? '\n(bisher genutzt: ' + known.slice(0, 8).join(', ') + ')' : '')
        + '\n\nLeer lassen = Standort entfernen', known[0] || 'Regal Wohnzimmer');
      if (loc == null) return;
      loc = loc.trim().slice(0, 60);
      var all3 = loadBooks(), idset3 = Object.create(null);
      ids.forEach(function (i) { idset3[i] = 1; });
      for (var k3 = 0; k3 < all3.length; k3++) if (idset3[all3[k3].id]) {
        all3[k3] = Object.assign({}, all3[k3], { loc: loc, updatedAt: stempel(all3[k3]) });
      }
      saveBooks(all3);
      toast(loc ? '📍 „' + loc + '" für ' + ids.length + ' Titel gesetzt' : '📍 Standort bei ' + ids.length + ' Titeln entfernt');
      exitSelectMode();
    } else if (action === 'price') {
      var pRaw = window.prompt('Preis pro Band für ' + ids.length + ' Titel (in €):\n\nLeer lassen = Preis entfernen', '7,50');
      if (pRaw == null) return;
      var price = parsePrice(pRaw);
      var all4 = loadBooks(), idset4 = Object.create(null);
      ids.forEach(function (i) { idset4[i] = 1; });
      for (var k4 = 0; k4 < all4.length; k4++) if (idset4[all4[k4].id]) {
        all4[k4] = Object.assign({}, all4[k4], { price: price, updatedAt: stempel(all4[k4]) });
      }
      saveBooks(all4);
      toast(price > 0 ? '💰 ' + money(price) + ' × ' + ids.length + ' = ' + money(price * ids.length) : 'Preis entfernt');
      exitSelectMode();
    } else if (action === 'delete') {
      if (!window.confirm(ids.length + ' Titel wirklich entfernen?')) return;
      var n = deleteBooksByIds(ids);
      toast('🗑️ ' + n + ' Titel entfernt');
      recoBuiltFor = '';
      exitSelectMode();
    }
  }

  // ───── Alles neu zeichnen ─────
  function refreshAll() {
    $('libBadge').textContent = lib().length;
    if (currentTab === 'home') renderHome();
    if (currentTab === 'sammlung') renderLib();
    if (currentTab === 'stats') renderStats();
  }
  // Cloud hat Daten geändert → UI aktualisieren (statt Reload)
  window.BKCloudOnChange = function () { invalidateBooks(); recoBuiltFor = ''; refreshAll(); detailAuffrischen(); toast('☁️ Von der Cloud aktualisiert'); };
  window.BKCloudHinweis = function (t) { toast(t, 6000); };

  // ── Anschluss andere Fenster (js/store.js, seit v3.17) ──
  // invalidateBooks() MUSS sofort laufen, auch im verdeckten Fenster: Der nächste saveBooks()
  // ginge sonst vom alten Array aus und löschte, was das andere Fenster eingetragen hat.
  // Gezeichnet wird erst, wenn jemand hinsieht.
  var fremdGeaendert = false;
  function fremdesZeichnen() {
    if (!fremdGeaendert || document.visibilityState === 'hidden') return;
    fremdGeaendert = false; recoBuiltFor = ''; refreshAll(); detailAuffrischen();
  }
  if (window.HonStore) {
    window.HonStore.beiFremd = function () { invalidateBooks(); fremdGeaendert = true; fremdesZeichnen(); };
    window.HonStore.beiFehler = function () {
      toast('⚠️ Nicht gespeichert: Der Speicher ist voll oder gesperrt. Lass Hon offen und schaff Platz auf dem Gerät.', 9000, true);
    };
  }
  document.addEventListener('visibilitychange', fremdesZeichnen);
  // ── Ende Anschluss ──

  // ───── Schnittstelle fürs Maskottchen (js/mascot.js) ─────
  function pick(a) { return a[Math.floor(Math.random() * a.length)]; }
  function getMascotMessage() {
    var books = lib();
    if (!books.length) {
      return pick([
        { text: 'Huhu, ich bin Fuku! 🦉 Füge unter „Entdecken" dein erstes Buch hinzu.' },
        { text: 'Eine leere Bibliothek? Das ändern wir! Such mal nach deinem Lieblingsbuch. 📚' }
      ]);
    }
    var pool = [];
    var reading = books.filter(function (b) { return b.status === 'reading'; });
    if (reading.length) {
      var r = pick(reading);
      pool.push({ text: 'Wie läuft es mit „' + r.title + '"? Schon weitergelesen? 📖', id: r.id, kind: 'lib' });
    }
    var want = books.filter(function (b) { return b.status === 'want'; });
    if (want.length) {
      var w = pick(want);
      pool.push({ text: 'Auf deiner Wunschliste wartet noch „' + w.title + '". Heute anfangen? ✨', id: w.id, kind: 'lib' });
    }
    if (lastReco.length) {
      var rec = pick(lastReco.slice(0, 8));
      pool.push({ text: 'Tipp für dich: „' + rec.book.title + '"' + (rec.book.authors[0] ? ' von ' + rec.book.authors[0] : '') + '. ' + rec.reason + '!', id: rec.book.id, kind: 'reco' });
    }
    var read = books.filter(function (b) { return b.status === 'read'; });
    if (read.length) {
      var pages = read.reduce(function (s, b) { return s + (Number(b.pages) || 0); }, 0);
      pool.push({ text: 'Schon ' + read.length + ' Bücher und ' + pages.toLocaleString('de-DE') + ' Seiten gelesen — stark! 🎉' });
      var best = read.filter(function (b) { return (b.rating || 0) >= 4; });
      if (best.length) pool.push({ text: '„' + pick(best).title + '" fandst du klasse — unter „Für dich" gibt es Ähnliches! ⭐' });
    }
    pool.push({ text: pick(['Ein Kapitel am Tag hält den Bücherwurm wach! 🐛', 'Wusstest du? Lesen vor dem Schlafen verbessert den Schlaf. 😴', 'Schau mal in die Statistik — deine Lese-Bilanz wächst! 📊']) });
    return pick(pool);
  }
  function openById(id, kind) {
    var b = null;
    if (kind === 'reco') { var r = lastReco.find(function (x) { return x.book.id === id; }); b = r && r.book; }
    if (!b) b = findInLib(id);
    if (b) openDetail(findInLib(id) || b);
  }
  window.HonApp = { getMascotMessage: getMascotMessage, openById: openById };

  // ───── Export / Import ─────
  function exportJson() {
    var blob = new Blob([JSON.stringify({ app: 'hon-buecher', v: 1, books: lib() }, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'hon-buecher-' + new Date().toISOString().slice(0, 10) + '.json';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
    toast('Export erstellt ✓');
  }
  function importJson(file) {
    var rd = new FileReader();
    rd.onload = function () {
      try {
        var j = JSON.parse(rd.result);
        var arr = Array.isArray(j) ? j : (j.books || []);
        if (!Array.isArray(arr)) throw new Error('Format');
        var all = loadBooks(), added = 0, wieder = 0, aktualisiert = 0;
        var jetzt = stempel(null);
        // ID-Index einmal aufbauen → O(n) statt O(n²) bei großen Backups
        var byId = Object.create(null);
        for (var i = 0; i < all.length; i++) byId[all[i].id] = i;
        arr.forEach(function (b) {
          if (!b || !b.id || !b.title) return;
          var idx = byId[b.id];
          if (idx === undefined) { byId[b.id] = all.length; b.updatedAt = Math.max(jetzt, Number(b.updatedAt) || 0); all.push(b); added++; return; }
          var da = all[idx];
          if (da.deleted) {
            // Ein Import ist eine ausdrückliche Ansage: der Nutzer stellt ein Backup
            // wieder her. Das muss eine Löschung überstimmen können — sonst versagt
            // genau der Rettungsweg nach einem versehentlichen Löschen. Der Grabstein
            // trägt nämlich den JÜNGEREN Zeitstempel (den Löschzeitpunkt) und gewinnt
            // den Vergleich unten immer.
            // Der frische Zeitstempel ist Pflicht: mit dem alten aus dem Backup würde
            // der Grabstein beim nächsten Abgleich auf den anderen Geräten erneut
            // gewinnen und das Buch gleich wieder verschwinden lassen.
            var neu = {};
            for (var k in b) if (Object.prototype.hasOwnProperty.call(b, k)) neu[k] = b[k];
            delete neu.deleted;
            neu.updatedAt = stempel(da);
            all[idx] = neu;
            wieder++;
          } else if ((b.updatedAt || 0) > (da.updatedAt || 0)) {
            all[idx] = b;
            aktualisiert++;
          }
        });
        saveBooks(all);
        recoBuiltFor = '';
        refreshAll();
        // Ehrlich zählen. Vorher meldete der Import „0 Titel importiert ✓" — ein
        // Erfolgshaken für einen Vorgang, der nichts bewirkt hat.
        var teile = [];
        if (added) teile.push(added.toLocaleString('de-DE') + ' neu');
        if (wieder) teile.push(wieder.toLocaleString('de-DE') + ' wiederhergestellt');
        if (aktualisiert) teile.push(aktualisiert.toLocaleString('de-DE') + ' aktualisiert');
        toast(teile.length ? teile.join(' · ') + ' ✓' : 'Nichts importiert — alles war schon aktuell');
      } catch (e) { toast('Import fehlgeschlagen — keine gültige Backup-Datei'); }
    };
    rd.readAsText(file);
  }

  // ───── Goodreads-CSV Import/Export ─────
  function csvParse(text) {
    var rows = [], row = [], cell = '', inQ = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (inQ) {
        if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else inQ = false; }
        else cell += c;
      } else if (c === '"') inQ = true;
      else if (c === ',') { row.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(cell); cell = '';
        if (row.length > 1 || row[0] !== '') rows.push(row);
        row = [];
      } else cell += c;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows;
  }

  function importGoodreads(file) {
    var rd = new FileReader();
    rd.onload = function () {
      try {
        var rows = csvParse(String(rd.result));
        if (rows.length < 2) throw new Error('leer');
        var head = rows[0].map(function (h) { return h.trim().toLowerCase(); });
        function col(name) { return head.indexOf(name.toLowerCase()); }
        var iT = col('Title'), iA = col('Author'), iI = col('ISBN13'), iR = col('My Rating'),
            iS = col('Exclusive Shelf'), iD = col('Date Read'), iP = col('Number of Pages');
        if (iT < 0) throw new Error('Kein Goodreads-Format (Spalte „Title" fehlt)');
        var all = loadBooks(), added = 0, now = Date.now();
        var shelfMap = { 'read': 'read', 'currently-reading': 'reading', 'to-read': 'want' };
        // ID- und bookKey-Sets einmal aufbauen → O(n) statt O(n²); dedupliziert auch INNERHALB der CSV
        var idSet = Object.create(null), keySet = Object.create(null);
        for (var i = 0; i < all.length; i++) { idSet[all[i].id] = 1; if (!all[i].deleted) keySet[bookKey(all[i])] = 1; }
        rows.slice(1).forEach(function (r) {
          var title = (r[iT] || '').trim();
          if (!title) return;
          var isbn = iI >= 0 ? (r[iI] || '').replace(/[^0-9Xx]/g, '') : '';
          var author = iA >= 0 ? (r[iA] || '').trim() : '';
          var id = 'gr-' + (isbn || (title + '|' + author).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40));
          if (idSet[id]) return;
          var key = (title + '|' + author).toLowerCase().replace(/[^a-zäöüß0-9|]/g, '');
          if (keySet[key]) return;
          idSet[id] = 1; keySet[key] = 1;
          var dateRead = iD >= 0 && r[iD] ? new Date(r[iD]).getTime() || 0 : 0;
          var status = shelfMap[(iS >= 0 ? r[iS] : 'read').trim()] || 'read';
          all.push({
            id: id, title: title, authors: author ? [author] : [],
            // ?default=false → wenn Open Library kein Cover hat, greift der schöne Fallback statt Blindbild
            cover: isbn ? ('https://covers.openlibrary.org/b/isbn/' + isbn + '-M.jpg?default=false') : '',
            year: '', pages: iP >= 0 ? (parseInt(r[iP], 10) || 0) : 0,
            categories: [], desc: '', lang: '', isbn: isbn, gRating: 0,
            status: status, rating: iR >= 0 ? (parseInt(r[iR], 10) || 0) : 0,
            note: '', progress: 0, tags: ['Goodreads-Import'], quotes: [],
            startedAt: status !== 'want' ? (dateRead || now) : 0,
            finishedAt: status === 'read' ? (dateRead || now) : 0,
            addedAt: dateRead || now, updatedAt: stempel(null)
          });
          added++;
        });
        saveBooks(all);
        recoBuiltFor = '';
        refreshAll();
        toast('📥 ' + added.toLocaleString('de-DE') + ' Titel aus CSV importiert ✓');
      } catch (e) { toast('Import fehlgeschlagen: ' + e.message); }
    };
    rd.readAsText(file);
  }

  function csvCell(s) { s = String(s == null ? '' : s); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
  function exportGoodreadsCsv() {
    var shelfMap = { read: 'read', reading: 'currently-reading', want: 'to-read' };
    var head = 'Title,Author,ISBN13,My Rating,Exclusive Shelf,Date Read,Number of Pages';
    var lines = lib().map(function (b) {
      var dr = b.finishedAt ? new Date(b.finishedAt).toISOString().slice(0, 10).replace(/-/g, '/') : '';
      return [b.title, (b.authors || [])[0] || '', b.isbn || '', b.rating || 0, shelfMap[b.status] || 'read', dr, b.pages || ''].map(csvCell).join(',');
    });
    var blob = new Blob(['﻿' + head + '\n' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'hon-goodreads-' + new Date().toISOString().slice(0, 10) + '.csv';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
    toast('CSV-Export erstellt ✓');
  }

  // ───── ISBN-Barcode-Scanner ─────
  // Kette: nativer BarcodeDetector (Android/Chrome, schnell) → ZXing-Fallback (iPhone/iPad/Safari) → manuell.
  var scanStream = null, scanTimer = null, zxingReader = null, zxingLoading = null;
  function stopScanner() {
    clearInterval(scanTimer); scanTimer = null;
    if (zxingReader) { try { zxingReader.reset(); } catch (e) {} zxingReader = null; }
    if (scanStream) { scanStream.getTracks().forEach(function (t) { t.stop(); }); scanStream = null; }
    var m = document.getElementById('scanModal');
    if (m) m.remove();
  }

  // v2.11: ISSN aus einem EAN-13-Zeitschriften-Barcode (Präfix 977) ableiten.
  // Stellen 4–10 = ISSN-Basis (7 Ziffern); die ISSN-Prüfziffer wird NEU berechnet
  // (Modulo 11, Gewichte 8..2) — die EAN-Prüfziffer passt nicht zur ISSN.
  function issnFromEan(ean) {
    if (!/^977\d{10}$/.test(ean)) return '';
    var base = ean.slice(3, 10); // 7 Ziffern
    var sum = 0;
    for (var i = 0; i < 7; i++) sum += parseInt(base.charAt(i), 10) * (8 - i);
    var chk = (11 - (sum % 11)) % 11;
    return base.slice(0, 4) + '-' + base.slice(4) + (chk === 10 ? 'X' : String(chk));
  }

  // v2.11: Zentraler Scan-Handler. EAN-13 mit Präfix 977 = Zeitschrift (ISSN),
  // sonst normale ISBN (Buch/Manga wie bisher).
  function onCodeScanned(raw) {
    var digits = String(raw || '').replace(/[^0-9Xx]/g, '');
    if (/^977\d{10}$/.test(digits)) {
      onIssnScanned(issnFromEan(digits) || digits);
      return;
    }
    onIsbnScanned(digits);
  }

  // v2.11: Gescannte Zeitschrift. In den Magazin-Modus wechseln, ISSN als Suchbegriff
  // setzen und eine Best-Effort-Suche starten. Die ISSN bleibt für „Manuell erfassen"
  // vorbefüllt (pendingIssn) — so geht das Anlegen IMMER, auch ohne Treffer.
  function onIssnScanned(issn) {
    stopScanner();
    toast('✓ ISSN erkannt: ' + issn);
    pendingIssn = issn;
    setSearchMode('magazin');
    var inp = $('searchInput');
    if (inp) inp.value = issn;
    doSearch(issn);
  }

  // Gescannte ISBN weiterverarbeiten. ISBN funktioniert über Google Books —
  // findet sowohl Bücher als auch deutsche Manga-Verlagsausgaben. Ergebnis in den aktiven Modus einsortieren.
  function onIsbnScanned(isbn) {
    stopScanner();
    toast('✓ ISBN erkannt: ' + isbn);
    if (searchMode === 'manga') {
      // Im Manga-Modus: ISBN via Google Books (deutsche Verlagsausgabe) direkt auflösen und als Manga zeigen
      $('searchInput').value = isbn;
      $('searchEmpty').hidden = true;
      $('searchGrid').innerHTML = '<div class="skeleton-grid"><div class="skeleton"></div><div class="skeleton"></div></div>';
      gbSearch('isbn:' + isbn, 5).then(function (items) {
        var out = items.map(function (b) { return Object.assign({}, b, { kind: 'manga', volumes: 0, chapters: 0 }); });
        if (!out.length) throw new Error('nichts');
        lastSearch = out;
        $('searchGrid').innerHTML = out.map(function (b) { return cardHtml(b, { src: 'search' }); }).join('');
        openDetail(out[0]);
      }).catch(function () { doSearch(isbn); });
    } else {
      $('searchInput').value = isbn;
      doSearch(isbn);
    }
  }

  function buildScanUi(hintExtra) {
    var m = document.createElement('div');
    m.id = 'scanModal';
    m.className = 'scan-modal';
    m.innerHTML = '<div class="scan-inner"><video id="scanVideo" playsinline autoplay muted></video>'
      + '<div class="scan-frame"></div>'
      + '<p class="scan-hint">Barcode (ISBN) auf der Rückseite in den Rahmen halten' + (hintExtra || '') + '</p>'
      + '<div class="scan-manual"><input id="scanManualInput" type="text" inputmode="numeric" placeholder="…oder ISBN eintippen" />'
      + '<button class="btn-primary" id="scanManualGo">OK</button></div>'
      + '<button class="btn-ghost" id="scanCancel">Abbrechen</button></div>';
    document.body.appendChild(m);
    document.getElementById('scanCancel').addEventListener('click', stopScanner);
    m.addEventListener('click', function (e) { if (e.target === m) stopScanner(); });
    document.getElementById('scanManualGo').addEventListener('click', function () {
      var v = (document.getElementById('scanManualInput').value || '').replace(/[^0-9Xx]/g, '');
      if (v.length >= 10) onCodeScanned(v); else toast('Bitte eine gültige ISBN/ISSN-EAN eingeben (10, 13 Stellen).');
    });
    return m;
  }

  function loadZxing() {
    if (window.ZXing) return Promise.resolve(window.ZXing);
    if (zxingLoading) return zxingLoading;
    zxingLoading = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      // Mit ?v=-Buster, aus zwei Gründen. Ohne ihn fiel die Datei in den
      // Stale-While-Revalidate-Zweig des Service Workers: (1) sie wurde bei jedem
      // Aufruf im Hintergrund neu geholt — eine auf ihre Version gepinnte App führte
      // beim nächsten Scan den Code des NEUEN Deployments aus, ohne dass jemand auf
      // „Jetzt aktualisieren" getippt hätte; (2) dieser Cache wird bei jedem activate
      // geleert, der Scanner war also nach jedem Update offline tot.
      // Mit Buster landet sie im persistenten Shell-Cache und bleibt bei ihrer Version.
      var bust = String(window.APP_VERSION || '').replace(/^v/, '');
      s.src = 'js/vendor/zxing.min.js' + (bust ? '?v=' + bust : '');
      s.onload = function () { window.ZXing ? resolve(window.ZXing) : reject(new Error('ZXing nicht geladen')); };
      s.onerror = function () { reject(new Error('ZXing nicht geladen')); };
      document.head.appendChild(s);
    });
    return zxingLoading;
  }

  function startScanner() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('Keine Kamera verfügbar — ISBN bitte ins Suchfeld tippen.');
      $('searchInput').focus();
      return;
    }

    // Weg 1: nativer BarcodeDetector (Android/Chrome/Edge)
    if ('BarcodeDetector' in window) {
      var detector;
      try { detector = new window.BarcodeDetector({ formats: ['ean_13', 'ean_8'] }); }
      catch (e) { detector = null; }
      if (detector) {
        buildScanUi('');
        navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } }).then(function (stream) {
          scanStream = stream;
          var video = document.getElementById('scanVideo');
          if (!video) { stopScanner(); return; }
          video.srcObject = stream;
          scanTimer = setInterval(function () {
            if (!video.videoWidth) return;
            detector.detect(video).then(function (codes) {
              if (!codes || !codes.length) return;
              var isbn = (codes[0].rawValue || '').replace(/[^0-9Xx]/g, '');
              if (isbn.length < 10) return;
              onCodeScanned(isbn);
            }).catch(function () {});
          }, 350);
        }).catch(function () { stopScanner(); toast('Kamera-Zugriff abgelehnt — ISBN bitte eintippen.'); });
        return;
      }
    }

    // Weg 2: ZXing-Fallback (iPhone/iPad/Safari & alle ohne BarcodeDetector)
    buildScanUi(' · Scanner wird geladen…');
    loadZxing().then(function (ZX) {
      var hint = document.querySelector('#scanModal .scan-hint');
      if (hint) hint.textContent = 'Barcode (ISBN) auf der Rückseite in den Rahmen halten';
      var video = document.getElementById('scanVideo');
      if (!video) return;
      zxingReader = new ZX.BrowserMultiFormatReader();
      zxingReader.decodeFromConstraints(
        { video: { facingMode: 'environment' } }, video,
        function (result) {
          if (!result) return;
          var isbn = (result.getText ? result.getText() : String(result)).replace(/[^0-9Xx]/g, '');
          if (isbn.length >= 10) onCodeScanned(isbn);
        }
      ).catch(function () { toast('Kamera-Zugriff abgelehnt — ISBN bitte eintippen.'); });
    }).catch(function () {
      var hint = document.querySelector('#scanModal .scan-hint');
      if (hint) hint.textContent = 'Scanner nicht verfügbar — bitte ISBN unten eintippen.';
    });
  }

  // ───── v1.6: Stimmungs-Picker „Worauf hast du Lust?" ─────
  // Ordnet Genres/Seitenzahl einer Stimmung zu und schlägt passende Bücher aus der Sammlung vor
  // (bevorzugt ungelesene: „will lesen"/„lese gerade").
  var MOOD_GENRES = {
    spannend: ['thriller', 'krimi', 'crime', 'mystery', 'suspense', 'action', 'horror'],
    entspannt: ['slice of life', 'feel-good', 'romance', 'children', 'poetry', 'cozy'],
    lustig: ['comedy', 'humor', 'humour', 'satire'],
    romantisch: ['romance', 'liebe', 'love'],
    fantasy: ['fantasy', 'science fiction', 'sci-fi', 'adventure', 'supernatural']
  };
  function pickByMood(mood) {
    var books = lib();
    var res = $('moodResult');
    if (!books.length) { res.innerHTML = '<p class="muted" style="grid-column:1/-1">Deine Sammlung ist noch leer.</p>'; return; }
    var scored = books.map(function (b) {
      var score = 0;
      var text = ((b.categories || []).join(' ') + ' ' + (b.tags || []).join(' ')).toLowerCase();
      if (mood === 'kurz') score += (b.pages && b.pages <= 250) ? 3 : (b.pages ? -1 : 0);
      else if (mood === 'episch') score += (b.pages && b.pages >= 500) ? 3 : (b.pages ? -1 : 0);
      else {
        (MOOD_GENRES[mood] || [mood]).forEach(function (g) { if (text.indexOf(g) >= 0) score += 2; });
      }
      if (b.status === 'want') score += 1.5;         // ungelesene bevorzugen
      if (b.status === 'reading') score += 1;
      if (b.status === 'read') score -= 0.5;
      if (b.status === 'dnf') score -= 2;
      score += (b.rating || 0) * 0.2;
      return { b: b, score: score };
    }).filter(function (x) { return x.score > 0; })
      .sort(function (a, b) { return b.score - a.score; });
    if (!scored.length) {
      res.innerHTML = '<p class="muted" style="grid-column:1/-1">Kein passendes Buch für diese Stimmung in deiner Sammlung — schau mal unter „Entdecken". 🔍</p>';
      return;
    }
    res.innerHTML = scored.slice(0, 6).map(function (x) { return cardHtml(x.b, { showStatus: true }); }).join('');
  }

  // ───── v1.6: Buch/Manga manuell erfassen (wenn in keiner Quelle) ─────
  function openManualForm() {
    var m = document.createElement('div');
    m.className = 'manual-modal';
    m.innerHTML = '<div class="manual-card"><button class="manual-close" aria-label="Schließen">✕</button>'
      + '<h3>✍️ Eigenes Buch erfassen</h3>'
      + '<p class="muted" style="margin:0 0 12px">Für Titel, die in keiner Quelle stehen. * = Pflichtfeld.</p>'
      + '<input class="mf" id="mfTitle" placeholder="Titel *" />'
      + '<input class="mf" id="mfAuthor" placeholder="Autor·in / Redaktion" />'
      + '<div class="mf-row"><select class="mf" id="mfKind"><option value="buch">📚 Buch</option><option value="manga">🎌 Manga</option><option value="magazin">📰 Zeitschrift</option></select>'
      + '<select class="mf" id="mfStatus"><option value="read">✓ Gelesen</option><option value="reading">📖 Lese gerade</option><option value="want">🔖 Will lesen</option></select></div>'
      + '<div class="mf-row"><input class="mf" id="mfPages" type="number" inputmode="numeric" placeholder="Seiten" />'
      + '<input class="mf" id="mfYear" type="number" inputmode="numeric" placeholder="Jahr" /></div>'
      + '<input class="mf" id="mfIssue" placeholder="Ausgabe / Nr. (z. B. 08/2026)" style="display:none" />'
      + '<input class="mf" id="mfIssn" placeholder="ISSN (z. B. 0038-7452)" inputmode="numeric" style="display:none" />'
      + '<input class="mf" id="mfPublisher" placeholder="Verlag" />'
      + '<input class="mf" id="mfGenre" placeholder="Genre / Thema (z. B. Fantasy, Wissen)" />'
      + '<input class="mf" id="mfCover" placeholder="Cover-Bild-URL (optional)" />'
      + '<button class="btn-primary" id="mfSave" style="width:100%;margin-top:6px">Zur Sammlung hinzufügen</button></div>';
    document.body.appendChild(m);
    var close = function () { m.remove(); };
    m.querySelector('.manual-close').addEventListener('click', close);
    m.addEventListener('click', function (e) { if (e.target === m) close(); });
    // Ausgabe- + ISSN-Feld nur bei Zeitschriften zeigen
    var kindSel = m.querySelector('#mfKind'), issueEl = m.querySelector('#mfIssue'), issnEl = m.querySelector('#mfIssn');
    function syncKindFields() {
      var isMag = kindSel.value === 'magazin';
      issueEl.style.display = isMag ? '' : 'none';
      issnEl.style.display = isMag ? '' : 'none';
      m.querySelector('h3').textContent = isMag ? '📰 Zeitschrift erfassen'
        : kindSel.value === 'manga' ? '🎌 Manga erfassen' : '✍️ Eigenes Buch erfassen';
    }
    kindSel.addEventListener('change', syncKindFields);
    // v2.11: Aus dem Magazin-Modus oder nach einem ISSN-Scan direkt als Zeitschrift vorbelegen
    if (searchMode === 'magazin' || pendingIssn) {
      kindSel.value = 'magazin';
      if (pendingIssn) { issnEl.value = pendingIssn; pendingIssn = ''; }
      syncKindFields();
    }
    m.querySelector('#mfSave').addEventListener('click', function () {
      var title = (m.querySelector('#mfTitle').value || '').trim();
      if (!title) { toast('Bitte einen Titel eingeben.'); m.querySelector('#mfTitle').focus(); return; }
      var author = (m.querySelector('#mfAuthor').value || '').trim();
      var kind = kindSel.value;
      var genre = (m.querySelector('#mfGenre').value || '').trim();
      var issue = (issueEl.value || '').trim();
      var issn = (issnEl.value || '').trim();
      var cover = (m.querySelector('#mfCover').value || '').trim();
      if (cover && !/^https:\/\//.test(cover)) cover = '';
      var catPrefix = kind === 'manga' ? 'Manga / ' : kind === 'magazin' ? 'Zeitschrift / ' : '';
      var displayTitle = (kind === 'magazin' && issue) ? (title + ' · ' + issue) : title;
      var book = {
        id: 'manual-' + Date.now(),
        title: displayTitle, authors: author ? [author] : [],
        cover: cover, year: (m.querySelector('#mfYear').value || '').slice(0, 4),
        pages: parseInt(m.querySelector('#mfPages').value, 10) || 0,
        categories: genre ? [catPrefix + genre] : [],
        desc: '', lang: 'de', isbn: '', publisher: (m.querySelector('#mfPublisher').value || '').trim(),
        issue: issue, issn: (kind === 'magazin' ? issn : ''), gRating: 0
      };
      if (kind === 'manga') book.kind = 'manga';
      if (kind === 'magazin') book.kind = 'magazin';
      // Dubletten-Check
      if (inLib(book)) { toast('„' + displayTitle + '" ist bereits in deiner Sammlung.'); return; }
      upsertBook(book, m.querySelector('#mfStatus').value);
      close();
      toast('✓ „' + displayTitle + '" hinzugefügt');
      openDetail(findInLib(book.id) || book);
    });
    setTimeout(function () { m.querySelector('#mfTitle').focus(); }, 50);
  }

  // ───── 🎲 „Was lese ich als Nächstes?" — Cover-Roulette ─────
  function rollNext() {
    var books = lib();
    var pool = books.filter(function (b) { return b.status === 'want'; });
    if (!pool.length) pool = books.filter(function (b) { return b.status !== 'read'; });
    if (!pool.length) { toast('Alles gelesen! Hol dir Nachschub unter „Für dich" ✨'); return; }
    // ⭐ Priorisierte Wunschbücher bekommen 3 Lose statt 1
    var tickets = [];
    pool.forEach(function (b) { for (var i = 0; i < (b.wishPrio ? 3 : 1); i++) tickets.push(b); });
    var winner = tickets[Math.floor(Math.random() * tickets.length)];

    var m = document.createElement('div');
    m.className = 'roll-modal';
    m.innerHTML = '<div class="roll-inner"><div class="roll-title">🎲 Dein nächstes Buch…</div>'
      + '<div class="roll-cover" id="rollCover"></div><div class="roll-name" id="rollName"></div></div>';
    document.body.appendChild(m);
    var cov = document.getElementById('rollCover'), nam = document.getElementById('rollName');
    var i = 0, spins = Math.min(14, pool.length * 3 + 4);
    var iv = setInterval(function () {
      var b = (i < spins - 1) ? pool[Math.floor(Math.random() * pool.length)] : winner;
      cov.innerHTML = b.cover ? '<img width="150" height="225" src="' + esc(b.cover) + '" alt="" data-fallback="rollen" />' : '<div class="cover-fallback rollen">📕</div>';
      nam.textContent = b.title;
      i++;
      if (i >= spins) {
        clearInterval(iv);
        cov.classList.add('winner');
        setTimeout(function () { m.remove(); openDetail(findInLib(winner.id) || winner); }, 1100);
      }
    }, i < 6 ? 120 : 180);
    m.addEventListener('click', function () { clearInterval(iv); m.remove(); });
  }

  // ───── v1.4: Lese-Timer ─────
  var timerTick = null, wakeLock = null;
  // v1.6: Bildschirm während der Lese-Session anlassen (Screen Wake Lock, wo verfügbar)
  function acquireWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try {
      navigator.wakeLock.request('screen').then(function (wl) {
        wakeLock = wl;
        wl.addEventListener('release', function () { wakeLock = null; });
      }).catch(function () {});
    } catch (e) {}
  }
  function releaseWakeLock() {
    if (wakeLock) { try { wakeLock.release(); } catch (e) {} wakeLock = null; }
  }
  // Bei Tab-Rückkehr Wake Lock erneuern (Browser gibt ihn beim Wegblenden frei)
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && activeSess() && !wakeLock) acquireWakeLock();
  });
  function activeSess() {
    try { return JSON.parse(localStorage.getItem(LS_ACTIVE) || 'null'); } catch (e) { return null; }
  }
  function startSession(bookId) {
    try { localStorage.setItem(LS_ACTIVE, JSON.stringify({ bookId: bookId, start: Date.now() })); } catch (e) {}
    acquireWakeLock();
    renderTimerBar();
    toast('⏱️ Lese-Session gestartet — viel Spaß!');
  }
  function stopSession() {
    var s = activeSess();
    if (!s) return;
    releaseWakeLock();
    try { localStorage.removeItem(LS_ACTIVE); } catch (e) {}
    var mins = Math.round((Date.now() - s.start) / 60000);
    if (mins >= 1) {
      var ss = loadSessions();
      ss.push({ bookId: s.bookId, start: s.start, end: Date.now(), minutes: mins });
      saveSessions(ss);
      var b = findInLib(s.bookId);
      toast('📖 ' + mins + ' Minuten' + (b ? ' in „' + b.title + '"' : '') + ' gelesen — stark! 🦉');
      checkAchievements();
    } else {
      toast('Session unter 1 Minute — nicht gezählt.');
    }
    renderTimerBar();
    refreshAll();
  }
  function fmtElapsed(ms) {
    var t = Math.floor(ms / 1000), m = Math.floor(t / 60), s2 = t % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s2 < 10 ? '0' : '') + s2;
  }
  function renderTimerBar() {
    var s = activeSess();
    var bar = document.getElementById('timerBar');
    clearInterval(timerTick); timerTick = null;
    if (!s) { if (bar) { bar.remove(); syncBottomOverlay(); } return; }
    var b = findInLib(s.bookId);
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'timerBar';
      bar.className = 'timer-bar';
      document.body.appendChild(bar);
    }
    function draw() {
      bar.innerHTML = '<span class="timer-ico">📖</span>'
        + '<span class="timer-title">' + esc(b ? b.title : 'Lesen') + '</span>'
        + '<span class="timer-time" id="timerTime">' + fmtElapsed(Date.now() - s.start) + '</span>'
        + '<button class="timer-stop" id="timerStop">■ Beenden</button>';
      bar.querySelector('#timerStop').addEventListener('click', stopSession);
    }
    draw();
    syncBottomOverlay();
    timerTick = setInterval(function () {
      var el = document.getElementById('timerTime');
      if (el) el.textContent = fmtElapsed(Date.now() - s.start);
    }, 1000);
  }

  // ───── v1.4: Erfolge / Abzeichen → js/app-erfolge.js ─────
  // Weiterleitungen, damit jede Aufrufstelle unten unveraendert bleibt.
  // ACH_DEFS liegt jetzt in js/app-erfolge.js (ueber HIntern erreichbar)
  function achStats() { return HIntern.achStats.apply(null, arguments); }
  // In der geteilten Ansicht zählten sonst die Bücher des Freundes für die eigenen Abzeichen
  function checkAchievements() { if (sharedData) return HIntern.loadAch(); return HIntern.checkAchievements.apply(null, arguments); }
  function loadAch() { return HIntern.loadAch.apply(null, arguments); }

  // ───── v1.4: Jahresrueckblick + Jahres-Duell → js/app-jahr.js ─────
  // Weiterleitungen, damit jede Aufrufstelle unten unveraendert bleibt.
  function openYearDuel() { return HIntern.openYearDuel.apply(null, arguments); }
  function openYearReview() { return HIntern.openYearReview.apply(null, arguments); }

  // ───── v1.4: Sammlung teilen (Read-only-Link) ─────
  function createShareLink() {
    var t = null;
    try { t = localStorage.getItem('bk_cloud_token'); } catch (e) {}
    if (!t) { toast('Bitte zuerst beim Cloud-Sync anmelden (☁️ unter Einstellungen).'); return; }
    var books = lib();
    if (!books.length) { toast('Deine Sammlung ist noch leer.'); return; }
    toast('Erstelle Teilen-Link…');
    fetch('/api/share', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t },
      body: JSON.stringify({ books: books })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) throw new Error(j.error || 'Teilen fehlgeschlagen.');
        return j;
      });
    }).then(function (j) {
      var url = location.origin + location.pathname + '?share=' + j.id;
      function fallback() { window.prompt('Dein Teilen-Link (30 Tage gültig) — kopieren mit Strg/Cmd+C:', url); }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(function () { toast('🔗 Link kopiert! 30 Tage gültig, ohne deine Notizen.'); }, fallback);
      } else fallback();
    }).catch(function (e) { toast(e.message); });
  }

  function enterSharedMode(id) {
    fetch('/api/share?id=' + encodeURIComponent(id)).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) throw new Error(j.error || 'Link ungültig.');
        return j;
      });
    }).then(function (j) {
      sharedData = (j.books || []).map(function (b) { return Object.assign({}, b, { note: '', quotes: [], tags: [] }); });
      var banner = document.createElement('div');
      banner.className = 'share-banner';
      banner.innerHTML = '👀 Geteilte Sammlung von <b>' + esc(j.owner || 'unbekannt') + '</b> — schreibgeschützt · '
        + '<a href="' + location.pathname + '">Zu meiner eigenen Bibliothek</a>';
      document.querySelector('.topbar').insertAdjacentElement('afterend', banner);
      switchTab('sammlung');
      refreshAll();
    }).catch(function (e) {
      toast(e.message);
      try { history.replaceState(null, '', location.pathname); } catch (er) {}
    });
  }

  // ───── v1.4: Lese-Erinnerung (lokale Benachrichtigung) ─────
  function reminderDue() {
    var s = loadSettings();
    if (!s.reminder || !('Notification' in window) || Notification.permission !== 'granted') return false;
    var hhmm = s.reminderTime || '19:00';
    var now = new Date();
    var target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), parseInt(hhmm.slice(0, 2), 10) || 19, parseInt(hhmm.slice(3), 10) || 0);
    var last = '';
    try { last = localStorage.getItem('bk_last_reminder') || ''; } catch (e) {}
    return now >= target && last !== now.toDateString();
  }
  function fireReminder() {
    if (!reminderDue()) return;
    try { localStorage.setItem('bk_last_reminder', new Date().toDateString()); } catch (e) {}
    var reading = lib().filter(function (b) { return b.status === 'reading'; })[0];
    try {
      new Notification('Hon 本 · Bücher Tracker', {
        body: reading ? ('Zeit für ein Kapitel in „' + reading.title + '"! 📖') : 'Zeit für dein tägliches Kapitel! 📖',
        icon: 'icons/icon-192.png'
      });
    } catch (e) {}
  }

  // ───── Theme & Einstellungen ─────
  var sysDark = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function themeMode() {
    var s = loadSettings();
    return s.themeMode || s.theme || 'dark'; // s.theme = Altbestand aus v1/v1.1
  }
  function applySettings() {
    var s = loadSettings();
    var mode = themeMode();
    var effective = mode === 'auto' ? ((sysDark && sysDark.matches) ? 'dark' : 'light') : mode;
    document.documentElement.dataset.theme = effective;
    $('themeToggle').textContent = mode === 'auto' ? '🌗' : (effective === 'dark' ? '🌙' : '☀️');
    document.documentElement.dataset.reduced = s.reduced ? '1' : '';
    $('setReducedMotion').checked = !!s.reduced;
    var tm = $('setThemeMode'); if (tm) tm.value = mode;
    var gi = $('setGoal'); if (gi) gi.value = parseInt(s.goal, 10) || 0;
    // Glas-Effekte: „Animationen reduzieren" wurde eben gesetzt → neu entscheiden, dann Schalter und Satz nachziehen
    try {
      if (window.Glas) {
        window.Glas.bewerten();
        var gs = $('setGlasImmer'); if (gs) gs.checked = window.Glas.immer();
        var gl = $('glasLage'); if (gl) gl.textContent = window.Glas.lageText();
      }
    } catch (e) { /* Zierde */ }
  }
  if (sysDark && sysDark.addEventListener) sysDark.addEventListener('change', function () {
    if (themeMode() === 'auto') applySettings();
  });

  // ───── Layout: Platz für schwebende Bottom-Leisten freihalten ─────
  // Bulk- und Timer-Leiste liegen fix über dem Dokument-Scroller. Ihre Höhe ist
  // NICHT konstant (die Bulk-Leiste bricht auf schmalen Geräten auf bis zu 4
  // Zeilen um ≈ 150px), darum wird sie gemessen statt geraten und als
  // --hon-overlay-h an das body-padding-bottom durchgereicht. Sonst stehen die
  // letzte Kartenreihe und der Footer hinter der Leiste, ohne Scroll-Reserve.
  var overlayH = -1;
  var overlayRO = ('ResizeObserver' in window)
    ? new ResizeObserver(function () { measureBottomOverlay(); })
    : null;
  function measureBottomOverlay() {
    var h = 0;
    ['bulkBar', 'timerBar'].forEach(function (id) {
      var el = document.getElementById(id);
      if (!el) return;
      var r = el.getBoundingClientRect();
      // + 8px = Abstand der Leiste zur Tab-Leiste (CSS bottom-Offset)
      if (r.height) h = Math.max(h, Math.round(r.height) + 8);
    });
    if (h === overlayH) return; // kein unnötiges Schreiben → keine RO-Schleife
    overlayH = h;
    document.documentElement.style.setProperty('--hon-overlay-h', h + 'px');
  }
  // Nach Ein-/Ausblenden einer Leiste aufrufen: neu messen + Größenänderungen
  // (Umbruch beim Drehen, längerer Zähler) beobachten
  function syncBottomOverlay() {
    if (overlayRO) {
      overlayRO.disconnect();
      ['bulkBar', 'timerBar'].forEach(function (id) {
        var el = document.getElementById(id);
        if (el) overlayRO.observe(el);
      });
    }
    measureBottomOverlay();
  }

  // ───── Init ─────
  function init() {
    applySettings();
    initLibObserver();
    // Scroll-Fallback für Browser ohne IntersectionObserver
    if (!('IntersectionObserver' in window)) {
      window.addEventListener('scroll', function () {
        if (currentTab !== 'sammlung' || libShown >= libFiltered.length) return;
        if (window.innerHeight + window.scrollY >= document.body.offsetHeight - 700) loadMoreLib();
      }, { passive: true });
    }
    refreshAll();
    renderHome();

    // Tabs
    $('mainTabs').addEventListener('click', function (e) {
      var t = e.target.closest('.tab'); if (t) switchTab(t.dataset.tab);
    });
    $('homeStartBtn').addEventListener('click', function () { switchTab('suche'); $('searchInput').focus(); });
    $('homeTipMore').addEventListener('click', function () { switchTab('tipps'); });

    // Suche
    $('searchBtn').addEventListener('click', function () { doSearch($('searchInput').value); });
    $('searchInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') doSearch(e.target.value); });
    $('quickChips').addEventListener('click', function (e) {
      var c = e.target.closest('.chip'); if (!c) return;
      document.querySelectorAll('#quickChips .chip').forEach(function (x) { x.classList.toggle('active', x === c); });
      doSearch(c.dataset.q);
    });

    // v2.11: Suchmodus Bücher ↔ Mangas ↔ Zeitschriften (Quellen + Schnellfilter wechseln mit)
    $('searchModeRow').addEventListener('click', function (e) {
      var mc = e.target.closest('.mode-chip'); if (!mc || mc.dataset.mode === searchMode) return;
      setSearchMode(mc.dataset.mode);
      $('searchGrid').innerHTML = '';
      $('searchEmpty').hidden = false;
      if ($('searchInput').value.trim()) doSearch($('searchInput').value);
    });

    // Sammlung: Filter
    ['filterStatus', 'filterGenre', 'sortLib', 'filterKind', 'filterPublisher', 'filterLoc'].forEach(function (id) {
      if ($(id)) $(id).addEventListener('change', renderLib);
    });
    $('exportBtn').addEventListener('click', exportJson);
    $('dupBtn').addEventListener('click', openDupModal);

    // v2.2: Ansicht Einzeln ↔ Serien
    $('viewToggle').addEventListener('click', function (e) {
      var b = e.target.closest('.vt-btn'); if (!b) return;
      libViewMode = b.dataset.view;
      document.querySelectorAll('#viewToggle .vt-btn').forEach(function (x) { x.classList.toggle('active', x === b); });
      renderLib();
    });
    // v2.2: Mehrfachauswahl
    $('selectBtn').addEventListener('click', function () { if (selectMode) exitSelectMode(); else enterSelectMode(); });

    // Empfehlungen
    $('recoRefresh').addEventListener('click', function () { renderReco(true); });

    // v1.6: Stimmungs-Picker
    $('moodChips').addEventListener('click', function (e) {
      var c = e.target.closest('.chip'); if (!c) return;
      document.querySelectorAll('#moodChips .chip').forEach(function (x) { x.classList.toggle('active', x === c); });
      pickByMood(c.dataset.mood);
    });

    // v1.6: Manuell erfassen
    $('manualEmptyBtn').addEventListener('click', openManualForm);
    $('manualBtn').addEventListener('click', openManualForm);

    // iOS-Safari: die ein-/ausblendende Toolbar verschiebt das visuelle Viewport
    // gegen das Layout-Viewport → die fixe Tab-Leiste wirkt versetzt. Ohne
    // Toolbar (Desktop/Standalone) ist hid = 0 → No-Op.
    (function () {
      var vv = window.visualViewport, tab = document.getElementById('mainTabs');
      if (!vv || !tab) return;
      var raf = 0;
      function apply() {
        raf = 0;
        // Ab 900px sitzt die Leiste sticky OBEN — dort darf nicht verschoben werden
        if (getComputedStyle(tab).position !== 'fixed') { tab.style.transform = ''; return; }
        var hid = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
        tab.style.transform = hid > 1 ? ('translateY(-' + hid + 'px)') : '';
      }
      function s() { if (!raf) raf = requestAnimationFrame(apply); }
      vv.addEventListener('resize', s);
      vv.addEventListener('scroll', s);
      apply();
    })();

    // Modal
    $('modalClose').addEventListener('click', closeDetail);
    $('modal').addEventListener('click', function (e) { if (e.target === $('modal')) closeDetail(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !$('modal').hidden) closeDetail(); });

    // Theme: Button wechselt Dunkel → Hell → Auto
    $('themeToggle').addEventListener('click', function () {
      var s = loadSettings();
      var order = ['dark', 'light', 'auto'];
      var next = order[(order.indexOf(themeMode()) + 1) % 3];
      s.themeMode = next; delete s.theme;
      saveSettings(s); applySettings();
      toast(next === 'auto' ? '🌗 Theme: automatisch (System)' : next === 'dark' ? '🌙 Dunkles Theme' : '☀️ Helles Papier-Theme');
    });
    $('setThemeMode').addEventListener('change', function (e) {
      var s = loadSettings(); s.themeMode = e.target.value; delete s.theme; saveSettings(s); applySettings();
    });
    $('setReducedMotion').addEventListener('change', function (e) {
      var s = loadSettings(); s.reduced = e.target.checked; saveSettings(s); applySettings();
    });
    $('setGlasImmer').addEventListener('change', function (e) {
      // nur im Gerät (bk_glas_immer, steht in der Cloud-Sperrliste), nicht in den synchronisierten Einstellungen
      try { window.Glas.immerSetzen(e.target.checked); } catch (err) { /* Zierde */ }
      applySettings();
    });
    $('setGoal').addEventListener('change', function (e) {
      var s = loadSettings(); s.goal = Math.max(0, parseInt(e.target.value, 10) || 0); saveSettings(s); applySettings();
      toast(s.goal ? '🎯 Lese-Ziel: ' + s.goal + ' Bücher pro Jahr' : 'Lese-Ziel deaktiviert');
      renderHome();
    });

    // Scanner + Zufallsrad + Tag-Filter + Sammlungs-Suche
    $('scanBtn').addEventListener('click', startScanner);
    $('rollBtn').addEventListener('click', rollNext);
    if ($('tbrFillBtn')) $('tbrFillBtn').addEventListener('click', openTbrSuggest);
    $('filterTag').addEventListener('change', renderLib);
    // Live-Suche entprellt (bei großen Sammlungen nicht bei jedem Tastendruck neu filtern)
    var libSearchTimer = null;
    $('libSearch').addEventListener('input', function () {
      clearTimeout(libSearchTimer);
      libSearchTimer = setTimeout(renderLib, 180);
    });

    // v1.4: laufende Lese-Session wiederherstellen + Erfolge prüfen
    renderTimerBar();
    setTimeout(checkAchievements, 1500);

    // v1.4: Sammlung teilen
    $('setShare').addEventListener('click', createShareLink);

    // v1.4: Lese-Erinnerung
    var sR = loadSettings();
    $('setReminder').checked = !!sR.reminder;
    if (sR.reminderTime) $('setReminderTime').value = sR.reminderTime;
    $('setReminder').addEventListener('change', function (e) {
      var s = loadSettings();
      if (e.target.checked && 'Notification' in window && Notification.permission !== 'granted') {
        Notification.requestPermission().then(function (p) {
          if (p !== 'granted') { e.target.checked = false; toast('Benachrichtigungen wurden nicht erlaubt.'); return; }
          s.reminder = true; saveSettings(s); toast('🔔 Lese-Erinnerung aktiv (' + ($('setReminderTime').value || '19:00') + ' Uhr)');
        });
      } else {
        s.reminder = e.target.checked; saveSettings(s);
        toast(s.reminder ? '🔔 Lese-Erinnerung aktiv' : 'Erinnerung aus');
      }
    });
    $('setReminderTime').addEventListener('change', function (e) {
      var s = loadSettings(); s.reminderTime = e.target.value || '19:00'; saveSettings(s);
    });
    setInterval(fireReminder, 60000);
    setTimeout(fireReminder, 4000);

    // v1.4: Geteilte Sammlung öffnen (?share=…)
    var shareId = null;
    try { shareId = new URLSearchParams(location.search).get('share'); } catch (e) {}
    if (shareId) enterSharedMode(shareId);

    // Goodreads CSV
    $('setGrImport').addEventListener('click', function () { $('grImportFile').click(); });
    $('grImportFile').addEventListener('change', function (e) {
      if (e.target.files && e.target.files[0]) importGoodreads(e.target.files[0]);
      e.target.value = '';
    });
    $('setGrExport').addEventListener('click', exportGoodreadsCsv);

    // v1.7: Aufräumen — Duplikate, Cover, DB-Reset
    $('setDup').addEventListener('click', openDupModal);
    $('setCovers').addEventListener('click', reloadMissingCovers);
    $('setReset').addEventListener('click', openResetModal);

    // Einstellungen: Cloud + Daten
    $('cloud-open-btn').addEventListener('click', function () { if (window.BKCloud) window.BKCloud.openModal(); });
    $('setExport').addEventListener('click', exportJson);
    $('setImport').addEventListener('click', function () { $('importFile').click(); });
    $('importFile').addEventListener('change', function (e) {
      if (e.target.files && e.target.files[0]) importJson(e.target.files[0]);
      e.target.value = '';
    });

    // Topbar-Schatten beim Scrollen
    var topbar = document.querySelector('.topbar');
    window.addEventListener('scroll', function () {
      topbar.classList.toggle('scrolled', window.scrollY > 8);
    }, { passive: true });

    // Service Worker — Bedingung ist der sichere Kontext, nicht stur https:.
    // isSecureContext ist auch auf http://localhost bzw. 127.0.0.1 wahr; genau dort
    // erlaubt der Browser Service Worker ausdruecklich. Vorher sprang er lokal nie
    // an, der Offline-/Update-Pfad war damit nur in Produktion ueberhaupt pruefbar.
    if ('serviceWorker' in navigator && window.isSecureContext) {
      navigator.serviceWorker.register('sw.js').catch(function () {});
    }
  }

  // ───── Werkzeugkasten für die Teilmodule füllen ─────
  // Alles hier ist entweder eine Funktionsdeklaration (stabile Referenz) oder
  // eine Konstante. VERÄNDERLICHE Variablen dürfen NICHT hierher — ein Teilmodul
  // bekäme nur eine Kopie und sähe spätere Änderungen nicht.
  HIntern.$ = $;
  HIntern.esc = esc;
  HIntern.toast = toast;
  HIntern.fmtDate = fmtDate;
  HIntern.lib = lib;
  HIntern.bookIndex = bookIndex;
  HIntern.seriesOf = seriesOf;
  HIntern.loadSessions = loadSessions;
  HIntern.loadSettings = loadSettings;
  HIntern.readDatesOf = readDatesOf;
  HIntern.LS_ACH = LS_ACH;
  HIntern.FORMAT_LBL = FORMAT_LBL;
  HIntern.GB = GB;
  HIntern.bookKey = bookKey;
  HIntern.dnbSearch = dnbSearch;
  HIntern.doSearch = doSearch;
  HIntern.gbFetch = gbFetch;
  HIntern.gbSearch = gbSearch;
  HIntern.normTitleKey = normTitleKey;
  HIntern.normVolume = normVolume;
  HIntern.olSearch = olSearch;
  // money NICHT hier ablegen: die Funktion lebt seit v3.6 in js/app-statistik.js,
  // in dieser Datei steht nur noch die Weiterleitung dorthin. Legte man die hier ab,
  // zeigte HIntern.money kurzzeitig auf sich selbst — und bliebe so, falls
  // app-statistik.js einmal nicht lädt: Endlosrekursion statt klarer Fehlermeldung.
  // Das Teilmodul trägt sich selbst ein.

  // Die Teilmodule (js/app-*.js) tragen sich in HonIntern ein. Fehlt eines — Netzfehler
  // beim Laden, lückenhafter Shell-Cache —, werfen die Weiterleitungen oben reihenweise
  // TypeErrors. init() bräche gleich beim ersten refreshAll() ab, und zwar STUMM: der
  // Wurf landet in ready.then(init, init) als unbehandelte Ablehnung, die App bliebe
  // einfach leer. Für jedes andere Begleitskript prüft app.js die Existenz
  // (if (window.HonStore), if (window.BKCloud)) — für HonIntern bisher nicht.
  var PFLICHT_MODULE = {
    'js/app-statistik.js': 'renderStats',
    'js/app-quellen.js': 'searchMangas',
    'js/app-erfolge.js': 'achStats',
    'js/app-jahr.js': 'openYearReview'
  };
  function fehlendeModule() {
    return Object.keys(PFLICHT_MODULE).filter(function (d) {
      return typeof HIntern[PFLICHT_MODULE[d]] !== 'function';
    });
  }
  function meldeFehlendeModule(fehlend) {
    var el = document.getElementById('view-home') || document.body;
    var box = document.createElement('div');
    box.className = 'empty';
    box.innerHTML = '<div class="big">🧩</div>'
      + '<p><strong>Ein Teil der App wurde nicht geladen.</strong></p>'
      + '<p class="muted">Fehlt: ' + esc(fehlend.join(', ')) + '</p>'
      + '<p class="muted">Meist reicht ein Neuladen. Bleibt es dabei, hilft „Jetzt aktualisieren" im Update-Hinweis.</p>';
    var btn = document.createElement('button');
    btn.className = 'btn-primary';
    btn.style.marginTop = '12px';
    btn.textContent = '🔄 Neu laden';
    btn.addEventListener('click', function () {
      // Kein Neuladen über einen ungesicherten Wiederherstellungs-Code hinweg (erscheint nur einmal)
      if (window.BKCloud && window.BKCloud.zumCode && window.BKCloud.zumCode()) return;
      location.reload();
    });
    box.appendChild(btn);
    el.insertBefore(box, el.firstChild);
  }

  // Erst starten, wenn der IndexedDB-Speicher geladen/migriert ist (sonst wäre die Sammlung kurz leer)
  var gestartet = false;
  function boot() {
    // Nur EINMAL. init() registriert Klick-Horcher; liefe es zweimal, würde jeder
    // Knopf seine Aktion doppelt auslösen — ein Import liefe zweimal, ein Löschen
    // zweimal. js/cloud.js schützt sich an derselben Stelle genauso.
    if (gestartet) return;
    gestartet = true;
    var fehlend = fehlendeModule();
    if (fehlend.length) { meldeFehlendeModule(fehlend); return; }
    var ready = (window.HonStore && window.HonStore.ready) ? window.HonStore.ready : Promise.resolve();
    ready.then(init, init);
    // Vor dem Schließen die Bücher sicher persistieren. flush() schreibt nur, wenn in DIESEM Fenster
    // etwas aussteht — bis v3.16 schrieb es immer und löschte, was ein anderes Fenster eingetragen hatte.
    window.addEventListener('pagehide', function () { if (window.HonStore) window.HonStore.flush(); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();

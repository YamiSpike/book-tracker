/* ═══════════════════════════════════════════════════════════════════════════
   „Was ist neu" — Update-Fenster (Muster aus dem Japan Navigator, v65)

   Zeigt nach einem Update genau die Änderungen, die seit dem letzten Besuch
   dazugekommen sind, und merkt sich die gesehene Version in localStorage.

   Einbinden NACH der Stelle, an der APP_VERSION definiert ist.
   Manuell öffnen: WhatsNew.zeigen()
   ═══════════════════════════════════════════════════════════════════════════ */
(function (global) {
  'use strict';

  // ── Änderungen, neueste zuerst ──────────────────────────────────────────
  // { v, titel, punkte: [ [Icon, Überschrift, Erklärung], … ] }
  // v muss exakt dem Präfix von APP_VERSION entsprechen (z. B. "v39").
  var CHANGELOG = [
    { v: "v3.17", titel: "Deine Sammlung geht nicht mehr verloren", punkte: [
      ["🪟", "Zwei Fenster, eine Sammlung", "Hast du Hon zweimal offen, etwa als App und im Browser, werden beide Stände zusammengeführt und beide Fenster zeigen dasselbe. Vorher überschrieb ein Fenster das andere. Schließe nach diesem Update einmal alle alten Hon-Fenster."],
      ["☁️", "Neues Gerät holt alles ab", "Hattest du irgendwann einmal „Alles löschen“ benutzt, konnte das Anmelden auf einem weiteren Gerät die Sammlung in der Cloud leeren. Das passiert nicht mehr."],
      ["💾", "Sofort gespeichert", "Trägst du ein Buch ein und schließt Hon im selben Moment, ist es beim nächsten Start da. Ist der Speicher deines Geräts voll, sagt Hon das jetzt."],
      ["⏱️", "Lese-Session bleibt beendet", "Mit Cloud-Konto kam eine beendete Lese-Session zurück und wurde doppelt gezählt. Eine laufende Session gehört jetzt zu dem Gerät, auf dem du sie startest."],
      ["👀", "Geteilte Sammlungen wirklich nur zum Ansehen", "In der Sammlung einer anderen Person lassen sich keine eigenen Bücher mehr löschen, und fremde Bücher zählen nicht mehr für deine Abzeichen."]
    ]},
    { v: "v3.16", titel: "Deinen Wiederherstellungs-Code sicher aufheben", punkte: [
      ["🔑", "Code sichern", "Nach dem Anlegen eines Kontos und nach jedem Zurücksetzen kannst du den Code kopieren, als Datei speichern oder teilen. Schließt du das Fenster ohne Sicherung, fragt die App vorher nach — der Code erscheint nur dieses eine Mal."],
      ["✉️", "Neuer Code auch beim Weg per E-Mail", "Setzt du dein Passwort per E-Mail-Code zurück, siehst du jetzt auch den neuen Wiederherstellungs-Code. Vorher galt der alte nicht mehr, ohne dass es angezeigt wurde."]
    ]},
    { v: "v3.15", titel: "Neues App-Icon", punkte: [
      ["🎨", "Neues App-Icon", "Hon hat ein neues Symbol auf dem Startbildschirm."]
    ]},
    { v: "v3.14", titel: "Abgleich zwischen Geräten", punkte: [
      ["🔄", "Änderungen von anderen Geräten kommen von selbst", "Ist die App offen, holt sie jede Minute und beim Zurückkehren in die App die Änderungen deiner anderen Geräte, ohne dass du neu laden musst."],
      ["☁️", "Kein Eintrag bleibt mehr hängen", "Scheitert ein Speichern in der Cloud, etwa bei schwachem Netz, versucht die App es beim nächsten Abgleich erneut, statt die Änderung nur auf dem Gerät zu behalten."],
      ["🧹", "Ruhiger im Hintergrund", "Mehrere Abgleiche gleichzeitig gibt es nicht mehr, und eine gestörte Antwort der Cloud wird nicht mehr als „leere Sammlung“ missverstanden."]
    ]},
    { v: "v3.13", titel: "Aufgeräumt im Hintergrund", punkte: [
      ["🔒", "Fehlermeldung noch sparsamer", "Die stille Fehlermeldung schneidet jetzt auch aus der Seitenwechsel-Spur alles hinter dem Fragezeichen ab und meldet bei Safari keine Fehler mehr, die gar nicht von der App stammen."],
      ["🫧", "Blasen räumen sich zuverlässig auf", "Wird die Seite mitten in einer Blasen-Animation ausgeblendet, bleiben keine Blasen mehr stehen."],
      ["📶", "Ohne Netz kein Fehlalarm beim Update-Check", "Scheitert die stille Prüfung auf eine neue Version, etwa im Flugmodus, bleibt das jetzt ohne Folgen."]
    ]},
    { v: "v3.12", titel: "Glas, Licht und stille Fehlermeldung", punkte: [
      ["🫧", "Liquid-Glas mit Spotlight und Blasen", "Kopfleiste, Tab-Leiste, Fenster und Meldungen sind jetzt Milchglas im Kerzenlicht-Ton. Unter Maus oder Finger folgt ein weicher Lichtfleck, und wer ein Buch einträgt oder seinen Status ändert, sieht ein paar Blasen aufsteigen. Bei „Bewegung reduzieren“ am Gerät oder „Animationen reduzieren“ in der App bleiben die Effekte aus."],
      ["🎚️", "Schalter in den Einstellungen", "Unter Einstellungen → Darstellung zeigt „Spotlight und Blasen trotzdem zeigen“ die Effekte auch bei reduzierter Bewegung. Darunter steht, was dein Gerät meldet. Der Schalter gilt nur für dieses Gerät."],
      ["🩺", "Stille Fehlermeldung", "Passiert in der App etwas Unerwartetes, geht eine kurze, anonyme Meldung an den Entwickler: Version und die Stelle im Programm. Nie dabei: Buchtitel, Notizen, Zitate, Konto, Suchbegriffe oder eine Spur deiner Klicks. Ohne Netz wird nichts gesendet, und die App läuft unverändert weiter."]
    ]},
    { v: "v3.11", titel: "Versionen im Dropdown", punkte: [
      ["🔽", "Eine Auswahl statt Reitern", "„Was ist neu“ zeigt die Versionen jetzt in einer Auswahlliste: Version wählen und nur deren Änderungen lesen. Das ist übersichtlicher als eine Reiterleiste, vor allem bei vielen Versionen."]
    ]},
    { v: "v3.10", titel: "Änderungen als Reiter statt als lange Liste", punkte: [
      ["🗂️", "Eine Version pro Reiter", "Das Fenster „Was ist neu“ zeigt die Versionen jetzt als Reiter. Du tippst eine Version an und liest nur deren Änderungen, statt durch eine lange Liste zu scrollen. Die neuesten Versionen stehen vorn, ältere liegen unter „Ältere“."],
      ["⚙️", "Jederzeit in den Einstellungen", "Unter Einstellungen → Über öffnet „Was ist neu“ die komplette Historie aller Versionen, auch nach dem Update-Hinweis."],
    ]},
    { v: "v3.9", titel: "Die Seite steht beim Öffnen still", punkte: [
      ["🧘", "Kein Rucken mehr beim Start", "Beim Öffnen stand die Fußzeile kurz mitten auf der noch leeren Seite und wurde dann vom Inhalt nach unten geschoben — die ganze Seite ruckte. Jetzt beginnt sie gleich unterhalb des Bildschirms, und alles steht vom ersten Moment an still."],
    ]},
    { v: "v3.8", titel: "Der Sync traut sich nicht mehr zu viel zu", punkte: [
      ["🧭", "Erst schauen, dann schreiben", "Konnte die App beim Start nicht mit der Cloud sprechen — Flugmodus, schlechtes Netz, Serverproblem —, schob sie ihren eigenen Stand trotzdem hoch, sobald das Netz zurückkam. Was nur in der Cloud lag, war damit weg. Jetzt wird erst hochgeladen, wenn wenigstens einmal erfolgreich abgeglichen wurde."],
      ["🔍", "Unlesbare Cloud-Daten stoppen den Sync", "Fehlte ein Hilfsprogramm zum Entpacken, sah die App die Cloud-Sammlung als leer an — und überschrieb sie. Jetzt bricht sie stattdessen ab und sagt, dass ein Neuladen hilft."],
      ["📢", "Fehler heißen jetzt Fehler", "Antworten wie „Sammlung zu groß“ oder „Server nicht erreichbar“ liefen stumm durch, und die Statuszeile schrieb trotzdem „Synchronisiert ✓“. Man hielt seine Sammlung für gesichert, während seit Tagen nichts mehr ankam."],
      ["🖼️", "Kaputte Titelbilder bleiben nicht kleben", "Ein Cover, das beim Laden scheiterte, blieb als Fehler gespeichert — auch wenn die Quelle längst wieder lief. Jetzt wird es verworfen und beim nächsten Anschauen neu geholt."],
      ["📷", "Der Barcode-Scanner überlebt Updates", "Sein Programmteil wurde nach jedem Update aus dem Zwischenspeicher geworfen und war offline nicht mehr da. Jetzt gehört er fest zur installierten Version."]
    ]},
    { v: "v3.7", titel: "Eine Falle entschärft", punkte: [
      ["🛟", "„Alles löschen“ ohne Konto räumte später die Cloud leer", "Wer die Sammlung löschte, während kein Cloud-Konto verbunden war, hinterließ eine unsichtbare Notiz „hier wurde gelöscht“. Beim späteren Anmelden wurde diese Notiz ernst genommen: die Sammlung aus der Cloud kam nicht an — und wurde stattdessen mit dem leeren Stand überschrieben. Der Hinweis im Löschen-Fenster sagte ausdrücklich „nur auf diesem Gerät“. Behoben; die Notiz entsteht jetzt nur noch mit verbundenem Konto und merkt sich, zu welchem."],
      ["📴", "Die App startet auch offline zuverlässiger", "Beim Update wurde die alte Fassung einer Datei gelöscht, bevor die neue sicher gespeichert war. Ging beim Speichern etwas schief — etwa wenn der Browserspeicher voll ist —, fehlten hinterher beide. Offline blieb die App dann leer. Jetzt wird erst gesichert, dann aufgeräumt."],
      ["🔐", "Der Sync bleibt bei seiner App", "Die Schnittstelle nahm bisher entgegen, für welche App sie Daten liefern soll. Da Bücher-, Japan- und Nihongo-App dieselbe Datenbank benutzen, hätte ein abhandengekommener Zugang damit weiter gereicht als nötig. Sie bedient jetzt nur noch die Bücher."]
    ]},
    { v: "v3.6", titel: "Umbau im Maschinenraum", punkte: [
      ["🧱", "Die App ist in Bausteine zerlegt", "Der Programmcode steckte zu einem großen Teil in einer einzigen, sehr langen Datei. Statistik, Manga- und Zeitschriften-Quellen, Jahresrückblick und Abzeichen sind jetzt eigene Bausteine. An der App ändert sich nichts — sie lädt nur in Stücken, die man einzeln überblicken und prüfen kann."],
      ["🧪", "Ein Sicherheitsnetz davor", "Vor dem Umbau ist eine Testreihe entstanden, die die App fernsteuert und ihr Verhalten festhält: Sammlung, Filter, Sortierung, Statistik, Detailfenster, Serien, Duplikate. Dieselbe Reihe läuft nach dem Umbau unverändert durch — deshalb wissen wir, dass nichts verrutscht ist."]
    ]},
    { v: "v3.5", titel: "Ein Riegel mehr", punkte: [
      ["🔒", "Die App erlaubt dem Browser weniger", "Ab jetzt gilt eine feste Regel, welche Adressen die Seite überhaupt ansprechen darf und woher Code kommen darf — Skripte nur noch aus der App selbst. Falls je etwas Fremdes den Weg in eine Buchbeschreibung fände, könnte es nicht mehr loslaufen. Du merkst davon nichts; Suche, Cover und Sync funktionieren unverändert."],
      ["🔗", "Teilen-Links bleiben unverwechselbar", "Zwei Zeichen der Link-Kennung fielen intern unter den Tisch. Praktisch ist nie etwas passiert, aber theoretisch konnten zwei verschiedene Links auf denselben Eintrag zeigen. Alte Links funktionieren weiter."],
      ["🧪", "Die App prüft sich vor jeder Auslieferung selbst", "Eine Testreihe kontrolliert jetzt automatisch, dass bei einer neuen Version keine Versionsnummer und keine Datei zurückbleibt — der Fehler, der bei v14.2 die Anzeige auf der alten Nummer stehen ließ."]
    ]},
    { v: "v3.4", titel: "Aufräumen unter der Haube", punkte: [
      ["🛡️", "Der Cover-Speicher hat jetzt eine Obergrenze", "Bisher sammelte die App jedes einmal geladene Titelbild für immer an. Bei großen Sammlungen wuchs das ungebremst — und wenn dem Browser der Platz ausgeht, wirft er im Zweifel ALLES weg, was diese Seite gespeichert hat. Auch deine Bücher. Ab jetzt bleiben die zuletzt gesehenen Cover liegen, ältere weichen. Ein verdrängtes Titelbild lädt beim nächsten Anschauen einfach neu."],
      ["☁️", "Der Sync sagt die Wahrheit", "Lehnte der Server eine Anfrage ab, stand trotzdem „Synchronisiert ✓“ da. Jetzt siehst du, dass es nicht geklappt hat — und die App wartet kurz, statt weiter anzuklopfen."],
      ["📥", "Bücher aus der Cloud kamen in einem Fall nicht an", "Auf einem frischen Gerät konnte die Sammlung stumm leer bleiben, wenn sie unkomprimiert in der Cloud lag. Gefunden beim Testen, behoben."],
      ["🔗", "Teilen-Links gehören wieder dir allein", "Wer den Link kannte, konnte ihn löschen — auch von einem fremden Konto aus. Jetzt darf das nur noch, wem er gehört."]
    ]},
    { v: "v3.3", titel: "Neue Versionszählung", punkte: [
      ["🔢", "Versionsnummer neu gezählt", "Bisher stieg die ganze Zahl fast bei jeder Auslieferung — so kam v14.2 zustande. Ab jetzt zählt die Stelle hinter dem Punkt fortlaufend, die ganze Zahl steigt nur noch bei echten Umbauten. Rückwirkend auf alle 27 Auslieferungen angewendet ergibt das v3.3. Es fehlt nichts, die App ist dieselbe — nur die Nummer ist wieder handlich."]
    ]},
    { v: "v3.1", titel: "Du siehst jetzt, was sich geändert hat", punkte: [
      ["🆕", "Dieses Fenster", "Nach einem Update erscheint eine kurze Übersicht der Neuerungen."]
    ]},
    { v: "v3", titel: "Das Sammler-Paket", punkte: [
      ["📍", "Standort", "Wo im Regal ein Buch steht."],
      ["🤝", "Verleih", "Wer hat was ausgeliehen."],
      ["💶", "Ausgaben", "Was die Sammlung gekostet hat."],
      ["⏱️", "Lese-Tempo", "Wie schnell du durchkommst."],
      ["📉", "Abbruch-Analyse", "Welche Bücher liegen bleiben — und woran es liegt."]
    ]},
    { v: "v2.14", titel: "Mehr Manga-Cover", punkte: [
      ["🖼️", "Serien-basiert nachladen", "Gedrosselt, dafür findet er nahezu alle Titelbilder."]
    ]},
    { v: "v2.13", titel: "Cover mehrsprachig suchen", punkte: [
      ["🌍", "Auch fremdsprachige Ausgaben", "Findet Bilder, die unter deutschem Titel fehlen."]
    ]}
  ];

  var KEY = 'bk_seen_version';          // merkt die zuletzt gesehene Version
  var PREFIX = 'bk_';    // Speicher-Präfix dieser App

  // APP_VERSION kann `const` im globalen Script-Scope sein (dann NICHT auf
  // window) oder eine window-Eigenschaft. Beide Fälle abdecken.
  function version() {
    try {
      var v = (typeof APP_VERSION === 'string') ? APP_VERSION
            : (typeof global.APP_VERSION === 'string') ? global.APP_VERSION : null;
      if (!v) { try { v = localStorage.getItem(PREFIX + 'app_version'); } catch (e) {} }
      return v ? String(v).split('-')[0] : null;
    } catch (e) { return null; }
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // Wurde die App auf diesem Gerät schon wirklich benutzt? Statt einer festen
  // Schlüsselliste (die bei Wrapper-Funktionen leicht veraltet) wird jeder
  // Schlüssel mit dem App-Präfix geprüft. Leere Werte und die Update-Mechanik
  // selbst zählen nicht — sonst gälte schon der allererste Start als "benutzt".
  function schonBenutzt() {
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k || k.indexOf(PREFIX) !== 0) continue;
        if (k === KEY || /_app_version$|_upd_|_seen_|_dismissed$/.test(k)) continue;
        var v = String(localStorage.getItem(k) || '').trim();
        if (v === '' || v === '{}' || v === '[]' || v === 'null'
            || v === '0' || v === 'false') continue;
        return true;
      }
    } catch (e) {}
    return false;
  }

  // Alles, was NACH der zuletzt gesehenen Version dazukam.
  function seit(gesehen) {
    if (!gesehen) return [];
    for (var i = 0; i < CHANGELOG.length; i++) {
      if (CHANGELOG[i].v === gesehen) return CHANGELOG.slice(0, i);
    }
    return CHANGELOG.slice(0, 3);   // unbekannter Altstand: die letzten drei
  }

  // ── Aussehen ────────────────────────────────────────────────────────────
  var A1 = '#c9a06a', A2 = '#8a6234', BG1 = '#0e0b07', BG2 = '#1c160f', FG = '#f4ece0';

  function css() {
    return '#whatsnew{position:fixed;inset:0;z-index:100070;display:flex;'
      + 'align-items:center;justify-content:center;padding:16px;'
      + 'padding-bottom:calc(16px + env(safe-area-inset-bottom,0px));'
      + 'background:rgba(4,4,10,.86);backdrop-filter:blur(9px);'
      + '-webkit-backdrop-filter:blur(9px);animation:wn-ein .24s ease-out}'
      + '#whatsnew.zu{opacity:0;transition:opacity .2s ease-out}'
      + '@keyframes wn-ein{from{opacity:0}to{opacity:1}}'
      + '.wn-karte{position:relative;width:min(95vw,480px);max-height:86vh;max-height:86dvh;'
      + 'overflow-y:auto;-webkit-overflow-scrolling:touch;'
      + 'background:linear-gradient(165deg,' + BG2 + ',' + BG1 + ');'
      + 'border:1px solid ' + A2 + '55;border-radius:18px;padding:20px 18px 16px;'
      + 'box-shadow:0 26px 70px rgba(0,0,0,.62);'
      + 'animation:wn-karte .3s cubic-bezier(.16,1,.3,1)}'
      + '@keyframes wn-karte{from{transform:translateY(14px) scale(.97)}to{transform:none}}'
      + '.wn-zu{position:sticky;float:right;top:0;margin:-6px -4px 0 0;width:32px;height:32px;'
      + 'border-radius:50%;border:1px solid ' + A2 + '55;background:rgba(255,255,255,.06);'
      + 'color:' + FG + ';font-size:14px;cursor:pointer;display:flex;align-items:center;'
      + 'justify-content:center;line-height:1;transition:background .18s ease-out,transform .12s ease-out;'
      + 'touch-action:manipulation;-webkit-tap-highlight-color:transparent}'
      + '.wn-zu:hover{background:rgba(255,255,255,.13)}.wn-zu:active{transform:scale(.92)}'
      + '.wn-kopf{display:flex;align-items:center;gap:12px;margin:0 34px 15px 0}'
      + '.wn-sig{width:44px;height:44px;flex-shrink:0;border-radius:12px;'
      + 'background:linear-gradient(140deg,' + A1 + ',' + A2 + ');color:#fff;font-size:21px;'
      + 'font-weight:700;display:flex;align-items:center;justify-content:center;'
      + 'box-shadow:0 4px 14px ' + A2 + '55}'
      + '.wn-titel{font-size:17px;font-weight:800;color:' + FG + ';letter-spacing:-.01em}'
      + '.wn-sub{font-size:11px;opacity:.62;color:' + FG + ';margin-top:2px;line-height:1.4}'
      + '.wn-block{margin:0 0 14px}'
      + '.wn-vers{display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700;'
      + 'color:' + FG + ';margin:0 0 9px;line-height:1.4}'
      + '.wn-vers span{flex-shrink:0;font-size:10px;font-weight:800;letter-spacing:.04em;'
      + 'background:' + A2 + '30;color:' + A1 + ';border:1px solid ' + A2 + '66;'
      + 'border-radius:999px;padding:3px 9px}'
      + '.wn-tabs{margin:0 0 12px}'
      + '.wn-select{width:100%;padding:10px 12px;border-radius:11px;font-size:13px;font-weight:700;'
      + 'color:' + FG + ';background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.14);'
      + 'font-family:inherit;cursor:pointer;text-overflow:ellipsis}'
      + '.wn-select:focus-visible{outline:2px solid ' + A1 + ';outline-offset:2px}'
      + '.wn-select option{color:#111}'
      + '.wn-punkt{display:flex;align-items:flex-start;gap:10px;padding:8px 10px;margin:0 0 5px;'
      + 'background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.075);border-radius:10px}'
      + '.wn-icon{font-size:17px;line-height:1.25;flex-shrink:0;width:22px;text-align:center}'
      + '.wn-name{font-size:12.5px;font-weight:700;color:' + FG + ';line-height:1.35}'
      + '.wn-text{font-size:11px;opacity:.66;color:' + FG + ';line-height:1.5;margin-top:2px}'
      + '.wn-fuss{display:flex;gap:8px;flex-wrap:wrap;position:sticky;bottom:-16px;'
      + 'margin:16px -18px -16px;padding:13px 18px 16px;'
      + 'background:linear-gradient(to bottom,' + BG2 + '00,' + BG2 + ' 22%)}'
      + '@media(max-width:420px){.wn-fuss{margin:14px -14px -14px;padding:12px 14px 14px}}'
      + '.wn-btn{flex:1;min-width:140px;padding:12px;border-radius:11px;font-size:13px;'
      + 'font-weight:700;cursor:pointer;border:1px solid ' + A2 + '66;'
      + 'background:linear-gradient(135deg,' + A1 + ',' + A2 + ');color:#fff;'
      + 'transition:transform .12s ease-out,filter .18s ease-out;'
      + 'touch-action:manipulation;-webkit-tap-highlight-color:transparent}'
      + '.wn-btn:hover{filter:brightness(1.1)}.wn-btn:active{transform:scale(.97)}';
  }

  function stilEinmalig() {
    if (document.getElementById('wn-stil')) return;
    var s = document.createElement('style');
    s.id = 'wn-stil'; s.textContent = css();
    document.head.appendChild(s);
  }

  // ── Fenster ─────────────────────────────────────────────────────────────
  var escHandler = null;

  function zeigen(eintraege, manuell) {
    if (document.getElementById('whatsnew')) return;
    var liste = (eintraege && eintraege.length) ? eintraege : CHANGELOG.slice(0, 2);
    stilEinmalig();

    var ov = document.createElement('div');
    ov.id = 'whatsnew';
    ov.innerHTML =
      '<div class="wn-karte" role="dialog" aria-modal="true" aria-label="Was ist neu">'
      + '<button class="wn-zu" type="button" aria-label="Schließen">✕</button>'
      + '<div class="wn-kopf"><div class="wn-sig">本</div><div>'
      + '<div class="wn-titel">Was ist neu</div>'
      + '<div class="wn-sub">' + (manuell ? 'Alle Versionen' : 'Die App wurde aktualisiert')
      + ' · Version ' + esc(version() || '') + '</div></div></div>'
      + '<div class="wn-tabs"></div>'
      + '<div class="wn-panel" role="tabpanel" aria-live="polite"></div>'
      + '<div class="wn-fuss"><button class="wn-btn" type="button">Alles klar</button></div>'
      + '</div>';

    document.body.appendChild(ov);
    reiterAufbauen(ov, liste);
    ov.querySelector('.wn-zu').addEventListener('click', schliessen);
    ov.querySelector('.wn-btn').addEventListener('click', schliessen);
    ov.addEventListener('click', function (e) { if (e.target === ov) schliessen(); });
    escHandler = function (e) { if (e.key === 'Escape') schliessen(); };
    document.addEventListener('keydown', escHandler);
    try { ov.querySelector('.wn-btn').focus(); } catch (e) {}
  }

  // Versionen: ein Dropdown mit allen Einträgen, neueste zuerst.
  function panelHtml(e) {
    return '<div class="wn-block"><div class="wn-vers"><span>' + esc(e.v) + '</span>'
      + esc(e.titel) + '</div>'
      + e.punkte.map(function (p) {
          return '<div class="wn-punkt"><div class="wn-icon">' + esc(p[0]) + '</div><div>'
            + '<div class="wn-name">' + esc(p[1]) + '</div>'
            + '<div class="wn-text">' + esc(p[2]) + '</div></div></div>';
        }).join('')
      + '</div>';
  }

  function reiterAufbauen(ov, liste) {
    var leiste = ov.querySelector('.wn-tabs');
    var panel = ov.querySelector('.wn-panel');
    if (!leiste || !panel) return;
    var auswahl = null;

    function waehle(i) {
      panel.innerHTML = panelHtml(liste[i]);
      if (auswahl) auswahl.value = String(i);
      var karte = ov.querySelector('.wn-karte');
      if (karte) karte.scrollTop = 0;
    }

    // Bei nur einer Version gibt es nichts auszuwählen.
    if (liste.length > 1) {
      auswahl = document.createElement('select');
      auswahl.className = 'wn-select'; auswahl.setAttribute('aria-label', 'Version wählen');
      auswahl.innerHTML = liste.map(function (e, i) {
        return '<option value="' + i + '">' + esc(e.v) + ' · ' + esc(e.titel) + '</option>';
      }).join('');
      auswahl.addEventListener('change', function () { waehle(parseInt(auswahl.value, 10)); });
      leiste.appendChild(auswahl);
    } else { leiste.hidden = true; }
    waehle(0);
  }

  function schliessen() {
    var ov = document.getElementById('whatsnew');
    if (!ov) return;
    var v = version();
    if (v) { try { localStorage.setItem(KEY, v); } catch (e) {} }
    if (escHandler) { document.removeEventListener('keydown', escHandler); escHandler = null; }
    ov.classList.add('zu');
    setTimeout(function () { if (ov.parentNode) ov.parentNode.removeChild(ov); }, 230);
  }

  // ── Start ───────────────────────────────────────────────────────────────
  function pruefen() {
    var jetzt = version();
    if (!jetzt) return;
    var gesehen = null;
    try { gesehen = localStorage.getItem(KEY); } catch (e) {}

    if (!gesehen) {
      // Kein Merker — zwei sehr verschiedene Fälle:
      // (a) frische Installation → still merken, nichts zeigen
      // (b) App war längst in Benutzung, kannte den Merker aber noch nicht
      //     (dieses Fenster kam erst jetzt dazu) → hier MUSS es erscheinen
      if (schonBenutzt()) {
        setTimeout(function () { zeigen(CHANGELOG.slice(0, 2), false); }, 1400);
        return;
      }
      try { localStorage.setItem(KEY, jetzt); } catch (e) {}
      return;
    }
    if (gesehen === jetzt) return;

    var neu = seit(gesehen);
    if (!neu.length) { try { localStorage.setItem(KEY, jetzt); } catch (e) {} return; }
    setTimeout(function () { zeigen(neu, false); }, 1400);
  }

  global.WhatsNew = {
    zeigen: function () { zeigen(CHANGELOG, true); },
    pruefen: pruefen,
    changelog: CHANGELOG
  };

  function knopfBinden() {
    var b = document.getElementById('wn-oeffnen');
    if (b) b.addEventListener('click', function () { zeigen(CHANGELOG, true); });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { knopfBinden(); pruefen(); });
  } else { knopfBinden(); pruefen(); }
})(window);

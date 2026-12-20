/* Wiederherstellungs-Code sichern: kopieren, als Datei speichern, teilen.
   Vorlage ~/.claude/vorlagen/code-sichern/ (Herkunft Drinky v1.48), hier als klassisches Skript,
   weil Books keine ES-Module lädt: alles hängt an window.CodeSichern.
   Reine Helfer, beim Laden läuft nichts. Der Code verlässt das Gerät nur, wenn die Person
   ihn selbst teilt — an einen Server geht nichts. Prüfung: scripts/code-sichern-test.mjs */
(function (g) {
  'use strict';

  /** Dateiname ohne Sonderzeichen, z. B. „hon-bucher-tracker-wiederherstellungs-code.txt“. */
  function dateiName(app) {
    var slug = String(app || 'Hon Bücher Tracker').toLowerCase().normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return (slug || 'konto') + '-wiederherstellungs-code.txt';
  }

  /** Inhalt der Sicherungsdatei: Konto (falls bekannt), Code und wofür er gut ist. */
  function dateiText(code, opt) {
    opt = opt || {};
    var app = opt.app || 'Hon Bücher Tracker';
    var zeilen = [app + ' — Wiederherstellungs-Code', ''];
    if (opt.email) zeilen.push('Konto: ' + opt.email);
    zeilen.push('Code: ' + code, '',
      'Mit diesem Code setzt du dein Passwort zurück, falls du es vergisst.',
      'Das Konto gilt auch für deine anderen Apps mit demselben Login.',
      'Bewahre die Datei sicher auf und gib den Code an niemanden weiter.', '');
    return zeilen.join('\n');
  }

  /** In die Zwischenablage. → Promise<boolean> */
  function kopieren(code) {
    function alterWeg() {
      try {
        var t = document.createElement('textarea');
        t.value = code; t.setAttribute('readonly', '');
        t.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px';
        document.body.appendChild(t); t.select(); t.setSelectionRange(0, code.length);
        var ok = document.execCommand('copy'); t.remove(); return !!ok;
      } catch (e) { return false; }
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText)
        return navigator.clipboard.writeText(code).then(function () { return true; }, alterWeg);
    } catch (e) { /* alter Weg */ }
    return Promise.resolve(alterWeg());
  }

  /** Als Textdatei laden. → boolean: ob der Download angestoßen wurde (ankommen sieht nur das Gerät) */
  function dateiSpeichern(code, opt) {
    opt = opt || {};
    try {
      var blob = new Blob([dateiText(code, opt)], { type: 'text/plain;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url; a.download = dateiName(opt.app); a.rel = 'noopener'; a.style.display = 'none';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      return true;
    } catch (e) { return false; }
  }

  function teilenMoeglich() { return typeof navigator !== 'undefined' && typeof navigator.share === 'function'; }

  /** Teilen-Menü des Geräts. → Promise<'ok'|'abgebrochen'|'nein'> */
  function teilen(code, opt) {
    opt = opt || {};
    if (!teilenMoeglich()) return Promise.resolve('nein');
    try {
      return navigator.share({ title: (opt.app || 'Hon Bücher Tracker') + ' — Wiederherstellungs-Code', text: dateiText(code, opt) })
        .then(function () { return 'ok'; }, function (e) { return e && e.name === 'AbortError' ? 'abgebrochen' : 'nein'; });
    } catch (e) { return Promise.resolve('nein'); }
  }

  g.CodeSichern = { dateiName: dateiName, dateiText: dateiText, kopieren: kopieren, dateiSpeichern: dateiSpeichern, teilen: teilen, teilenMoeglich: teilenMoeglich };
})(typeof window !== 'undefined' ? window : globalThis);

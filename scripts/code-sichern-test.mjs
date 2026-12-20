// Wiederherstellungs-Code sichern (js/code-sichern.js): Dateiname, Dateiinhalt, Teilen und Kopieren
// mit vorgetäuschtem Browser. Das klassische Skript läuft in einer eigenen vm-Umgebung mit window.
// Das Fenster selbst (Rückfrage beim Schließen) prüft der Browserlauf, nicht dieser Test.
// Aufruf: node --test scripts/code-sichern-test.mjs   (Vorlage ~/.claude/vorlagen/code-sichern/)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const QUELLE = fs.readFileSync(fileURLToPath(new URL('../js/code-sichern.js', import.meta.url)), 'utf8');
function lade(navigator) {
  const window = {};
  vm.runInNewContext(QUELLE, { window, navigator, Promise });
  return window.CodeSichern;
}

test('dateiName: kleingeschrieben, ohne Sonderzeichen, mit Rückfall', () => {
  const { dateiName } = lade({});
  assert.equal(dateiName('Hon Bücher Tracker'), 'hon-bucher-tracker-wiederherstellungs-code.txt');
  assert.equal(dateiName('Äon Empire'), 'aon-empire-wiederherstellungs-code.txt');
  assert.equal(dateiName('!!!'), 'konto-wiederherstellungs-code.txt');
  assert.equal(dateiName(), 'hon-bucher-tracker-wiederherstellungs-code.txt');
});

test('dateiText: Konto, Code und Hinweis; ohne Adresse keine leere Konto-Zeile', () => {
  const { dateiText } = lade({});
  const mit = dateiText('K7M2-9QXA-W4TP', { email: 'a@b.de', app: 'AniVault' });
  assert.match(mit, /^AniVault — Wiederherstellungs-Code\n/);
  assert.match(mit, /\nKonto: a@b\.de\n/);
  assert.match(mit, /\nCode: K7M2-9QXA-W4TP\n/);
  assert.match(mit, /Passwort zurück/);
  const ohne = dateiText('K7M2-9QXA-W4TP', { app: 'AniVault' });
  assert.ok(!/Konto:/.test(ohne));
});

test('teilen: ohne Teilen-Menü „nein“, abgebrochen und Erfolg werden unterschieden', async () => {
  let cs = lade({});
  assert.equal(cs.teilenMoeglich(), false);
  assert.equal(await cs.teilen('X'), 'nein');
  let gesendet = null;
  cs = lade({ share: async (d) => { gesendet = d; } });
  assert.equal(cs.teilenMoeglich(), true);
  assert.equal(await cs.teilen('K7M2-9QXA-W4TP', { email: 'a@b.de', app: 'AniVault' }), 'ok');
  assert.match(gesendet.text, /Code: K7M2-9QXA-W4TP/);
  assert.match(gesendet.title, /AniVault/);
  cs = lade({ share: async () => { throw Object.assign(new Error('x'), { name: 'AbortError' }); } });
  assert.equal(await cs.teilen('X'), 'abgebrochen');
  cs = lade({ share: async () => { throw new Error('kaputt'); } });
  assert.equal(await cs.teilen('X'), 'nein');
});

test('kopieren: Zwischenablage klappt; verweigert ohne Rückweg → false statt Absturz', async () => {
  let kopiert = null;
  let cs = lade({ clipboard: { writeText: async (t) => { kopiert = t; } } });
  assert.equal(await cs.kopieren('K7M2'), true);
  assert.equal(kopiert, 'K7M2');
  cs = lade({ clipboard: { writeText: async () => { throw new Error('verweigert'); } } });
  assert.equal(await cs.kopieren('K7M2'), false);
});

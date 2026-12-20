// Browserlauf für das Code-Sichern-Fenster (v3.16) gegen den Probeserver mit Testspeicher.
// Start vorher: node scripts/dev-server.mjs <port> --probe  (mit Netzsperre und Mail-Fänger)
// Aufruf: node scripts/code-sichern-browser.mjs [basis-url] [bilder-ordner] [mailfang.jsonl]
// THEMA=light prüft den Hellmodus (über den echten Theme-Knopf; Bilder bekommen die Endung -hell).
// Bis v3.15 lag das Update-Banner von Books ÜBER dem Cloud-Fenster und fing im Querformat Tipps ab.
// Darum meldet version.json hier eine neue Version: das echte Banner steht während des ganzen Laufs,
// „frei“ misst, ob es Haken oder Fertig verdeckt, und der Update-Knopf wird wie per Tastatur ausgelöst.
import fs from 'node:fs';
import path from 'node:path';
import { playwright } from './_playwright.mjs';

const BASIS = process.argv[2] || 'http://127.0.0.1:4297/';
const BILDER = process.argv[3] || '';
const MAILFANG = process.argv[4] || process.env.HYDRA_MAILFANG || '';
const HELL = process.env.THEMA === 'light';
const VERSION = JSON.parse(fs.readFileSync('version.json', 'utf8')).v;
const { chromium } = await playwright();
let fehl = 0; const fehler = [];
const ok = (bed, text) => { if (!bed) fehl++; console.log((bed ? 'OK   ' : 'FEHL ') + text); };

const browser = await chromium.launch({ args: ['--enable-gpu', '--use-angle=d3d11', '--ignore-gpu-blocklist'] });
async function neueSeite(w, h, mitBanner) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, acceptDownloads: true });
  // Diese Version schon gesehen: sonst kann „Was ist neu“ (whatsnew.js) nach 1,4 s dazwischenkommen
  await ctx.addInitScript((v) => { try { localStorage.setItem('bk_seen_version', v); } catch (e) {} }, VERSION);
  if (mitBanner) await ctx.route('**/version.json*', (r) => r.fulfill({ contentType: 'application/json', body: '{"v":"v9.99"}' }));
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') fehler.push(m.text()); });
  page.on('pageerror', (e) => fehler.push('pageerror ' + e.message));
  await page.goto(BASIS, { waitUntil: 'load' });
  await page.waitForFunction(() => window.BKCloud && window.CodeSichern);
  if (HELL) {
    // Über den echten Knopf (dunkel → hell), dann den Zustand prüfen statt ihn anzunehmen
    await page.evaluate(() => document.getElementById('themeToggle').click());
    ok(await page.evaluate(() => document.documentElement.getAttribute('data-theme')) === 'light', `Hellmodus aktiv (${w}×${h})`);
  }
  if (mitBanner) ok(await page.waitForSelector('#bk-update-banner', { timeout: 8000 }).then(() => true, () => false), `Update-Banner steht (${w}×${h})`);
  return page;
}
const knopf = (page, text) => page.locator('#cloud-modal button', { hasText: text }).first();
async function oeffnen(page) { await page.evaluate(() => window.BKCloud.openModal()); await page.waitForSelector('#cloud-modal'); }
async function registrieren(page, email) {
  await oeffnen(page);
  await knopf(page, 'Registrieren').click();
  await page.fill('#cloud-modal input[type=email]', email);
  await page.fill('#cloud-modal input[type=password]', 'geheim-123456');
  await knopf(page, 'Konto erstellen').click();
  await page.waitForSelector('#cloud-modal .c-code', { timeout: 15000 });
  return (await page.textContent('#cloud-modal .c-code')).trim();
}
// Liegt das Element an seinem Mittelpunkt obenauf (nicht verdeckt)?
async function frei(page, sel) {
  return page.evaluate((s) => {
    const el = document.querySelector(s); if (!el) return 'fehlt';
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return 'außerhalb';
    const top = document.elementFromPoint(x, y);
    return top === el || el.contains(top) || (top && top.contains(el) && top.tagName === 'LABEL') ? 'frei' : 'verdeckt von ' + (top ? (top.id || top.className || top.tagName) : 'nichts');
  }, sel);
}
const frageDa = (page) => page.locator('#cloud-modal', { hasText: 'Ohne Sicherung schließen?' }).count().then((n) => n > 0);
const bild = async (page, name) => { if (BILDER) await page.screenshot({ path: path.join(BILDER, name + (HELL ? '-hell' : '') + '.png') }); };

// ── 1. Hochformat 375 × 812, Update-Banner steht: Konto anlegen ───────────
const p = await neueSeite(375, 812, true);
const email = 'probe' + Date.now() + '@example.test';
const code1 = await registrieren(p, email);
ok(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code1), 'Code nach Konto anlegen angezeigt: ' + code1);
ok(await p.locator('#cloud-modal', { hasText: '✓ Konto erstellt' }).count() === 1, 'Stand „Konto erstellt“');
const n = await p.locator('#cloud-modal .c-akt').count();
const teilen = await p.evaluate(() => window.CodeSichern.teilenMoeglich());
ok(n === (teilen ? 3 : 2), `${n} Knöpfe (Teilen ${teilen ? 'da' : 'nicht da'})`);
ok(await frei(p, '#cloud-modal .c-gesichert') === 'frei', 'Haken frei (375 hoch, Banner steht): ' + await frei(p, '#cloud-modal .c-gesichert'));
ok(await frei(p, '#cloud-modal .c-fertig') === 'frei', 'Fertig frei (375 hoch, Banner steht): ' + await frei(p, '#cloud-modal .c-fertig'));
await bild(p, 'code-375-hoch');

// Jeder Weg zu ohne Haken fragt nach
await p.locator('#cloud-modal .c-fertig').click();
ok(await frageDa(p), 'Fertig ohne Haken → Rückfrage');
await bild(p, 'code-375-frage');
await p.locator('#cloud-modal .c-zurueck').click();
ok((await p.textContent('#cloud-modal .c-code')).trim() === code1, '„Zurück zum Code“ zeigt denselben Code');
await p.locator('#cloud-modal button[aria-label="Schließen"]').click();
ok(await frageDa(p), 'Kreuz ohne Haken → Rückfrage');
await p.locator('#cloud-modal .c-zurueck').click();
await p.mouse.click(4, 4);
ok(await frageDa(p), 'Tippen daneben ohne Haken → Rückfrage');
await p.locator('#cloud-modal .c-zurueck').click();
await p.evaluate(() => window.BKCloud.closeModal());
ok(await frageDa(p), 'closeModal() von außen → Rückfrage');
await p.locator('#cloud-modal .c-zurueck').click();
await p.evaluate(() => window.BKCloud.openModal());
ok((await p.textContent('#cloud-modal .c-code').catch(() => '')).trim() === code1, 'openModal() überschreibt den offenen Code nicht');

// Als Datei: Download mit Konto und Code, Haken bleibt aus
const [dl] = await Promise.all([p.waitForEvent('download'), p.locator('#cloud-modal .c-akt[data-akt="datei"]').click()]);
const inhalt = fs.readFileSync(await dl.path(), 'utf8');
ok(dl.suggestedFilename() === 'hon-bucher-tracker-wiederherstellungs-code.txt', 'Dateiname ' + dl.suggestedFilename());
ok(inhalt.includes('Code: ' + code1) && inhalt.includes('Konto: ' + email), 'Datei enthält Konto und Code');
ok(!(await p.isChecked('#cloud-modal .c-gesichert')), '„Als Datei“ setzt den Haken nicht');

// Das Banner liegt unter dem Fenster; per Tastatur bleibt „Jetzt aktualisieren“ erreichbar und darf nicht neu laden
ok((await frei(p, '#bk-upd-go')).startsWith('verdeckt'), 'Update-Banner liegt unter dem Cloud-Fenster');
await p.evaluate(() => { window.__vorLaden = 1; document.getElementById('bk-upd-go').click(); });
await p.waitForTimeout(800);
ok(await p.evaluate(() => window.__vorLaden === 1) && (await p.locator('#cloud-modal .c-code').count()) === 1, 'Update-Klick lädt nicht neu, Code bleibt');
ok(await p.locator('#cloud-modal', { hasText: 'Sichere zuerst deinen Code' }).count() === 1, 'Hinweis „Sichere zuerst deinen Code“');
// F5/Zurück am Knopf vorbei: der Browser muss fragen; „Bleiben“ lässt den Code stehen (Hydra Books 20.12., F2)
let dialogTyp = null;
p.once('dialog', (d) => { dialogTyp = d.type(); d.dismiss().catch(() => {}); });
await p.evaluate(() => { window.__vorLaden = 1; location.reload(); }).catch(() => {});
await p.waitForTimeout(1200);
ok(dialogTyp === 'beforeunload' && await p.evaluate(() => window.__vorLaden === 1) && (await p.locator('#cloud-modal .c-code').count()) === 1,
  `Neuladen bei offenem Code fragt nach (${dialogTyp}), „Bleiben“ behält den Code`);

// Mit Haken: Fertig schließt ohne Rückfrage
await p.check('#cloud-modal .c-gesichert');
await p.locator('#cloud-modal .c-fertig').click();
ok(!(await frageDa(p)) && (await p.locator('#cloud-modal', { hasText: 'Cloud-Sync aktiv' }).count()) === 1, 'mit Haken: Fertig → Kontoansicht ohne Rückfrage');
// Gesichert: jetzt darf das Update laden (Gegenprobe zur Sperre oben)
const geladen = p.waitForEvent('load', { timeout: 8000 }).then(() => true, () => false);
await p.evaluate(() => document.getElementById('bk-upd-go').click());
ok(await geladen, 'Ohne offenen Code lädt „Jetzt aktualisieren“ wie gewohnt');
await p.waitForFunction(() => window.BKCloud && window.CodeSichern);

// ── 2. Zurücksetzen mit Code: neuer Code, Stand „Neues Passwort gesetzt“ ──
await oeffnen(p);
if (await knopf(p, 'Abmelden').count()) await knopf(p, 'Abmelden').click();
await knopf(p, 'Anmelden').click(); await knopf(p, 'Passwort vergessen?').click();
await p.fill('#cloud-modal input[type=email]', email);
await p.fill('#cloud-modal input[placeholder="Wiederherstellungs-Code"]', code1);
await p.fill('#cloud-modal input[type=password]', 'neu-geheim-123');
await knopf(p, 'Passwort zurücksetzen').click();
await p.waitForSelector('#cloud-modal .c-code', { timeout: 15000 });
const code2 = (await p.textContent('#cloud-modal .c-code')).trim();
ok(code2 !== code1 && await p.locator('#cloud-modal', { hasText: '✓ Neues Passwort gesetzt' }).count() === 1, 'Weg „Mit Code“: neuer Code ' + code2);
await p.locator('#cloud-modal button[aria-label="Schließen"]').click();
await p.locator('#cloud-modal .c-trotzdem').click();
ok((await p.locator('#cloud-modal').count()) === 0, '„Trotzdem schließen“ nach dem Kreuz schließt das Fenster');

// ── 3. Zurücksetzen per E-Mail-Code (Q9): neuer Code muss erscheinen ─────
if (MAILFANG && fs.existsSync(path.dirname(MAILFANG))) {
  await p.evaluate(() => window.BKCloud.logout && window.BKCloud.logout());
  await oeffnen(p);
  if (await knopf(p, 'Abmelden').count()) await knopf(p, 'Abmelden').click();
  await knopf(p, 'Anmelden').click(); await knopf(p, 'Passwort vergessen?').click();
  await knopf(p, 'Per E-Mail').click();
  await p.fill('#cloud-modal input[type=email]', email);
  const vorZeilen = fs.existsSync(MAILFANG) ? fs.readFileSync(MAILFANG, 'utf8').split('\n').filter(Boolean).length : 0;
  await knopf(p, 'Code per E-Mail senden').click();
  await p.waitForSelector('#cloud-modal input[placeholder="6-stelliger Code"]', { timeout: 15000 });
  ok(await p.locator('#cloud-modal', { hasText: 'Kommt keiner an, nimm deinen Wiederherstellungs-Code' }).count() === 1, 'Hinweis auf den Wiederherstellungs-Code');
  const zeilen = fs.readFileSync(MAILFANG, 'utf8').split('\n').filter(Boolean).slice(vorZeilen);
  const mcode = (zeilen.join('\n').match(/>(\d{6})</) || [])[1];
  ok(!!mcode, 'Mail-Code im Fänger: ' + (mcode || '—'));
  if (mcode) {
    await p.fill('#cloud-modal input[placeholder="6-stelliger Code"]', mcode);
    await p.fill('#cloud-modal input[type=password]', 'noch-neuer-123');
    await knopf(p, 'Passwort zurücksetzen').click();
    await p.waitForSelector('#cloud-modal .c-code', { timeout: 15000 }).catch(() => {});
    const code3 = (await p.textContent('#cloud-modal .c-code').catch(() => '') || '').trim();
    ok(/^[A-Z0-9]{4}-/.test(code3) && code3 !== code2, 'Weg „Per E-Mail“: neuer Code angezeigt ' + (code3 || '—'));
  }
} else console.log('UNGEPRÜFT Weg „Per E-Mail“ (kein Mail-Fänger angegeben)');

// ── 3b. Fenster während „Bitte warten…“ geschlossen → Code muss trotzdem erscheinen ──
{ const q = await neueSeite(375, 812, true);
  await q.route('**/api/register', async (r) => { await new Promise((ok) => setTimeout(ok, 2000)); await r.continue(); });
  await oeffnen(q);
  await knopf(q, 'Registrieren').click();
  await q.fill('#cloud-modal input[type=email]', `warten-${Date.now()}@example.test`);
  await q.fill('#cloud-modal input[type=password]', 'geheim-123456');
  await knopf(q, 'Konto erstellen').click();
  await q.waitForTimeout(300);
  await q.locator('#cloud-modal button[aria-label="Schließen"]').click();
  const zu = (await q.locator('#cloud-modal').count()) === 0;
  const da = await q.waitForSelector('#cloud-modal .c-code', { timeout: 15000 }).then(() => true, () => false);
  ok(zu && da, `Schließen während des Wartens: Fenster zu (${zu}), Code erscheint danach (${da})`);
  // Update aus der Rückfrage-Ansicht (dort gibt es keinen Haken) lädt nicht neu, führt zurück zum Code
  await q.locator('#cloud-modal .c-fertig').click();
  await q.evaluate(() => { window.__vorLaden = 1; document.getElementById('bk-upd-go').click(); });
  await q.waitForTimeout(800);
  ok(await q.evaluate(() => window.__vorLaden === 1) && (await q.locator('#cloud-modal .c-code').count()) === 1, 'Update aus der Rückfrage: kein Neuladen, zurück zum Code');
  // Erster Sync scheitert: der Code ist trotzdem da (vorher fiel die Kette ins catch, Code verloren)
  await q.context().close(); }
{ const q = await neueSeite(375, 812, false);
  await q.route('**/api/sync*', (r) => r.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Test: Sync gestört"}' }));
  const c = await registrieren(q, `syncweg-${Date.now()}@example.test`).catch(() => '');
  ok(/^[A-Z0-9]{4}-/.test(c), 'Erster Sync scheitert: Code wird trotzdem angezeigt ' + (c || '—'));
  await q.context().close(); }

// ── 4. Querformat und Desktop, Banner steht: Haken und Fertig frei ───────
for (const [w, h] of [[667, 375], [844, 390], [1280, 800]]) {
  const q = await neueSeite(w, h, true);
  await registrieren(q, `quer${w}-${Date.now()}@example.test`);
  ok(await frei(q, '#cloud-modal .c-gesichert') === 'frei', `Haken frei (${w}×${h}): ` + await frei(q, '#cloud-modal .c-gesichert'));
  ok(await frei(q, '#cloud-modal .c-fertig') === 'frei', `Fertig frei (${w}×${h}): ` + await frei(q, '#cloud-modal .c-fertig'));
  await bild(q, `code-${w}x${h}`);
  await q.context().close();
}

const echteFehler = fehler.filter((f) => !/401|503|Failed to load resource/.test(f));
ok(echteFehler.length === 0, 'Konsole ohne Fehler' + (echteFehler.length ? ': ' + echteFehler.slice(0, 3).join(' | ') : ''));
await browser.close();
console.log(fehl ? `CODE-SICHERN FEHLER (${fehl})` : 'CODE-SICHERN OK');
process.exit(fehl ? 1 : 0);

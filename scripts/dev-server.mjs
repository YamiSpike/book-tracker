/* Lokaler Testserver: statische Dateien plus die Funktionen aus api/.
 * Vorlage: Drinky Tracker. Für den Hydra-Audit und lokale Prüfungen.
 *
 * Die Kopfzeilen (CSP, Permissions-Policy …) liest er aus vercel.json — so fällt lokal
 * auf, was live blocken würde, ohne dass eine zweite Kopie der Politik abdriften kann.
 * Ohne TLS fallen HSTS und upgrade-insecure-requests weg: Sonst stuft WebKit auch
 * 127.0.0.1 auf https hoch und jede Anfrage endet in „Load failed" (Linguava, 26.11.).
 *
 * Aufruf:  node scripts/dev-server.mjs [port] [--probe]
 *   --probe  Konto und Sync laufen mit den ECHTEN Funktionen, aber auf einem Speicher
 *            im Arbeitsspeicher (api/_testspeicher.js). Nie mit echten Zugangsdaten
 *            starten — für den Hydra-Audit nur über die Zulassungsliste (env -i).
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';

const WURZEL = join(dirname(fileURLToPath(import.meta.url)), '..');
const PROBE = process.argv.includes('--probe') || process.env.BOOKS_PROBE === '1';
if (PROBE) {
  process.env.BOOKS_TESTSPEICHER = '1';
  if (!process.env.JWT_SECRET) process.env.JWT_SECRET = 'nur-fuer-lokale-tests-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
}
const PORT = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a)) || 4291);

const TYPEN = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.txt': 'text/plain; charset=utf-8', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

// Kopfzeilen wie auf Vercel: alle passenden Regeln, spätere überschreiben frühere
const REGELN = JSON.parse(readFileSync(join(WURZEL, 'vercel.json'), 'utf8')).headers || [];
function passt(quelle, pfad) {
  const re = new RegExp('^' + quelle.replace(/[.+?^${}|[\]\\]/g, '\\$&').replace(/\(\\\.\*\)|\(\.\*\)/g, '.*') + '$');
  return re.test(pfad);
}
function kopfzeilen(pfad) {
  const k = {};
  for (const r of REGELN) if (passt(r.source, pfad)) for (const h of r.headers) k[h.key] = h.value;
  delete k['Strict-Transport-Security'];
  if (k['Content-Security-Policy']) k['Content-Security-Policy'] = k['Content-Security-Policy'].replace(/;?\s*upgrade-insecure-requests\s*/g, ';').replace(/;;+/g, ';').replace(/;\s*$/, '');
  return k;
}

async function koerperLesen(req) {
  const teile = [];
  for await (const t of req) teile.push(t);
  const roh = Buffer.concat(teile).toString('utf8');
  if (!roh) return {};
  try { return JSON.parse(roh); } catch { return roh; }   // wie Vercel: Nicht-JSON bleibt Text
}

/** Minimale Nachbildung der Antwort-Hilfen von Vercel. */
function huelle(res) {
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (o) => {
    if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(o));
    return res;
  };
  res.send = (s) => { res.end(Buffer.isBuffer(s) ? s : String(s)); return res; };
  return res;
}

const server = createServer(async (req, res) => {
  let u, pfad;
  try { u = new URL(req.url, 'http://localhost'); pfad = decodeURIComponent(u.pathname); }
  catch { res.statusCode = 400; return res.end('ungültige Adresse'); }

  if (pfad.startsWith('/api/')) {
    const name = pfad.slice(5).replace(/[^a-z0-9_-]/gi, '');
    if (!name || name.startsWith('_')) { res.statusCode = 404; return res.end('{}'); }
    try {
      const modul = await import(pathToFileURL(join(WURZEL, 'api', name + '.js')).href);
      req.query = Object.fromEntries(u.searchParams);
      if (req.method !== 'GET' && req.method !== 'HEAD') req.body = await koerperLesen(req);
      await modul.default(req, huelle(res));
    } catch (e) {
      // Fehlertext nur ins Log, nicht in die Antwort (Vercel liefert auch keine Interna aus)
      console.error('[dev-server]', name, e && e.stack || e);
      if (!res.headersSent) {
        res.statusCode = e && e.code === 'ERR_MODULE_NOT_FOUND' ? 404 : 500;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: res.statusCode === 404 ? 'nicht gefunden' : 'Serverfehler' }));
      }
    }
    return;
  }

  if (pfad === '/' || pfad.endsWith('/')) pfad += 'index.html';
  const ziel = join(WURZEL, normalize(pfad).replace(/^(\.\.[/\\])+/, ''));
  if (!ziel.startsWith(WURZEL)) { res.statusCode = 403; return res.end('verboten'); }
  try {
    const s = await stat(ziel);
    if (s.isDirectory()) throw new Error('Ordner');
    const daten = await readFile(ziel);
    res.setHeader('Content-Type', TYPEN[extname(ziel).toLowerCase()] || 'application/octet-stream');
    for (const [k, v] of Object.entries(kopfzeilen(u.pathname === '/' ? '/index.html' : u.pathname))) if (v !== '') res.setHeader(k, v);
    res.end(daten);
  } catch {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('nicht gefunden');
  }
});

server.listen(PORT, '127.0.0.1', () => console.log(`Books läuft auf http://127.0.0.1:${PORT}${PROBE ? ' (Probemodus: Cloud im Arbeitsspeicher)' : ''}`));

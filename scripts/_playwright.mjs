// Playwright ohne eigene Installation: erst normal, sonst aus PLAYWRIGHT_PFAD
// (z. B. node_modules eines Nachbarprojekts). Hier wird nichts heruntergeladen.
import { createRequire } from 'node:module';
import { join } from 'node:path';

export async function playwright() {
  try { return await import('playwright'); } catch (e) { /* weiter unten */ }
  const kandidaten = [process.env.PLAYWRIGHT_PFAD,
    join(process.env.USERPROFILE || process.env.HOME || '', 'Documents', 'Claude', 'Projects', 'HumanBody', 'node_modules')].filter(Boolean);
  for (const k of kandidaten) {
    try { return createRequire(join(k, 'x.js'))('playwright'); } catch (e) { /* nächster */ }
  }
  throw new Error('Playwright nicht gefunden — PLAYWRIGHT_PFAD auf ein node_modules mit playwright setzen.');
}

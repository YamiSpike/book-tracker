// Angriffsprobe gegen Sitzung und Kontoformat (Vorprüfung 29.11.2026, Befunde C, D, E).
// Läuft die echten Handler unverändert gegen den Upstash-Mock.
//   C: Token eines gelöschten Kontos liest und schreibt weiter data:books:<email>
//   D: lockeres validEmail lässt Konten wie "nihongo:opfer@x.de" im geteilten user:-Bestand zu
//   E: share.js prüft nur die Signatur — ein Token von vor einem Passwort-Reset legt weiter Links an
// Ergebnis in der letzten Zeile: ANGRIFF ABGEWEHRT oder ANGRIFF BEFUNDE <n>.
import { pathToFileURL } from 'node:url';
import { startMock } from './helpers/upstash-mock.mjs';

const mock = await startMock();
process.env.UPSTASH_REDIS_REST_URL = mock.url;
process.env.UPSTASH_REDIS_REST_TOKEN = 'testtoken';
process.env.JWT_SECRET = 'test-secret-nur-fuer-diesen-lauf';

const BASE = pathToFileURL(process.cwd() + '/').href;
const sync = (await import(BASE + 'api/sync.js')).default;
const share = (await import(BASE + 'api/share.js')).default;
const register = (await import(BASE + 'api/register.js')).default;
const { makeToken } = await import(BASE + 'api/_lib.js');

function res() {
  const o = { code: 0, body: null };
  o.status = (c) => { o.code = c; return o; };
  o.json = (b) => { o.body = b; return o; };
  return o;
}
let ipZaehler = 0;
function req(m, opt = {}) {
  const h = { 'x-real-ip': opt.ip || ('10.0.0.' + (++ipZaehler % 250)) };
  if (opt.tok) h.authorization = 'Bearer ' + opt.tok;
  return { method: m, headers: h, body: opt.body || {}, query: opt.query || {} };
}
const konto = (email, pwdAt) =>
  mock.db.set('user:' + email, { typ: 'string', val: JSON.stringify({ email, hash: 'x', pwdAt }) });

let befunde = 0, ok = 0;
function erwarte(name, bedingung, info = '') {
  if (bedingung) { ok++; console.log('  ok      ' + name); }
  else { befunde++; console.log('  BEFUND  ' + name + (info ? '  — ' + info : '')); }
}

// Gegenprobe: ein gültiges Konto muss weiter funktionieren, sonst sagt "abgewehrt" nichts.
konto('anna@example.com', 1000);
const tokAnna = makeToken('anna@example.com', 1000);
let r = res();
await sync(req('GET', { tok: tokAnna }), r);
const gegenprobeSync = r.code === 200;
r = res();
await share(req('POST', { tok: tokAnna, body: { books: [{ id: '1', title: 'Gegenprobe' }] } }), r);
const gegenprobeShare = r.code === 200;

console.log('-- C: Token eines gelöschten Kontos --------------------');
const tokWeg = makeToken('geloescht@example.com', 0);   // kein user:-Eintrag
r = res();
await sync(req('GET', { tok: tokWeg }), r);
erwarte('GET mit Token ohne Konto -> 401', r.code === 401, 'war ' + r.code);
r = res();
await sync(req('POST', { tok: tokWeg, body: { patch: { bk_books_lz: 'lz:boese' } } }), r);
erwarte('POST mit Token ohne Konto -> 401', r.code === 401, 'war ' + r.code);
erwarte('kein data:books:-Schlüssel für das gelöschte Konto',
  !mock.db.has('data:books:geloescht@example.com'), 'Schlüssel wurde angelegt');

console.log('-- E: altes Token nach Passwort-Reset --------------------');
const tokAlt = makeToken('anna@example.com', 500);       // ausgestellt vor pwdAt 1000
const linksVorher = [...mock.db.keys()].filter((k) => k.startsWith('share:')).length;
r = res();
await share(req('POST', { tok: tokAlt, body: { books: [{ id: '2', title: 'Nach Reset' }] } }), r);
erwarte('Teilen mit altem Token -> 401', r.code === 401, 'war ' + r.code);
erwarte('kein neuer Link mit altem Token',
  [...mock.db.keys()].filter((k) => k.startsWith('share:')).length === linksVorher, 'Link angelegt');
r = res();
await share(req('POST', { tok: tokWeg, body: { books: [{ id: '3', title: 'Ohne Konto' }] } }), r);
erwarte('Teilen mit Token ohne Konto -> 401', r.code === 401, 'war ' + r.code);
r = res();
await sync(req('GET', { tok: tokAlt }), r);
erwarte('Sync mit altem Token -> 401', r.code === 401, 'war ' + r.code);

console.log('-- Kontingent: entwertetes Token verbraucht nichts ------');
const zaehlerVorher = mock.db.get('rl:sync:anna@example.com');
for (let i = 0; i < 5; i++) await sync(req('GET', { tok: tokAlt }), res());
erwarte('Rate-Limit-Zähler bleibt bei altem Token unverändert',
  JSON.stringify(mock.db.get('rl:sync:anna@example.com')) === JSON.stringify(zaehlerVorher),
  'Zähler ' + JSON.stringify(zaehlerVorher) + ' -> ' + JSON.stringify(mock.db.get('rl:sync:anna@example.com')));

console.log('-- D: präparierte Adressen bei der Registrierung --------');
const boese = [
  'nihongo:opfer@x.de', '"opfer"@x.de', 'a\\b@x.de', 'a<b>@x.de', 'a,b@x.de',
  'opfer​@x.de', 'opfer\u0085@x.de', 'a;b@x.de', 'a(b)@x.de', 'a[b]@x.de',
];
for (const e of boese) {
  r = res();
  await register(req('POST', { body: { email: e, password: 'geheim123' } }), r);
  const angelegt = mock.db.has('user:' + e.trim().toLowerCase());
  erwarte('abgewiesen: ' + JSON.stringify(e), r.code === 400 && !angelegt, 'Status ' + r.code + (angelegt ? ', Konto angelegt' : ''));
}
erwarte('überlange Adresse (>254) abgewiesen', await (async () => {
  const e = 'a'.repeat(250) + '@x.de';
  const rr = res(); await register(req('POST', { body: { email: e, password: 'geheim123' } }), rr);
  return rr.code === 400;
})());
for (const e of ["o'brien@example.com", 'anna+buch@example.com']) {
  r = res();
  await register(req('POST', { body: { email: e, password: 'geheim123' } }), r);
  erwarte('gewöhnliche Adresse geht weiter: ' + e, r.code === 200, 'Status ' + r.code + ' ' + JSON.stringify(r.body));
}

mock.close();
console.log('');
if (!gegenprobeSync || !gegenprobeShare) {
  console.log('GEGENPROBE FEHLGESCHLAGEN (gültiges Konto: Sync ' + gegenprobeSync + ', Teilen ' + gegenprobeShare + ')');
  process.exit(2);
}
console.log(befunde === 0 ? 'ANGRIFF ABGEWEHRT (' + ok + ' Proben)' : 'ANGRIFF BEFUNDE ' + befunde);
process.exit(befunde === 0 ? 0 : 1);

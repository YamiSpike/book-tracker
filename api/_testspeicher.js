// Speicher im Arbeitsspeicher — NUR für lokale Tests.
//
// scripts/dev-server.mjs setzt im Probemodus BOOKS_TESTSPEICHER=1; dann gibt
// getRedis() in _lib.js diesen Speicher statt Upstash zurück. So laufen die
// echten Funktionen (login, register, recover, sync) lokal durch, ohne Konto
// bei einem Dienst und ohne Netz. Auf Vercel ist die Variable nie gesetzt,
// und _lib.js prüft zusätzlich, dass VERCEL fehlt.
//
// Nachgebildet ist genau das, was die Funktionen benutzen — und so, wie
// Upstash es tut: Werte werden als JSON abgelegt und beim Lesen automatisch
// zurückverwandelt („automatic deserialization"). Ein gespeicherter String
// '{"a":1}' kommt also als Objekt zurück, wie beim echten Dienst.

function zurueck(roh) {
  if (roh === undefined || roh === null) return null;
  try { return JSON.parse(roh); } catch { return roh; }
}
function ablegen(wert) {
  return typeof wert === "string" ? wert : JSON.stringify(wert);
}

export function testSpeicher() {
  const werte = new Map();      // Schlüssel → String
  const hashes = new Map();     // Schlüssel → Map(Feld → String)
  const ablauf = new Map();     // Schlüssel → Zeitpunkt

  function abgelaufen(k) {
    const t = ablauf.get(k);
    if (t && Date.now() > t) { werte.delete(k); hashes.delete(k); ablauf.delete(k); }
  }

  // Wie Redis: Befehle für Strings auf einem Hash (und umgekehrt) scheitern. Lieferte der
  // Testspeicher hier still null, blieben Schlüssel-Kollisionen in den Tests unsichtbar.
  const FALSCHERTYP = "WRONGTYPE Operation against a key holding the wrong kind of value";
  const nurString = (k) => { abgelaufen(k); if (hashes.has(k)) throw new Error(FALSCHERTYP); };
  const nurHash = (k) => { abgelaufen(k); if (werte.has(k)) throw new Error(FALSCHERTYP); };

  return mitStoerung({
    async get(k) { nurString(k); return zurueck(werte.get(k)); },
    async set(k, v, opt) {
      abgelaufen(k);
      // NX wie bei Upstash: nur setzen, wenn es den Schlüssel nicht gibt — sonst null
      if (opt && opt.nx && (werte.has(k) || hashes.has(k))) return null;
      hashes.delete(k);
      werte.set(k, ablegen(v));
      if (opt && opt.ex) ablauf.set(k, Date.now() + opt.ex * 1000);
      else if (opt && opt.px) ablauf.set(k, Date.now() + opt.px);
      else ablauf.delete(k);
      return "OK";
    },
    async del(...ks) {
      let n = 0;
      for (const k of ks) { if (werte.delete(k)) n++; if (hashes.delete(k)) n++; ablauf.delete(k); }
      return n;
    },
    async incr(k) {
      nurString(k);
      const alt = werte.has(k) ? Number(zurueck(werte.get(k))) : 0;
      if (!Number.isInteger(alt)) throw new Error("ERR value is not an integer or out of range");
      const n = alt + 1;
      werte.set(k, String(n));
      return n;
    },
    async expire(k, sek) {
      abgelaufen(k);
      if (!werte.has(k) && !hashes.has(k)) return 0;   // wie Redis: nur vorhandene Schlüssel
      ablauf.set(k, Date.now() + sek * 1000);
      return 1;
    },
    // Wie Redis: -2 = gibt es nicht, -1 = ohne Ablauf, sonst Restsekunden
    async ttl(k) {
      abgelaufen(k);
      if (!werte.has(k) && !hashes.has(k)) return -2;
      const t = ablauf.get(k);
      return t ? Math.ceil((t - Date.now()) / 1000) : -1;
    },
    async type(k) {
      abgelaufen(k);
      if (hashes.has(k)) return "hash";
      if (werte.has(k)) return "string";
      return "none";
    },
    async hset(k, felder) {
      nurHash(k);
      const h = hashes.get(k) || new Map();
      let neu = 0;
      for (const [f, v] of Object.entries(felder)) { if (!h.has(f)) neu++; h.set(f, ablegen(v)); }
      hashes.set(k, h);
      return neu;
    },
    async hget(k, f) { nurHash(k); const h = hashes.get(k); return h ? zurueck(h.get(f)) : null; },
    async hgetall(k) {
      nurHash(k);
      const h = hashes.get(k);
      if (!h || !h.size) return null;
      const o = {};
      for (const [f, v] of h) o[f] = zurueck(v);
      return o;
    },
    async hlen(k) { const h = hashes.get(k); return h ? h.size : 0; },
    async hkeys(k) { const h = hashes.get(k); return h ? [...h.keys()] : []; },
    // Wie Upstash: null, wenn es den Schlüssel nicht gibt, sonst ein Objekt
    // mit null für fehlende Felder.
    async hmget(k, ...fs) {
      const h = hashes.get(k);
      if (!h) return null;
      const o = {};
      for (const f of fs) o[f] = h.has(f) ? zurueck(h.get(f)) : null;
      return o;
    },
    async hincrby(k, f, n) {
      nurHash(k);
      const h = hashes.get(k) || new Map();
      const neu = (Number(h.get(f)) || 0) + n;
      h.set(f, String(neu));
      hashes.set(k, h);
      return neu;
    },
    // Wie Redis HSTRLEN: Länge des abgelegten Strings (Upstash zählt Byte; für die
    // Kontogrenze rechnet sync.js mit diesem Wert), 0 bei fehlendem Feld oder Schlüssel.
    async hstrlen(k, f) {
      nurHash(k);
      const h = hashes.get(k);
      return h && h.has(f) ? Buffer.byteLength(h.get(f), "utf8") : 0;
    },
    // Wie Redis RENAME: überschreibt das Ziel samt Typ; die Ablaufzeit der QUELLE wandert mit,
    // eine des Ziels verfällt. Fehler, wenn die Quelle fehlt.
    async rename(a, b) {
      abgelaufen(a);
      if (!werte.has(a) && !hashes.has(a)) throw new Error("ERR no such key");
      const w = werte.get(a), h = hashes.get(a), t = ablauf.get(a);
      werte.delete(b); hashes.delete(b); ablauf.delete(b);
      werte.delete(a); hashes.delete(a); ablauf.delete(a);
      if (h) hashes.set(b, h); else werte.set(b, w);
      if (t) ablauf.set(b, t);
      return "OK";
    },
    async hdel(k, ...fs) {
      const h = hashes.get(k);
      if (!h) return 0;
      let n = 0;
      for (const f of fs) if (h.delete(f)) n++;
      if (!h.size) hashes.delete(k);
      return n;
    },
  });
}

// Fehlerinjektion für den Chaos-Kopf von Hydra, NUR im Testspeicher:
// BOOKS_STOERUNG=set:3  → der dritte set-Aufruf wirft,
// BOOKS_STOERUNG=hset:1,del:2 → mehrere Befehle, je ein Zählerstand.
// Ohne die Variable bleibt alles unverändert.
function mitStoerung(speicher) {
  const plan = new Map();
  for (const teil of String(process.env.BOOKS_STOERUNG || "").split(",")) {
    const [befehl, n] = teil.trim().split(":");
    if (befehl && Number(n) > 0) plan.set(befehl, Number(n));
  }
  if (!plan.size) return speicher;
  const zaehler = new Map();
  for (const befehl of plan.keys()) {
    const echt = speicher[befehl];
    if (typeof echt !== "function") continue;
    speicher[befehl] = async (...args) => {
      const n = (zaehler.get(befehl) || 0) + 1;
      zaehler.set(befehl, n);
      if (n === plan.get(befehl)) throw new Error(`Testspeicher-Störung: ${befehl} Nr. ${n}`);
      return echt(...args);
    };
  }
  return speicher;
}

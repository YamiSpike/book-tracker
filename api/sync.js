import { getRedis, verifyPayload, pruefeSitzung, readBody, rateLimit } from "./_lib.js";

// Bücherdaten laden/speichern — DELTA-SYNC pro Sammlung als Redis-Hash.
// Jede Top-Level-Sammlung (bk_*-Key bzw. bk_books_lz) liegt als eigenes Hash-Feld,
// sodass nur GEÄNDERTE Sammlungen hochgeladen werden und das 4-MB-Limit pro
// Sammlung statt für alles zusammen gilt → deutlich mehr Daten möglich.
// Abwärtskompatibel: der alte Einzel-Blob (String) wird beim ersten Schreiben
// verlustfrei in einen Hash migriert; der Voll-Modus funktioniert weiterhin.
// Diese Bereitstellung bedient AUSSCHLIESSLICH die Bücher-App. Der Wert kam bisher
// ungeprüft aus der Query — und das Token enthält nur {email, pv}, keinen App-Bezug.
// Da die Schwester-Apps (Nihongo/Japan) dieselbe Upstash-DB benutzen, hätte ein
// hier ausgestelltes Token über ?app=nihongo deren Datentopf lesen UND leeren
// können (Voll-Modus mit leerem data löscht per hdel alle Felder). Der Client
// schickt ohnehin immer ?app=books; die Freiheit war reines Risiko ohne Nutzen.
const ERLAUBTE_APPS = new Set(["books"]);

function appOf(req) {
  const roh = String((req.query && req.query.app) || "books").replace(/[^a-z0-9_-]/gi, "").slice(0, 24);
  return ERLAUBTE_APPS.has(roh) ? roh : null;
}
function dataKey(app, email) {
  return `data:${app}:${email}`;
}

const FIELD_MAX = 4_000_000; // je Sammlung max. 4 MB (unter Vercels 4.5-MB-Body-Grenze)
const FIELDS_MAX = 200;      // Schutz gegen Feld-Flut

const sizeOf = (v) => (typeof v === "string" ? v : JSON.stringify(v)).length;

// Alten String-Blob (falls vorhanden) verlustfrei in einen Hash umwandeln.
// Danach ist der Key ein Hash und hset/hdel/hkeys funktionieren.
async function migrateIfLegacy(redis, key) {
  const t = await redis.type(key);
  if (t !== "string") return;
  const legacy = await redis.get(key); // Upstash liefert das Objekt zurück
  if (legacy && typeof legacy === "object" && !Array.isArray(legacy) && Object.keys(legacy).length) {
    // Erst vollständig unter einem Zwischenschlüssel aufbauen, dann in einem Schritt
    // umbenennen. Vorher: del, dann hset — warf hset dazwischen, war die ganze
    // Altsammlung weg (Hydra-Chaos 01.12.2026). rename ersetzt den String atomar.
    const tmp = `${key}:migration`;
    await redis.del(tmp);
    await redis.hset(tmp, legacy);
    await redis.rename(tmp, key);
  } else {
    await redis.del(key);
  }
}

export default async function handler(req, res) {
  const redis = getRedis();
  if (!redis) return res.status(503).json({ error: "Cloud-Sync ist noch nicht eingerichtet." });
  if (!verifyPayload(req)) return res.status(401).json({ error: "Nicht angemeldet." });
  // Sitzung vor dem Rate-Limit: fehlt das Konto (gelöscht) oder wurde das Passwort
  // seither neu gesetzt, ist das Token ungültig — und darf auch das Kontingent des
  // Eigentümers nicht verbrauchen (sonst sperrt ein gestohlenes Alt-Token ihn aus).
  const email = await pruefeSitzung(redis, req);
  if (!email) return res.status(401).json({ error: "Sitzung abgelaufen. Bitte neu anmelden." });
  // Rate-Limit pro Konto — steht VOR den Zugriffen auf die Sammlung, damit ein
  // Missbrauch nur einen billigen Zähler kostet statt hgetall der ganzen Sammlung.
  // Großzügig bemessen: cloud.js pusht höchstens alle 8 s (POLL_MS) und nur bei
  // echter Änderung, macht ~8 Anfragen/Minute je Gerät. 600 pro 5 Minuten lassen
  // damit rund 15 gleichzeitig aktive Geräte zu und deckeln eine Schleife bei 2/s.
  if (!(await rateLimit(`sync:${email}`, 600, 300)))
    return res.status(429).json({ error: "Zu viele Sync-Anfragen. Bitte kurz warten." });

  const app = appOf(req);
  if (!app) return res.status(400).json({ error: "Unbekannte App." });
  const key = dataKey(app, email);

  if (req.method === "GET") {
    const t = await redis.type(key);
    if (t === "hash") {
      const data = await redis.hgetall(key);
      return res.status(200).json({ data: data && Object.keys(data).length ? data : null });
    }
    if (t === "string") {
      const data = await redis.get(key); // alter Voll-Blob
      return res.status(200).json({ data: data || null });
    }
    return res.status(200).json({ data: null });
  }

  if (req.method === "POST") {
    const body = readBody(req);

    // ── Delta-Modus: nur geänderte Felder (patch) + gelöschte (remove) ──
    if (body && (body.patch || body.remove)) {
      const patch = body.patch;
      const remove = Array.isArray(body.remove) ? body.remove.map(String).slice(0, FIELDS_MAX) : [];
      if (patch != null && (typeof patch !== "object" || Array.isArray(patch)))
        return res.status(400).json({ error: "Ungültiges Delta." });
      const fields = patch && typeof patch === "object" ? patch : {};
      const fk = Object.keys(fields);
      if (fk.length > FIELDS_MAX) return res.status(413).json({ error: "Zu viele Sammlungen im Delta." });
      for (const k of fk) if (sizeOf(fields[k]) > FIELD_MAX)
        return res.status(413).json({ error: `Sammlung „${k}" zu groß für Cloud-Sync (max. 4 MB).` });
      await migrateIfLegacy(redis, key);
      // FIELDS_MAX gilt fürs Konto, nicht nur je Anfrage: sonst wuchs der Hash über viele
      // Deltas unbegrenzt in der mit den Schwester-Apps geteilten DB (Hydra 01.12.2026).
      // Bewusst grob (überschriebene Felder zählen doppelt) — die App hat rund zehn.
      if (fk.length && (await redis.hlen(key)) + fk.length - remove.length > FIELDS_MAX)
        return res.status(413).json({ error: "Zu viele Sammlungen für dieses Konto." });
      if (fk.length) await redis.hset(key, fields);
      if (remove.length) await redis.hdel(key, ...remove);
      return res.status(200).json({ ok: true, savedAt: Date.now(), mode: "delta" });
    }

    // ── Voll-Modus (Erstsync / Migration / Fallback): kompletter Datensatz ──
    const { data } = body || {};
    if (data == null || typeof data !== "object" || Array.isArray(data))
      return res.status(400).json({ error: "Keine gültigen Daten." });
    const keys = Object.keys(data);
    if (keys.length > FIELDS_MAX) return res.status(413).json({ error: "Zu viele Sammlungen." });
    for (const k of keys) if (sizeOf(data[k]) > FIELD_MAX)
      return res.status(413).json({ error: `Sammlung „${k}" zu groß für Cloud-Sync (max. 4 MB).` });
    // Ohne Lösch-Fenster: erst migrieren/als-Hash sicherstellen, dann neue Felder setzen
    // und nur die nicht mehr vorhandenen entfernen (Datensatz bleibt jederzeit lesbar).
    await migrateIfLegacy(redis, key);
    const existing = (await redis.type(key)) === "hash" ? await redis.hkeys(key) : [];
    if (keys.length) await redis.hset(key, data);
    const toRemove = existing.filter((k) => !keys.includes(k));
    if (toRemove.length) await redis.hdel(key, ...toRemove);
    return res.status(200).json({ ok: true, savedAt: Date.now(), mode: "full" });
  }

  return res.status(405).json({ error: "Method not allowed" });
}

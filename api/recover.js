import bcrypt from "bcryptjs";
import { getRedis, makeToken, readBody, norm, validEmail, clientIp, rateLimit, canon, genRecovery, genDigits, mailReady, sendMail, authReady } from "./_lib.js";

// Passwort-Wiederherstellung (geteiltes Konto mit den anderen Apps):
//  action "request" → 6-stelligen Code per E-Mail senden (nur wenn Mail-Dienst aktiv)
//  action "email"   → mit E-Mail-Code neues Passwort setzen
//  action "code"    → mit Wiederherstellungs-Code neues Passwort setzen
export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  const redis = getRedis();
  if (!redis) return res.status(503).json({ error: "Cloud-Sync ist noch nicht eingerichtet." });
  if (!authReady()) return res.status(503).json({ error: "Wiederherstellung ist nicht eingerichtet (JWT_SECRET fehlt)." });
  if (!(await rateLimit(`rec:${clientIp(req)}`, 20, 3600)))
    return res.status(429).json({ error: "Zu viele Versuche. Bitte später erneut." });

  const { action, email, code, newPassword } = readBody(req);
  const e = norm(email);
  if (!validEmail(e)) return res.status(400).json({ error: "Ungültige E-Mail-Adresse." });

  // 1) E-Mail-Code anfordern
  if (action === "request") {
    if (!mailReady()) return res.status(200).json({ ok: false, mailReady: false });
    // Bremse je ADRESSE, nicht nur je IP: sonst ließ sich ein Postfach mit vielen IPs
    // fluten, und jede Mail entwertete den echten Code des Inhabers (Hydra 01.12.2026).
    // Gilt für jede Adresse gleich, verrät also nicht, ob das Konto existiert.
    if (!(await rateLimit(`rec-mail:${e}`, 3, 3600)))
      return res.status(429).json({ error: "Für diese Adresse wurden gerade mehrere Codes angefordert. Bitte später erneut." });
    const user = await redis.get(`user:${e}`);
    if (user) {
      const c = genDigits(6);
      await redis.set(`reset:${e}`, await bcrypt.hash(c, 10), { ex: 900 });
      await redis.del(`resetfail:${e}`); // neuer Code → neue fünf Versuche
      await sendMail(
        e,
        "Hon · Bücher Tracker — Passwort zurücksetzen",
        `<div style="font-family:system-ui,sans-serif;max-width:420px">
           <h2 style="color:#b45309">Hon 本 · Bücher Tracker — Passwort zurücksetzen</h2>
           <p>Dein Bestätigungs-Code lautet:</p>
           <p style="font-size:30px;font-weight:bold;letter-spacing:6px;color:#111">${c}</p>
           <p style="color:#666">Der Code ist 15 Minuten gültig. Falls du das nicht warst, ignoriere diese E-Mail einfach.</p>
         </div>`
      );
    }
    // Existenz der E-Mail nicht verraten
    return res.status(200).json({ ok: true, mailReady: true });
  }

  // 2) Neues Passwort setzen (per E-Mail-Code oder Wiederherstellungs-Code)
  if (typeof newPassword !== "string" || newPassword.length < 6)
    return res.status(400).json({ error: "Das neue Passwort braucht mindestens 6 Zeichen." });
  const user = await redis.get(`user:${e}`);

  // Fehlversuchszähler pro Konto: nach 5 falschen Code-Eingaben wird der Reset-
  // Code invalidiert → verhindert Durchprobieren des 6-stelligen Codes (Brute-Force).
  // GETRENNTE Zaehler je Code-Art. Vorher zaehlte ein falscher Wiederherstellungs-
  // Code auf denselben Topf wie ein falscher E-Mail-Code — fuenf Fehlgriffe beim
  // langen Code loeschten damit den frisch zugestellten 6-stelligen Reset-Code,
  // obwohl der nie ausprobiert wurde. Nur der E-Mail-Zaehler darf ihn entwerten.
  const failKeyMail = `resetfail:${e}`;
  const failKeyCode = `recfail:${e}`;
  // Der Versuch wird ZUERST gezählt, dann verglichen. Vorher zählte erst der Fehlschlag
  // nach dem (langsamen) bcrypt-Vergleich: 25 gleichzeitige Rateversuche liefen alle
  // durch, bevor der Zähler 5 erreichte (Hydra-Pentest 01.12.2026).
  const versuch = async (k) => { const n = await redis.incr(k); if (n === 1) await redis.expire(k, 900); return n; };
  const ABGELAUFEN = "Code abgelaufen oder ungültig. Bitte neu anfordern.";

  if (action === "code") {
    if ((await versuch(failKeyCode)) > 10)
      return res.status(429).json({ error: "Zu viele Versuche für dieses Konto. Bitte in 15 Minuten erneut." });
    if (!user || !user.recoveryHash) return res.status(401).json({ error: "E-Mail oder Code falsch." });
    const ok = await bcrypt.compare(canon(code), user.recoveryHash);
    if (!ok) return res.status(401).json({ error: "Wiederherstellungs-Code falsch." });
  } else if (action === "email") {
    const n = await versuch(failKeyMail);
    if (n > 5) { await redis.del(`reset:${e}`); return res.status(401).json({ error: ABGELAUFEN }); }
    const stored = await redis.get(`reset:${e}`);
    if (!stored) return res.status(401).json({ error: ABGELAUFEN });
    const ok = await bcrypt.compare(String(code || "").trim(), stored);
    if (!ok) { if (n >= 5) await redis.del(`reset:${e}`); return res.status(401).json({ error: "Code falsch." }); }
    if (!user) return res.status(401).json({ error: "Konto nicht gefunden." });
    // Einlösen = Löschen. Nur wer den Code tatsächlich entfernt, darf weiter — zwei
    // gleichzeitige Anfragen mit demselben Code setzten sonst beide ein Passwort.
    if (!(await redis.del(`reset:${e}`))) return res.status(401).json({ error: ABGELAUFEN });
  } else {
    return res.status(400).json({ error: "Unbekannte Aktion." });
  }
  await redis.del(failKeyMail);
  await redis.del(failKeyCode);

  const hash = await bcrypt.hash(newPassword, 10);
  const recoveryCode = genRecovery();
  const recoveryHash = await bcrypt.hash(canon(recoveryCode), 10);
  const now = Date.now();  // pwdAt neu → alte JWTs werden ungültig
  await redis.set(`user:${e}`, { ...user, hash, recoveryHash, pwdAt: now });
  return res.status(200).json({ token: makeToken(e, now), email: e, recoveryCode });
}

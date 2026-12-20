import bcrypt from "bcryptjs";
import { getRedis, makeToken, readBody, norm, validEmail, clientIp, rateLimit, canon, genRecovery, genDigits, mailReady, sendMail, authReady, DUMMY_HASH } from "./_lib.js";

// Passwort-Wiederherstellung (geteiltes Konto mit den anderen Apps):
//  action "request" → 6-stelligen Code per E-Mail senden (nur wenn Mail-Dienst aktiv)
//  action "email"   → mit E-Mail-Code neues Passwort setzen
//  action "code"    → mit Wiederherstellungs-Code neues Passwort setzen
// Ein Wortlaut für jeden Fehlschlag: unterschiedliche Meldungen verrieten, ob die Adresse
// registriert ist bzw. ob gerade ein Mail-Code gespeichert ist (v3.16)
const FALSCH = "E-Mail oder Code falsch oder abgelaufen.";
// Jede Antwort auf „Code anfordern“ kommt frühestens nach dieser Zeit — gedrosselt, bekannt
// oder unbekannt. Sonst verrät die Laufzeit Drosselung und Konto (Hydra US 17.12.2026, F2).
const ZEITBODEN_MS = 1500;
const warteBis = async (beginn) => { const w = ZEITBODEN_MS - (Date.now() - beginn); if (w > 0) await new Promise((ok) => setTimeout(ok, w)); };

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
    const beginn = Date.now();
    // Bremse je ADRESSE, nicht nur je IP: sonst ließ sich ein Postfach mit vielen IPs
    // fluten, und jede Mail entwertete den echten Code des Inhabers (Hydra 01.12.2026).
    // Gedrosselt kommt dieselbe Antwort nach derselben Zeit — verrät weder Konto noch Sperre.
    if (!(await rateLimit(`rec-mail:${e}`, 3, 3600))) { await warteBis(beginn); return res.status(200).json({ ok: true, mailReady: true }); }
    const user = await redis.get(`user:${e}`);
    // Den Hash immer rechnen, sonst antworten bekannte Adressen messbar langsamer
    const c = genDigits(6);
    const codeHash = await bcrypt.hash(c, 10);
    if (user) {
      const gesendet = await sendMail(
        e,
        "Hon · Bücher Tracker — Passwort zurücksetzen",
        `<div style="font-family:system-ui,sans-serif;max-width:420px">
           <h2 style="color:#b45309">Hon 本 · Bücher Tracker — Passwort zurücksetzen</h2>
           <p>Dein Bestätigungs-Code lautet:</p>
           <p style="font-size:30px;font-weight:bold;letter-spacing:6px;color:#111">${c}</p>
           <p style="color:#666">Der Code ist 15 Minuten gültig. Falls du das nicht warst, ignoriere diese E-Mail einfach.</p>
         </div>`
      );
      // Erst nach dem Versand speichern: scheitert die Mail, bleibt ein Code aus einer früheren Mail gültig
      if (gesendet) {
        await redis.set(`reset:${e}`, codeHash, { ex: 900 });
        await redis.del(`resetfail:${e}`); // neuer Code → neue fünf Versuche
      } else console.error("[recover] Mailversand gescheitert");
    }
    // Existenz der E-Mail nicht verraten — auch nicht über die Laufzeit
    await warteBis(beginn);
    return res.status(200).json({ ok: true, mailReady: true });
  }
  if (action !== "code" && action !== "email") return res.status(400).json({ error: "Unbekannte Aktion." });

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

  if (action === "code") {
    if ((await versuch(failKeyCode)) > 10)
      return res.status(429).json({ error: "Zu viele Versuche für dieses Konto. Bitte in 15 Minuten erneut." });
    // Auch ohne Konto einmal bcrypt rechnen und dieselbe Antwort geben — sonst
    // verraten Laufzeit oder Wortlaut, ob die Adresse registriert ist
    const h = (user && typeof user.recoveryHash === "string") ? user.recoveryHash : DUMMY_HASH;
    const ok = await bcrypt.compare(canon(code), h);
    if (!user || !user.recoveryHash || !ok) return res.status(401).json({ error: FALSCH });
  } else {
    const n = await versuch(failKeyMail);
    // Auch gesperrt einmal bcrypt rechnen: „Code anfordern“ setzt den Zähler nur bei echten
    // Konten zurück, eine sofortige Antwort verriet sonst das Konto (Hydra Books 20.12.)
    if (n > 5) { await redis.del(`reset:${e}`); await bcrypt.compare("0", DUMMY_HASH); return res.status(401).json({ error: FALSCH }); }
    // Ohne gespeicherten Code dieselbe Antwort und Laufzeit wie bei falschem Code:
    // vorher kam „abgelaufen“ sofort, „falsch“ erst nach bcrypt — ablesbar, ob ein Code liegt
    const stored = await redis.get(`reset:${e}`);
    const ok = await bcrypt.compare((typeof code === "string" ? code : "").trim(),typeof stored === "string" ? stored : DUMMY_HASH);
    if (!stored || !ok || !user) { if (stored && n >= 5) await redis.del(`reset:${e}`); return res.status(401).json({ error: FALSCH }); }
    // Einlösen = Löschen. Nur wer den Code tatsächlich entfernt, darf weiter — zwei
    // gleichzeitige Anfragen mit demselben Code setzten sonst beide ein Passwort.
    if ((await redis.del(`reset:${e}`)) !== 1) return res.status(401).json({ error: FALSCH });
  }
  // Einmal einlösen, über BEIDE Wege: parallele Anfragen bekamen sonst je ein neues Passwort und
  // je einen eigenen Code, gültig blieb nur der letzte (Hydra AniVault 20.12.). Stand die Sperre
  // nur im Code-Weg, lieferten „per Code“ und „per E-Mail“ zugleich beide 200 (Hydra Books 20.12.)
  if (!(await redis.set(`rec-einmal:${e}`, 1, { nx: true, ex: 30 })))
    return res.status(429).json({ error: "Gerade läuft schon ein Zurücksetzen. Bitte einen Moment warten." });
  // Wurde das Konto zwischen Lesen und Sperren schon zurückgesetzt (Nachzügler nach der
  // Freigabe unten), gilt der Code nicht mehr
  const frisch = await redis.get(`user:${e}`);
  if (!frisch || frisch.pwdAt !== user.pwdAt) { await redis.del(`rec-einmal:${e}`); return res.status(401).json({ error: FALSCH }); }
  // Ein noch offener Mail-Code würde den gleich gezeigten neuen Code wieder entwerten
  if (action === "code") await redis.del(`reset:${e}`);
  await redis.del(failKeyMail);
  await redis.del(failKeyCode);

  const hash = await bcrypt.hash(newPassword, 10);
  const recoveryCode = genRecovery();
  const recoveryHash = await bcrypt.hash(canon(recoveryCode), 10);
  const now = Date.now();  // pwdAt neu → alte JWTs werden ungültig
  await redis.set(`user:${e}`, { ...user, hash, recoveryHash, pwdAt: now });
  // Einmal-Sperre freigeben: sie soll nur GLEICHZEITIGE Einlösungen abfangen, nicht ein
  // späteres Zurücksetzen (die 30 s bleiben nur als Netz, falls diese Anfrage abbricht)
  await redis.del(`rec-einmal:${e}`);
  return res.status(200).json({ token: makeToken(e, now), email: e, recoveryCode });
}

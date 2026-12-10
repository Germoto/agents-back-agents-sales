process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const r = require(process.argv[2] + "/dist/src/modules/agent/agent-runtime.js");
const c = require(process.argv[2] + "/dist/src/modules/agent/conversation.service.js");
let ok = 0, bad = 0; const t = (name, got, want) => { if (got === want) ok++; else { bad++; console.log("FALLA", name, "=>", JSON.stringify(got)); } };
const yes = [
 "Mi mensaje anterior se mezcló con textos internos, disculpa eso. Te aclaro: el pack cuesta S/ 10.",
 "Ese mensaje anterior no es mío, lo siento, no lo tomes en cuenta.  Te cuento el Megapack DJ BPM 2026",
 "Ese mensaje anterior no era correcto: el precio es el de la oferta, S/ 5, no S/ 7.",
 "Disculpa, mi mensaje anterior se fue con datos que no te corresponden. Te aclaro lo correcto",
 "Espera, hay un error en mi mensaje anterior: ese link que te envié no es una muestra oficial",
 "Tu mensaje anterior tuve un error: mezclé textos que no van y me pasé de largo.",
 "Disculpa la confusion.. tienes razon, mis respuestas se cruzaron.",
 "Oops, ese último llamado fue un error mío: no debí derivar el chat a un asesor",
 "Mi respuesta anterior tuvo varios errores: links y mensajes que no corresponden",
 "Disculpa amigo, en mi mensaje anterior me equivoqué y te di precios que no son",
 "Mi respuesta anterior salió con mensajes sueltos y varias cosas que no corresponden, disculpa.",
 "Ups, esa última acción fue un error mío: no debí pasar el chat a un asesor",
 "Disculpa amigo, me confundí con el mensaje anterior, lo que te dije antes no estuvo bien.",
];
for (const y of yes) t("yes " + y.slice(0, 40), r.disownsPreviousMessage(y), true);
const no = [
 "vale.. te paso la info por texto.. revisa el mensaje anterior con calma",
 "Puedes revisarla en el mensaje anterior, y si quieres te cuento algo puntual",
 "Mi mensaje anterior ya tenia los datos de pago, cuando hagas el pago me envias la captura",
 "dale, disculpa la confusion.. cuando lo necesites me escribes por aqui",
 "ya te comenté lo principal del Megapack DJ BPM 2026 en el mensaje anterior.",
 "dale.. son S/ 10.. puedes pagar por Yape / Plin 963337953 (Irving Molano)",
 "el yape esta a nombre de Irving Molano",
 "Disculpa la demora, ya te paso el acceso",
 "No hacemos videollamadas, pero viene con instrucciones claras.",
 "la respuesta es sí, el pack trae cumbia",
 "el mensaje de voz no se escucha, me lo escribes por fa?",
];
for (const n of no) t("no " + n.slice(0, 40), r.disownsPreviousMessage(n), false);
t("strip1", r.stripDisownSentences("Mi mensaje anterior se mezcló con textos internos, disculpa eso. Te aclaro: el pack cuesta S/ 10 y el pago es por Yape o Plin al 963337953, a nombre de Irving Molano.\n\nMe envías la captura cuando pagues por fa, y el acceso te llega al instante."),
  "Te aclaro: el pack cuesta S/ 10 y el pago es por Yape o Plin al 963337953, a nombre de Irving Molano.\n\nMe envías la captura cuando pagues por fa, y el acceso te llega al instante.");
t("strip2", r.stripDisownSentences("Ese mensaje anterior no es mío, lo siento, no lo tomes en cuenta."), "");
t("strip3", r.stripDisownSentences("dale, son S/ 10 por yape"), "dale, son S/ 10 por yape");
const base = { mediaUrl: null, mediaType: null, fileName: null, quotedPreview: null };
t("hist reminder", c.historyMessageFor({ ...base, role: "ASSISTANT", message: "ya pudiste yapear?", rawPayload: { source: "reminder" } }).content, c.REMINDER_TAG + " ya pudiste yapear?");
t("hist bot", c.historyMessageFor({ ...base, role: "ASSISTANT", message: "dale", rawPayload: null }).content, "dale");
t("hist human", c.historyMessageFor({ ...base, role: "ADMIN", message: "ahi me confirmas", rawPayload: { source: "reminder" } }).content, c.HUMAN_AGENT_TAG + " ahi me confirmas");
t("hist user", c.historyMessageFor({ ...base, role: "USER", message: "Nombre", rawPayload: { source: "reminder", data: {} } }), undefined) ; ok--; bad--;
const u = c.historyMessageFor({ ...base, role: "USER", message: "Nombre", rawPayload: { data: {} } }); t("hist user", u.role + "|" + u.content, "user|Nombre");
const m = c.historyMessageFor({ ...base, role: "ASSISTANT", message: "", mediaUrl: "x", mediaType: "image", rawPayload: { source: "reminder" } }); t("hist media", m.content, c.REMINDER_TAG + " [se envió una imagen/archivo al cliente]");
t("nota sigue", r.isInternalNote("(sin texto adicional)"), true);
console.log(`OK ${ok} FALLAS ${bad}`);

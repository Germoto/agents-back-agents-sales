// El pago de ESTE chat: la entrega y el correo no cruzan líneas ni toman un pago antiguo.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const C = require(root + "/dist/src/modules/agent/chat-receipt.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const d = (s) => new Date(s);
// Caso real: agosto (Guía Fitness) y noviembre (Megapack) por la línea principal, sin fecha
// de validación; hoy pagó el Megapack por la Línea 2 (chat creado hoy 10:41).
const ago = { id: "ago", validatedAt: null, createdAt: d("2026-08-20T03:18:16Z") };
const nov = { id: "nov", validatedAt: null, createdAt: d("2026-11-24T02:55:20Z") };
const hoy = { id: "hoy", validatedAt: d("2026-12-27T10:47:16Z"), createdAt: d("2026-12-27T10:46:41Z") };
const linea2 = d("2026-12-27T10:41:06Z");
const pick = (o) => { const r = C.pickChatReceipt({ recordedIds: [], otherChatsRecordedIds: [], hasOtherChats: true, chatCreatedAt: linea2, ...o }); return r ? r.id : null; };

t("antes de pagar en la Línea 2: no hay pago de este chat", pick({ receipts: [ago, nov] }), null);
t("tras pagar: el de hoy, no el de agosto", pick({ receipts: [ago, nov, hoy], recordedIds: ["hoy"] }), "hoy");
t("tras pagar, aunque no quedara anotado: el de hoy por fecha", pick({ receipts: [ago, nov, hoy] }), "hoy");
t("un pago anotado en otra línea nunca se toma", pick({ receipts: [ago, nov, hoy], otherChatsRecordedIds: ["hoy"] }), null);
t("el anotado en este chat vale aunque sea anterior al chat", pick({ receipts: [ago, nov], recordedIds: ["nov"] }), "nov");
// Línea principal (chat de agosto): no toma el pago anotado en la Línea 2.
t("la línea principal no toma el pago de la Línea 2", pick({ receipts: [ago, nov, hoy], chatCreatedAt: d("2026-08-20T03:05:54Z"), otherChatsRecordedIds: ["hoy"] }), "nov");
// Cliente con un solo chat: todo es suyo y gana el más reciente, con o sin fecha de validación.
t("un solo chat: el más reciente", pick({ receipts: [ago, nov], hasOtherChats: false, chatCreatedAt: d("2026-12-01T00:00:00Z") }), "nov");
t("un solo chat: pago sin fecha no le gana a uno nuevo", pick({ receipts: [ago, hoy], hasOtherChats: false }), "hoy");
t("sin pagos", pick({ receipts: [] }), null);

const st = {};
C.noteChatReceipt(st, "a"); C.noteChatReceipt(st, "b"); C.noteChatReceipt(st, "a"); C.noteChatReceipt(st, null);
t("anota sin repetir, el último al final", st.approvedReceiptIds, ["b", "a"]);

// Guardia del texto
t("caso real", C.claimsEmailSent("Listo, ya quedó enviado a aldo@gmail.com. Si no lo ves en la bandeja, revisa spam o promociones."), true);
t("ya te lo mandé", C.claimsEmailSent("ya te lo mandé al correo amigo"), true);
t("te lo envié", C.claimsEmailSent("te lo envié a tu correo"), true);
t("enviado a correo", C.claimsEmailSent("listo, enviado a juan@gmail.com"), true);
t("promesa correcta no se bloquea", C.claimsEmailSent("anoté tu correo, apenas se confirme tu pago te llega ahí"), false);
t("pedir el correo no se bloquea", C.claimsEmailSent("¿Cuál es tu correo? Cuando se confirme tu pago te lo enviamos ahí."), false);
t("vacío", C.claimsEmailSent(""), false);
console.log(`${ok} ok, ${bad} fallas`); process.exit(bad ? 1 : 0);

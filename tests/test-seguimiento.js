process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const base = process.argv[2] + "/dist/src/";
const R = require(base + "modules/agent/agent-runtime.js");
const A = require(base + "modules/agent/agent.service.js");
const SCH = require(base + "modules/scheduler/scheduler.service.js");
let ok = 0, bad = 0; const t = (n, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", n, JSON.stringify(got), JSON.stringify(want)); } };
const now = Date.parse("2026-12-09T15:50:10Z");
const ask = (o = {}) => ({ lastValidationAsk: { kind: "needs_info", at: "2026-12-09T15:49:36Z" }, status: "ESPERANDO_VALIDACION", ...o });

// --- 1. Validación forzada al llegar el dato pedido (caso Perez Alfredo, Pack Digital)
t("pidió el titular y respondió «Juan perez»", R.answeredValidationAsk(ask(), "Juan perez", now), true);
t("confusión de titular y luego responde", R.answeredValidationAsk(ask({ lastValidationAsk: { kind: "confusion", at: "2026-12-09T15:49:36Z" } }), "es de maria lopez", now), true);
t("sin pedido previo no se fuerza", R.answeredValidationAsk({ status: "ESPERANDO_PAGO" }, "Juan perez", now), false);
t("pedido de otro tipo (monto distinto) no se fuerza", R.answeredValidationAsk(ask({ lastValidationAsk: { kind: "amount_mismatch", at: "2026-12-09T15:49:36Z" } }), "Juan perez", now), false);
t("pedido de hace más de 30 minutos", R.answeredValidationAsk(ask(), "Juan perez", now + 31 * 60 * 1000), false);
t("ya se forzó para ese mismo pedido", R.answeredValidationAsk(ask({ validationAskForcedAt: "2026-12-09T15:49:36Z" }), "Juan perez", now), false);
t("un pedido nuevo sí vuelve a forzar", R.answeredValidationAsk(ask({ validationAskForcedAt: "2026-12-09T15:40:00Z" }), "Juan perez", now), true);
t("solo un emoji o números no cuentan", [R.answeredValidationAsk(ask(), "👍", now), R.answeredValidationAsk(ask(), "12345", now), R.answeredValidationAsk(ask(), "", now)], [false, false, false]);
t("chat ya pagado, entregado o con asesor", ["PAGADO", "ENTREGADO", "ASESOR_HUMANO"].map((status) => R.answeredValidationAsk(ask({ status }), "Juan perez", now)), [false, false, false]);

// --- 4. Pregunta pendiente (caso Jorge, Mega Digital)
const Q = "Que géneros vienen y son en carpetas";
t("la pregunta real de Jorge", R.looksLikeQuestion(Q), true);
for (const q of ["Hay música de los 80 y 90?", "¿cuánto cuesta?", "como lo descargo en mi celular", "tienes muestras de rock", "y viene con karaoke en español", "se puede pagar con plin", "oye cuanto pesa todo el pack", "puedo usarlo en virtual dj"]) t("es pregunta: " + q, R.looksLikeQuestion(q), true);
for (const q of ["ok", "👍", "gracias", "Ok mañana te yapeo", "ok te hablo mañana", "Si de esos está bien", "Pásame tu número", "que bueno gracias amigo", "cuando cobre te pago amigo", "como quieras tu nomas", "Juan perez", "Así me animo mas", "listo ya pague", "", null]) t("no es pregunta: " + q, R.looksLikeQuestion(q), false);
const H = (...m) => m.map(([role, content]) => ({ role, content }));
const jorge = H(["user", "Hola 👋 Quiero más información del Mega Pack DJ"], ["assistant", "que tal amigo.. mira es el Mega Pack DJ BPM"], ["assistant", "[se envió un audio]"], ["user", Q], ["assistant", "[se envió un audio]"], ["assistant", "buenas.. ahi te pase todo lo que trae.. lo quieres ya?"]);
t("historial de Jorge: hay pregunta pendiente", R.pendingCustomerQuestion(jorge), Q);
t("ráfaga: la pregunta está en el primer mensaje", R.pendingCustomerQuestion(H(["assistant", "ficha"], ["user", "cuanto pesa todo el pack"], ["user", "es que tengo poca memoria"], ["assistant", "cierre"])), "cuanto pesa todo el pack");
t("escribió durante la respuesta pero no preguntó", R.pendingCustomerQuestion(H(["user", "info"], ["assistant", "ficha"], ["user", "ok gracias"], ["assistant", "cierre"])), null);
t("una pregunta de un turno anterior ya atendido no cuenta", R.pendingCustomerQuestion(H(["user", "cuanto cuesta?"], ["assistant", "10 soles"], ["user", "ok"], ["assistant", "dale"])), null);
t("historial vacío", R.pendingCustomerQuestion([]), null);
const note = R.trailingAssistantNote(jorge);
t("la nota del segundo turno exige contestar preguntas", /PREGUNTA, respóndela siempre/.test(note) && note.includes("SIN_RESPUESTA"), true);

// --- 2. Reponer el seguimiento al reactivar (caso Denis, Mega Digital)
const at = (h) => new Date(Date.parse("2026-12-09T04:43:49Z") - h * 3600e3);
const nowD = new Date("2026-12-09T04:43:49Z");
t("escribió hace minutos y sin pendientes: se repone", A.shouldResumeFollowups({ lastCustomerMessageAt: at(0.1), pendingFollowups: 0, now: nowD }), true);
t("tiene un recordatorio pendiente (p. ej. manual): no se encima", A.shouldResumeFollowups({ lastCustomerMessageAt: at(0.1), pendingFollowups: 1, now: nowD }), false);
t("chat viejo (más de 72 h): no se repone", A.shouldResumeFollowups({ lastCustomerMessageAt: at(73), pendingFollowups: 0, now: nowD }), false);
t("justo dentro de las 72 h", A.shouldResumeFollowups({ lastCustomerMessageAt: at(71), pendingFollowups: 0, now: nowD }), true);
t("el cliente nunca escribió (chat iniciado por el negocio)", A.shouldResumeFollowups({ lastCustomerMessageAt: null, pendingFollowups: 0, now: nowD }), false);

// --- 3. Motivos de cancelación
const reasons = Object.values(SCH.CANCEL_REASON);
t("todos los motivos tienen texto", reasons.every((r) => typeof r === "string" && r.length > 8), true);
t("motivos distintos entre sí", new Set(reasons).size, reasons.length);
t("motivos del ciclo normal", [SCH.CANCEL_REASON.customerReplied, SCH.CANCEL_REASON.rescheduled, SCH.CANCEL_REASON.humanTakeover], ["El cliente respondió", "Se reprogramó tras la respuesta del agente", "El chat pasó a un asesor"]);
const fs = require("fs"), path = require("path");
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith(".ts") ? [path.join(d, e.name)] : []));
let calls = 0, withReason = 0;
for (const f of walk(process.argv[2] + "/src")) {
  const src = fs.readFileSync(f, "utf8");
  for (const m of src.matchAll(/cancelPendingReminders\(/g)) {
    const line = src.slice(src.lastIndexOf("\n", m.index) + 1, src.indexOf("\n", m.index));
    if (/export async function|import/.test(line)) continue;
    let d = 0, j = m.index + m[0].length - 1;
    for (; j < src.length; j++) { if (src[j] === "(") d++; else if (src[j] === ")" && --d === 0) break; }
    calls++; if (/reason:/.test(src.slice(m.index, j))) withReason++;
  }
}
t("todas las cancelaciones automáticas pasan su motivo", [calls > 10, withReason], [true, calls]);
// Seguimiento recién acordado: el turno siguiente no repite la confirmación.
{
  const NOW = Date.parse("2026-12-23T14:06:28Z");
  const st = (secAgo) => ({ followupPostponed: { until: "2026-12-24T17:00:00Z", body: "x", setAt: new Date(NOW - secAgo * 1000).toISOString() } });
  t("recién pospuesto (12 s): sí", R.justPostponed(st(12), NOW), true);
  t("pospuesto hace 10 min: no", R.justPostponed(st(600), NOW), false);
  t("sin posposición o fecha rota: no", [R.justPostponed({}, NOW), R.justPostponed(null, NOW), R.justPostponed({ followupPostponed: { setAt: "x" } }, NOW)], [false, false, false]);
  const h = [{ role: "user", content: "a medio dia voy a estar en casa" }, { role: "assistant", content: "listo.. te escribo el jueves a medio dia" }];
  const plain = R.trailingAssistantNote(h);
  const withP = R.trailingAssistantNote(h, { justPostponed: true });
  t("nota normal: sin la frase del seguimiento", /confirmaste cuándo le vas a escribir/.test(plain), false);
  t("nota tras posponer: pide no repetir la confirmación", /confirmaste cuándo le vas a escribir: NO repitas/.test(withP), true);
  t("nota tras posponer: conserva lo demás", withP.replace(/ Hace un momento[^.]*\.[^.]*\./, "") === plain || withP.length > plain.length, true);
  const T2 = require(process.argv[2] + "/dist/src/modules/agent/agent-tools.js");
  const src = require("fs").readFileSync(process.argv[2] + "/dist/src/modules/agent/agent-tools.js", "utf8");
  t("posponer_seguimiento: el día sale solo de este mensaje", /NO arrastres el día de un seguimiento que tú mismo ofreciste antes/.test(src), true);
}
console.log(`seguimiento: ${ok} ok, ${bad} fallas`);
process.exit(bad ? 1 : 0);

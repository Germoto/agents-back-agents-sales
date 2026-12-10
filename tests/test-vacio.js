process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const openai = require(root + "/dist/src/lib/openai.js");
let next = null, calls = 0;
openai.chatCompletion = async (o) => { calls++; return typeof next === "function" ? next(o) : next; };
const R = require(root + "/dist/src/modules/agent/agent-runtime.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const quiet = (fn) => { const w = console.warn; console.warn = () => {}; try { return fn(); } finally { console.warn = w; } };
(async () => {
  // A1: tabla de decisión de la respuesta vacía
  const E = R.emptyReplyAction;
  t("con texto se envía", E({ final: "hola", retried: false, suppressed: false }), "send");
  t("con texto tras reintento se envía", E({ final: "hola", retried: true, suppressed: false }), "send");
  t("vacío, nada enviado: reintento", E({ final: "", retried: false, suppressed: false }), "retry");
  t("vacío otra vez: genérico como hoy", E({ final: "", retried: true, suppressed: false }), "fallback");
  t("vacío con algo ya enviado: silencio como hoy", E({ final: "", retried: false, suppressed: true }), "silence");
  t("vacío con algo ya enviado tras reintento: silencio", E({ final: "", retried: true, suppressed: true }), "silence");
  // Lo que puede contestar el modelo en el reintento
  t("reintento → SIN_RESPUESTA es silencio elegido", R.choseSilence("SIN_RESPUESTA"), true);
  t("reintento → texto real sale", R.finalReply("dale, aqui te espero"), "dale, aqui te espero");
  t("reintento → vacío no es silencio elegido", R.choseSilence(""), false);

  // A2: variantes de la palabra de silencio
  for (const v of ["SIN_RESPUESTA", "NO_RESPUESTA", "SIN RESPUESTA", "NO RESPUESTA", "*NO_RESPUESTA*", "`SIN_RESPUESTA`", "NO_RESPUESTA.", "[NO_RESPUESTA]", "(SIN_RESPUESTA)", "  NO_RESPUESTA  "]) {
    t("silencio: " + v, quiet(() => R.finalReply(v)), "");
    t("eligió silencio: " + v, quiet(() => R.choseSilence(v)), true);
    t("es token: " + v, R.isNoReplyToken(v), true);
  }
  t("caso real DADY SHARK", quiet(() => R.finalReply("NO_RESPUESTA")), "");
  t("razonamiento + variante al final", quiet(() => R.finalReply("no hay nada que responder.\n\nNO_RESPUESTA")), "");
  for (const m of ["No hay respuesta todavia del asesor", "sin respuesta del banco aun, te aviso", "No respuesta rapida no tengo, dame un minuto", "no", "sin", "NO_RESPUESTA pero te cuento que si lo trae", "la respuesta es no"]) {
    t("no es token: " + m, R.isNoReplyToken(m), false);
    t("mensaje normal intacto: " + m, quiet(() => R.finalReply(m)), m);
  }

  // A3: la consulta de promesa no retrasa la respuesta
  const ctx = { conversationId: "c1", companyId: "x", customerId: "y", outbox: [], toolsCalled: [], state: { status: "ESPERANDO_PAGO" },
    config: { openai: { apiKey: "k", model: "m", baseUrl: "" }, business: { timezone: "America/Lima" }, agent: { followupConfig: { postpone: { enabled: true } } } } };
  if (typeof R.__promiseBackupForTests === "function") {
    next = () => new Promise((res) => setTimeout(() => res({ content: null, toolCalls: [] }), 12000));
    const t0 = Date.now(); let threw = false;
    try { await quiet(() => R.__promiseBackupForTests(ctx, [{ role: "user", content: "mañana te yapeo" }], "dale")); } catch { threw = true; }
    const ms = Date.now() - t0;
    t("promesa: la consulta sí se hizo", calls, 1);
    t("promesa: no lanza", threw, false);
    t("promesa: corta a los 8 s o antes", ms < 9500, true);
    console.log(`   (espera medida de la promesa: ${ms} ms, consultas: ${calls})`);
  }
  console.log(`vacio/silencio/promesa: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

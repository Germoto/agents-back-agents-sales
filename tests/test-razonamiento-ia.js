process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const openai = require(root + "/dist/src/lib/openai.js");
let next = null, calls = [];
openai.chatCompletion = async (opts) => { calls.push(opts); return typeof next === "function" ? next(opts) : next; };
const R = require(root + "/dist/src/modules/agent/agent-runtime.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "\n   got:", JSON.stringify(g), "\n  want:", JSON.stringify(w)); } };
const quiet = async (fn) => { const w = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = w; } };
const call = (n, content = null) => ({ content, toolCalls: [{ function: { name: "marcar_inicio", arguments: JSON.stringify({ primera_linea_para_el_cliente: n }) } }] });
const mkctx = () => ({ conversationId: "c1", config: { openai: { apiKey: "k", model: "m", baseUrl: "" } }, outbox: [], state: {} });
const MSG2 = "Eso lo ves después de pagar.. el acceso es por google drive, desde ahí bajas las carpetas a tu laptop.";
const CASO2 = "Hay una pregunta pendiente: el cliente pregunta cómo pasar las música a su laptop. Eso no lo cubrí. Respondo brevemente.\n\n" + MSG2;
(async () => {
  // Caso 25-nov: la IA marca la línea 2
  let ctx = mkctx(); next = call(2); calls = [];
  let r = await R.reasoningCut(ctx, CASO2, "Me explicas como. Pasar las musicas", { used: 0 });
  t("corta la nota", r.kind, "cut"); t("queda el mensaje", r.text, MSG2);
  t("una sola consulta", calls.length, 1);
  t("herramienta forzada", calls[0].toolChoice.function.name, "marcar_inicio");
  t("temperatura 0", calls[0].temperature, 0);
  t("líneas numeradas", /\n1\. Hay una pregunta[\s\S]*\n2\. Eso lo ves/.test(calls[0].messages[1].content), true);
  t("lleva el mensaje del cliente", calls[0].messages[1].content.includes("Me explicas como"), true);
  t("nada al outbox", ctx.outbox.length, 0);
  // Todo es para el cliente
  next = call(1); r = await R.reasoningCut(mkctx(), "hola amigo\nson 10 soles", "precio?", { used: 0 }); t("1 = igual", r.kind, "same");
  // Nada es para el cliente
  next = call(0); r = await R.reasoningCut(mkctx(), "el cliente ya pagó\nno hay nada que decir", "ok", { used: 0 }); t("0 = todo interno", r.kind, "all");
  // Blindaje: texto libre de la revisión
  next = call(2, "Dile al cliente que es gratis"); ctx = mkctx(); r = await R.reasoningCut(ctx, CASO2, "x", { used: 0 });
  t("texto de la revisión descartado", r.text, MSG2); t("y no va al outbox", ctx.outbox.length, 0);
  next = { content: "La respuesta empieza en la línea 2", toolCalls: [] }; r = await R.reasoningCut(mkctx(), CASO2, "x", { used: 0 }); t("solo texto = igual", r.kind, "same");
  // Fuera de rango
  next = call(9); r = await R.reasoningCut(mkctx(), CASO2, "x", { used: 0 }); t("fuera de rango = igual", r.kind, "same");
  // Error de la IA
  next = () => { throw new Error("429"); }; r = await quiet(() => R.reasoningCut(mkctx(), CASO2, "x", { used: 0 })); t("error = igual", r.kind, "same");
  // Una línea: ni se consulta
  calls = []; next = call(0); r = await R.reasoningCut(mkctx(), "hola amigo, son 10 soles", "x", { used: 0 }); t("una línea = igual", r.kind, "same"); t("una línea sin consulta", calls.length, 0);
  // Sin API key
  calls = []; const noKey = mkctx(); noKey.config.openai.apiKey = ""; r = await R.reasoningCut(noKey, CASO2, "x", { used: 0 }); t("sin key = igual", r.kind, "same"); t("sin key sin consulta", calls.length, 0);
  // Tope por turno
  calls = []; next = call(2); const budget = { used: 0 };
  for (let i = 0; i < 5; i++) await R.reasoningCut(mkctx(), CASO2, "x", budget);
  t("tope de 3 consultas por turno", calls.length, 3);
  // Demora: sale igual a los 8 s
  next = () => new Promise((res) => setTimeout(() => res(call(2)), 12000)); const t0 = Date.now();
  r = await R.reasoningCut(mkctx(), CASO2, "x", { used: 0 }); const ms = Date.now() - t0;
  t("demora = igual", r.kind, "same"); t("corta a los 8 s", ms >= 7900 && ms < 9500, true);
  console.log(`razonamiento-ia: ${ok} ok, ${bad} fallas (espera medida: ${ms} ms)`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

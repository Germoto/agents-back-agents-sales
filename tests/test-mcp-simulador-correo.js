// Herramientas del Copiloto/MCP: simulador del agente, entrega por correo y modo humano del producto.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const SIM = require(root + "/dist/src/modules/agent/agent-simulate.service.js");
const MAIL = require(root + "/dist/src/modules/agent/email-delivery.js");
const RC = require(root + "/dist/src/modules/receipts/receipts.controller.js");
const OUT = require(root + "/dist/src/modules/agent/outbound.js");
const C = require(root + "/dist/src/modules/copilot/copilot.controller.js");
const Perm = require(root + "/dist/src/modules/copilot/copilot-permissions.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const def = (k, v) => Object.defineProperty(db, k, { configurable: true, value: v });
const run = async (name, args, company = "c1") => { const r = await C.runCopilotTool(company, name, args, new Map()); return { ...JSON.parse(r.result), wrote: r.wrote }; };

// Ningún envío real: si algo intenta cargar WhatsApp, la prueba lo ve.
let waLoads = 0;
OUT.loadWhatsappSender = async () => { waLoads++; return null; };

// ---------- simulador
let simCalls = [], resets = [];
let T0 = Date.now();
SIM.simulateTurn = async (companyId, message, mode, opts) => {
  simCalls.push({ companyId, message, mode, opts });
  return {
    replies: [{ role: "assistant", text: "hola.. que tal", source: "agent" }, { role: "assistant", text: "mira la muestra", mediaUrl: "https://x/a.mp3", mediaKind: "audio", source: "agent" }],
    reminders: [{ type: "leftOnRead", label: "Dejado en visto", steps: [{ delaySeconds: 3600, text: "sigues ahi?" }] }],
    notices: ["pasaría a atención humana"],
  };
};
SIM.resetSim = async (companyId, mode) => { resets.push({ companyId, mode }); };
SIM.getSimMessages = async () => [{ role: "user", text: "hola" }, { role: "assistant", text: "hola.. que tal" }];
def("conversation", { findFirst: async () => ({ state: { status: "ESPERANDO_PAGO", selectedProductId: "p1", turnLog: [{ at: new Date(Date.now() + 500).toISOString(), tools: [{ tool: "enviar_ficha", ok: true }, { tool: "validar_pago", ok: false, error: "sin dato" }], guards: ["cierre repetido descartado"] }] } }) });
def("product", { findFirst: async () => ({ name: "Megapack" }), findMany: async () => [] });

(async () => {
  let r = await run("simular_conversacion", { mensaje: "hola, precio?" });
  t("simula: responde con los mensajes del bot", [r.ok, r.respuestas.length, r.respuestas[0], r.respuestas[1].multimedia, r.respuestas[1].tipo], [true, 2, { texto: "hola.. que tal", de: "agente" }, "https://x/a.mp3", "audio"]);
  t("simula: herramientas y frenos del turno", [r.herramientas, r.frenosDelSistema], [[{ herramienta: "enviar_ficha", ok: true }, { herramienta: "validar_pago", ok: false, error: "sin dato" }], ["cierre repetido descartado"]]);
  t("simula: etapa y producto", r.estado, { etapa: "ESPERANDO_PAGO", producto: "Megapack" });
  t("simula: recordatorios y avisos", [r.recordatorios, r.avisosAlDueno], [[{ tipo: "Dejado en visto", pasos: [{ enMinutos: 60, texto: "sigues ahi?" }] }], ["pasaría a atención humana"]]);
  t("simula: no es una escritura ni carga WhatsApp", [r.wrote, waLoads, resets.length], [false, 0, 0]);
  t("simula: mensaje y modo por defecto", [simCalls[0].message, simCalls[0].mode, simCalls[0].opts], ["hola, precio?", undefined, undefined]);
  r = await run("simular_conversacion", { mensaje: "hola", reiniciar: true, modo: "flujos", anuncio: "ad1" });
  t("simula: reiniciar, modo y anuncio", [r.reiniciado, resets[0], simCalls[1].mode, simCalls[1].opts], [true, { companyId: "c1", mode: "FLOW" }, "FLOW", { adSourceId: "ad1" }]);
  t("simula: sin mensaje, mensaje largo o modo inválido", [(await run("simular_conversacion", { mensaje: " " })).ok, (await run("simular_conversacion", { mensaje: "a".repeat(1001) })).ok, (await run("simular_conversacion", { mensaje: "x", modo: "otro" })).ok, simCalls.length], [false, false, false, 2]);
  r = await run("ver_simulacion", {});
  t("ver simulación: chat completo sin gastar IA", [r.ok, r.total, r.mensajes[0], r.wrote, simCalls.length], [true, 2, { de: "cliente de prueba", texto: "hola" }, false, 2]);

  // tope por hora (por negocio)
  t("tope: 40 por hora", [C.SIM_MAX_PER_HOUR, C.takeSimQuota("q1", 1000).left], [40, 39]);
  for (let i = 0; i < 39; i++) C.takeSimQuota("q1", 2000 + i);
  const over = C.takeSimQuota("q1", 5000);
  t("tope: el 41.º se corta y dice cuánto falta", [over.ok, over.minutes], [false, 60]);
  t("tope: otro negocio no se ve afectado; pasada la hora vuelve", [C.takeSimQuota("q2", 5000).ok, C.takeSimQuota("q1", 1000 + 61 * 60_000).ok], [true, true]);
  for (let i = 0; i < 45; i++) C.takeSimQuota("cap", Date.now());
  const before = simCalls.length;
  r = await run("simular_conversacion", { mensaje: "hola" }, "cap");
  t("tope: la herramienta no llama al agente", [r.ok, /tope de 40 mensajes simulados/.test(r.error), simCalls.length], [false, true, before]);
  t("modo del simulador", ["agente", "flujos", "híbrido", undefined, "x"].map((m) => C.simModeArg(m)), ["AI", "FLOW", "HYBRID", null, "invalid"].map((v) => (v === null ? undefined : v)));

  // ---------- permisos del Copiloto del panel
  t("permisos: simular y ver son lectura; el correo pide confirmación", [Perm.gateFor("simular_conversacion", {}, "confirmar"), Perm.gateFor("ver_simulacion", {}, "confirmar"), Perm.gateFor("enviar_entrega_por_correo", {}, "confirmar")], ["run", "run", "ask"]);

  // ---------- entrega por correo
  let sends = [], notes = [];
  let customer = { id: "ana", name: "Ana", phone: "51999", email: "ana@x.pe" };
  let receipt = { id: "r1", customerId: "ana" };
  def("customer", { findFirst: async (a) => (a.where.id && a.where.id !== customer.id ? null : customer) });
  def("paymentReceipt", { findFirst: async (a) => (a.where.id === receipt.id ? receipt : null) });
  let sendImpl = async (input) => { sends.push(input); return { email: input.email, receiptId: input.receiptId ?? "rUlt", products: ["Megapack"], skippedProducts: [], attachments: 1, byLinks: false }; };
  MAIL.sendDigitalDeliveryEmail = (input) => sendImpl(input);
  MAIL.findEmailDeliverableReceipt = async (_c, _cu, receiptId) => ({ receipt: { id: receiptId ?? "rUlt" }, eligible: [{ name: "Megapack" }], skipped: ["Pack manual"], httpVarsByProduct: {} });
  RC.recordEmailDeliveryNote = async (...a) => { notes.push(a); };

  r = await run("enviar_entrega_por_correo", { phone: "51999" });
  t("correo: usa el correo guardado y la última compra", [r.ok, r.correo, r.productos, r.wrote, sends[0].email, sends[0].receiptId, sends[0].customerId, sends[0].trigger, notes.length], [true, "ana@x.pe", ["Megapack"], true, "ana@x.pe", null, "ana", "panel", 1]);
  r = await run("enviar_entrega_por_correo", { comprobante: "r1", email: "otro@x.pe" });
  t("correo: comprobante concreto y correo indicado", [r.ok, sends[1].receiptId, sends[1].email, sends.length], [true, "r1", "otro@x.pe", 2]);
  r = await run("enviar_entrega_por_correo", { phone: "51999", soloVer: true });
  t("correo: soloVer no envía", [r.ok, r.irian, r.noIrian, r.wrote, sends.length, notes.length], [true, ["Megapack"], ["Pack manual"], false, 2, 2]);
  t("correo: sin cliente ni comprobante", (await run("enviar_entrega_por_correo", {})).ok, false);
  t("correo: comprobante que no existe", (await run("enviar_entrega_por_correo", { comprobante: "nope" })).ok, false);
  receipt = { id: "r2", customerId: null };
  r = await run("enviar_entrega_por_correo", { comprobante: "r2" });
  t("correo: comprobante sin cliente", [r.ok, /no está vinculado/.test(r.error)], [false, true]);
  customer = { id: "ana", name: "Ana", phone: "51999", email: null };
  r = await run("enviar_entrega_por_correo", { phone: "51999" });
  t("correo: cliente sin correo guardado", [r.ok, /indica `email`/.test(r.error), sends.length], [false, true, 2]);
  for (const [code, msg] of [["NOT_APPROVED", "El pago aún no está aprobado."], ["NO_ELIGIBLE", "Ninguno de los productos pagados tiene entrega por correo habilitada."], ["LIMIT", "Se alcanzó el máximo de envíos por correo para esta compra (3 en 24 h)."], ["ALREADY_SENT", "Ese acceso ya se envió a ese correo hace un momento."], ["NO_RECEIPT", "No hay un pago aprobado para este cliente."]]) {
    sendImpl = async () => { throw new MAIL.EmailDeliveryError(code, msg); };
    r = await run("enviar_entrega_por_correo", { phone: "51999", email: "a@x.pe" });
    t(`correo: ${code} devuelve su motivo y no cuenta como envío`, [r.ok, r.codigo, r.error, r.wrote], [false, code, msg, false]);
  }
  t("correo: las notas solo salen en envíos reales", notes.length, 2);

  // ---------- modo humano del producto
  const base = { name: "Megapack", price: "10" };
  const existing = (v) => ({ name: "Megapack", price: "10", slug: "mega", active: true, showInCatalog: true, pauseHumanAfterSale: v, productType: "DIGITAL" });
  const pay = (data, e) => C.buildPayload(data, e).pauseHumanAfterSale;
  t("modo humano: se enciende y se apaga", [pay({ ...base, pauseHumanAfterSale: true }, existing(false)), pay({ ...base, pauseHumanAfterSale: false }, existing(true))], [true, false]);
  t("modo humano: sin el campo se conserva", [pay({ price: "12" }, existing(true)), pay({ price: "12" }, existing(false))], [true, false]);
  t("modo humano: producto nuevo nace apagado, o encendido si se pide", [pay(base, null), pay({ ...base, pauseHumanAfterSale: true }, null)], [false, true]);
  t("modo humano: un valor que no es verdadero/falso se ignora", pay({ ...base, pauseHumanAfterSale: "si" }, existing(false)), false);

  console.log(`mcp simulador y correo: ${ok} ok, ${bad} fallas`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

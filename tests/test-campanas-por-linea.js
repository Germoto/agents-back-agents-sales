// Campañas en negocios con varias líneas: línea de cada contacto, tope por hora compartido
// con los recordatorios y guarda de «nunca crear un chat» (base simulada).
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const L = require(root + "/dist/src/modules/whatsapp-lines/lines.core.js");
const S = require(root + "/dist/src/modules/whatsapp-lines/line-state.js");
const P = require(root + "/dist/src/modules/whatsapp-lines/line-pace.js");
const CL = require(root + "/dist/src/modules/campaigns/campaign-lines.js");
const D = require(root + "/dist/src/modules/campaigns/campaign-driver.js");
const R = require(root + "/dist/src/modules/campaigns/campaign-runner.js");
const outbound = require(root + "/dist/src/modules/agent/outbound.js");
const delivery = require(root + "/dist/src/modules/agent/delivery.js");
const convSvc = require(root + "/dist/src/modules/agent/conversation.service.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const def = (k, v) => Object.defineProperty(db, k, { configurable: true, value: v });
const NOW = new Date("2026-12-30T20:00:00Z");
const ago = (min) => new Date(NOW.getTime() - min * 60_000);
const line = (id, over = {}) => ({ id, companyId: "c1", label: "Línea " + id, account: "acc-" + id, phone: "5190000000" + id, isActive: true, connected: true, maxPerHour: 30, reconnectedAt: null, notifyPhone: null, archivedAt: null, ...over });

(async () => {
  // ---- Línea de cada contacto (puro)
  const lines = [line("2"), line("4"), line("9", { isActive: false })];
  const chats = [
    { id: "v1", lineId: "2", digits: "51911", lastMessageAt: ago(10) },
    { id: "v2-old", lineId: null, digits: "51922", lastMessageAt: ago(900) },
    { id: "v2-new", lineId: "4", digits: "51922", lastMessageAt: ago(5) },
    { id: "v3", lineId: "9", digits: "51933", lastMessageAt: ago(5) },
    { id: "v4-off", lineId: "9", digits: "51944", lastMessageAt: ago(1) },
    { id: "v4-main", lineId: null, digits: "51944", lastMessageAt: ago(500) },
  ];
  const picked = CL.pickRecipientLines(["+51 911", "51922", "51933", "51944", "51955"], chats, lines);
  t("chat en una línea: sale por ella", picked[0], { conversationId: "v1", lineId: "2", skip: null });
  t("varios chats: el más reciente", picked[1], { conversationId: "v2-new", lineId: "4", skip: null });
  t("solo chat en línea apagada: omitido con motivo", picked[2], { conversationId: null, lineId: "9", skip: "Omitido: línea Línea 9 apagada" });
  t("chat reciente en línea apagada y otro en la principal: sale por la principal", picked[3], { conversationId: "v4-main", lineId: null, skip: null });
  t("sin chat: omitido, nunca se crea", picked[4], { conversationId: null, lineId: null, skip: "Omitido: sin chat en ninguna línea" });

  // ---- Reparto y línea mayoritaria (puro)
  const resolved = [
    { conversationId: "a", lineId: "2", skip: null }, { conversationId: "b", lineId: "2", skip: null },
    { conversationId: "c", lineId: "4", skip: null }, { conversationId: null, lineId: null, skip: CL.SKIP_NO_CHAT },
    { conversationId: null, lineId: "9", skip: CL.skipLineOff("Línea 9") },
  ];
  const main = { provider: "SMSTOOLS", connected: false, downSince: ago(60), reconnectedAt: null, reconnectMaxPerHour: 10 };
  const split = CL.summarizeLines(resolved, lines, main, new Map([["2", { cap: 30, used: 28 }]]));
  t("reparto: contactos por línea", split.lineas.map((l) => [l.nombre, l.contactos, l.estado]), [["Línea 2", 2, "ok"], ["Línea 4", 1, "ok"], ["Principal", 0, "down"]]);
  t("reparto: tope y usados", [split.lineas[0].topePorHora, split.lineas[0].usadosUltimaHora], [30, 28]);
  t("reparto: sin línea y línea apagada", [split.sinLinea, split.lineaApagada], [1, 1]);
  t("reparto: línea mayoritaria", split.mayoritaria, "2");
  t("reparto: nadie sale → sin mayoritaria", CL.summarizeLines([resolved[3]], lines, main).mayoritaria, undefined);
  t("reparto en palabras: nota de sin chat", /no tienen chat en ninguna línea/.test(CL.describeLineSplit(split).notaLineas), true);

  // ---- Tope por hora (puro)
  t("tope: queda hueco", P.hasHourRoom({ sent: 29, oldest: ago(50) }, 30), true);
  t("tope: lleno, no sale", P.hasHourRoom({ sent: 30, oldest: ago(50) }, 30), false);
  t("tope: el hueco se libera cuando el más antiguo cumple una hora", P.nextHourSlot({ sent: 30, oldest: ago(50) }, NOW).getTime() - NOW.getTime(), 10 * 60_000);
  t("tope: nunca antes de un minuto", P.nextHourSlot({ sent: 30, oldest: ago(59.9) }, NOW).getTime() - NOW.getTime(), 60_000);

  // ---- Siguiente pendiente con una línea caída y otra en tope (puro)
  const pl = (lineId, state, used, cap, slotMin = 0) => ({ lineId, label: lineId ?? "Principal", state, used, cap, slot: new Date(NOW.getTime() + slotMin * 60_000) });
  t("una caída y otra en tope: sale por la que tiene hueco", D.decideLinePick([pl("2", "down", 0, 0), pl("4", "ok", 30, 30, 12), pl("5", "ok", 3, 30)]), { kind: "send", lineIds: ["5"] });
  t("todas en tope: espera el hueco más próximo", D.decideLinePick([pl("2", "ok", 30, 30, 20), pl("4", "ok", 30, 30, 12), pl(null, "down", 0, 0)]), { kind: "wait", resumeAt: new Date(NOW.getTime() + 12 * 60_000), label: "4" });
  t("solo quedan caídas: pausa", D.decideLinePick([pl("2", "down", 0, 0), pl(null, "down", 0, 0)]), { kind: "down", labels: ["2", "Principal"] });

  // ---- Cuenta de la hora: una sola consulta que suma recordatorios y campaña
  let lastSql = "";
  Object.defineProperty(db, "$queryRaw", { configurable: true, value: async (q) => { lastSql = (q.strings ?? q.sql ?? []).join ? q.strings.join("?") : String(q.sql); return [{ n: 31n, oldest: ago(40) }]; } });
  const usage = await P.lineHourUsage("c1", "2", NOW);
  t("cuenta: suma lo que devuelve la base", [usage.sent, usage.oldest.getTime()], [31, ago(40).getTime()]);
  t("cuenta: incluye recordatorios y contactos de campaña", [/ScheduledMessage/.test(lastSql), /CampaignRecipient/.test(lastSql)], [true, true]);

  // ---- Guarda del envío: con líneas nunca se crea un chat
  let hasLines = true; let created = 0; let flushed = 0; let senderOpts = "sin llamar"; let chatRows = []; let storedChat = null;
  def("company", { findUnique: async () => ({ extraWhatsappLines: hasLines ? 5 : 0 }) });
  def("whatsappLine", { findMany: async () => (hasLines ? [line("2")] : []) });
  def("conversation", { findMany: async () => chatRows, findFirst: async () => storedChat, update: async () => ({}) });
  def("campaignRecipient", { update: async () => ({}) });
  convSvc.loadOrCreateConversation = async () => { created++; return { customerId: "u1", conversationId: "nuevo", state: {} }; };
  outbound.loadWhatsappSender = async (_c, opts) => { senderOpts = opts ?? null; return { provider: "SMSTOOLS" }; };
  delivery.flushOutbox = async () => { flushed++; return { sent: 1, failed: 0 }; };
  const campaign = { id: "k1", name: "Prueba", actions: [{ type: "send-message", messages: [{ type: "text", text: "hola" }] }] };
  const run = async (recipient, opts) => { try { await R.runRecipientActions("c1", campaign, recipient, opts ?? { persist: false }); return "enviado"; } catch (e) { return (e instanceof R.CampaignSkipError ? "omitido: " : e instanceof R.CampaignLineDownError ? "caída: " : "error: ") + e.message; } };
  L.invalidateLines();

  t("con líneas y sin chat: se omite", await run({ phone: "51955" }), "omitido: Omitido: sin chat en ninguna línea");
  t("con líneas y sin chat: no se crea chat ni se envía", [created, flushed], [0, 0]);

  storedChat = { id: "v1", customerId: "u1", lineId: "2", state: {} };
  t("con chat guardado: sale", await run({ phone: "51911", conversationId: "v1", lineId: "2" }), "enviado");
  t("con chat guardado: por la línea del chat y sin crear chat", [senderOpts, created, flushed], [{ lineId: "2" }, 0, 1]);

  storedChat = { id: "v1", customerId: "u1", lineId: null, state: {} };
  t("el chat cambió de línea desde el lanzamiento: se omite", await run({ phone: "51911", conversationId: "v1", lineId: "2" }), "omitido: Omitido: sin chat en ninguna línea");

  storedChat = { id: "v1", customerId: "u1", lineId: "2", state: {} };
  delivery.flushOutbox = async () => ({ sent: 0, failed: 1, lastError: "WhatsApp account is disconnected" });
  t("línea desconectada al enviar: el contacto espera, no falla", await run({ phone: "51911", conversationId: "v1", lineId: "2" }), "caída: La línea Línea 2 está desconectada");
  delivery.flushOutbox = async () => ({ sent: 0, failed: 1, lastError: "invalid number" });
  t("otro rechazo del gateway: falla como siempre", await run({ phone: "51911", conversationId: "v1", lineId: "2" }), "error: El gateway rechazó el envío del mensaje");

  // Prueba sin chat en la línea elegida: salen solo los mensajes, sin crear chat.
  storedChat = null; created = 0; const direct = [];
  outbound.sendText = async (_s, to, body) => { direct.push([to, body]); return { gatewayId: "g" }; };
  require(root + "/dist/src/modules/agent/firma.js").applyFirma = async (_c, text) => text;
  t("prueba sin chat: sale", await run({ phone: "51963" }, { persist: false, testLineId: "2" }), "enviado");
  t("prueba sin chat: mensaje directo y sin crear chat", [direct, created, senderOpts], [[["51963", "hola"]], 0, { lineId: "2" }]);

  // Negocio de una sola línea: igual que siempre.
  hasLines = false; L.invalidateLines(); created = 0; flushed = 0;
  delivery.flushOutbox = async () => { flushed++; return { sent: 1, failed: 0 }; };
  t("sin líneas: sale como siempre", await run({ phone: "51955" }), "enviado");
  t("sin líneas: usa el chat de siempre y la línea principal", [created, flushed, senderOpts], [1, 1, null]);

  console.log(`campanas-por-linea: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

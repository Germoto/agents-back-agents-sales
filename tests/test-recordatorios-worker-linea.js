// Worker de recordatorios con la línea principal caída y al reconectar (base simulada).
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const L = require(root + "/dist/src/modules/whatsapp-lines/lines.core.js");
const S = require(root + "/dist/src/modules/whatsapp-lines/line-state.js");
const outbound = require(root + "/dist/src/modules/agent/outbound.js");
const firma = require(root + "/dist/src/modules/agent/firma.js");
const convSvc = require(root + "/dist/src/modules/agent/conversation.service.js");
const W = require(root + "/dist/src/modules/scheduler/scheduler.worker.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
// Reloj real: el ritmo entre envíos del worker usa Date.now(), así que la pasada debe ser «ahora».
const NOW = new Date();
const hrs = (n) => new Date(NOW.getTime() - n * 3_600_000);
const def = (k, v) => Object.defineProperty(db, k, { configurable: true, value: v });
const silent = async (fn) => { const l = console.log, w = console.warn; console.log = () => {}; console.warn = () => {}; try { return await fn(); } finally { console.log = l; console.warn = w; } };

(async () => {
  let rows = []; let main; let sentLastHour = 0; const sent = []; let sendError = null; const mainPatches = []; let bookingStart = null;
  const match = (r, where) => (!where.id || (typeof where.id === "string" ? r.id === where.id : where.id.in.includes(r.id))) && (!where.status || r.status === where.status);
  def("scheduledMessage", {
    findMany: async ({ where }) =>
      where.sendAt
        ? rows.filter((r) => r.status === "PENDING" && r.sendAt <= where.sendAt.lte).map((r) => ({ ...r, customer: { phone: "5199900" + r.id.length, name: "Ana", optOutAt: null } }))
        : rows.filter((r) => r.status === "PENDING" && r.customerId === where.customerId && r.type === where.type).map((r) => ({ id: r.id, sendAt: r.sendAt, metadata: r.metadata })),
    updateMany: async ({ where, data }) => { const hit = rows.filter((r) => match(r, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length }; },
    update: async ({ where, data }) => { const r = rows.find((x) => x.id === where.id); Object.assign(r, data); return r; },
    count: async () => sentLastHour,
    findFirst: async () => null,
  });
  def("conversation", { findUnique: async () => ({ botPaused: false, state: {}, lineId: null }), findFirst: async () => null, update: async () => ({}) });
  def("company", { findUnique: async () => ({ extraWhatsappLines: 0, timezone: null, messageGapEnabled: false, messageGapSeconds: 0, currency: "PEN" }) });
  def("agentConfig", { findUnique: async () => ({ followupConfig: null }) });
  def("campaign", { findFirst: async () => null });
  def("customer", { findUnique: async () => ({ metadata: null }) });
  def("serviceBooking", { findUnique: async () => (bookingStart ? { startsAt: bookingStart } : null) });
  def("whatsappLine", { findMany: async () => [], updateMany: async () => ({ count: 0 }) });
  def("whatsappConfig", { findUnique: async () => main, findMany: async () => [], updateMany: async ({ data }) => { mainPatches.push(data); Object.assign(main, data); return { count: 1 }; } });
  outbound.loadWhatsappSender = async () => ({ provider: "SMSTOOLS" });
  outbound.sendText = async (_s, to, body) => { if (sendError) throw new Error(sendError); sent.push(body); return { gatewayId: "g1" }; };
  firma.applyFirma = async () => null;
  convSvc.recordMessage = async () => ({});
  W.schedulerInternals.now = () => NOW;

  const mk = (id, type, dueHoursAgo, metadata = {}, over = {}) => ({ id, companyId: "c1", customerId: "u-" + id, conversationId: "v-" + id, type, status: "PENDING", sendAt: hrs(dueHoursAgo), sentAt: null, body: "hola " + id, mediaUrl: null, metadata, failureReason: null, ...over });
  const reset = (list, mainOver = {}) => { rows = list; main = { provider: "SMSTOOLS", connected: true, downSince: null, reconnectedAt: null, reconnectMaxPerHour: 10, ...mainOver }; sent.length = 0; mainPatches.length = 0; sendError = null; sentLastHour = 0; bookingStart = null; L.invalidateLines(); S.invalidateMainHealth(); };
  const byId = (id) => rows.find((r) => r.id === id);

  // ---- Principal caída: espera, no falla
  reset([mk("a", "LEFT_ON_READ", 1, { stepIndex: 1 }), mk("b", "LEFT_ON_READ", 30, { stepIndex: 2, dueAt: hrs(30).toISOString() })], { connected: false, downSince: hrs(31) });
  await silent(() => W.processDue());
  t("caída: nada se envía", sent.length, 0);
  t("caída: sigue pendiente con motivo visible", [byId("a").status, byId("a").failureReason], ["PENDING", "línea desconectada"]);
  t("caída: se vuelve a mirar en 10 min", byId("a").sendAt.getTime() - NOW.getTime(), 600_000);
  t("caída: sella la hora original si no la traía", byId("a").metadata.dueAt, hrs(1).toISOString());
  t("caída: conserva el resto de los datos del paso", byId("a").metadata.stepIndex, 1);
  t("caída: no se descarta nada aunque lleve 30 h", [byId("b").status, byId("b").metadata.dueAt], ["PENDING", hrs(30).toISOString()]);
  // Segunda pasada, aún caída: la hora original no se pisa.
  rows.forEach((r) => (r.sendAt = hrs(0.01)));
  await silent(() => W.processDue());
  t("caída, segunda pasada: la hora original no cambia", byId("a").metadata.dueAt, hrs(1).toISOString());

  // ---- Vuelve la línea
  reset(
    [
      mk("viejo", "LEFT_ON_READ", 0.01, { stepIndex: 0, dueAt: hrs(13).toISOString() }, { failureReason: "línea desconectada" }),
      mk("fresco", "LEFT_ON_READ", 0.01, { stepIndex: 0, dueAt: hrs(2).toISOString() }, { failureReason: "línea desconectada" }),
      mk("pedido", "LEFT_ON_READ", 0.01, { postponed: true, dueAt: hrs(20).toISOString() }, { failureReason: "línea desconectada" }),
      mk("cita", "BOOKING_REMINDER", 0.01, { bookingId: "bk1", dueAt: hrs(5).toISOString() }, { failureReason: "línea desconectada" }),
    ],
    { reconnectedAt: hrs(0.5) },
  );
  bookingStart = hrs(3);
  await silent(() => W.processDue());
  t("vuelta: el vencido de 13 h (hora original) se descarta", [byId("viejo").status, byId("viejo").failureReason], ["CANCELLED", "venció durante la caída de la línea: más de 12 h de atraso"]);
  t("vuelta: la cita que ya pasó se cancela", [byId("cita").status, byId("cita").failureReason], ["CANCELLED", "la cita ya pasó"]);
  t("vuelta: lo que pidió el cliente sale primero", [byId("pedido").status, sent], ["SENT", ["hola pedido"]]);
  t("vuelta: el fresco queda en cola, ya sin el motivo de espera", [byId("fresco").status, byId("fresco").failureReason], ["PENDING", null]);

  // Cita vigente: sale.
  reset([mk("cita2", "BOOKING_REMINDER", 0.01, { bookingId: "bk2" })], { reconnectedAt: hrs(0.5) });
  bookingStart = new Date(NOW.getTime() + 3_600_000);
  await silent(() => W.processDue());
  t("cita vigente: sale", byId("cita2").status, "SENT");

  // Carrito antes que «dejado en visto», aunque el visto venza antes.
  reset([mk("visto", "LEFT_ON_READ", 3, { stepIndex: 0 }), mk("carrito", "ABANDONED_CART", 1, { stepIndex: 0 })], { reconnectedAt: hrs(0.5) });
  await silent(() => W.processDue());
  t("ritmo reducido: sale primero el carrito", sent, ["hola carrito"]);
  reset([mk("visto", "LEFT_ON_READ", 3, { stepIndex: 1 }), mk("carrito", "ABANDONED_CART", 1, { stepIndex: 1 })]);
  await silent(() => W.processDue());
  t("sin reconexión reciente: orden de siempre (el que más espera)", sent, ["hola visto"]);

  // ---- Tope reducido
  reset([mk("x", "LEFT_ON_READ", 1, { stepIndex: 0 })], { reconnectedAt: hrs(0.5) });
  sentLastHour = 10;
  await silent(() => W.processDue());
  t("recién reconectada y ya salieron 10 en la hora: espera su turno", [sent.length, byId("x").status, byId("x").sendAt > NOW], [0, "PENDING", true]);
  reset([mk("x", "LEFT_ON_READ", 1, { stepIndex: 0 })]);
  sentLastHour = 10;
  await silent(() => W.processDue());
  t("sin reconexión reciente: 10 en la hora no frena (tope normal 60)", [sent.length, byId("x").status], [1, "SENT"]);
  reset([mk("x", "LEFT_ON_READ", 1, { stepIndex: 0 })], { reconnectedAt: hrs(30) });
  sentLastHour = 10;
  await silent(() => W.processDue());
  t("reconectó hace 30 h: tope normal", byId("x").status, "SENT");

  // ---- El gateway responde «cuenta desconectada»
  reset([mk("g", "LEFT_ON_READ", 1, { stepIndex: 0 })]);
  sendError = "WhatsApp account is disconnected!";
  await silent(() => W.processDue());
  t("rechazo por desconexión: vuelve a pendiente en espera, no fallido", [byId("g").status, byId("g").failureReason, byId("g").sentAt], ["PENDING", "línea desconectada", null]);
  t("rechazo por desconexión: la principal se anota caída al instante", [main.connected, !!main.downSince], [false, true]);
  reset([mk("h", "LEFT_ON_READ", 1, { stepIndex: 0 })]);
  sendError = "Invalid phone number!";
  await silent(() => W.processDue());
  t("otro error del gateway: sigue marcándose fallido", [byId("h").status, byId("h").failureReason], ["FAILED", "Invalid phone number!"]);

  console.log(`recordatorios-worker-linea: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

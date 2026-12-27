// Recordatorios con la línea de WhatsApp caída: espera, vencimiento por caída, ritmo y orden al reconectar.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const S = require(root + "/dist/src/modules/whatsapp-lines/line-state.js");
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const L = require(root + "/dist/src/modules/whatsapp-lines/lines.core.js");
const sched = require(root + "/dist/src/modules/scheduler/scheduler.service.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const NOW = new Date("2026-12-28T15:00:00Z");
const hrs = (n) => new Date(NOW.getTime() - n * 3_600_000);
const H12 = 12 * 3_600_000, H48 = 48 * 3_600_000;

(async () => {
  // ---- Estado de envío de una línea
  const main = (over = {}) => ({ provider: "SMSTOOLS", connected: true, downSince: null, reconnectedAt: null, reconnectMaxPerHour: 10, ...over });
  const line = (over = {}) => ({ id: "l2", companyId: "c1", label: "Línea 2", account: "acc-2", phone: "519", isActive: true, connected: true, maxPerHour: 30, archivedAt: null, ...over });
  t("principal conectada", S.lineSendState(null, null, main()), "ok");
  t("principal caída", S.lineSendState(null, null, main({ connected: false })), "down");
  t("principal con Meta: nunca se da por caída", S.lineSendState(null, null, main({ provider: "META", connected: false })), "ok");
  t("sin datos de la principal: envía como siempre", S.lineSendState(null, null, null), "ok");
  t("línea adicional conectada", S.lineSendState("l2", line(), main({ connected: false })), "ok");
  t("línea adicional caída", S.lineSendState("l2", line({ connected: false }), main()), "down");
  t("línea adicional apagada", S.lineSendState("l2", line({ isActive: false }), main()), "off");
  t("línea adicional sin vincular", S.lineSendState("l2", line({ account: null }), main()), "off");

  // ---- Error del gateway
  t("error de cuenta desconectada", S.isDisconnectedError("WhatsApp account is disconnected!"), true);
  t("otro error del gateway", S.isDisconnectedError("Invalid phone number!"), false);
  t("sin mensaje", S.isDisconnectedError(null), false);
  t("motivo de espera", [S.isHoldReason(S.HOLD_REASON_DOWN), S.isHoldReason(S.HOLD_REASON_OFF), S.isHoldReason("Invalid phone number!"), S.isHoldReason(null)], [true, true, false, false]);

  // ---- Series nuevas
  const k = (type, over = {}) => ({ type, postponed: false, manual: false, ...over });
  t("serie automática: dejado en visto", S.isAutoSeries(k("LEFT_ON_READ")), true);
  t("serie automática: carrito y carrito web", [S.isAutoSeries(k("ABANDONED_CART")), S.isAutoSeries(k("WEB_CART"))], [true, true]);
  t("pedido por el cliente no es serie automática", S.isAutoSeries(k("LEFT_ON_READ", { postponed: true })), false);
  t("puesto a mano no es serie automática", S.isAutoSeries(k("CUSTOM", { manual: true })), false);
  t("cita y renovación no son series", [S.isAutoSeries(k("BOOKING_REMINDER")), S.isAutoSeries(k("RENEWAL"))], [false, false]);

  // ---- Vencimiento por la caída (atraso contra la hora ORIGINAL)
  const exp = (kind, dueHoursAgo, backHoursAgo = 1) => S.outageExpiry({ ...kind, dueAtMs: hrs(dueHoursAgo).getTime(), reconnectedAt: backHoursAgo === null ? null : hrs(backHoursAgo), now: NOW, maxLateMs: H12, maxLateLastMs: H48 });
  t("dejado en visto con 13 h de atraso: se descarta", !!exp(k("LEFT_ON_READ"), 13), true);
  t("el motivo nombra la caída", exp(k("LEFT_ON_READ"), 13), "venció durante la caída de la línea: más de 12 h de atraso");
  t("dejado en visto con 11 h: sale", exp(k("LEFT_ON_READ"), 11), null);
  t("carrito con 30 h: se descarta (aunque sea el último paso)", !!exp(k("ABANDONED_CART"), 30), true);
  t("pedido por el cliente con 20 h: sale", exp(k("LEFT_ON_READ", { postponed: true }), 20), null);
  t("pedido por el cliente con 50 h: se cancela", !!exp(k("LEFT_ON_READ", { postponed: true }), 50), true);
  t("puesto a mano con 20 h: sale", exp(k("CUSTOM", { manual: true }), 20), null);
  t("cita y renovación no vencen aquí", [exp(k("BOOKING_REMINDER"), 100), exp(k("RENEWAL"), 100)], [null, null]);
  t("sin caída registrada: no toca nada", exp(k("LEFT_ON_READ"), 40, null), null);
  t("planificado después de reconectar: no toca nada", exp(k("LEFT_ON_READ"), 0.5, 1), null);
  // sendAt corrido 50 veces no cambia nada: la función solo recibe la hora original.
  t("planificado antes de la vuelta y atrasado 13 h aunque sendAt sea de hace 5 min", !!exp(k("LEFT_ON_READ"), 13, 0.1), true);

  // ---- Ritmo reducido
  t("recién reconectada: tope 10", S.hourlyCap(60, 10, hrs(1), NOW), 10);
  t("a las 23 h sigue reducido", S.hourlyCap(60, 10, hrs(23), NOW), 10);
  t("a las 25 h vuelve el normal", S.hourlyCap(60, 10, hrs(25), NOW), 60);
  t("nunca cayó: normal", S.hourlyCap(60, 10, null, NOW), 60);
  t("el tope reducido nunca sube el normal", S.hourlyCap(5, 10, hrs(1), NOW), 5);
  t("tope reducido ajustado a 20", S.hourlyCap(60, 20, hrs(1), NOW), 20);

  // ---- Orden de salida con el ritmo reducido
  const row = (id, type, dueHoursAgo, over = {}) => ({ id, ...k(type, over), dueAtMs: hrs(dueHoursAgo).getTime() });
  const rows = [
    row("visto-viejo", "LEFT_ON_READ", 10),
    row("visto-nuevo", "LEFT_ON_READ", 2),
    row("carrito-viejo", "ABANDONED_CART", 9),
    row("carrito-nuevo", "ABANDONED_CART", 1),
    row("pedido-nuevo", "LEFT_ON_READ", 3, { postponed: true }),
    row("pedido-viejo", "LEFT_ON_READ", 20, { postponed: true }),
    row("cita", "BOOKING_REMINDER", 1),
    row("web", "WEB_CART", 5),
    row("manual", "CUSTOM", 8, { manual: true }),
  ];
  t("orden completo", [...rows].sort(S.compareReconnect).map((r) => r.id), ["cita", "pedido-viejo", "manual", "pedido-nuevo", "carrito-nuevo", "web", "carrito-viejo", "visto-nuevo", "visto-viejo"]);

  // ---- No nacen series con la línea caída
  const def = (kk, v) => Object.defineProperty(db, kk, { configurable: true, value: v });
  const created = [];
  let mainRow = { provider: "SMSTOOLS", connected: false, downSince: hrs(2), reconnectedAt: null, reconnectMaxPerHour: 10 };
  def("company", { findUnique: async () => ({ extraWhatsappLines: 0 }) });
  def("whatsappConfig", { findUnique: async () => mainRow });
  def("scheduledMessage", { create: async ({ data }) => { created.push(data.type + (data.metadata?.postponed ? ":pedido" : data.metadata?.manual ? ":manual" : "")); } });
  const quiet = async (fn) => { const l = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = l; } };
  const add = (type, metadata) => quiet(() => sched.scheduleReminder({ companyId: "c1", customerId: "u1", conversationId: "v1", type, sendAt: NOW, body: "hola", metadata }));
  L.invalidateLines(); S.invalidateMainHealth();
  await add("LEFT_ON_READ", { stepIndex: 0 });
  await add("ABANDONED_CART", { stepIndex: 0 });
  await add("LEFT_ON_READ", { postponed: true });
  await add("CUSTOM", { manual: true });
  await add("RENEWAL");
  t("principal caída: no nacen series; lo pedido y lo manual sí", created, ["LEFT_ON_READ:pedido", "CUSTOM:manual", "RENEWAL"]);
  created.length = 0; mainRow = { ...mainRow, connected: true }; S.invalidateMainHealth();
  await add("LEFT_ON_READ", { stepIndex: 0 });
  t("principal conectada: la serie nace", created, ["LEFT_ON_READ"]);

  console.log(`recordatorios-linea-caida: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

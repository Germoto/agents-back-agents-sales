// Modo ausente de los pagos: cuándo está activo, qué hace el agente con un pago y qué lee en su prompt.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const M = require(root + "/dist/src/modules/agent/payment-methods.js");
const T = require(root + "/dist/src/modules/agent/agent-tools.js");
const P = require(root + "/dist/src/modules/agent/agent-prompt.js");
const Z = require(root + "/dist/src/modules/payment-config/payment-config.schemas.js");
const Perm = require(root + "/dist/src/modules/copilot/copilot-permissions.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const def = (k, v) => Object.defineProperty(db, k, { configurable: true, value: v });
const none = { findFirst: async () => null, findUnique: async () => null, findMany: async () => [], count: async () => 0 };
for (const model of ["cart", "order", "customer", "company", "scheduledMessage", "paymentReceipt"]) def(model, none);

const now = new Date("2026-12-12T15:00:00Z");
(async () => {
  // ---- ¿Activo?
  t("sin configuración", M.awayModeActive(null, now), false);
  t("apagado", M.awayModeActive({ awayMode: false }, now), false);
  t("apagado con fecha futura", M.awayModeActive({ awayMode: false, awayUntil: "2026-12-13T00:00:00Z" }, now), false);
  t("encendido sin fecha", M.awayModeActive({ awayMode: true, awayUntil: null }, now), true);
  t("encendido con regreso futuro", M.awayModeActive({ awayMode: true, awayUntil: "2026-12-12T23:00:00Z" }, now), true);
  t("encendido con regreso ya pasado: se apaga solo", M.awayModeActive({ awayMode: true, awayUntil: "2026-12-12T14:59:00Z" }, now), false);
  t("regreso como fecha", M.awayModeActive({ awayMode: true, awayUntil: new Date("2026-12-12T16:00:00Z") }, now), true);

  // ---- ¿El agente registra en vez de validar?
  t("negocio normal: valida", M.ownerReviewsPayments({ receiptReviewMode: "AUTO" }), false);
  t("negocio normal con modo apagado: valida", M.ownerReviewsPayments({ receiptReviewMode: "AUTO", awayMode: false }), false);
  t("«La reviso yo»: registra", M.ownerReviewsPayments({ receiptReviewMode: "OWNER" }), true);
  t("modo ausente activo: registra", M.ownerReviewsPayments({ receiptReviewMode: "AUTO", awayMode: true }), true);
  t("modo ausente vencido: vuelve a validar", M.ownerReviewsPayments({ receiptReviewMode: "AUTO", awayMode: true, awayUntil: "2020-01-01T00:00:00Z" }), false);

  // ---- Pago en espera
  const at = (h) => new Date(now.getTime() - h * 3600_000).toISOString();
  t("recién registrado", M.awayPaymentWaiting({ paymentReview: { at: at(1), away: true } }, now.getTime()), true);
  t("71 horas", M.awayPaymentWaiting({ paymentReview: { at: at(71), away: true } }, now.getTime()), true);
  t("más de 72 horas: ya no espera", M.awayPaymentWaiting({ paymentReview: { at: at(73), away: true } }, now.getTime()), false);
  t("ya pagado", M.awayPaymentWaiting({ status: "PAGADO", paymentReview: { at: at(1), away: true } }, now.getTime()), false);
  t("ya entregado", M.awayPaymentWaiting({ status: "ENTREGADO", paymentReview: { at: at(1), away: true } }, now.getTime()), false);
  t("revisión de «La reviso yo» no es espera de ausencia", M.awayPaymentWaiting({ paymentReview: { at: at(1) } }, now.getTime()), false);
  t("sin revisión", M.awayPaymentWaiting({}, now.getTime()), false);

  // ---- Registro del pago
  const product = { id: "p1", name: "Megapack DJ", price: "10", priceText: "S/ 10.00" };
  const mkCtx = (payment, state = {}) => ({
    companyId: "c1", customerId: "u1", conversationId: "v1", customerPhone: "+51999000111", simulate: true, outbox: [],
    state: { selectedProductId: "p1", lastReceipt: { at: new Date().toISOString(), amountText: "S/ 10", securityCode: "123" }, ...state },
    config: { business: { currency: "PEN", name: "Pack" }, products: [product], payment: { methods: [], receiptReviewMode: "AUTO", ...payment }, agent: {} },
  });
  const away = mkCtx({ awayMode: true });
  const r1 = await T.reportPaymentForReview(away);
  t("ausente: registra", r1.reported, true);
  t("ausente: mensaje de fábrica", away.outbox.map((o) => o.text), [M.DEFAULT_AWAY_MESSAGE]);
  t("ausente: queda en espera", [away.state.paymentReview.away, typeof away.state.paymentReview.at], [true, "string"]);
  t("ausente: NO pasa a asesor", [away.handoffThisTurn ?? false, away.state.status ?? null, away.state.pendingAction ?? null], [false, null, null]);
  t("ausente: el turno queda cerrado sin texto extra", /modo ausente/.test(away.turnClosed ?? ""), true);
  t("ausente: sin reintento agendado", away.state.pendingRecheckAt, null);
  away.outbox.length = 0; away.turnClosed = undefined;
  const r2 = await T.reportPaymentForReview(away);
  t("mismo pago otra vez: no repite el mensaje", [r2.reported, away.outbox.length], [false, 0]);
  t("mismo pago otra vez: el agente puede responder", away.turnClosed, undefined);

  const custom = mkCtx({ awayMode: true, awayMessage: "Hola {nombre}, estoy de viaje. Te confirmo al volver." });
  await T.reportPaymentForReview(custom);
  t("mensaje propio sin nombre del cliente", custom.outbox[0].text, "Hola, estoy de viaje. Te confirmo al volver.");

  const expired = mkCtx({ awayMode: true, awayUntil: "2020-01-01T00:00:00Z", receiptReviewMode: "OWNER" });
  await T.reportPaymentForReview(expired);
  t("modo vencido con «La reviso yo»: mensaje de revisión del dueño", expired.outbox[0].text, M.DEFAULT_RECEIPT_REVIEW_MESSAGE);
  t("modo vencido: no marca espera de ausencia", expired.state.paymentReview.away ?? false, false);
  t("«La reviso yo»: sí pasa a asesor", /PAGO_POR_CONFIRMAR/.test(String(expired.state.pendingAction ?? "")), true);

  const paid = mkCtx({ awayMode: true }, { status: "ENTREGADO" });
  t("ya entregado: nada que registrar", (await T.reportPaymentForReview(paid)).reported, false);

  // ---- Lo que lee el agente
  t("regla de ausencia: nunca entrega", /NUNCA entregues/.test(P.AWAY_REVIEW_RULE) && /NO está disponible/.test(P.AWAY_REVIEW_RULE), true);
  t("regla de ausencia: no deriva", /no pases el chat a un asesor/.test(P.AWAY_REVIEW_RULE), true);
  t("nota de espera: no entregar", /No entregues nada hasta que el estado sea PAGADO/.test(P.AWAY_WAITING_NOTE), true);

  // ---- Conciliación: sin chats en espera no hace nada
  const AW = require(root + "/dist/src/modules/agent/away-payments.js");
  let asked = null;
  def("conversation", { findMany: async (q) => { asked = q.where; return []; }, findUnique: async () => null });
  t("sin chats en espera: nada que revisar", await AW.settleAwayPayments("c1"), { checked: 0, approved: 0 });
  t("solo mira chats del negocio con pago de ausencia y agente activo", [asked.companyId, asked.botPaused, asked.state.path, asked.state.equals], ["c1", false, ["paymentReview", "away"], true]);
  // Hora tomada antes de consultar: si se toma dentro, un salto de reloj la deja «en el futuro».
  const hace1s = new Date(Date.now() - 1000).toISOString();
  def("conversation", { findMany: async () => [
    { id: "v1", customerId: "u1", customer: { phone: "+51999" }, state: { paymentReview: { at: hace1s, away: true } } },
    { id: "v2", customerId: "u2", customer: { phone: "+51998" }, state: { status: "ENTREGADO", paymentReview: { at: hace1s, away: true } } },
    { id: "v3", customerId: "u3", customer: { phone: "+51997" }, state: { paymentReview: { at: "2026-01-01T00:00:00Z", away: true } } },
  ] });
  t("en espera: solo el reciente y sin pagar", (await AW.awayWaitingChats("c1")).map((c) => c.id), ["v1"]);

  // ---- Guardado del ajuste
  const S = (b) => Z.updateAwayModeSchema.safeParse(b);
  t("encender", S({ awayMode: true }).success, true);
  t("con mensaje y hora", S({ awayMode: true, awayMessage: "vuelvo pronto", awayUntil: "2026-12-12T18:00:00-05:00" }).success, true);
  t("quitar hora y mensaje", S({ awayUntil: null, awayMessage: null }).success, true);
  t("hora inválida", S({ awayUntil: "mañana" }).success, false);
  t("mensaje demasiado largo", S({ awayMessage: "x".repeat(401) }).success, false);

  // ---- Copiloto
  t("ver es lectura", Perm.isReadCall("modo_ausente_pagos", {}), true);
  t("encender pide confirmación", Perm.isReadCall("modo_ausente_pagos", { activar: true }), false);
  t("cambiar mensaje pide confirmación", Perm.isReadCall("modo_ausente_pagos", { mensaje: "x" }), false);

  console.log(`modo-ausente: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

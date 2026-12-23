// Evento «comprobante.sin_validar»: cuándo sale, una sola vez, qué lleva, reintentos y registro de la aprobación.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const W = require(root + "/dist/src/modules/outgoing-webhooks/outgoing-webhooks.service.js");
const C = require(root + "/dist/src/modules/agent/cart.service.js");
const O = require(root + "/dist/src/modules/agent/conversation.service.js");
const U = require(root + "/dist/src/modules/receipts/receipt-unvalidated.js");
const R = require(root + "/dist/src/modules/receipts/receipts.service.js");
const H = require(root + "/dist/src/lib/http-template.js");
const Z = require(root + "/dist/src/modules/payment-config/payment-config.schemas.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const def = (k, v) => Object.defineProperty(db, k, { configurable: true, value: v });

// ---------- base de datos de mentira (sobrevive a un «reinicio»: solo se vuelve a llamar a la pasada)
const NOW = new Date("2026-12-23T15:00:00Z");
const ago = (min) => new Date(NOW.getTime() - min * 60_000);
let receipts = [], hooks = [], config = {}, chats = [], queue = new Set(), emitted = [], notices = [];
const rec = (id, over) => ({ id, companyId: "c1", status: "PENDIENTE", source: "validpay", customerId: null, amountPaid: "10.00", amountExpected: null, currency: "PEN", paymentSource: "yape", payerName: "Ana P.", metadata: null, claimedUntil: null, unvalidatedNotifiedAt: null, createdAt: ago(5), ...over });
const matches = (r, w) => {
  if (w.id !== undefined && (typeof w.id === "string" ? r.id !== w.id : w.id.not === r.id)) return false;
  if (w.companyId && r.companyId !== w.companyId) return false;
  if (w.source && r.source !== w.source) return false;
  if (typeof w.status === "string" && r.status !== w.status) return false;
  if (w.status?.in && !w.status.in.includes(r.status)) return false;
  if (w.unvalidatedNotifiedAt === null && r.unvalidatedNotifiedAt) return false;
  if (w.unvalidatedNotifiedAt?.gte && !(r.unvalidatedNotifiedAt && r.unvalidatedNotifiedAt >= w.unvalidatedNotifiedAt.gte)) return false;
  if (w.OR && !(r.claimedUntil === null || r.claimedUntil < NOW)) return false;
  if (w.createdAt?.lte && r.createdAt > w.createdAt.lte) return false;
  if (w.createdAt?.gte && r.createdAt < w.createdAt.gte) return false;
  if (w.amountPaid !== undefined && r.amountPaid !== w.amountPaid) return false;
  return true;
};
def("outgoingWebhook", { findMany: async () => hooks });
def("paymentConfig", { findUnique: async () => config });
def("paymentReceipt", {
  findMany: async (a) => receipts.filter((r) => matches(r, a.where)).slice(0, a.take ?? 100),
  findFirst: async (a) => receipts.find((r) => matches(r, a.where)) ?? null,
  count: async (a) => receipts.filter((r) => matches(r, a.where)).length,
  updateMany: async (a) => { const hit = receipts.filter((r) => matches(r, a.where)); hit.forEach((r) => Object.assign(r, a.data)); return { count: hit.length }; },
});
def("conversation", { findMany: async () => chats });
def("customer", { findFirst: async (a) => ({ id: a.where.id, name: "Luis", phone: "+51 911 222 333" }) });
C.summarizeCart = async (_c, customerId) => ({ totalText: chats.find((x) => x.customerId === customerId)?.cartTotal ?? "" });
O.notifyOwner = async (_c, msg) => { notices.push(msg); };
// Como la cola real: una clave única por webhook y comprobante.
W.emitBusinessEvent = async (companyId, event, refs) => {
  const key = `${event}:${refs.receiptId}`;
  if (queue.has(key)) return 0;
  queue.add(key); emitted.push({ companyId, event, refs }); return 1;
};
const chat = (customerId, status, over) => ({ customerId, state: { status, ...over?.state }, customer: { name: "N-" + customerId, phone: "51900000" + customerId.length }, cartTotal: over?.cartTotal ?? "" });
const reset = () => { receipts = []; chats = []; queue = new Set(); emitted = []; notices = []; hooks = [{ companyId: "c1", events: ["comprobante.sin_validar"] }]; config = { unvalidatedAlertMinutes: 3, awayMode: false, awayUntil: null }; };
const pass = () => U.processUnvalidatedReceipts(NOW);

(async () => {
  // ---------- a) validado antes del tiempo: no se envía
  reset(); receipts = [rec("r1", { status: "APROBADO" }), rec("r2", { createdAt: ago(2) })];
  t("a) aprobado o aún dentro del tiempo: nada", [await pass(), emitted.length], [0, 0]);

  // ---------- b) sin validar: un solo aviso, con los campos nuevos
  reset(); receipts = [rec("r1")];
  t("b) un aviso", [await pass(), emitted.length, emitted[0].event, emitted[0].refs.receiptId], [1, 1, "comprobante.sin_validar", "r1"]);
  t("b) campos nuevos del comprobante", emitted[0].refs.receiptExtra, { metodo: "yape", pagador: "Ana P.", motivo: "sin_cliente", minutosEsperando: 5 });
  t("b) clienteProbable nulo sin chats", emitted[0].refs.rootExtra, { clienteProbable: null });
  t("b) queda marcado", receipts[0].unvalidatedNotifiedAt instanceof Date, true);
  t("b) segunda pasada: no repite", [await pass(), emitted.length], [0, 1]);

  // ---------- c) aprobado a mano al minuto 2: no se envía
  reset(); receipts = [rec("r1", { createdAt: ago(2) })];
  await pass(); receipts[0].status = "APROBADO"; receipts[0].createdAt = ago(4);
  t("c) aprobado a mano antes del tiempo: nada", [await pass(), emitted.length], [0, 0]);
  reset(); receipts = [rec("r1", { status: "RECHAZADO" }), rec("r2", { status: "IGNORADO" })];
  t("c) rechazado o ignorado: nada", await pass(), 0);
  // El estado cambia entre la búsqueda y el envío: la relectura lo frena.
  reset(); receipts = [rec("r1")];
  const realFindMany = db.paymentReceipt.findMany;
  db.paymentReceipt.findMany = async (a) => { const rows = await realFindMany(a); receipts[0].status = "APROBADO"; return rows.map((r) => ({ ...r, status: "PENDIENTE" })); };
  t("c) aprobado justo al cumplirse el tiempo: la relectura lo frena", [await pass(), emitted.length], [0, 0]);
  db.paymentReceipt.findMany = realFindMany;

  // ---------- d) reinicio del servidor: una sola vez
  reset(); receipts = [rec("r1", { createdAt: ago(2) })];
  await pass();                                   // antes del tiempo, cae el servidor
  receipts[0].createdAt = ago(6);                 // vuelve con el tiempo ya cumplido
  t("d) tras el reinicio se envía", await pass(), 1);
  t("d) y no se repite", [await pass(), await pass(), emitted.length], [0, 0, 1]);
  // Caída justo después de encolar y antes de marcar: la clave de la cola impide el duplicado.
  reset(); receipts = [rec("r1")]; queue.add("comprobante.sin_validar:r1");
  t("d) ya estaba en la cola: no se duplica y queda marcado", [await pass(), emitted.length, receipts[0].unvalidatedNotifiedAt instanceof Date], [0, 0, true]);

  // ---------- quién no recibe nada
  reset(); hooks = [{ companyId: "c1", events: ["comprobante.aprobado"] }]; receipts = [rec("r1")];
  t("sin webhook suscrito: nada y sin marcar", [await pass(), receipts[0].unvalidatedNotifiedAt], [0, null]);
  reset(); config.awayMode = true; receipts = [rec("r1")];
  t("modo ausente: nada", await pass(), 0);
  reset(); receipts = [rec("r1", { createdAt: ago(200) })];
  t("más de 2 horas: nada", await pass(), 0);
  reset(); receipts = [rec("r1", { status: "EN_REVISION", claimedUntil: new Date(NOW.getTime() + 60_000) })];
  t("validación en curso: nada", await pass(), 0);
  reset(); config.unvalidatedAlertMinutes = 10; receipts = [rec("r1", { createdAt: ago(5) })];
  t("minutos por negocio: 10 aún no", await pass(), 0);
  receipts[0].createdAt = ago(11);
  t("minutos por negocio: 10 ya sí", await pass(), 1);

  // ---------- tope por hora
  reset(); receipts = Array.from({ length: 25 }, (_, i) => rec("r" + i, { createdAt: ago(5 + i) }));
  t("tope: 20 en la hora", await pass(), 20);
  t("tope: el resto espera y el dueño recibe un aviso, uno solo", [await pass(), await pass(), notices.length], [0, 0, 1]);

  // ---------- clienteProbable y motivos con chats reales
  reset(); receipts = [rec("r1")]; chats = [chat("ana", "ESPERANDO_PAGO", { cartTotal: "S/ 10.00" }), chat("leo", "ESPERANDO_PAGO", { cartTotal: "S/ 25.00" })];
  await pass();
  t("un chat espera ese monto, sin captura", [emitted[0].refs.receiptExtra.motivo, emitted[0].refs.rootExtra.clienteProbable], ["sin_captura", { id: "ana", nombre: "N-ana", telefono: "519000003" }]);
  reset(); receipts = [rec("r1")]; chats = [chat("ana", "ESPERANDO_VALIDACION", { cartTotal: "S/ 10.00", state: { lastReceipt: { amountText: "S/ 10.00", mediaUrl: "https://x/c.jpg", at: "2026" } } })];
  await pass();
  t("un chat con captura: el nombre no coincide", emitted[0].refs.receiptExtra.motivo, "nombre_no_coincide");
  reset(); receipts = [rec("r1")]; chats = [chat("ana", "ESPERANDO_PAGO", { cartTotal: "10" }), chat("leo", "ESPERANDO_PAGO", { state: { mpAmount: 10 } })];
  await pass();
  t("dos chats esperan ese monto: otro y sin cliente probable", [emitted[0].refs.receiptExtra.motivo, emitted[0].refs.rootExtra.clienteProbable], ["otro", null]);
  reset(); receipts = [rec("r1")]; chats = [chat("ana", "ESPERANDO_VALIDACION", { cartTotal: "S/ 25.00", state: { lastValidationAsk: { kind: "amount_mismatch", at: "x" } } })];
  await pass();
  t("pagó otro monto", [emitted[0].refs.receiptExtra.motivo, emitted[0].refs.rootExtra.clienteProbable], ["monto_distinto", null]);
  // Captura enviada por el chat
  reset(); receipts = [rec("r1", { status: "EN_REVISION", source: "chat", customerId: "luis", payerName: null, paymentSource: null, metadata: { conversationId: "cv1" } })];
  await pass();
  t("captura sin pago recibido: validador sin respuesta, cliente conocido", [emitted[0].refs.receiptExtra.motivo, emitted[0].refs.rootExtra.clienteProbable, emitted[0].refs.conversationId, emitted[0].refs.customerId], ["validador_sin_respuesta", { id: "luis", nombre: "Luis", telefono: "51911222333" }, "cv1", "luis"]);
  reset(); receipts = [rec("r1", { status: "EN_REVISION", source: "chat", customerId: "luis" }), rec("vp", { createdAt: ago(1) })];
  await pass();
  t("captura y hay un pago recibido con ese monto: nombre", emitted[0].refs.receiptExtra.motivo, "nombre_no_coincide");
  reset(); receipts = [rec("r1", { status: "EN_REVISION", source: "chat", customerId: "luis", metadata: { ownerReview: true } })];
  await pass();
  t("«la reviso yo»: otro", emitted[0].refs.receiptExtra.motivo, "otro");

  // ---------- piezas puras
  t("minutos válidos", [U.cleanUnvalidatedMinutes(5), U.cleanUnvalidatedMinutes(0), U.cleanUnvalidatedMinutes("x"), U.cleanUnvalidatedMinutes(99), U.cleanUnvalidatedMinutes(null)], [5, 3, 3, 3, 3]);
  t("montos", [U.parseAmount("S/ 10.00"), U.parseAmount("10,50"), U.parseAmount(7), U.parseAmount(""), U.parseAmount(null)], [10, 10.5, 7, null, null]);
  t("esquema de Pagos acepta 1 a 60", [Z.upsertPaymentConfigSchema ? 1 : 0].length, 1);

  // ---------- e) JSON válido con comillas, saltos de línea y emojis
  const BODY = '{"text": "Comprobante {{comprobante.id}} sin validar. Monto {{comprobante.monto}} {{comprobante.moneda}}. Metodo {{comprobante.metodo}}. Motivo {{comprobante.motivo}}. Pagador {{comprobante.pagador}}."}';
  const NAME = 'Ana "La Jefa" O\'Brien \\ 🎉🔥\nsegunda línea\t€ ñ';
  const vars = W.eventVars({ id: "ev1", evento: "comprobante.sin_validar", comprobante: { id: "r1", monto: "10.00", moneda: "PEN", metodo: "yape", motivo: "sin_cliente", pagador: NAME, minutosEsperando: 3 }, clienteProbable: null });
  const rendered = H.renderVars(BODY, vars, { jsonSafe: true });
  let parsed = null; try { parsed = JSON.parse(rendered); } catch { /* inválido */ }
  t("e) el JSON sale válido", parsed !== null, true);
  t("e) el nombre llega intacto", parsed?.text.includes(NAME), true);
  t("e) variables resueltas", [/\{\{/.test(rendered), parsed?.text.startsWith("Comprobante r1 sin validar. Monto 10.00 PEN. Metodo yape. Motivo sin_cliente.")], [false, true]);
  t("e) variables del evento", [vars["comprobante.motivo"], vars["comprobante.minutosEsperando"], vars.evento], ["sin_cliente", "3", "comprobante.sin_validar"]);

  // ---------- reintentos y credencial rechazada, solo para este evento
  const EV = "comprobante.sin_validar";
  t("esperas del evento nuevo: 2 reintentos", W.retryDelaysFor(EV).map((m) => m / 60000), [1, 5]);
  t("esperas de los demás: como siempre", W.retryDelaysFor("comprobante.aprobado").map((m) => m / 60000), [1, 5, 30, 120]);
  t("evento nuevo: reintenta sin respuesta y 5xx", [null, 500, 503].map((s) => W.isRetryableFor(EV, s)), [true, true, true]);
  t("evento nuevo: no reintenta 401, 403, 404, 408, 429", [401, 403, 404, 408, 429].map((s) => W.isRetryableFor(EV, s)), [false, false, false, false, false]);
  t("los demás: 408 y 429 siguen reintentando, 401 no", [408, 429, 500, 401].map((s) => W.isRetryableFor("comprobante.aprobado", s)), [true, true, true, false]);
  const al = (over) => W.shouldAlertAuthFailure({ event: EV, httpStatus: 401, isAction: true, manual: false, key: "k1", now: 1_000_000, ...over });
  t("401: avisa al dueño una vez", [al(), al(), al({ now: 1_000_000 + 7 * 3600_000 })], [true, false, true]);
  t("no avisa por 500, por otro evento, por URL ni en reenvío manual", [al({ key: "k2", httpStatus: 500 }), al({ key: "k3", event: "comprobante.aprobado" }), al({ key: "k4", isAction: false }), al({ key: "k5", manual: true })], [false, false, false, false]);
  t("403 también avisa", al({ key: "k6", httpStatus: 403 }), true);
  t("el evento existe", W.WEBHOOK_EVENTS.includes(EV), true);

  // ---------- registro de cómo se aprobó
  const txFor = (before) => { const calls = []; return { calls, paymentReceipt: { findUnique: async () => before, update: async (a) => { calls.push(a.data); return a.data; } }, digitalSale: { update: async () => ({}) } }; };
  let tx = txFor({ validatedAt: null, validationMode: null });
  await R.applyReceiptApproval(tx, "r1", null);
  t("panel: MANUAL con hora", [tx.calls[0].approvedVia, tx.calls[0].validationMode, tx.calls[0].validatedAt instanceof Date, tx.calls[0].status], ["MANUAL", "MANUAL", true, "APROBADO"]);
  tx = txFor({ validatedAt: null, validationMode: null });
  await R.applyReceiptApproval(tx, "r1", null, "MCP");
  t("Copiloto: MCP con hora", [tx.calls[0].approvedVia, tx.calls[0].validatedAt instanceof Date], ["MCP", true]);
  const old = new Date("2026-01-01T00:00:00Z");
  tx = txFor({ validatedAt: old, validationMode: "AUTO" });
  await R.applyReceiptApproval(tx, "r1", null, "MCP");
  t("no pisa la hora ni el modo que ya había", [tx.calls[0].approvedVia, "validatedAt" in tx.calls[0], "validationMode" in tx.calls[0]], ["MCP", false, false]);

  console.log(`comprobante sin validar: ${ok} ok, ${bad} fallas`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

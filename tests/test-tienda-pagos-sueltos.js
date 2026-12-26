// Tienda web: confirmar el pago sin captura y unir pagos sueltos con su pedido web.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const S = require(root + "/dist/src/modules/storefront/storefront.service.js");
const L = require(root + "/dist/src/modules/storefront/store-loose-payments.service.js");
const X = require(root + "/dist/src/modules/storefront/storefront-sales.js");
const E = require(root + "/dist/src/modules/storefront/storefront-email.service.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const def = (k, v) => Object.defineProperty(db, k, { configurable: true, value: v });
const err = async (fn) => { try { await fn(); return null; } catch (e) { return e.message; } };

(async () => {
  // ---------- qué pide la confirmación
  const P = S.confirmPaymentProblem;
  t("Plin con titular: alcanza", P({ method: "PLIN", payerName: "Juan Pérez", hasFile: false }), null);
  t("Plin sin titular: lo pide (el aviso de Plin no trae código)", P({ method: "PLIN", securityCode: "934", hasFile: false }), "Escribe el nombre del titular de la cuenta con la que pagaste por Plin.");
  t("Yape con código de 3 dígitos: alcanza", P({ method: "YAPE", securityCode: "9 3 4", hasFile: false }), null);
  t("Yape con titular: alcanza", P({ method: "YAPE", payerName: "Ana", hasFile: false }), null);
  t("Yape sin nada: pide titular o código", P({ method: "YAPE", payerName: "", securityCode: "12", hasFile: false }), "Escribe el nombre del titular o el código de seguridad de 3 dígitos de tu Yape.");
  t("con captura no hace falta nada más", [P({ method: "PLIN", hasFile: true }), P({ hasFile: true })], [null, null]);
  t("sin método se trata como Yape", P({ payerName: "Luis", hasFile: false }), null);

  // ---------- interruptores nuevos, apagados por defecto
  t("apagados por defecto", [X.salesSettingsOf({}).confirmReminder, X.salesSettingsOf({}).autoMatchLoosePayments], [false, false]);
  t("solo true los enciende", [X.salesSettingsOf({ confirmReminder: true, autoMatchLoosePayments: "si" }).confirmReminder, X.salesSettingsOf({ confirmReminder: true, autoMatchLoosePayments: "si" }).autoMatchLoosePayments], [true, false]);
  t("el correo sale a los 5 minutos", E.CONFIRM_REMINDER_MINUTES, 5);

  // ---------- por qué calza un pedido con un pago
  const at = new Date("2027-01-02T10:00:00Z");
  const order = (id, over) => ({ id, name: "Juan Pérez García", payerName: null, productName: "Pack DJ", amount: "29.90", createdAt: at, metadata: null, ...over });
  const yape = { payerName: "Juan P. Garcia* (cód: 934)", operationCode: null, reference: null };
  t("códigos del aviso", [L.receiptCodes(yape), L.receiptCodes({ payerName: "Ana", operationCode: "00123456", reference: null }), L.receiptCodes({ payerName: "Ana", operationCode: null, reference: null })], [["934"], ["00123456"], []]);
  t("nombre sin el código", L.cleanPayerName("Juan P. Garcia* (cód: 934)"), "Juan P. Garcia*");
  t("código de seguridad que puso el comprador", L.looseReasonFor(yape, order("o1", { name: "Otra Persona", metadata: { receipt: { securityCode: "934" } } })), "codigo");
  t("nombre del pedido parecido", L.looseReasonFor(yape, order("o1")), "nombre");
  t("titular que puso el comprador", L.looseReasonFor(yape, order("o1", { name: "Hijo Que Compra", payerName: "Juan Garcia" })), "nombre");
  t("otro nombre: solo el monto", L.looseReasonFor(yape, order("o1", { name: "María López" })), "monto");
  t("borrador (solo dejó su celular): nunca más que el monto", L.looseReasonFor(yape, order("o1", { metadata: { draft: true } })), "monto");
  t("borrador con código igual: sí cuenta el código", L.looseReasonFor(yape, order("o1", { metadata: { draft: true, receipt: { securityCode: "934" } } })), "codigo");
  t("aviso sin nombre: solo el monto", L.looseReasonFor({ payerName: null, operationCode: null, reference: null }, order("o1")), "monto");

  // ---------- candidato claro
  const R = (orders) => { const r = L.rankLooseCandidates(yape, orders); return [r.clear ? r.clear.storeOrderId : null, r.candidates.map((c) => c.storeOrderId + ":" + c.motivo)]; };
  t("un pedido que coincide por nombre: claro", R([order("a")]), ["a", ["a:nombre"]]);
  t("dos que coinciden por nombre: ninguno claro", R([order("a"), order("b", { name: "Juan Garcia" })]), [null, ["a:nombre", "b:nombre"]]);
  t("uno por nombre y otro solo por monto: claro el del nombre", R([order("a", { name: "María López" }), order("b")]), ["b", ["b:nombre", "a:monto"]]);
  t("solo coincide el monto: nunca claro", R([order("a", { name: "María López" })]), [null, ["a:monto"]]);
  t("el código manda sobre el nombre", R([order("a"), order("b", { name: "Zoe", metadata: { receipt: { securityCode: "934" } } })]), ["b", ["b:codigo", "a:nombre"]]);
  t("dos con el mismo código: ninguno claro", R([order("a", { metadata: { receipt: { securityCode: "934" } } }), order("b", { metadata: { receipt: { securityCode: "934" } } })])[0], null);
  t("ventana de ±60 minutos", L.LOOSE_MATCH_WINDOW_MS, 3600000);

  // ---------- llega el pago suelto
  let saved = null, where = null, auto = false, orders = [order("a"), order("b", { name: "María López" })];
  const receipt = { id: "r1", amountPaid: "29.90", payerName: yape.payerName, operationCode: null, reference: null, occurredAt: at, createdAt: at, metadata: { x: 1 } };
  def("paymentReceipt", { findFirst: async () => receipt, update: async ({ data }) => { saved = data.metadata; return {}; } });
  def("storeOrder", { findMany: async (q) => { where = q.where; return orders; } });
  def("storefrontConfig", { findUnique: async () => ({ enabled: true, salesSettings: { autoMatchLoosePayments: auto } }) });
  t("interruptor apagado: deja los candidatos y no aprueba", [await L.matchLooseReceipt("c1", "r1"), saved.storeCandidates.map((c) => c.storeOrderId + ":" + c.motivo), saved.x], ["candidatos", ["a:nombre", "b:monto"], 1]);
  t("busca Yape/Plin sin pago ligado, mismo monto y en la ventana", [where.paymentMethod, where.receiptId, where.status.in, String(where.amount), at.getTime() - where.createdAt.gte.getTime(), where.createdAt.lte.getTime() - at.getTime()], ["MANUAL", null, ["PENDIENTE", "EN_REVISION"], "29.9", 3600000, 3600000]);
  orders = [];
  t("sin pedidos web del monto: no toca nada", await L.matchLooseReceipt("c1", "r1"), "nada");
  def("paymentReceipt", { findFirst: async () => null });
  t("pago ya ligado a un cliente o resuelto: no toca nada", await L.matchLooseReceipt("c1", "r1"), "nada");

  // ---------- aprobar con este pedido: validaciones
  const A = (rec, ord) => { def("paymentReceipt", { findFirst: async () => rec }); def("storeOrder", { findFirst: async () => ord }); return err(() => L.approveReceiptForStoreOrder("c1", "r1", "o1")); };
  const rec = { id: "r1", status: "PENDIENTE", amountPaid: "29.90", payerName: "Juan" };
  const ord = { id: "o1", paymentMethod: "MANUAL", status: "PENDIENTE", receiptId: null, amount: "29.90", name: "Juan", metadata: null };
  t("comprobante que no existe", await A(null, ord), "Comprobante no encontrado");
  t("pedido que no existe", await A(rec, null), "Pedido de la tienda no encontrado");
  t("comprobante ya resuelto", await A({ ...rec, status: "APROBADO" }, ord), "Este comprobante ya fue resuelto");
  t("pedido de Mercado Pago", await A(rec, { ...ord, paymentMethod: "MERCADOPAGO" }), "Ese pedido no se paga con Yape/Plin");
  t("pedido ya pagado", await A(rec, { ...ord, status: "ENTREGADO" }), "Ese pedido ya no está pendiente");
  t("pedido con otro pago", await A(rec, { ...ord, receiptId: "r9" }), "Ese pedido ya tiene un pago ligado");
  t("monto distinto", await A(rec, { ...ord, amount: "59.00" }), "El monto del pago no coincide con el del pedido");

  console.log(`tienda pagos sueltos: ${ok} ok, ${bad} fallas`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

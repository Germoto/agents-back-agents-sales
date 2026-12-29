// Pedido de la tienda web en el chat de WhatsApp: contexto para el agente, total del pedido y productos al pagar.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test"; process.env.STORE_DOMAIN ||= "tienda.test";
const root = process.argv[2];
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const R = require(root + "/dist/src/modules/storefront/store-recovery.service.js");
const T = require(root + "/dist/src/modules/agent/agent-tools.js");
const P = require(root + "/dist/src/modules/agent/agent-prompt.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const def = (k, v) => Object.defineProperty(db, k, { configurable: true, value: v });

(async () => {
  const now = new Date("2027-01-05T15:00:00Z");
  const order = (over) => ({ id: "o1", status: "PENDIENTE", productId: "p1", productIds: ["p1", "p2"], productName: "Pack DJ +1 más", amount: "65.00", currency: "PEN", paymentMethod: "MERCADOPAGO", accessToken: "tok12345", items: [{ productId: "p1", name: "Pack DJ", unitPrice: 45, qty: 1 }, { productId: "p2", name: "Pack Remixes", unitPrice: 20, qty: 1 }], metadata: { yapeMp: true, pricing: { total: 65, bump: { productId: "p2" } }, payAttempts: [{ medio: "yape", resultado: "riesgo", detalle: "cc_rejected_high_risk", mensaje: "rejected: cc_rejected_high_risk" }, { medio: "yape", resultado: "riesgo", detalle: "cc_rejected_high_risk", mensaje: "rejected: cc_rejected_high_risk" }, { medio: "yape", resultado: "no_disponible", mensaje: "x" }] }, ...over });

  // ---------- método elegido
  t("método en palabras simples", [R.webOrderMethodLabel({ paymentMethod: "MERCADOPAGO", metadata: { yapeMp: true } }), R.webOrderMethodLabel({ paymentMethod: "MERCADOPAGO", metadata: { cardMp: true } }), R.webOrderMethodLabel({ paymentMethod: "MANUAL", metadata: { payChoice: "WALLET" } }), R.webOrderMethodLabel({ paymentMethod: "MANUAL", metadata: {} }), R.webOrderMethodLabel({ paymentMethod: "MERCADOPAGO", metadata: {} }), R.webOrderMethodLabel({ paymentMethod: "MANUAL", metadata: { draft: true } })], ["Yape con código de aprobación", "tarjeta", "Plin u otra billetera, al número", "Yape o Plin al número", "tarjeta por Mercado Pago", "aún no eligió método"]);

  // ---------- contexto del pedido
  const c = R.webOrderContext(order(), "https://l", now);
  t("total, productos y agregado a precio especial", [c.price, c.priceText, c.productIds, c.items], [65, "S/ 65.00", ["p1", "p2"], [{ name: "Pack DJ", priceText: "S/ 45.00" }, { name: "Pack Remixes", priceText: "S/ 20.00", extra: true }]]);
  t("método, estado, rechazo en palabras simples y número de intentos rechazados", [c.method, c.status, c.rejection, c.via], ["Yape con código de aprobación", "PENDIENTE", { reason: "Mercado Pago lo marcó como riesgo", attempts: 2 }, "chat"]);
  t("sin intentos rechazados: sin rechazo", R.webOrderContext(order({ metadata: { pricing: { total: 65 } } }), null, now).rejection, null);

  // ---------- se carga cuando el cliente usa su chat
  let found = order(), where = null;
  def("storeOrder", { findMany: async (q) => { where = q.where; return found ? (Array.isArray(found) ? found : [found]) : []; } });
  def("company", { findUnique: async () => ({ slug: "pack" }) });
  let state = {};
  t("pedido pendiente: el estado cambia", await R.syncWebOrderContext("c1", "cu1", state, now), true);
  t("foco en el producto principal y precio del chat = TOTAL del pedido", [state.selectedProductId, state.activeOffer.productId, state.activeOffer.priceText, state.activeOffer.source, state.status, state.webCart.price], ["p1", "p1", "65.00", "web", "INTERESADO", 65]);
  t("busca pedidos sin cerrar de los últimos 7 días, sin filtros sobre el JSON en la consulta", [where.customerId, where.status.in, now.getTime() - where.createdAt.gte.getTime(), "NOT" in where], ["cu1", ["PENDIENTE", "EN_REVISION"], 7 * 24 * 3600 * 1000, false]);
  t("borradores y tienda física no cuentan; un pedido sin esas claves sí", [R.isChatWebOrder({ draft: true }), R.isChatWebOrder({ kind: "PHYSICAL" }), R.isChatWebOrder({ pricing: { total: 65 } }), R.isChatWebOrder(null)], [false, false, true, true]);
  { const s2 = {}; found = [order({ id: "borr", metadata: { draft: true } }), order({ id: "o1" })]; await R.syncWebOrderContext("c1", "cu1", s2, now); t("salta el borrador más nuevo y carga el pedido completo", s2.webCart.storeOrderId, "o1"); found = order(); }
  t("link para terminar: el carrito con sus productos", state.webCart.linkUrl, "https://pack.tienda.test/carrito?items=p1,p2");
  t("mismo pedido sin novedades: no vuelve a guardar", await R.syncWebOrderContext("c1", "cu1", state, new Date(now.getTime() + 60000)), false);
  found = order({ paymentMethod: "MANUAL", metadata: { payChoice: "WALLET", pricing: { total: 65 } } });
  await R.syncWebOrderContext("c1", "cu1", state, now);
  t("pedido al número: el link va a la página de confirmación", state.webCart.linkUrl, "https://pack.tienda.test/gracias?o=o1&t=tok12345");
  state = { activeOffer: { productId: "p9", priceText: "30.00", source: "asesor" }, selectedProductId: "p9" };
  found = order();
  await R.syncWebOrderContext("c1", "cu1", state, now);
  t("no pisa un precio que el asesor ya acordó", [state.activeOffer.priceText, state.selectedProductId, state.webCart.storeOrderId], ["30.00", "p9", "o1"]);
  state = { purchasedProductIds: ["p1"] };
  await R.syncWebOrderContext("c1", "cu1", state, now);
  t("ya compró ese producto: hay contexto pero no se fija precio", [state.activeOffer, state.webCart.storeOrderId], [undefined, "o1"]);
  state = {}; found = order({ status: "EN_REVISION" });
  await R.syncWebOrderContext("c1", "cu1", state, now);
  t("en revisión: contexto sin fijar cobro", [state.webCart.status, state.activeOffer], ["EN_REVISION", undefined]);
  state = { webCart: { storeOrderId: "o1", productIds: ["p1"], productName: "x", price: 65, priceText: "S/ 65.00", linkUrl: null, at: now.toISOString(), via: "chat" }, activeOffer: { productId: "p1", priceText: "65.00", source: "web" } };
  found = null;
  t("el pedido ya se cerró: se limpia el contexto y su precio", [await R.syncWebOrderContext("c1", "cu1", state, now), state.webCart, state.activeOffer], [true, null, null]);
  state = {};
  t("sin pedido web: el chat queda igual", [await R.syncWebOrderContext("c1", "cu1", state, now), state], [false, {}]);
  state = { webCart: { storeOrderId: "o7", productIds: ["p1"], productName: "x", price: 10, priceText: "S/ 10.00", linkUrl: "https://l", at: now.toISOString() } };
  t("contexto de un aviso de recuperación sin pedido pendiente: no se toca aquí", [await R.syncWebOrderContext("c1", "cu1", state, now), state.webCart.storeOrderId], [false, "o7"]);
  def("storeOrder", { findMany: async () => { throw new Error("db caída"); } });
  const warn = console.warn; console.warn = () => {};
  t("si la consulta falla, el chat sigue igual", await R.syncWebOrderContext("c1", "cu1", {}, now), false);
  console.warn = warn;

  // ---------- al pagar por el chat
  const st = { webCart: { ...c, at: new Date().toISOString() } };
  t("captura por el total: paga todos los productos del pedido", T.webOrderProductIds(st, 65), ["p1", "p2"]);
  t("foco en un producto de 45 pero la captura es por el total del pedido: paga todos", [T.webOrderProductIds(st, 45, 65), T.webOrderProductIds(st, 45, 50), T.webOrderTotal(st), T.webOrderTotal({})], [["p1", "p2"], null, 65, null]);
  t("otro monto: el chat sigue con su producto en foco", [T.webOrderProductIds(st, 45), T.webOrderProductIds(st, null), T.webOrderProductIds({}, 65)], [null, null, null]);
  t("pedido de un solo producto: nada que agregar", T.webOrderProductIds({ webCart: { ...c, productIds: ["p1"], at: new Date().toISOString() } }, 65), null);
  t("en revisión no se cobra de nuevo", T.webOrderProductIds({ webCart: { ...c, status: "EN_REVISION", at: new Date().toISOString() } }, 65), null);

  // ---------- lo que lee el agente
  const line = (P.webCartLineForTest ?? (() => ""))(st);
  if (P.webCartLineForTest) {
    t("el contexto trae productos, total, método, rechazo y deja pagar por aquí", [/Pack DJ/.test(line), /Pack Remixes/.test(line), /agregado a precio especial/.test(line), /TOTAL S\/ 65\.00/.test(line), /Yape con código de aprobación/.test(line), /Mercado Pago NO aprobó/.test(line), /2 intentos/.test(line), /TODOS los productos/.test(line)], [true, true, true, true, true, true, true, true]);
    t("nunca el código técnico de Mercado Pago", /cc_rejected|high_risk/.test(line), false);
    t("otra consulta se atiende normal", /atiéndelo con normalidad/.test(line), true);
    t("en revisión: no cobrar otra vez", /NO le cobres otra vez/.test(P.webCartLineForTest({ webCart: { ...c, status: "EN_REVISION", at: new Date().toISOString() } })), true);
    t("sin pedido web: sin línea", P.webCartLineForTest({}), null);
  }
  console.log(`tienda pedido en chat: ${ok} ok, ${bad} fallas`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

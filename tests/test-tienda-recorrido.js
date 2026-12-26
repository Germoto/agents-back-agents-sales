// Tienda web: recorrido del cliente, filas de eventos y envío a Meta con el mismo event_id del píxel.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const J = require(root + "/dist/src/modules/storefront/store-journey.service.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const def = (k, v) => Object.defineProperty(db, k, { configurable: true, value: v });

(async () => {
  // ---------- detalle del evento
  t("solo campos conocidos y cortos", J.cleanEventMeta({ url: "https://t/p/a", method: "MANUAL", title: "Muestra 2", index: 2, otro: "x", fbc: "secreto" }), { url: "https://t/p/a", method: "MANUAL", title: "Muestra 2", index: "2" });
  t("sin nada útil: null", [J.cleanEventMeta({ otro: 1 }), J.cleanEventMeta(null), J.cleanEventMeta("x"), J.cleanEventMeta([1])], [null, null, null, null]);

  // ---------- filas del navegador
  const rows = (events, ctx) => J.journeyRows("c1", "s1", events, ctx).map((r) => [r.type, r.eventId, r.capiStatus, r.visitorId, r.customerId]);
  const known = { visitorId: "v1", customerId: "cu1", toMeta: true };
  t("con píxel, visitante y envío encendido: va a Meta", rows([{ type: "PRODUCT_VIEW", eventId: "e1" }], known), [["PRODUCT_VIEW", "e1", "PENDING", "v1", "cu1"]]);
  t("sin event_id del píxel: se guarda, no va a Meta", rows([{ type: "PRODUCT_VIEW" }], known), [["PRODUCT_VIEW", null, null, "v1", "cu1"]]);
  t("envío apagado: no va a Meta", rows([{ type: "VIEW", eventId: "e1" }], { ...known, toMeta: false }), [["VIEW", "e1", null, "v1", "cu1"]]);
  t("visitante desconocido: no va a Meta", rows([{ type: "VIEW", eventId: "e1" }], { visitorId: null, customerId: null, toMeta: true }), [["VIEW", "e1", null, null, null]]);
  t("evento sin equivalente en Meta: se guarda sin enviar", rows([{ type: "WA_CLICK", eventId: "e1" }], known), [["WA_CLICK", "e1", null, "v1", "cu1"]]);
  t("el navegador no puede escribir compras ni pagos confirmados", rows([{ type: "PURCHASE", eventId: "e1" }, { type: "RECEIPT_SENT" }, { type: "INVENTADO" }], known), []);
  t("pasos nuevos del recorrido", rows([{ type: "VIDEO_PLAY" }, { type: "SAMPLE_PLAY" }, { type: "BUY_CLICK" }, { type: "PAY_METHOD" }], { visitorId: "v1", customerId: null, toMeta: false }).map((r) => r[0]), ["VIDEO_PLAY", "SAMPLE_PLAY", "BUY_CLICK", "PAY_METHOD"]);
  t("un problema al pagar queda en el recorrido, con el método y qué pasó", [rows([{ type: "PAY_ERROR" }], known).map((r) => r[0]), J.journeyLabel({ type: "PAY_ERROR", meta: { method: "CARD_MP", title: "Revisa el CVV" } }, null), J.journeyLabel({ type: "PAY_ERROR", meta: {} }, null)], [["PAY_ERROR"], "Tuvo un problema al pagar con tarjeta: Revisa el CVV", "Tuvo un problema al pagar"]);
  t("tope de 20 por lote", J.journeyRows("c1", "s1", new Array(30).fill({ type: "VIEW" }), known).length, 20);

  // ---------- textos de la línea de tiempo
  const L = (type, meta, name) => J.journeyLabel({ type, meta }, name ?? null);
  t("textos", [L("VIEW"), L("PRODUCT_VIEW", null, "Pack DJ"), L("ADD_TO_CART", null, "Pack DJ"), L("CHECKOUT", null, "Pack DJ"), L("PAY_METHOD", { method: "MANUAL" }), L("PAY_METHOD", { method: "MERCADOPAGO" }), L("SAMPLE_PLAY", { title: "Muestra 2" }), L("SAMPLE_PLAY", { index: "3" }), L("VIDEO_PLAY"), L("RECEIPT_SENT"), L("PURCHASE", null, "Pack DJ"), L("RARO")],
    ["Entró a la tienda", "Vio Pack DJ", "Agregó al carrito · Pack DJ", "Inició el checkout · Pack DJ", "Eligió pagar con Yape/Plin", "Eligió pagar con tarjeta", "Reprodujo una muestra: Muestra 2", "Reprodujo una muestra (3)", "Reprodujo el video principal", "Confirmó su pago", "Compró · Pack DJ", "RARO"]);

  // ---------- evento para Meta
  const at = new Date("2027-01-02T10:00:00Z");
  const ev = { id: "x", companyId: "c1", type: "PRODUCT_VIEW", productId: "p1", eventId: "e1", visitorId: "v1", meta: { url: "https://t/p/a", title: "Pack DJ" }, createdAt: at };
  const vis = { id: "v1", fbc: "fbc-1", fbp: "fbp-1", ip: "1.1.1.1", userAgent: "UA", landingUrl: "https://t/", lastTouch: null };
  const p = J.journeyPayload(ev, vis);
  t("mismo event_id que el píxel y nombre de Meta", [p.event_name, p.event_id, p.action_source, p.event_time, p.event_source_url], ["ViewContent", "e1", "website", Math.floor(at.getTime() / 1000), "https://t/p/a"]);
  t("datos del navegador y producto", [p.user_data.fbc, p.user_data.fbp, p.user_data.client_ip_address, p.user_data.client_user_agent, p.user_data.external_id[0].length, p.custom_data.content_ids, p.custom_data.content_name], ["fbc-1", "fbp-1", "1.1.1.1", "UA", 64, ["p1"], "Pack DJ"]);
  t("el último clic manda", J.journeyPayload(ev, { ...vis, lastTouch: { fbc: "fbc-2" } }).user_data.fbc, "fbc-2");
  t("sin navegador conocido no se envía", [J.journeyPayload(ev, { ...vis, userAgent: null }), J.journeyPayload(ev, null), J.journeyPayload({ ...ev, eventId: null }, vis), J.journeyPayload({ ...ev, type: "WA_CLICK" }, vis)], [null, null, null, null]);
  t("nombres en Meta", [J.META_EVENT_NAME.VIEW, J.META_EVENT_NAME.ADD_TO_CART, J.META_EVENT_NAME.CHECKOUT, J.META_EVENT_NAME.PAY_METHOD, J.META_EVENT_NAME.PURCHASE], ["PageView", "AddToCart", "InitiateCheckout", "AddPaymentInfo", undefined]);

  // ---------- envío por lotes
  const marks = []; let posted = null, status = 200, cfg = { enabled: true, storeJourney: true, datasetId: "d", accessToken: require(root + "/dist/src/lib/credentials-crypto.js").encryptCredential("tok"), testEventCode: null };
  const old = { ...ev, id: "viejo", createdAt: new Date(Date.now() - 7 * 3600 * 1000) };
  const fresh = { ...ev, id: "nuevo", createdAt: new Date() };
  const noUa = { ...ev, id: "sinua", visitorId: "v2", createdAt: new Date() };
  def("storeEvent", { findMany: async () => [old, fresh, noUa], updateMany: async ({ where, data }) => { marks.push([where.id.in, data.capiStatus]); return {}; } });
  def("metaCapiConfig", { findUnique: async () => cfg });
  def("storeVisitor", { findMany: async () => [{ ...vis, id: "11111111-1111-1111-1111-111111111111" }] });
  fresh.visitorId = "11111111-1111-1111-1111-111111111111";
  const realFetch = global.fetch; global.fetch = async (url, opts) => { posted = { url, body: JSON.parse(opts.body) }; return { ok: status < 300, status, text: async () => "detalle" }; };
  const warn = console.warn; console.warn = () => {};
  t("envía los recientes en un lote", [await J.sendJourneyToMeta(), posted.body.data.length, posted.body.data[0].event_id, /\/d\/events\?access_token=tok$/.test(posted.url)], [1, 1, "e1", true]);
  t("viejo omitido, sin navegador omitido, enviado marcado", marks, [[["viejo"], "SKIPPED"], [["sinua"], "SKIPPED"], [["nuevo"], "SENT"]]);
  marks.length = 0; status = 400;
  t("Meta lo rechaza: queda como fallido, sin reintentar", [await J.sendJourneyToMeta(), marks[marks.length - 1]], [0, [["nuevo"], "FAILED"]]);
  marks.length = 0; status = 503;
  t("Meta ocupado: queda pendiente para la siguiente pasada", [await J.sendJourneyToMeta(), marks.some((m) => m[0].includes("nuevo"))], [0, false]);
  marks.length = 0; status = 200; cfg = { ...cfg, storeJourney: false };
  t("interruptor apagado: no se envía nada", [await J.sendJourneyToMeta(), marks[marks.length - 1][1]], [0, "SKIPPED"]);
  global.fetch = realFetch; console.warn = warn;

  console.log(`tienda recorrido: ${ok} ok, ${bad} fallas`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

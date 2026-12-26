// Tienda web: visitante con su anuncio, teléfono con país, venta que hereda la atribución y línea conectada.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const V = require(root + "/dist/src/modules/storefront/store-visitor.service.js");
const P = require(root + "/dist/src/modules/storefront/storefront-physical.js");
const S = require(root + "/dist/src/modules/storefront/storefront.service.js");
const M = require(root + "/dist/src/modules/meta-capi/meta-sales.service.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const def = (k, v) => Object.defineProperty(db, k, { configurable: true, value: v });
const DAY = 24 * 3600 * 1000;

(async () => {
  // ---------- teléfono con país
  t("local de Perú toma el +51", P.buyerPhoneDigits("980742446", "51"), "51980742446");
  t("con espacios y +51 se respeta", P.buyerPhoneDigits("+51 980 742 446", "51"), "51980742446");
  t("Perú: 9 dígitos que no empiezan con 9 no valen", P.buyerPhoneDigits("480742446", "51"), null);
  t("Perú: con código pero 8 dígitos no vale", P.buyerPhoneDigits("5198074244", "51"), null);
  t("el caso real: +1 delante de un celular peruano", P.buyerPhoneDigits("1980742446", "51"), "1980742446");
  t("otro país con su código pasa por largo", P.buyerPhoneDigits("+57 300 123 4567", "51"), "573001234567");
  t("local sin prefijo de tienda: no se puede completar", P.buyerPhoneDigits("980742446", null), null);
  t("prefijo por moneda", [P.defaultDialPrefix("PEN"), P.defaultDialPrefix("cop"), P.defaultDialPrefix("MXN"), P.defaultDialPrefix("USD"), P.defaultDialPrefix("EUR"), P.defaultDialPrefix(null)], ["51", "57", "52", null, null, "51"]);
  t("regla por país", [P.validPhoneForCountry("51980742446"), P.validPhoneForCountry("51480742446"), P.validPhoneForCountry("573001234567")], [true, false, true]);

  // ---------- visita: datos limpios
  const now = new Date("2027-01-02T10:00:00Z");
  t("fbc armado desde el fbclid", V.buildFbc("AbC123", now), `fb.1.${now.getTime()}.AbC123`);
  t("sin fbclid no hay fbc", [V.buildFbc("", now), V.buildFbc(null, now)], [null, null]);
  const touch = V.touchOf({ visitorId: "v_12345678", fbclid: " test ", utmContent: "123", utmSource: "fb", utmCampaign: "Pack DJ" }, now);
  t("visita: fbc armado y anuncio desde utm_content", [touch.fbclid, touch.fbc, touch.adId, touch.utmSource], ["test", `fb.1.${now.getTime()}.test`, "123", "fb"]);
  t("la cookie _fbc del píxel manda sobre la armada", V.touchOf({ visitorId: "v_12345678", fbclid: "x", fbc: "fb.1.1.cookie" }, now).fbc, "fb.1.1.cookie");
  t("llave del visitante", [V.isVisitorKey("abcDEF_123-x"), V.isVisitorKey("corto"), V.isVisitorKey("con espacio 12"), V.isVisitorKey(null)], [true, false, false, false]);
  t("dispositivo", [V.deviceOf("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)"), V.deviceOf("Mozilla/5.0 (Linux; Android 14; Pixel) Mobile"), V.deviceOf("Mozilla/5.0 (iPad; CPU OS 17_0)"), V.deviceOf("Mozilla/5.0 (Windows NT 10.0)"), V.deviceOf("")], ["mobile", "mobile", "tablet", "desktop", null]);
  t("origen nuevo: otro clic u otro anuncio", [V.isNewOrigin({ fbclid: "a", adId: "1" }, { fbclid: "b", adId: "1" }), V.isNewOrigin({ fbclid: "a", adId: "1" }, { fbclid: null, adId: "2" }), V.isNewOrigin({ fbclid: "a", adId: "1" }, { fbclid: "a", adId: "1" }), V.isNewOrigin({ fbclid: "a", adId: "1" }, { fbclid: null, adId: null })], [true, true, false, false]);

  const row = { id: "vis1", fbc: "fbc-1", fbp: "fbp-1", adId: "111", utmCampaign: "C1", landingUrl: "https://t/p/a", ip: "1.1.1.1", userAgent: "UA", lastTouch: null, lastSeenAt: now };
  t("origen vigente: el primero si no hay otro", V.currentOrigin(row), { fbc: "fbc-1", adId: "111", utmCampaign: "C1", landingUrl: "https://t/p/a" });
  t("origen vigente: el último toque", V.currentOrigin({ ...row, lastTouch: { fbc: "fbc-2", adId: "222", utmCampaign: "C2" } }), { fbc: "fbc-2", adId: "222", utmCampaign: "C2", landingUrl: "https://t/p/a" });
  t("datos web: lo del checkout manda, lo que falta lo pone la visita", V.mergeWebClient({ fbp: "fbp-form", fbc: null, ip: "9.9.9.9", url: null }, row), { fbp: "fbp-form", fbc: "fbc-1", ip: "9.9.9.9", url: "https://t/p/a", ua: "UA", visitorId: "vis1", adId: "111" });
  t("sin visitante: queda como estaba", V.mergeWebClient({ fbp: "a" }, null), { fbp: "a" });

  // ---------- visita: guardar
  let created = null, updated = null, existing = null;
  def("storeVisitor", {
    findUnique: async () => existing,
    create: async ({ data }) => { created = data; return data; },
    update: async ({ data }) => { updated = data; return { ...row, ...data }; },
  });
  await V.recordStoreVisit("c1", { visitorId: "v_12345678", fbclid: "test", utmContent: "123" }, { ip: "1.2.3.4", ua: "Mozilla/5.0 (iPhone)" });
  t("primera visita: se crea con anuncio, clic y dispositivo", [created.visitorKey, created.adId, /^fb\.1\.\d+\.test$/.test(created.fbc), created.device, created.ip], ["v_12345678", "123", true, "mobile", "1.2.3.4"]);
  created = null;
  await V.recordStoreVisit("c1", { visitorId: "malo" }, {});
  t("llave inválida: no guarda nada", created, null);
  existing = { id: "vis1", fbclid: "test", adId: "123", fbc: "x", fbp: null, utmSource: null };
  await V.recordStoreVisit("c1", { visitorId: "v_12345678", fbclid: "otro", utmContent: "456", fbp: "fbp-9" }, {});
  t("vuelve por otro anuncio: el origen no cambia y queda el último toque", [updated.fbclid, updated.adId, updated.lastTouch.adId, updated.lastTouch.fbclid, updated.fbp], [undefined, undefined, "456", "otro", "fbp-9"]);
  existing = { id: "vis1", fbclid: "test", adId: "123", fbc: "x", fbp: "p", utmSource: null };
  await V.recordStoreVisit("c1", { visitorId: "v_12345678" }, {});
  t("vuelve sin nada nuevo: solo refresca la fecha", [Object.keys(updated), updated.lastTouch], [["lastSeenAt"], undefined]);
  existing = { id: "vis1", fbclid: null, adId: null, fbc: null, fbp: null, utmSource: null };
  await V.recordStoreVisit("c1", { visitorId: "v_12345678", fbclid: "tarde", utmContent: "777" }, {});
  t("entró directo y luego por anuncio: ese queda como origen", [updated.fbclid, updated.adId, updated.lastTouch], ["tarde", "777", undefined]);

  // ---------- ventana de 7 días
  let where = null, found = row;
  def("adCatalogEntry", { findMany: async () => [] });
  def("storeVisitor", { findFirst: async (q) => { where = q.where; return found; } });
  const saleAt = new Date("2027-01-10T12:00:00Z");
  const web = await V.webAttributionFor("c1", "cu1", saleAt);
  t("atribución: anuncio, datos web y visitante", [web.adId, web.adTitle, web.client.fbc, web.client.fbp, web.visitorId], ["111", "C1", "fbc-1", "fbp-1", "vis1"]);
  t("solo visitas de los últimos 7 días", [where.customerId, saleAt.getTime() - where.lastSeenAt.gte.getTime()], ["cu1", 7 * DAY]);
  t("la ventana es de 7 días aunque el visitante dure 90", [V.WEB_ATTRIBUTION_WINDOW_MS, V.VISITOR_RETENTION_DAYS], [7 * DAY, 90]);
  found = null;
  t("visita de hace 8 días (fuera de la ventana): no hereda", await V.webAttributionFor("c1", "cu1", saleAt), null);
  found = { ...row, fbc: null, fbp: null, adId: null };
  t("visita sin clic ni anuncio: nada que atribuir", await V.webAttributionFor("c1", "cu1", saleAt), null);

  // ---------- pedido web pendiente del que pagó por fuera
  const closed = [];
  def("storeOrder", {
    findMany: async () => [{ id: "o1", amount: "29.90", metadata: { a: 1 } }, { id: "o2", amount: "59.00", metadata: null }],
    updateMany: async ({ where: w, data }) => { closed.push([w.id, data.status, data.metadata.closedBy, data.metadata.a]); return { count: 1 }; },
  });
  t("cierra solo el pedido del mismo monto", [await V.closePendingWebOrders("c1", "cu1", 29.9), closed], [1, [["o1", "PAGADO_CHAT", "pago-aparte", 1]]]);
  t("sin monto no cierra nada", await V.closePendingWebOrders("c1", "cu1", 0), 0);

  // ---------- la venta aprobada a mano hereda la atribución de la tienda
  let event = null, stamped = null, visit = row, touchRow = null;
  const receipt = { id: "r1", status: "APROBADO", customerId: "cu1", orderId: null, amountPaid: "29.90", amountExpected: null, currency: "PEN", occurredAt: null, validatedAt: new Date(), metadata: null, adSourceId: null };
  def("paymentReceipt", { findFirst: async () => receipt, updateMany: async ({ data }) => { stamped = data; return { count: 1 }; } });
  def("adTouch", { findFirst: async () => touchRow });
  def("customer", { findUnique: async () => ({ phone: "+51980742446", email: "Juan@Mail.com", adSourceId: null, adTitle: null, ctwaClid: null, lastAdSourceId: null, lastAdTitle: null, lastCtwaClid: null, lastAdAt: null, createdAt: new Date() }) });
  def("storeVisitor", { findFirst: async () => visit });
  def("storeOrder", { findMany: async () => [], updateMany: async () => ({ count: 0 }) });
  def("metaCapiConfig", { findUnique: async () => ({ enabled: true, datasetId: "d", accessToken: "t", reportWithoutClick: false, pageId: null }), update: async () => ({}) });
  def("company", { findUnique: async () => ({ currency: "PEN" }) });
  def("metaConversionEvent", { findFirst: async () => null, findUnique: async () => null, create: async ({ data }) => { event = data; throw new Error("fin de la prueba"); } });
  const warn = console.warn; console.warn = () => {};
  await M.recordSaleForMeta("c1", { receiptId: "r1" });
  t("venta manual con visita: sale como compra de sitio web", [event.status, event.payload.action_source, event.payload.event_id, event.payload.user_data.fbc, event.payload.user_data.fbp, event.payload.user_data.ctwa_clid], ["PENDING", "website", "r1", "fbc-1", "fbp-1", undefined]);
  t("con el anuncio de la visita y marcada con clic", [event.adSourceId, event.adTitle, event.hasClick, event.kind], ["111", "C1", true, "CHAT"]);
  t("correo y teléfono van cifrados", [event.payload.user_data.em[0].length, event.payload.user_data.ph[0].length, JSON.stringify(event.payload).includes("juan@mail.com")], [64, 64, false]);
  t("el comprobante queda sellado con ese anuncio", stamped, { adSourceId: "111", adTitle: "C1" });

  event = null; visit = null;
  await M.recordSaleForMeta("c1", { receiptId: "r1" });
  t("sin visita vigente: omitida como antes", [event.status, event.lastError, event.payload.action_source], ["SKIPPED", "Omitido: el cliente no llegó desde un anuncio (sin clic guardado).", undefined]);

  event = null; visit = row; touchRow = { adSourceId: "wa-9", adTitle: "Anuncio WhatsApp", ctwaClid: "clid-1", createdAt: new Date() };
  await M.recordSaleForMeta("c1", { receiptId: "r1" });
  t("con clic de WhatsApp manda el chat, no la tienda", [event.payload.action_source, event.adSourceId, event.payload.user_data.fbc], ["business_messaging", "wa-9", undefined]);
  console.warn = warn;

  // ---------- línea conectada para el comprador de la tienda
  const L = (id, over) => ({ id, isActive: true, account: "acc-" + id, archivedAt: null, connected: true, ...over });
  t("la línea elegida si está conectada", S.pickStoreLine({ preferredId: "b", mainConnected: true, lines: [L("a"), L("b")] }), "b");
  t("la elegida está caída: la principal", S.pickStoreLine({ preferredId: "b", mainConnected: true, lines: [L("a"), L("b", { connected: false })] }), null);
  t("principal caída: la siguiente conectada", S.pickStoreLine({ preferredId: null, mainConnected: false, lines: [L("a", { connected: false }), L("b")] }), "b");
  t("principal caída y línea apagada o archivada no cuenta", S.pickStoreLine({ preferredId: null, mainConnected: false, lines: [L("a", { isActive: false }), L("b", { archivedAt: new Date() }), L("c", { account: null })] }), null);
  t("sin saber el estado de la principal: como antes, la principal", S.pickStoreLine({ preferredId: null, mainConnected: null, lines: [L("a")] }), null);
  t("sin líneas: la principal", S.pickStoreLine({ preferredId: null, mainConnected: false, lines: [] }), null);

  console.log(`tienda atribución: ${ok} ok, ${bad} fallas`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

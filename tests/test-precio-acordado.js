// Precio que el agente acuerda en el chat: interruptor, piso, decisión, herramienta, prompt y reintento.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const root = process.argv[2];
const G = require(root + "/dist/src/modules/agent/agreed-price.js");
const T = require(root + "/dist/src/modules/agent/agent-tools.js");
const P = require(root + "/dist/src/modules/agent/agent-prompt.js");
const S = require(root + "/dist/src/modules/agent/agent.service.js");
const Z = require(root + "/dist/src/modules/agent-config/agent-config.schemas.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };

// ---- Interruptor: apagado por defecto
t("sin configuración: apagado", G.resolvePriceDeal(null), null);
t("enabled false: apagado", G.resolvePriceDeal({ enabled: false, maxDiscountPct: 10 }), null);
t("encendido con su porcentaje", G.resolvePriceDeal({ enabled: true, maxDiscountPct: 15 }), { enabled: true, maxDiscountPct: 15 });
t("porcentaje inválido: el de por defecto", G.resolvePriceDeal({ enabled: true, maxDiscountPct: 500 }), { enabled: true, maxDiscountPct: 10 });
t("sin porcentaje: el de por defecto", G.resolvePriceDeal({ enabled: true }), { enabled: true, maxDiscountPct: 10 });
t("zod: por defecto apagado y 10 %", Z.priceDealConfigSchema.parse({}), { enabled: false, maxDiscountPct: 10 });
t("zod: rechaza 0 %", Z.priceDealConfigSchema.safeParse({ enabled: true, maxDiscountPct: 0 }).success, false);
t("zod: rechaza 95 %", Z.priceDealConfigSchema.safeParse({ enabled: true, maxDiscountPct: 95 }).success, false);

// ---- Ofertas de los recordatorios (caso real: Megapack DJ, 7 y 5 en las dos secuencias)
const megaReminders = {
  leftOnRead: { enabled: true, steps: [{ delaySeconds: 3600, message: "hola" }, { delaySeconds: 259200, message: "te lo dejo en {oferta}", offerPrice: "7" }, { delaySeconds: 388800, message: "{oferta}", offerPrice: "5" }] },
  abandonedCart: { enabled: true, steps: [{ delaySeconds: 600, message: "pudiste?" }, { delaySeconds: 108000, message: "{oferta}", offerPrice: "7" }, { delaySeconds: 259200, message: "{oferta}", offerPrice: "5" }] },
};
t("ofertas del producto", G.reminderOfferPrices(null, megaReminders).sort(), [5, 5, 7, 7]);
t("sin recordatorios propios: las del negocio", G.reminderOfferPrices({ abandonedCart: { enabled: true, steps: [{ delaySeconds: 60, message: "x", offerPrice: "S/ 8.50" }] } }, null), [8.5]);
t("las del producto mandan sobre las del negocio", G.reminderOfferPrices({ abandonedCart: { enabled: true, steps: [{ delaySeconds: 60, message: "x", offerPrice: "3" }] } }, { abandonedCart: megaReminders.abandonedCart }), [7, 5]);
t("secuencia apagada no cuenta", G.reminderOfferPrices(null, { abandonedCart: { ...megaReminders.abandonedCart, enabled: false } }), []);
t("pasos sin oferta", G.reminderOfferPrices(null, { leftOnRead: { enabled: true, steps: [{ delaySeconds: 60, message: "hola" }] } }), []);
t("sin nada configurado", G.reminderOfferPrices(null, null), []);

// ---- Piso
t("piso = oferta más baja", G.priceFloor({ price: 10, offers: [7, 5, 7, 5], maxDiscountPct: 10 }), { floor: 5, basis: "oferta" });
t("sin ofertas: 90 % del precio", G.priceFloor({ price: 10, offers: [], maxDiscountPct: 10 }), { floor: 9, basis: "porcentaje" });
t("sin ofertas, producto de 25", G.priceFloor({ price: 25, offers: [], maxDiscountPct: 10 }), { floor: 22.5, basis: "porcentaje" });
t("otro porcentaje", G.priceFloor({ price: 25, offers: [], maxDiscountPct: 40 }), { floor: 15, basis: "porcentaje" });
t("ofertas en cero no cuentan", G.priceFloor({ price: 10, offers: [0], maxDiscountPct: 10 }), { floor: 9, basis: "porcentaje" });

// ---- Decisión
const D = (over) => G.decideAgreedPrice({ amount: 7, current: 10, floor: 5, hasPlans: false, purchased: false, productId: "p1", ...over });
t("10 a 7: se guarda", D({}), { ok: true, amount: 7 });
t("caso real: 10 a 5 con piso 5", D({ amount: 5 }), { ok: true, amount: 5 });
t("«solo tengo 9»", D({ amount: 9 }), { ok: true, amount: 9 });
t("4 con mínimo 5: no", D({ amount: 4 }), { ok: false, reason: "bajo_piso", floor: 5 });
t("igual al precio: no es rebaja", D({ amount: 10 }), { ok: false, reason: "no_es_rebaja", current: 10 });
t("mayor al precio: no es rebaja", D({ amount: 12 }), { ok: false, reason: "no_es_rebaja", current: 10 });
t("ya paga 5 (oferta de recordatorio): 7 no lo sube", D({ amount: 7, current: 5 }), { ok: false, reason: "no_es_rebaja", current: 5 });
t("ya paga 7: baja a 5", D({ amount: 5, current: 7 }), { ok: true, amount: 5 });
t("producto con planes", D({ hasPlans: true }), { ok: false, reason: "planes" });
t("ya lo compró", D({ purchased: true }), { ok: false, reason: "ya_comprado" });
t("dos productos en el carrito", D({ cartProductIds: ["p1", "p2"], cartUnits: 2 }), { ok: false, reason: "carrito" });
t("dos unidades", D({ cartProductIds: ["p1"], cartUnits: 2 }), { ok: false, reason: "carrito" });
t("otro producto en el carrito", D({ cartProductIds: ["p2"], cartUnits: 1 }), { ok: false, reason: "carrito" });
t("el mismo producto en el carrito", D({ cartProductIds: ["p1"], cartUnits: 1 }), { ok: true, amount: 7 });
t("monto cero", D({ amount: 0 }), { ok: false, reason: "monto" });
t("monto que no es número", D({ amount: "siete" }), { ok: false, reason: "monto" });
t("decimales", D({ amount: 6.999 }), { ok: true, amount: 7 });

// ---- Chequeo barato antes de consultar a la IA
t("«Quedó en S/ 5»", G.mentionsLowerAmount("Quedó en S/ 5 para el megapack, esa es la última rebaja", 10), true);
t("solo el precio normal", G.mentionsLowerAmount("cuesta 10 soles, pago unico", 10), false);
t("sin números", G.mentionsLowerAmount("dale amigo, me avisas", 10), false);
t("números grandes", G.mentionsLowerAmount("+50 mil remixes en +35 generos", 10), false);
t("coma decimal", G.mentionsLowerAmount("te queda en 8,50", 10), true);
t("sin precio de referencia", G.mentionsLowerAmount("te lo dejo en 5", 0), false);

// ---- Herramienta (sin base de datos: el carrito y el reprecio fallan en silencio)
const mkCtx = (deal, state = {}) => ({
  companyId: "c1", customerId: "u1", conversationId: "v1",
  config: {
    business: { currency: "PEN" },
    agent: { followupConfig: null, priceDeal: deal },
    products: [
      { id: "p1", slug: "pack-dj", name: "Megapack DJ", price: "10", priceText: "10", verticalData: null, reminderConfig: megaReminders },
      { id: "p2", slug: "visuales", name: "Pack Visuales", price: "25", priceText: "25", verticalData: null, reminderConfig: null },
    ],
  },
  state: { selectedProductId: "p1", ...state }, adminNotices: [], guardEvents: [], systemNotes: [], turnLog: [],
});
const ON = { enabled: true, maxDiscountPct: 10 };
(async () => {
  let c = mkCtx(null);
  t("apagada: la herramienta no hace nada", JSON.parse(await G.runAgreedPriceTool(c, { productId: "p1", precio: 7 })).ok, false);
  t("apagada: no toca el estado", c.state.activeOffer, undefined);

  c = mkCtx(ON);
  let r = JSON.parse(await G.runAgreedPriceTool(c, { productId: "p1", precio: 7 }));
  t("guarda 7", [r.ok, r.precioAcordado], [true, "S/ 7.00"]);
  t("queda en el estado con origen agente", [c.state.activeOffer.productId, c.state.activeOffer.priceText, c.state.activeOffer.source], ["p1", "S/ 7.00", "agente"]);
  t("queda en el registro del turno", c.guardEvents, ["precio acordado S/ 7.00 ✓ (Megapack DJ)"]);
  t("deja la nota interna", c.systemNotes.length, 1);
  t("sin aviso al dueño", c.adminNotices.length, 0);
  r = JSON.parse(await G.runAgreedPriceTool(c, { productId: "p1", precio: 5 }));
  t("baja de 7 a 5", [r.ok, c.state.activeOffer.priceText], [true, "S/ 5.00"]);
  r = JSON.parse(await G.runAgreedPriceTool(c, { productId: "p1", precio: 7 }));
  t("no sube de 5 a 7", [r.ok, r.sinCambios, c.state.activeOffer.priceText], [true, true, "S/ 5.00"]);

  c = mkCtx(ON);
  r = JSON.parse(await G.runAgreedPriceTool(c, { productId: "pack-dj", precio: 4 }));
  t("4 bajo el mínimo: no guarda y dice el mínimo", [r.ok, r.minimo, c.state.activeOffer], [false, "S/ 5.00", undefined]);
  t("avisa al dueño una vez", c.adminNotices.length, 1);
  t("registro: bajo el mínimo", c.guardEvents, ["precio S/ 4.00 no guardado: bajo el mínimo S/ 5.00"]);
  await G.runAgreedPriceTool(c, { productId: "p1", precio: 4 });
  t("mismo monto otra vez: no repite el aviso", c.adminNotices.length, 1);
  await G.runAgreedPriceTool(c, { productId: "p1", precio: 3 });
  t("otro monto: avisa de nuevo", c.adminNotices.length, 2);

  c = mkCtx(ON);
  r = JSON.parse(await G.runAgreedPriceTool(c, { productId: "p2", precio: 22.5 }));
  t("producto sin ofertas: acepta el 90 %", [r.ok, r.precioAcordado], [true, "S/ 22.50"]);
  c = mkCtx(ON);
  r = JSON.parse(await G.runAgreedPriceTool(c, { productId: "p2", precio: 20 }));
  t("producto sin ofertas: 20 de 25 no", [r.ok, r.minimo], [false, "S/ 22.50"]);
  c = mkCtx(ON);
  r = JSON.parse(await G.runAgreedPriceTool(c, { precio: 9 }));
  t("sin productId: el producto del chat", [r.ok, c.state.activeOffer.productId], [true, "p1"]);
  c = mkCtx(ON, { purchasedProductIds: ["p1"] });
  t("ya comprado", JSON.parse(await G.runAgreedPriceTool(c, { productId: "p1", precio: 7 })).ok, false);
  c = mkCtx(ON, { activeOffer: { productId: "p1", priceText: "S/ 7.00", source: "reminder" } });
  r = JSON.parse(await G.runAgreedPriceTool(c, { productId: "p1", precio: 7 }));
  t("ya tiene 7 por recordatorio: no lo pisa", [r.sinCambios, c.state.activeOffer.source], [true, "reminder"]);
  c = mkCtx(ON, { activeOffer: { productId: "p2", priceText: "S/ 17.50", source: "link" } });
  t("precio personal de otro producto no cuenta como vigente", G.currentPriceFor(c.state, c.config.products[0]), 10);

  // ---- Guardia: no corre apagada, ni si el modelo ya llamó a la herramienta, ni sin un monto menor
  c = mkCtx(null);
  await G.agreedPriceGuard(c, "Quedó en S/ 5 para el megapack");
  t("guardia apagada", c.state.activeOffer, undefined);
  c = mkCtx(ON); c.turnLog.push({ tool: "fijar_precio_acordado", ok: false });
  await G.agreedPriceGuard(c, "Quedó en S/ 5 para el megapack");
  t("guardia: el modelo ya llamó a la herramienta", c.state.activeOffer, undefined);
  c = mkCtx(ON);
  await G.agreedPriceGuard(c, "cuesta 10 soles, pago unico");
  t("guardia: sin monto menor no consulta", c.state.activeOffer, undefined);
  t("respaldo apagado", await G.agreedPriceFromReceipt({ ...mkCtx(null), expected: 10, paid: 5 }), null);
  t("respaldo: pagó lo esperado", await G.agreedPriceFromReceipt({ ...mkCtx(ON), expected: 10, paid: 10 }), null);
  t("respaldo: bajo el mínimo no se mira el chat", await G.agreedPriceFromReceipt({ ...mkCtx(ON), expected: 10, paid: 4 }), null);

  // ---- La herramienta solo existe con el interruptor encendido
  const names = (deal) => T.toolDefinitionsFor({ ...mkCtx(deal).config, payment: {}, httpActions: [], agent: { followupConfig: null, priceDeal: deal } }).map((d) => d.function.name);
  let off = null, on = null;
  try { off = names(null).includes("fijar_precio_acordado"); on = names(ON).includes("fijar_precio_acordado"); } catch (e) { console.log("toolDefinitionsFor:", e.message); }
  t("apagado: sin herramienta", off, false);
  t("encendido: con herramienta", on, true);

  // ---- Prompt y reintento de validación
  t("encabezado del precio del agente", P.personalOfferIntro("agente").startsWith("PRECIO ACORDADO CON ESTE CLIENTE (se lo dejaste tú"), true);
  t("regla: mantenerlo", /mantenlo/.test(P.personalOfferRule("agente")), true);
  t("recordatorio sin cambios", P.personalOfferRule("reminder"), "");
  t("reintento: con precio del agente recalcula", S.recheckExpected({ activeOffer: { priceText: "S/ 5.00", source: "agente" } }, 10, false), undefined);
  t("reintento: con oferta de recordatorio usa lo guardado", S.recheckExpected({ activeOffer: { priceText: "S/ 5.00", source: "reminder" } }, 10, false), 10);

  console.log(`${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

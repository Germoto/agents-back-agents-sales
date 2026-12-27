process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const base = process.argv[2] + "/dist/src/";
const P = require(base + "modules/agent/payment-product.js");
const T = require(base + "modules/agent/agent-tools.js");
const D = require(base + "modules/receipts/receipt-delivery.js");
let ok = 0, bad = 0; const t = (n, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", n, JSON.stringify(got), JSON.stringify(want)); } };
const ids = (x) => x.productIds;

// --- 1. Qué producto paga el cliente (casos reales de Mega Digital, 23-dic-2026)
const pack = "pack", comp = "complemento";
const real = { cartProductIds: [], selectedProductId: pack, offeredProductId: comp, purchasedProductIds: [pack], selectedPrice: 10, offerPrice: 3 };
t("pack entregado, oferta de 3, paga 3: es el complemento", P.pickPaymentProducts({ ...real, readAmount: 3 }), { productIds: [comp], viaOffer: true, amountMatched: true });
t("paga 10 otra vez: sigue siendo el pack", ids(P.pickPaymentProducts({ ...real, readAmount: 10 })), [pack]);
t("captura sin monto y el pack ya entregado: es la oferta", P.pickPaymentProducts({ ...real, readAmount: null }), { productIds: [comp], viaOffer: true, amountMatched: false });
t("monto que no es de ninguno: no se adivina", ids(P.pickPaymentProducts({ ...real, readAmount: 7 })), [pack]);
t("mismo precio en los dos y el pack ya comprado: la oferta", ids(P.pickPaymentProducts({ ...real, offerPrice: 10, readAmount: 10 })), [comp]);
t("mismo precio y el pack aún sin comprar: el pack", ids(P.pickPaymentProducts({ ...real, purchasedProductIds: [], offerPrice: 10, readAmount: 10 })), [pack]);
t("pack sin comprar pero el monto es solo el de la oferta: la oferta", ids(P.pickPaymentProducts({ ...real, purchasedProductIds: [], readAmount: 3 })), [comp]);
t("pack sin comprar y sin monto: el pack", ids(P.pickPaymentProducts({ ...real, purchasedProductIds: [], readAmount: null })), [pack]);
t("el carrito manda y no repite", P.pickPaymentProducts({ ...real, cartProductIds: ["a", "a", "b"], readAmount: 3 }), { productIds: ["a", "b"], viaOffer: false, amountMatched: false });
t("sin oferta: como siempre", P.pickPaymentProducts({ cartProductIds: [], selectedProductId: pack, readAmount: 3, selectedPrice: 10 }), { productIds: [pack], viaOffer: false, amountMatched: false });
t("oferta ya comprada: como siempre", ids(P.pickPaymentProducts({ ...real, purchasedProductIds: [pack, comp], readAmount: 3 })), [pack]);
t("la oferta es el mismo producto en foco: como siempre", ids(P.pickPaymentProducts({ ...real, offeredProductId: pack, readAmount: 3 })), [pack]);
t("sin producto en foco y con oferta: la oferta", ids(P.pickPaymentProducts({ cartProductIds: [], offeredProductId: comp, offerPrice: 3, readAmount: 3 })), [comp]);
t("sin nada: lista vacía", ids(P.pickPaymentProducts({ cartProductIds: [] })), []);
t("céntimos de diferencia no cuentan como otro monto", ids(P.pickPaymentProducts({ ...real, readAmount: 3.004 })), [comp]);

// --- 2. Con la configuración del negocio y el estado del chat
const config = { products: [{ id: pack, slug: "pack", name: "Pack", price: "10" }, { id: comp, slug: "comp", name: "Complemento", price: "3" }] };
const state = { status: "ENTREGADO", selectedProductId: pack, offeredCrossSellProductId: comp, purchasedProductIds: [pack] };
t("estado real: paga 3", ids(T.paymentPickFor(config, state, [], 3)), [comp]);
t("estado real: oferta de un producto borrado no cuenta", ids(T.paymentPickFor(config, { ...state, offeredCrossSellProductId: "borrado" }, [], 3)), [pack]);
t("precio de oferta escalonada del producto ofrecido", ids(T.paymentPickFor(config, { ...state, activeOffer: { productId: comp, priceText: "2" } }, [], 2)), [comp]);

// Chat cerrado: solo una captura NUEVA por el monto de la oferta abre otra compra.
const now = new Date("2026-12-23T11:03:00Z").getTime();
const closed = { ...state, lastDeliveryAt: "2026-12-23T10:59:56Z" };
t("captura nueva por 3 tras la entrega: otra compra", !!T.offerPaymentAfterDelivery(config, { ...closed, lastReceipt: { amountText: "S/ 3", at: "2026-12-23T11:02:25Z" } }, now), true);
t("captura nueva por 10 tras la entrega: ya está confirmado", T.offerPaymentAfterDelivery(config, { ...closed, lastReceipt: { amountText: "S/ 10", at: "2026-12-23T11:02:25Z" } }, now), null);
t("captura sin monto tras la entrega: ya está confirmado", T.offerPaymentAfterDelivery(config, { ...closed, lastReceipt: { amountText: null, at: "2026-12-23T11:02:25Z" } }, now), null);
t("la captura es la de la compra anterior: nada", T.offerPaymentAfterDelivery(config, { ...closed, lastReceipt: { amountText: "S/ 3", at: "2026-12-23T10:59:08Z" } }, now), null);
t("captura vieja (más de 30 min): nada", T.offerPaymentAfterDelivery(config, { ...closed, lastReceipt: { amountText: "S/ 3", at: "2026-12-23T11:02:25Z" } }, now + 40 * 60_000), null);
t("sin captura: nada", T.offerPaymentAfterDelivery(config, closed, now), null);
t("sin oferta pendiente: nada", T.offerPaymentAfterDelivery(config, { ...closed, offeredCrossSellProductId: null, lastReceipt: { amountText: "S/ 3", at: "2026-12-23T11:02:25Z" } }, now), null);

// --- 3. Sugerencia en comprobantes por aprobar
const pricesOf = (id) => ({ [pack]: [10], [comp]: [3, 2] })[id] ?? [];
t("comprobante de 3 guardado como pack: sugiere el complemento", P.receiptProductHint({ amount: 3, currentProductId: pack, offeredProductId: comp, purchasedProductIds: [pack], pricesOf }), comp);
t("vale también el precio de oferta vigente", P.receiptProductHint({ amount: 2, currentProductId: pack, offeredProductId: comp, purchasedProductIds: [pack], pricesOf }), comp);
t("comprobante sin producto y monto de la oferta: sugiere", P.receiptProductHint({ amount: 3, currentProductId: null, offeredProductId: comp, pricesOf }), comp);
t("monto del producto guardado: sin sugerencia", P.receiptProductHint({ amount: 10, currentProductId: pack, offeredProductId: comp, pricesOf }), null);
t("ya quedó con el producto ofrecido: sin sugerencia", P.receiptProductHint({ amount: 3, currentProductId: comp, offeredProductId: comp, pricesOf }), null);
t("oferta ya comprada: sin sugerencia", P.receiptProductHint({ amount: 3, currentProductId: pack, offeredProductId: comp, purchasedProductIds: [comp], pricesOf }), null);
t("sin oferta o sin monto: sin sugerencia", [P.receiptProductHint({ amount: 3, currentProductId: pack, pricesOf }), P.receiptProductHint({ amount: null, currentProductId: pack, offeredProductId: comp, pricesOf })], [null, null]);

// --- 4. «Ya entregado»: la entrega de la compra anterior no cuenta para este pago
const arrived = new Date("2026-12-23T11:02:25Z"), at = new Date("2026-12-23T11:03:00Z");
t("sin entrega anterior: 10 minutos antes del comprobante, como siempre", D.handDeliverySince(arrived, at).toISOString(), "2026-12-23T10:52:25.000Z");
t("pack entregado 3 minutos antes: se busca después de esa entrega", D.handDeliverySince(arrived, at, "2026-12-23T10:59:56Z").toISOString(), "2026-12-23T11:01:26.000Z");
t("los mensajes de la entrega anterior quedan fuera", new Date("2026-12-23T10:59:55Z") < D.handDeliverySince(arrived, at, "2026-12-23T10:59:56Z"), true);
t("entrega anterior segundos antes del comprobante: nunca pasa de su llegada", D.handDeliverySince(arrived, at, "2026-12-23T11:02:00Z").toISOString(), arrived.toISOString());
t("entrega anterior muy vieja: no cambia nada", D.handDeliverySince(arrived, at, "2026-12-01T10:00:00Z").toISOString(), "2026-12-23T10:52:25.000Z");
t("entrega registrada después del comprobante: no cambia nada", D.handDeliverySince(arrived, at, "2026-12-23T11:02:50Z").toISOString(), "2026-12-23T10:52:25.000Z");

console.log(`${ok} ok, ${bad} fallas`);
if (bad) process.exit(1);

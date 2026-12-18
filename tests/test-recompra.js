// Recompra en un chat ya cerrado, entrega honesta y preguntas frecuentes con id estable.
// Caso real (Pack Digital, 17-dic-2026): el cliente había comprado el 7-dic; el 17-dic pagó
// otro pack, validar_pago dijo «tu pago ya está confirmado» sin buscar el comprobante nuevo y
// entregar_producto devolvió éxito siete veces sin enviar nada.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const root = process.argv[2];
const r = require(root + "/dist/src/modules/agent/repurchase.js");
const rd = require(root + "/dist/src/modules/receipts/receipt-delivery.js");
const ps = require(root + "/dist/src/modules/products/products.service.js");
let ok = 0, bad = 0;
const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), "esperado", JSON.stringify(want)); } };

const MEGA = "mega", TECHNO = "techno";
const cap = (o = {}) => ({ amountText: "S/ 10", time: "17 dic. 2026 | 06:13 p. m.", securityCode: "429", operationNumber: null, at: "2026-12-17T23:13:56.000Z", ...o });
const old = cap({ time: "7 dic. 2026 | 06:29 a. m.", securityCode: "118", at: "2026-12-07T11:29:47.000Z" });

// 1) El caso real: chat ENTREGADO, foco en otro producto aún no comprado, captura nueva.
let s = { status: "ENTREGADO", selectedProductId: TECHNO, purchasedProductIds: [MEGA], lastReceipt: cap(), paymentAttempts: 2, pendingRecheckAt: "x" };
t("real reabre", r.reopenSaleForNewReceipt(s, old), "reopened");
t("real estado", s.status, "ESPERANDO_PAGO");
t("real intentos", s.paymentAttempts, 0);
t("real recheck", s.pendingRecheckAt, null);
t("real marca", s.saleReopenedAt, cap().at);
t("real no asesor", r.repurchaseNeedsHuman(s), false);

// 2) Igual con PAGADO y sin captura previa.
s = { status: "PAGADO", selectedProductId: TECHNO, purchasedProductIds: [MEGA], lastReceipt: cap() };
t("pagado reabre", r.reopenSaleForNewReceipt(s, null), "reopened");

// 3) No se sabe qué producto pagó: foco en lo ya comprado, o sin foco → reabre pero va a asesor.
s = { status: "ENTREGADO", selectedProductId: MEGA, purchasedProductIds: [MEGA], lastReceipt: cap() };
t("mismo producto", r.reopenSaleForNewReceipt(s, old), "unknown");
t("mismo producto estado", s.status, "ESPERANDO_PAGO");
t("mismo producto asesor", r.repurchaseNeedsHuman(s), true);
s = { status: "ENTREGADO", selectedProductId: null, purchasedProductIds: [MEGA], lastReceipt: cap() };
t("sin foco", r.reopenSaleForNewReceipt(s, old), "unknown");
// Llega OTRA captura después: la marca vieja ya no aplica.
s.lastReceipt = cap({ at: "2026-12-17T23:40:00.000Z" });
t("marca vieja", r.repurchaseNeedsHuman(s), false);

// 4) Carrito manda sobre el foco.
s = { status: "ENTREGADO", selectedProductId: MEGA, purchasedProductIds: [MEGA], lastReceipt: cap() };
t("carrito nuevo", r.reopenSaleForNewReceipt(s, old, [TECHNO]), "reopened");
s = { status: "ENTREGADO", selectedProductId: TECHNO, purchasedProductIds: [MEGA], lastReceipt: cap() };
t("carrito con comprado", r.reopenSaleForNewReceipt(s, old, [TECHNO, MEGA]), "unknown");

// 5) No aplica: chat abierto, captura sin datos, o la MISMA captura reenviada.
for (const st of ["ESPERANDO_PAGO", "INTERESADO", "ASESOR_HUMANO", "ESPERANDO_VALIDACION", undefined]) {
  s = { status: st, selectedProductId: TECHNO, purchasedProductIds: [MEGA], lastReceipt: cap() };
  t("abierto " + st, r.reopenSaleForNewReceipt(s, old), "no");
  t("abierto intacto " + st, s.status, st);
}
s = { status: "ENTREGADO", selectedProductId: TECHNO, lastReceipt: { amountText: null, securityCode: null, operationNumber: null, at: "x" } };
t("captura sin datos", r.reopenSaleForNewReceipt(s, old), "no");
s = { status: "ENTREGADO", selectedProductId: TECHNO, lastReceipt: null };
t("sin captura", r.reopenSaleForNewReceipt(s, old), "no");
s = { status: "ENTREGADO", selectedProductId: TECHNO, purchasedProductIds: [MEGA], lastReceipt: cap({ at: "2026-12-17T23:18:48.000Z" }) };
t("misma captura reenviada", r.reopenSaleForNewReceipt(s, cap()), "no");
t("misma captura estado", s.status, "ENTREGADO");

// 6) sameReceipt.
t("same op", r.sameReceipt({ operationNumber: "123456" }, { operationNumber: " 123456 " }), true);
t("same cod+hora", r.sameReceipt(cap(), cap({ at: "otro" })), true);
t("mismo cod otra hora", r.sameReceipt(cap(), cap({ time: "18 dic. 2026 | 09:00 a. m." })), false);
t("cod sin hora", r.sameReceipt({ securityCode: "429" }, { securityCode: "429" }), true);
t("monto+hora", r.sameReceipt({ amountText: "S/ 10", time: "x" }, { amountText: "s/ 10", time: "X" }), true);
t("solo monto", r.sameReceipt({ amountText: "S/ 10" }, { amountText: "S/ 10" }), false);
t("distintas", r.sameReceipt(old, cap()), false);
t("nulas", r.sameReceipt(null, cap()), false);

// 7) Entregas vacías: a la segunda dentro de la ventana toca asesor; una entrega real reinicia.
s = {};
const t0 = new Date("2026-12-17T23:17:00Z");
t("vacia 1", r.noteEmptyDelivery(s, t0), 1);
t("vacia 2", r.noteEmptyDelivery(s, new Date(t0.getTime() + 60_000)), 2);
r.noteDelivery(s, new Date(t0.getTime() + 120_000));
t("reinicia", s.emptyDeliveries, null);
t("anota entrega", s.lastDeliveryAt, "2026-12-17T23:19:00.000Z");
t("vacia tras entrega", r.noteEmptyDelivery(s, new Date(t0.getTime() + 180_000)), 1);
t("fuera de ventana", r.noteEmptyDelivery(s, new Date(t0.getTime() + 180_000 + r.EMPTY_DELIVERY_WINDOW_MS + 1)), 1);

// 8) Entrega a mano: solo cuenta lo enviado desde que llegó el comprobante (con margen).
const now = new Date("2026-12-17T23:30:00Z");
t("desde comprobante", rd.handDeliverySince(new Date("2026-12-17T23:13:42Z"), now).toISOString(), "2026-12-17T23:03:42.000Z");
t("tope 30 dias", rd.handDeliverySince(new Date("2026-10-01T00:00:00Z"), now).toISOString(), "2026-11-17T23:30:00.000Z");
// La entrega del 7-dic (mismo link) ya no bloquea la del 17-dic.
t("entrega vieja fuera", new Date("2026-12-07T11:44:56Z") < rd.handDeliverySince(new Date("2026-12-17T23:13:42Z"), now), true);

// 9) Preguntas frecuentes: el id se conserva entre guardados.
let n = 0; const nid = () => "nuevo-" + ++n;
const prev = [{ id: "a", question: "¿Cómo lo recibo?" }, { id: "b", question: "¿Tiene garantía?" }, { id: "c", question: "¿Sirve en Mac?" }];
// Con id (panel): se respeta aunque cambie el texto y el orden.
t("por id", ps.keepFaqIds(prev, [{ id: "b", question: "¿Hay garantía?" }, { id: "a", question: "¿Cómo lo recibo?" }], nid).map((f) => f.id), ["b", "a"]);
// Sin id (Copiloto): por el mismo texto, sin importar mayúsculas ni espacios.
t("por texto", ps.keepFaqIds(prev, [{ question: "  ¿sirve en mac? " }, { question: "¿Cómo lo recibo?" }], nid).map((f) => f.id), ["c", "a"]);
// Pregunta nueva estrena id; las demás no cambian.
n = 0;
t("nueva", ps.keepFaqIds(prev, [{ id: "a", question: "¿Cómo lo recibo?" }, { question: "¿Dan factura?" }], nid).map((f) => f.id), ["a", "nuevo-1"]);
// Id ajeno o repetido no se acepta dos veces.
n = 0;
t("id repetido", ps.keepFaqIds(prev, [{ id: "a", question: "x" }, { id: "a", question: "y" }], nid).map((f) => f.id), ["a", "nuevo-1"]);
n = 0;
t("id ajeno", ps.keepFaqIds(prev, [{ id: "zzz", question: "¿Tiene garantía?" }], nid).map((f) => f.id), ["b"]);
// Un id explícito gana sobre otro que calza por texto.
t("id gana a texto", ps.keepFaqIds(prev, [{ question: "¿Tiene garantía?" }, { id: "b", question: "otra" }], nid).map((f) => f.id)[1], "b");
t("vacio", ps.keepFaqIds(prev, [], nid), []);

console.log(`OK ${ok} FALLAS ${bad}`);

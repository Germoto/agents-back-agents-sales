// Precio especial acordado por el asesor en el chat: lectura de la IA, reglas, prompt y reintento de validación.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const A = require(root + "/dist/src/modules/agent/advisor-offer.js");
const S = require(root + "/dist/src/modules/agent/agent.service.js");
const P = require(root + "/dist/src/modules/agent/agent-prompt.js");
const C = require(root + "/dist/src/modules/agent/conversation.service.js");
const Perm = require(root + "/dist/src/modules/copilot/copilot-permissions.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };

const call = (args) => ({ toolCalls: [{ function: { name: "registrar_precio_acordado", arguments: typeof args === "string" ? args : JSON.stringify(args) } }] });

// ---- Lectura de la respuesta de la IA: solo vale la herramienta
t("rebaja leída", A.parseAdvisorPrice(call({ hay_precio: true, monto: 9, productId: "p1" })), { hasPrice: true, amount: 9, productId: "p1" });
t("sin precio", A.parseAdvisorPrice(call({ hay_precio: false, monto: 0, productId: "" })), { hasPrice: false, amount: 0, productId: null });
t("monto con decimales se redondea", A.parseAdvisorPrice(call({ hay_precio: true, monto: 9.999, productId: "" })).amount, 10);
t("monto en texto no vale", A.parseAdvisorPrice(call({ hay_precio: true, monto: "9", productId: "p1" })).amount, null);
t("sin llamada a la herramienta", A.parseAdvisorPrice({ content: "sí, 9 soles", toolCalls: [] }), null);
t("otra herramienta", A.parseAdvisorPrice({ toolCalls: [{ function: { name: "otra", arguments: "{}" } }] }), null);
t("argumentos rotos", A.parseAdvisorPrice(call("{no json")), null);
t("sin el dato principal", A.parseAdvisorPrice(call({ monto: 9 })), null);
t("respuesta vacía", A.parseAdvisorPrice(null), null);

// ---- Reglas de aceptación
const mega = { id: "p1", name: "Megapack DJ", listPrice: 10, hasPlans: false };
const rock = { id: "p2", name: "Pack Rock", listPrice: 15, hasPlans: false };
const plan = { id: "p3", name: "Streaming", listPrice: 20, hasPlans: true };
const TXT = "dale amigo.. te lo dejo en 9 soles, 12 o 15 segun el pack.. 20 50 10 -3 0";
const D = (reading, over = {}) => A.decideAdvisorOffer({ reading, products: [mega, rock, plan], messageText: TXT, ...over });
const yes = (amount, productId = null) => ({ hasPrice: true, amount, productId });
t("caso real: 9 soles con el producto en foco", D(yes(9), { focusProductId: "p1" }), { ok: true, productId: "p1", amount: 9 });
t("la IA indica el producto", D(yes(12, "p2")), { ok: true, productId: "p2", amount: 12 });
t("producto que indica la IA no existe: usa el del chat", D(yes(9, "inventado"), { focusProductId: "p1" }), { ok: true, productId: "p1", amount: 9 });
t("sin producto en foco, el del carrito", D(yes(9), { cartProductIds: ["p1"], cartUnits: 1 }), { ok: true, productId: "p1", amount: 9 });
t("negocio de un solo producto", A.decideAdvisorOffer({ reading: yes(9), products: [mega], messageText: TXT }), { ok: true, productId: "p1", amount: 9 });
t("no se sabe el producto", D(yes(9)), { ok: false, reason: "sin_producto" });
t("igual al precio de lista no es rebaja", D(yes(10), { focusProductId: "p1" }), { ok: false, reason: "no_es_rebaja" });
t("mayor al de lista no es rebaja", D(yes(50), { focusProductId: "p1" }), { ok: false, reason: "no_es_rebaja" });
t("producto sin precio de lista", A.decideAdvisorOffer({ reading: yes(9), products: [{ ...mega, listPrice: 0 }], messageText: TXT }), { ok: false, reason: "no_es_rebaja" });
t("producto con planes", D(yes(15, "p3")), { ok: false, reason: "planes" });
t("carrito con dos productos", D(yes(20), { focusProductId: "p1", cartProductIds: ["p1", "p2"], cartUnits: 2 }), { ok: false, reason: "carrito" });
t("carrito con dos unidades", D(yes(9), { focusProductId: "p1", cartProductIds: ["p1"], cartUnits: 2 }), { ok: false, reason: "carrito" });
t("la IA dijo que no hay precio", D({ hasPrice: false, amount: 9, productId: "p1" }), { ok: false, reason: "sin_precio" });
t("monto cero", D(yes(0), { focusProductId: "p1" }), { ok: false, reason: "sin_precio" });
t("monto negativo", D(yes(-3), { focusProductId: "p1" }), { ok: false, reason: "sin_precio" });
t("lectura inválida", D(null, { focusProductId: "p1" }), { ok: false, reason: "sin_precio" });

// ---- El monto debe estar escrito en el mensaje (casos reales de la medición del 11-dic-2026)
t("«te lo dejo en 7»", A.amountWrittenIn("disculpa amigo.. dale, te lo dejo en 7.. yape o plin al 963337953", 7), true);
t("«9 soles»", A.amountWrittenIn("dale amigo.. te lo dejo en 9 soles", 9), true);
t("con decimales", A.amountWrittenIn("te queda en S/ 6.80", 6.8), true);
t("coma decimal", A.amountWrittenIn("te queda en 6,80", 6.8), true);
t("«me confirma por fa» no trae monto", A.amountWrittenIn("me confirma por fa", 7), false);
t("«ambos» no trae monto", A.amountWrittenIn("ambos", 6.8), false);
t("cupón de 30 % no es 7", A.amountWrittenIn("te dejo un descuento del 30% para cualquier otro pack.. pones DESCUENTO30", 7), false);
t("«71 gb» no es 7", A.amountWrittenIn("estan en el regalo de 71 gb", 7), false);
t("el teléfono no es un precio", A.amountWrittenIn("yape al 963337953", 9), false);
t("sin texto", A.amountWrittenIn(null, 9), false);
t("precio arrastrado de antes: no se guarda", D(yes(7), { focusProductId: "p1", messageText: "me confirma por fa" }), { ok: false, reason: "no_esta_en_el_mensaje" });
t("mismo precio ya guardado: no repite", D(yes(9), { focusProductId: "p1", current: { productId: "p1", amount: 9 } }), { ok: false, reason: "ya_guardado" });
t("precio nuevo distinto al guardado: manda el asesor", D(yes(9), { focusProductId: "p1", current: { productId: "p1", amount: 7 } }), { ok: true, productId: "p1", amount: 9 });
t("producto ya comprado (mensaje de entrega): no se guarda", D(yes(9), { focusProductId: "p1", purchasedProductIds: ["p1"] }), { ok: false, reason: "ya_comprado" });
t("compró otro producto: sí se guarda", D(yes(9), { focusProductId: "p1", purchasedProductIds: ["p2"] }), { ok: true, productId: "p1", amount: 9 });

// ---- Precio vigente para el panel y el Copiloto
t("sin oferta", A.specialPriceView({}), null);
t("oferta vacía", A.specialPriceView({ activeOffer: null }), null);
t("precio del asesor", A.specialPriceView({ activeOffer: { productId: "p1", priceText: "S/ 9.00", at: "2026-12-10T13:09:10.000Z", source: "asesor" } }), { productId: "p1", priceText: "S/ 9.00", amount: 9, source: "asesor", at: "2026-12-10T13:09:10.000Z" });
t("oferta de recordatorio antigua (sin origen)", A.specialPriceView({ activeOffer: { priceText: "S/ 7.00" } }).source, "reminder");
t("texto sin monto", A.specialPriceView({ activeOffer: { priceText: "gratis" } }), null);
t("resumen del chat", C.specialPriceOf({ activeOffer: { productId: "p1", priceText: "S/ 9.00", source: "manual", at: null } }), { productId: "p1", priceText: "S/ 9.00", source: "manual", at: null });
t("resumen sin oferta", C.specialPriceOf({}), null);

// ---- Lo que lee el agente según el origen
t("recordatorio: texto de siempre", P.personalOfferIntro("reminder"), "OFERTA ACTIVA PARA ESTE CLIENTE (se le ofreció por recordatorio — es PERSONAL, no aplica a otros)");
t("sin origen: texto de siempre", P.personalOfferIntro(undefined), P.personalOfferIntro("reminder"));
t("recordatorio: sin regla extra", P.personalOfferRule("reminder"), "");
for (const src of ["asesor", "manual", "copiloto"]) {
  t(src + ": dice que lo acordó una persona", /persona del equipo/.test(P.personalOfferIntro(src)), true);
  t(src + ": no se corrige", /NO lo corrijas/.test(P.personalOfferRule(src)), true);
}

// ---- Reintento de validación en segundo plano
const offer = (source) => ({ activeOffer: { productId: "p1", priceText: "S/ 9.00", source } });
t("sin precio especial: el monto guardado", S.recheckExpected({}, 10, false), 10);
t("sin monto guardado", S.recheckExpected({}, null, false), undefined);
t("oferta de recordatorio: el monto guardado", S.recheckExpected(offer("reminder"), 10, false), 10);
t("precio del asesor: se recalcula", S.recheckExpected(offer("asesor"), 10, false), undefined);
t("precio a mano: se recalcula", S.recheckExpected(offer("manual"), 10, false), undefined);
t("precio del Copiloto: se recalcula", S.recheckExpected(offer("copiloto"), 10, false), undefined);
t("pedido con saldo: manda el pedido", S.recheckExpected(offer("asesor"), 25, true), 25);

// ---- Copiloto: ver no pide confirmación, poner y quitar sí
t("ver es lectura", Perm.isReadCall("precio_especial_cliente", { phone: "51999" }), true);
t("poner es escritura", Perm.isReadCall("precio_especial_cliente", { phone: "51999", precio: 9 }), false);
t("quitar es escritura", Perm.isReadCall("precio_especial_cliente", { phone: "51999", quitar: true }), false);

console.log(`precio-asesor: ${ok} ok, ${bad} fallas`);
process.exit(bad ? 1 : 0);

// Guardia «cobro dado por texto»: el agente escribe el número de pago sin la herramienta.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const G = require(root + "/dist/src/modules/agent/payment-text-guard.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const methods = [{ method: "YAPE", number: "963337953", holder: "Irving Molano" }, { method: "PLIN", number: "963337953", holder: "Irving Molano" }];
const det = (agentText, customerText) => G.detectTextCharge({ agentText, customerText, methods })?.via ?? null;

// ---- Detección (pura)
t("caso real: número + captura", det("dale.. el numero para plin es 963337953, sale a nombre de irving molano.. me envias la captura por fa", "Ok mándame tu juenro para plinear"), "captura");
t("(a) sola: titular + captura, el cliente no dijo nada de pagar", det("sale a nombre de Irving Molano, me pasas el voucher", "y trae cumbia?"), "captura");
t("(b) sola: número sin captura, el cliente quiere pagar", det("yape o plin al 963337953", "lo quiero"), "intencion");
t("(b): «pásame el número»", det("el yape es 963 337 953", "pasame el numero"), "intencion");
t("(b): «cómo pago»", det("puedes yapear al 963337953", "¿Cómo pago?"), "intencion");
t("(b): «cuánto es»", det("son 10 soles, al 963337953", "cuánto es"), "intencion");
t("(b): «sí» con tilde y mayúscula", det("yape al 963337953", "Sí"), "intencion");
t("cierre en respuesta de info: no dispara", det("son full hd y algunos en 4k.. te animas? yape o plin al 963337953", "Los loops que resolución son?"), null);
t("sin dato de pago: no dispara aunque pida captura", det("me envias la captura por fa", "ok"), null);
t("otro número: no dispara", det("escríbeme al 999888777, me envias la captura", "ok"), null);
t("número con espacios y guiones", det("yapea al 963-337-953 y me mandas la captura", ""), "captura");
t("número con código de país pegado", det("yape al +51963337953, me envias el comprobante", ""), "captura");
t("titular con tildes y mayúsculas", G.mentionsPaymentData("sale a nombre de IRVÍNG MOLÁNO", methods), true);
t("«ok» dentro de otra palabra no es intención", G.showsPayIntent("que tal broker, tienes tokens?"), false);
t("«si» dentro de otra palabra no es intención", G.showsPayIntent("música de casino"), false);
t("«yape» es intención", G.showsPayIntent("tienes yape?"), true);
t("pregunta de info no es intención", G.showsPayIntent("qué géneros trae el pack?"), false);
t("sin métodos configurados: no dispara", G.detectTextCharge({ agentText: "yape al 963337953, me envias la captura", customerText: "ok", methods: [] }), null);

// ---- Guardia sobre el turno
const mk = (over = {}) => ({
  conversationId: "v1",
  simulate: false,
  config: { products: [{ id: "p1", name: "Pack", price: "10", priceText: "S/ 10" }], payment: { methods } },
  state: { selectedProductId: "p1", followupPostponed: { until: "x" } },
  turnLog: [],
  ...over,
});
const TEXT = "dale.. el numero para plin es 963337953.. me envias la captura por fa";
let c = mk();
t("dispara: devuelve true", G.paymentTextGuard(c, TEXT, "ok"), true);
t("dispara: el chat queda esperando pago", [c.state.status, typeof c.state.lastPaymentPromptAt, c.state.followupPostponed], ["ESPERANDO_PAGO", "string", null]);
t("dispara: marca en el registro del turno", /^cobro registrado por el sistema .*pidió la captura\)$/.test(c.guardEvents[0]), true);
c = mk();
G.paymentTextGuard(c, "yape o plin al 963337953", "lo quiero");
t("dispara por intención: la marca lo dice", /el cliente quiso pagar\)$/.test(c.guardEvents[0]), true);

const noFire = (name, ctx, text = TEXT, customer = "ok") => { const before = ctx.state.status; t(name, [G.paymentTextGuard(ctx, text, customer), ctx.state.status, ctx.guardEvents ?? null], [false, before, null]); };
noFire("turno de presentación: no cuenta", mk({ presentedThisTurn: ["p1"] }));
noFire("la herramienta ya se llamó: no cuenta", mk({ turnLog: [{ tool: "enviar_metodos_pago", ok: true }] }));
noFire("la herramienta falló en el turno: tampoco", mk({ turnLog: [{ tool: "enviar_metodos_pago", ok: false }] }));
noFire("chat ya esperando pago: no se toca", mk({ state: { selectedProductId: "p1", status: "ESPERANDO_PAGO" } }));
noFire("chat con comprobante en validación: no se toca", mk({ state: { selectedProductId: "p1", status: "ESPERANDO_VALIDACION" } }));
noFire("chat entregado: no se toca", mk({ state: { selectedProductId: "p1", status: "ENTREGADO" } }));
noFire("chat con asesor: no se toca", mk({ state: { selectedProductId: "p1", status: "ASESOR_HUMANO" } }));
noFire("producto ya comprado: no se toca", mk({ state: { selectedProductId: "p1", purchasedProductIds: ["p1"] } }));
noFire("sin producto en foco: no se toca", mk({ state: {} }));
noFire("producto sin precio: no se toca", mk({ config: { products: [{ id: "p1", name: "Pack", price: "" }], payment: { methods } } }));
noFire("simulador: no se toca", mk({ simulate: true }));
noFire("cierre sin captura ni intención: no se toca", mk(), "son full hd.. te animas? yape o plin al 963337953", "que resolución son?");
// Posposición pedida en este mismo turno: se respeta.
c = mk({ postponedThisTurn: true });
G.paymentTextGuard(c, TEXT, "ok, pago el sábado");
t("posposición del mismo turno se conserva", [c.state.status, c.state.followupPostponed], ["ESPERANDO_PAGO", { until: "x" }]);
t("nunca lanza con datos rotos", G.paymentTextGuard({ state: null }, TEXT, "ok"), false);

console.log(`cobro por texto: ${ok} ok, ${bad} fallas`);
process.exit(bad ? 1 : 0);

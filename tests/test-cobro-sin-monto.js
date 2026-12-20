// Cobro sin producto ni monto: nunca sale un «son S/ 0.00» (pasó en prod el 11-dic-2026).
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const T = require(root + "/dist/src/modules/agent/agent-tools.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
t("monto normal", T.chargeAmountOk(10), true);
t("monto con decimales", T.chargeAmountOk(6.8), true);
t("cero", T.chargeAmountOk(0), false);
t("negativo", T.chargeAmountOk(-5), false);
t("no es número", T.chargeAmountOk(NaN), false);
t("sin monto", T.chargeAmountOk(undefined), false);
t("nulo", T.chargeAmountOk(null), false);
t("infinito", T.chargeAmountOk(Infinity), false);
t("la nota dice que no se envió nada", /NO se envió nada al cliente/.test(T.NO_PRODUCT_TO_CHARGE), true);
t("la nota manda a dejar el producto en foco", /buscar_producto/.test(T.NO_PRODUCT_TO_CHARGE) && /enviar_metodos_pago/.test(T.NO_PRODUCT_TO_CHARGE), true);
t("la nota prohíbe escribir el cobro a mano", /No escribas el monto/.test(T.NO_PRODUCT_TO_CHARGE), true);
console.log(`cobro-sin-monto: ${ok} ok, ${bad} fallas`);
process.exit(bad ? 1 : 0);

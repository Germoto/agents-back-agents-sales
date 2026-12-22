process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const base = process.argv[2] + "/dist/src/";
const P = require(base + "modules/agent/payment-amount.js");
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), JSON.stringify(want)); } };

// --- monto alterno con el que buscar el pago (precio vigente 7)
t("paga 8: se busca por 8", P.paidAmountToSearch(7, 8), 8);
t("paga 7: no hay otro monto que probar", P.paidAmountToSearch(7, 7), null);
t("paga 12 (precio normal con oferta de 7)", P.paidAmountToSearch(7, 12), 12);
t("paga 7.50", P.paidAmountToSearch(7, 7.5), 7.5);
t("paga 6.95: dentro de la tolerancia", P.paidAmountToSearch(7, 6.95), 6.95);
t("paga 6.90: justo en la tolerancia", P.paidAmountToSearch(7, 6.9), 6.9);
t("paga 6.89: fuera de la tolerancia", P.paidAmountToSearch(7, 6.89), null);
t("paga 6: no se busca", P.paidAmountToSearch(7, 6), null);
t("sin captura", [P.paidAmountToSearch(7, undefined), P.paidAmountToSearch(7, null)], [null, null]);
t("sin precio conocido", [P.paidAmountToSearch(undefined, 8), P.paidAmountToSearch(0, 8)], [null, null]);
t("montos inválidos", [P.paidAmountToSearch(7, NaN), P.paidAmountToSearch(7, -3), P.paidAmountToSearch(NaN, 8)], [null, null, null]);
t("redondea a céntimos", P.paidAmountToSearch(19.99, 20.004), 20);
t("carrito de 49.90 con pago de 50", P.paidAmountToSearch(49.9, 50), 50);

// --- pagó de menos (lo único que sigue yendo a asesor)
t("6 contra 7", P.isUnderpaid(7, 6), true);
t("6.89 contra 7", P.isUnderpaid(7, 6.89), true);
t("6.90 contra 7 se perdona", P.isUnderpaid(7, 6.9), false);
t("7 contra 7", P.isUnderpaid(7, 7), false);
t("8 contra 7 no es pago menor", P.isUnderpaid(7, 8), false);
t("12 contra 7 no es pago menor", P.isUnderpaid(7, 12), false);
t("sin captura o sin precio no acusa", [P.isUnderpaid(7, undefined), P.isUnderpaid(undefined, 6), P.isUnderpaid(0, 6)], [false, false, false]);
t("tolerancia", P.PAY_TOLERANCE, 0.1);

console.log(`pago de más: ${ok} ok, ${bad} fallas`);
process.exit(bad ? 1 : 0);

process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const E = require(process.argv[2] + "/dist/src/modules/orders/external-order.service.js");
const M = require(process.argv[2] + "/dist/src/modules/orders/order-money.js");
const T = require(process.argv[2] + "/dist/src/modules/agent/agent-tools.js");
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), JSON.stringify(want)); } };
// montos
t("monto número", E.amountOf("80"), 80);
t("monto decimal", E.amountOf("80.50"), 80.5);
t("monto coma decimal", E.amountOf("80,50"), 80.5);
t("monto con símbolo", E.amountOf("S/ 1,250.00"), 1250);
t("monto vacío", E.amountOf(""), null);
t("monto texto", E.amountOf("gratis"), null);
// plan
const now = new Date("2026-12-05T15:00:00Z");
const resp = { reserva: { codigo: "R7K2M9", total: 80, adelanto: "30.00", moneda: "PEN", cancha: "Cancha 2", cuando: "sáb 5 dic 8:00 pm", venceEn: "2026-12-05T15:30:00Z" } };
const cfg = { productId: "c1b7ac44-d939-4730-8a9e-0d2eafe685fb", total: "reserva.total", adelanto: "reserva.adelanto", moneda: "reserva.moneda", referenciaExterna: "reserva.codigo", venceEn: "reserva.venceEn", descripcion: "Reserva {{r.reserva.codigo}} · {{ r.reserva.cancha }} · {{r.reserva.cuando}}" };
let p = E.planExternalOrder(cfg, resp, "PEN", now);
t("plan ok", p.ok, true);
t("plan montos", [p.plan.total, p.plan.advance], [80, 30]);
t("plan ref", p.plan.externalRef, "R7K2M9");
t("plan vence", p.plan.expiresAt.toISOString(), "2026-12-05T15:30:00.000Z");
t("plan descripción", p.plan.description, "Reserva R7K2M9 · Cancha 2 · sáb 5 dic 8:00 pm");
t("otra moneda", E.planExternalOrder(cfg, resp, "USD", now).ok, false);
t("moneda en minúscula igual", E.planExternalOrder(cfg, { reserva: { ...resp.reserva, moneda: "pen" } }, "PEN", now).ok, true);
t("sin monto", E.planExternalOrder(cfg, { reserva: {} }, "PEN", now).ok, false);
t("monto cero", E.planExternalOrder(cfg, { reserva: { total: 0 } }, "PEN", now).ok, false);
p = E.planExternalOrder(cfg, { reserva: { total: 50, adelanto: 90 } }, "PEN", now);
t("adelanto mayor al total se limita", p.plan.advance, 50);
p = E.planExternalOrder({ productId: cfg.productId, total: "total" }, { total: "45" }, "PEN", now);
t("mínimo: solo total", [p.plan.total, p.plan.advance, p.plan.externalRef, p.plan.expiresAt, p.plan.description], [45, 0, null, null, ""]);
p = E.planExternalOrder(cfg, { reserva: { ...resp.reserva, venceEn: "2026-12-05T14:00:00Z" } }, "PEN", now);
t("vencimiento pasado se ignora", p.plan.expiresAt, null);
p = E.planExternalOrder(cfg, { reserva: { ...resp.reserva, venceEn: "pronto" } }, "PEN", now);
t("vencimiento ilegible se ignora", p.plan.expiresAt, null);
// configuración
t("config válida", !!E.asCreateOrderConfig(cfg), true);
t("config sin producto", E.asCreateOrderConfig({ total: "a" }), null);
t("config vacía", E.asCreateOrderConfig(null), null);
t("esquema acepta null", E.createOrderSchema.safeParse(null).success, true);
t("esquema ruta mala", E.createOrderSchema.safeParse({ productId: cfg.productId, total: "a b" }).success, false);
// el cobro: adelanto primero, luego saldo (la lógica de siempre)
let m = M.moneyOf({ totalAmount: 80, advanceAmount: 30, paidAmount: 0 });
t("cobra adelanto", [m.phase, m.now, m.balance], ["ADELANTO", 30, 80]);
m = M.moneyOf({ totalAmount: 80, advanceAmount: 30, paidAmount: 30 });
t("luego saldo", [m.phase, m.now], ["SALDO", 50]);
m = M.moneyOf({ totalAmount: 45, advanceAmount: 0, paidAmount: 0 });
t("sin adelanto cobra el total", [m.phase, m.now], ["SALDO", 45]);
t("acepta el adelanto exacto", M.acceptsAmount(M.moneyOf({ totalAmount: 80, advanceAmount: 30, paidAmount: 0 }), 30), true);
t("rechaza menos del adelanto", M.acceptsAmount(M.moneyOf({ totalAmount: 80, advanceAmount: 30, paidAmount: 0 }), 20), false);
t("pedido de siempre sin montos", M.moneyOf({ totalAmount: null, advanceAmount: null, paidAmount: null }), null);
// compuerta: un negocio sin la opción no entra al camino nuevo
t("sin acciones", T.externalOrdersEnabled({}), false);
t("acciones sin crear pedido", T.externalOrdersEnabled({ httpActions: [{ toolName: "accion_x", params: [] }, { toolName: "accion_y", params: [], createOrder: null }] }), false);
t("con crear pedido", T.externalOrdersEnabled({ httpActions: [{ toolName: "accion_x", params: [], createOrder: cfg }] }), true);
console.log(`${ok} OK, ${bad} fallas`); process.exit(bad ? 1 : 0);

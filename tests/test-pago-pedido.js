process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const base = process.argv[2] + "/dist/src/";
const T = require(base + "modules/orders/payment-target.js");
const M = require(base + "modules/orders/order-money.js");
const F = require(base + "modules/outgoing-webhooks/payment-failure-alert.js");
const X = require(base + "modules/orders/external-order.service.js");
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), JSON.stringify(want)); } };
const now = new Date("2026-12-03T15:00:00Z"), ago = (min) => new Date(now.getTime() - min * 60_000);
const cand = (id, minsAgo, total, x = {}) => ({ id, orderCode: "PED-" + id, status: x.reopen ? "CANCELADO" : "PENDIENTE_PAGO", externalRef: "R-" + id, external: true, createdAt: ago(minsAgo), money: M.moneyOf({ totalAmount: total, advanceAmount: x.advance ?? null, paidAmount: x.paid ?? 0 }), reopen: !!x.reopen });
const pick = (list, o) => { const r = T.pickPaymentOrder(list, o); return r.tipo === "UNO" ? r.pedido.id : r.tipo; };

// --- elección del pedido
t("sin candidatos", pick([], {}), "NINGUNO");
t("un candidato", pick([cand("A", 10, 100)], {}), "A");
t("un candidato vencido hace poco", pick([cand("A", 10, 100, { reopen: true })], {}), "A");
const nuevoVencido = cand("NUEVO", 30, 80, { reopen: true }), viejo = cand("VIEJO", 3000, 80);
t("caso real: el chat cobraba el reciente vencido", pick([viejo, nuevoVencido], { hintOrderId: "NUEVO", amount: 80 }), "NUEVO");
t("caso real sin pista y mismo monto: no se adivina", pick([viejo, nuevoVencido], { amount: 80 }), "AMBIGUO");
t("sin pista ni monto: no se adivina", pick([viejo, nuevoVencido], {}), "AMBIGUO");
const a100 = cand("A", 5, 100), b40 = cand("B", 500, 40);
t("el monto calza solo con el reciente", pick([b40, a100], { amount: 100 }), "A");
t("el monto calza solo con el viejo: no se adivina", pick([b40, a100], { amount: 40 }), "AMBIGUO");
t("el monto no calza con ninguno", pick([b40, cand("A", 5, 30)], { amount: 999 }), "AMBIGUO");
t("la pista manda sobre el monto", pick([b40, a100], { hintOrderId: "B", amount: 100 }), "B");
t("pista que no es candidato se ignora", pick([b40, a100], { hintOrderId: "ZZZ", amount: 100 }), "A");
t("adelanto: calza desde el mínimo", pick([cand("V", 900, 500), cand("N", 5, 200, { advance: 50 })], { amount: 50 }), "AMBIGUO");
t("adelanto del reciente que no cabe en otro", pick([cand("V", 900, 20), cand("N", 5, 200, { advance: 50 })], { amount: 50 }), "N");
const amb = T.pickPaymentOrder([viejo, nuevoVencido], {});
t("ambiguo lista del más reciente al más viejo", amb.candidatos.map((c) => c.id), ["NUEVO", "VIEJO"]);
t("texto para el dueño", /PED-NUEVO \(ref\. R-NUEVO\): vencido hace poco, S\/ 80\.00 por cobrar · PED-VIEJO/.test(T.candidatesText(amb.candidatos, "S/")), true);

// --- pago tardío
const late = (x) => T.isLateExpired({ status: "CANCELADO", external: true, paid: 0, expiredAt: ago(30), windowMin: 120, ...x }, now);
t("vencido hace 30 min con plazo 120", late({}), true);
t("justo en el límite", late({ expiredAt: ago(120) }), true);
t("fuera de plazo", late({ expiredAt: ago(121) }), false);
t("plazo 0 lo desactiva", late({ windowMin: 0 }), false);
t("con algún pago no cuenta", late({ paid: 10 }), false);
t("cancelado a mano (sin marca de vencimiento)", late({ expiredAt: null }), false);
t("pedido no externo", late({ external: false }), false);
t("pedido que no está cancelado", late({ status: "PENDIENTE_PAGO" }), false);
t("vencimiento en el futuro no cuenta", late({ expiredAt: new Date(now.getTime() + 60_000) }), false);
t("plazo por defecto", [T.lateWindowMin(null), T.lateWindowMin({}), T.lateWindowMin({ pagoTardioMin: null })], [120, 120, 120]);
t("plazo configurado", [T.lateWindowMin({ pagoTardioMin: 30 }), T.lateWindowMin({ pagoTardioMin: 0 }), T.lateWindowMin({ pagoTardioMin: "45" })], [30, 0, 45]);
t("plazo inválido vuelve al de por defecto", [T.lateWindowMin({ pagoTardioMin: -5 }), T.lateWindowMin({ pagoTardioMin: "x" })], [120, 120]);
t("plazo con tope de 7 días", T.lateWindowMin({ pagoTardioMin: 999999 }), 10080);
const cfg = (x) => X.createOrderSchema.safeParse({ productId: "11111111-1111-4111-8111-111111111111", total: "reserva.total", ...x });
t("crear pedido sin plazo sigue siendo válido", cfg({}).success, true);
t("crear pedido con plazo", cfg({ pagoTardioMin: 60 }).data.pagoTardioMin, 60);
t("plazo negativo se rechaza", cfg({ pagoTardioMin: -1 }).success, false);
t("plazo con decimales se rechaza", cfg({ pagoTardioMin: 1.5 }).success, false);
t("la configuración guardada conserva el plazo", X.asCreateOrderConfig({ productId: "11111111-1111-4111-8111-111111111111", total: "a", pagoTardioMin: 15 }).pagoTardioMin, 15);

// --- aviso por fallo tras un pago
const al = (x) => F.shouldAlertPaymentFailure({ ok: false, isAction: true, attempts: 1, manual: false, event: "comprobante.aprobado", payload: {}, ...x });
t("primer intento fallido de una acción", al({}), true);
t("si respondió bien no avisa", al({ ok: true }), false);
t("reintento no avisa de nuevo", al({ attempts: 2 }), false);
t("reenvío manual no avisa", al({ manual: true }), false);
t("webhook de URL no avisa", al({ isAction: false }), false);
t("pago por Mercado Pago", al({ event: "pago.mercadopago_aprobado" }), true);
t("pedido que pasa a pagado", al({ event: "pedido.estado_cambiado", payload: { datos: { estadoNuevo: "PAGADO" } } }), true);
t("pedido que pasa a cancelado no es un pago", al({ event: "pedido.estado_cambiado", payload: { datos: { estadoNuevo: "CANCELADO" } } }), false);
t("cambio de estado sin datos", al({ event: "pedido.estado_cambiado" }), false);
t("comprobante rechazado no es un pago", al({ event: "comprobante.rechazado" }), false);
t("cliente nuevo no es un pago", al({ event: "cliente.nuevo" }), false);

console.log(`Pago de pedidos: ${ok} OK, ${bad} fallas`); process.exit(bad ? 1 : 0);

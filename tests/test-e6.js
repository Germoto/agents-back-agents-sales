process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const crypto = require("crypto");
const W = require(process.argv[2] + "/dist/src/modules/outgoing-webhooks/outgoing-webhooks.service.js");
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), JSON.stringify(want)); } };
// firma: el receptor la recalcula igual
const body = JSON.stringify({ evento: "comprobante.aprobado", id: "e1" });
const sig = W.signPayload("whsec_abc", body, 1796140000);
const expected = crypto.createHmac("sha256", "whsec_abc").update(`1796140000.${body}`).digest("hex");
t("firma formato", sig, `t=1796140000,v1=${expected}`);
t("firma cambia con el cuerpo", sig !== W.signPayload("whsec_abc", body + " ", 1796140000), true);
t("firma cambia con el secreto", sig !== W.signPayload("whsec_otro", body, 1796140000), true);
t("firma cambia con el tiempo", sig !== W.signPayload("whsec_abc", body, 1796140001), true);
t("secreto nuevo", /^whsec_[0-9a-f]{48}$/.test(W.newWebhookSecret()), true);
t("secretos distintos", W.newWebhookSecret() !== W.newWebhookSecret(), true);
// estado del pedido en palabras
t("pagado", W.orderEventState("PAGADO"), "pagado");
t("cancelado", W.orderEventState("CANCELADO", "El cliente desistió"), "cancelado");
t("vencido", W.orderEventState("CANCELADO", "Venció sin pago"), "vencido");
t("entregado", W.orderEventState("ENTREGADO"), "entregado");
t("otro", W.orderEventState("LISTO_PARA_RECOGER"), "listo_para_recoger");
// reintentos
t("red caída reintenta", W.isRetryable(null), true);
t("500 reintenta", W.isRetryable(503), true);
t("429 reintenta", W.isRetryable(429), true);
t("408 reintenta", W.isRetryable(408), true);
t("404 no", W.isRetryable(404), false);
t("401 no", W.isRetryable(401), false);
t("esperas", W.RETRY_DELAYS_MS.map((m) => m / 60000), [1, 5, 30, 120]);
// variables para una acción
const v = W.eventVars({ id: "ev-1", evento: "comprobante.aprobado", fecha: "2026-12-05T20:00:00Z", negocioId: "n1", referenciaExterna: "R7K2M9", cliente: { id: "c1", nombre: "Ana", telefonoE164: "+51999888777" }, pedido: { codigo: "PED-1", referenciaExterna: "R7K2M9", total: 80, pagado: 30, saldo: 50 }, comprobante: { monto: "30.00", operacion: "123456" } });
t("var referencia", v["pedido.referenciaExterna"], "R7K2M9");
t("var raíz", [v.evento, v.eventoId, v.referenciaExterna], ["comprobante.aprobado", "ev-1", "R7K2M9"]);
t("var cliente", v["cliente.telefonoE164"], "+51999888777");
t("var montos", [v["pedido.total"], v["pedido.saldo"], v["comprobante.monto"]], ["80", "50", "30.00"]);
t("sin id suelto que pise variables", v.id, undefined);
// eventos disponibles
t("eventos", W.WEBHOOK_EVENTS.length, 7);
// anti-bucle: fuera de una entrega no está marcado
t("fuera de entrega", W.isInsideEventDelivery(), false);
console.log(`${ok} OK, ${bad} fallas`); process.exit(bad ? 1 : 0);

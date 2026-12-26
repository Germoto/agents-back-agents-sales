// Tienda web: Yape con código de aprobación por Mercado Pago (token, cobro, rechazo y respaldo).
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const S = require(root + "/dist/src/modules/storefront/storefront.service.js");
const X = require(root + "/dist/src/modules/storefront/storefront-sales.js");
const MP = require(root + "/dist/src/lib/mercadopago-client.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };

(async () => {
  // ---------- datos del comprador
  t("celular y código limpios", S.yapeInput({ phone: "980 742 446", otp: "12 34 56" }), { phone: "980742446", otp: "123456" });
  t("con +51 se le quita el código de país", S.yapeInput({ phone: "+51 980742446", otp: "123456" }), { phone: "980742446", otp: "123456" });
  t("celular que no es de Perú o código corto: no vale", [S.yapeInput({ phone: "480742446", otp: "123456" }), S.yapeInput({ phone: "980742446", otp: "12345" }), S.yapeInput({ phone: "", otp: "" }), S.yapeInput(null)], [null, null, null, null]);

  // ---------- interruptor apagado por defecto
  t("apagado por defecto", [X.salesSettingsOf({}).yapeMercadoPago, X.salesSettingsOf({ yapeMercadoPago: true }).yapeMercadoPago, X.salesSettingsOf({ yapeMercadoPago: "si" }).yapeMercadoPago], [false, true, false]);

  // ---------- qué métodos ve el comprador
  const manual = [{ method: "Yape", number: "999", holder: "A" }, { method: "Plin", number: "888", holder: "A" }];
  t("apagado: todo como siempre", S.publicPaymentMethods({ mercadoPago: true, manual, yapeMp: false }), { mercadoPago: true, manual, yapeMp: false, manualRespaldo: [] });
  const on = S.publicPaymentMethods({ mercadoPago: true, manual, yapeMp: true });
  t("métodos separados: el Yape al número sale y queda de respaldo; Plin sigue", [on.yapeMp, on.manual.map((m) => m.method), on.manualRespaldo.map((m) => m.method)], [true, ["Plin"], ["Yape"]]);
  const combo = S.publicPaymentMethods({ mercadoPago: true, manual: [{ method: "Yape / Plin", number: "999", holder: "A" }], yapeMp: true });
  t("un solo método «Yape / Plin»: sigue visible para Plin y otras billeteras", [combo.manual.map((m) => m.method), combo.manualRespaldo.length], [["Yape / Plin"], 0]);
  const mix = S.publicPaymentMethods({ mercadoPago: true, manual: [{ method: "Yape", number: "1", holder: "A" }, { method: "Transferencia BCP", number: "2", holder: "A" }], yapeMp: true });
  t("otros métodos (transferencia) siguen visibles", [mix.manual.map((m) => m.method), mix.manualRespaldo.map((m) => m.method)], [["Transferencia BCP"], ["Yape"]]);
  t("quien paga con Yape desde «otra billetera» confirma con su código", [S.confirmPaymentProblem({ method: "YAPE", securityCode: "934", hasFile: false }), S.confirmPaymentProblem({ method: "PLIN", payerName: "Juan Pérez", hasFile: false })], [null, null]);

  // ---------- mensajes de rechazo
  t("código vencido o incorrecto", /código de aprobación/.test(MP.yapeRejectionText("cc_rejected_bad_filled_security_code")), true);
  t("sin saldo", /saldo/.test(MP.yapeRejectionText("cc_rejected_insufficient_amount")), true);
  t("compras por internet apagadas", /compras por internet/.test(MP.yapeRejectionText("cc_rejected_card_type_not_allowed")), true);
  t("motivo desconocido: mensaje general", [MP.yapeRejectionText("otro"), MP.yapeRejectionText(null)].every((m) => /no aprobó el pago/.test(m)), true);

  // ---------- llamadas a Mercado Pago
  const calls = []; let reply = () => ({ ok: true, status: 200, text: async () => JSON.stringify({ id: "tok-1" }) });
  const realFetch = global.fetch; global.fetch = async (url, init) => { calls.push({ url, init }); return reply(); };
  t("token: con la clave pública, celular, código y requestId", [await MP.mpCreateYapeToken("PK-1", { phone: "980742446", otp: "123456", requestId: "req-1" }), calls[0].url, JSON.parse(calls[0].init.body), calls[0].init.headers.Authorization], ["tok-1", "https://api.mercadopago.com/platforms/pci/yape/v1/payment?public_key=PK-1", { phoneNumber: "980742446", otp: "123456", requestId: "req-1" }, undefined]);
  reply = () => ({ ok: true, status: 201, text: async () => JSON.stringify({ id: 77, status: "approved", status_detail: "accredited", transaction_amount: 29.9 }) });
  const pay = await MP.mpCreateYapePayment("AT-1", { token: "tok-1", amount: 29.9, description: "Pack DJ", email: "a@b.pe", externalReference: "{\"storeOrderId\":\"o1\"}", notificationUrl: "https://n", idempotencyKey: "o1:123456" });
  const body = JSON.parse(calls[1].init.body);
  t("cobro: yape, una cuota, monto, correo y llave de idempotencia", [pay.status, calls[1].url, body.payment_method_id, body.installments, body.transaction_amount, body.payer.email, body.token, body.external_reference, calls[1].init.headers["X-Idempotency-Key"], calls[1].init.headers.Authorization], ["approved", "https://api.mercadopago.com/v1/payments", "yape", 1, 29.9, "a@b.pe", "tok-1", "{\"storeOrderId\":\"o1\"}", "o1:123456", "Bearer AT-1"]);
  const kind = async (r) => { reply = r; try { await MP.mpCreateYapeToken("PK", { phone: "9", otp: "1", requestId: "r" }); return "ok"; } catch (e) { return e instanceof MP.MpYapeError ? e.kind : "otro"; } };
  t("400 de Mercado Pago: datos del comprador", await kind(() => ({ ok: false, status: 400, text: async () => JSON.stringify({ message: "invalid otp" }) })), "input");
  t("500 o 429: no disponible (respaldo)", [await kind(() => ({ ok: false, status: 500, text: async () => "" })), await kind(() => ({ ok: false, status: 429, text: async () => "" }))], ["unavailable", "unavailable"]);
  t("401 (credenciales del negocio): no disponible, no culpa al comprador", await kind(() => ({ ok: false, status: 401, text: async () => "" })), "unavailable");
  t("sin red: no disponible", await kind(() => { throw new Error("ECONNRESET"); }), "unavailable");
  t("respuesta sin token: no disponible", await kind(() => ({ ok: true, status: 200, text: async () => "{}" })), "unavailable");
  global.fetch = realFetch;
  // ---------- detalle de Mercado Pago para el diagnóstico
  const realFetch2 = global.fetch;
  const fail = async (r, fn) => { global.fetch = async () => r(); try { await fn(); return null; } catch (e) { return [e.kind, e.step, e.httpStatus, e.message]; } };
  t("el error dice en qué paso falló, el HTTP y el mensaje", await fail(() => ({ ok: false, status: 401, text: async () => JSON.stringify({ message: "Unauthorized use of live credentials", cause: [{ code: 7, description: "x" }] }) }), () => MP.mpCreateYapePayment("AT", { token: "t", amount: 10, description: "d", email: "a@b.pe", externalReference: "r", idempotencyKey: "k" })), ["unavailable", "pago", 401, "Unauthorized use of live credentials [7 x]"]);
  t("fallo del token: paso token", (await fail(() => ({ ok: false, status: 400, text: async () => JSON.stringify({ message: "invalid otp" }) }), () => MP.mpCreateYapeToken("PK", { phone: "9", otp: "1", requestId: "r" }))).slice(0, 3), ["input", "token", 400]);
  global.fetch = realFetch2;
  t("texto para el panel: paso, HTTP y mensaje del último intento", S.yapeAttemptText({ yapeAttempts: [{ resultado: "datos", paso: "token", http: 400, mensaje: "viejo" }, { resultado: "no_disponible", paso: "pago", http: 401, mensaje: "Unauthorized use of live credentials" }] }), "Mercado Pago no aceptó la solicitud (al crear el pago, HTTP 401): Unauthorized use of live credentials");
  t("rechazo de Yape y sin respuesta", [S.yapeAttemptText({ yapeAttempts: [{ resultado: "rechazado", paso: "pago", http: 201, mensaje: "rejected: cc_rejected_insufficient_amount" }] }), S.yapeAttemptText({ yapeAttempts: [{ resultado: "no_disponible", paso: "token", http: 0, mensaje: "ECONNRESET" }] })], ["Yape rechazó el cobro (al crear el pago, HTTP 201): rejected: cc_rejected_insufficient_amount", "Mercado Pago no aceptó la solicitud (al crear el token, sin respuesta): ECONNRESET"]);
  t("sin intentos: nada", [S.yapeAttemptText({}), S.yapeAttemptText(null), S.yapeAttemptText({ yapeAttempts: [] })], [null, null, null]);
  t("códigos que lee la tienda", [S.YAPE_REJECTED, S.YAPE_UNAVAILABLE], ["YAPE_REJECTED", "YAPE_UNAVAILABLE"]);

  console.log(`tienda yape: ${ok} ok, ${bad} fallas`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

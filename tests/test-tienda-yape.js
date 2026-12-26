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
  const pay = await MP.mpCreateYapePayment("AT-1", { token: "tok-1", amount: 29.9, description: "Pack DJ", buyer: { email: "a@b.pe" }, items: [], category: "others", externalReference: "{\"storeOrderId\":\"o1\"}", notificationUrl: "https://n", idempotencyKey: "o1:123456" });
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
  t("el error dice en qué paso falló, el HTTP y el mensaje", await fail(() => ({ ok: false, status: 401, text: async () => JSON.stringify({ message: "Unauthorized use of live credentials", cause: [{ code: 7, description: "x" }] }) }), () => MP.mpCreateYapePayment("AT", { token: "t", amount: 10, description: "d", buyer: { email: "a@b.pe" }, items: [], category: "others", externalReference: "r", idempotencyKey: "k" })), ["unavailable", "pago", 401, "Unauthorized use of live credentials [7 x]"]);
  t("fallo del token: paso token", (await fail(() => ({ ok: false, status: 400, text: async () => JSON.stringify({ message: "invalid otp" }) }), () => MP.mpCreateYapeToken("PK", { phone: "9", otp: "1", requestId: "r" }))).slice(0, 3), ["input", "token", 400]);
  global.fetch = realFetch2;
  t("texto para el panel: medio, motivo, paso, HTTP y mensaje del último intento", S.yapeAttemptText({ yapeAttempts: [{ resultado: "datos", paso: "token", http: 400, mensaje: "viejo" }, { resultado: "no_disponible", paso: "pago", http: 401, mensaje: "Unauthorized use of live credentials" }] }), "Yape: las credenciales de Mercado Pago no fueron aceptadas (al crear el pago, HTTP 401): Unauthorized use of live credentials");
  t("rechazo por riesgo en palabras simples", S.yapeAttemptText({ payAttempts: [{ medio: "yape", resultado: "riesgo", paso: "pago", http: 201, mensaje: "rejected: cc_rejected_high_risk", detalle: "cc_rejected_high_risk" }] }), "Yape: Mercado Pago lo marcó como riesgo (al crear el pago, HTTP 201): rejected: cc_rejected_high_risk");
  t("intento antiguo sin detalle: lo saca del mensaje", S.payAttemptsView({ yapeAttempts: [{ at: "2027-01-01T10:00:00Z", resultado: "rechazado", paso: "pago", http: 201, mensaje: "rejected: cc_rejected_insufficient_amount" }] }), [{ fecha: "2027-01-01T10:00:00Z", medio: "Yape", resultado: "rechazado", motivo: "sin saldo o límite suficiente", detalle: null }]);
  t("lista de intentos: viejos y nuevos, Yape y tarjeta", S.payAttemptsView({ yapeAttempts: [{ at: "a", resultado: "no_disponible", paso: "token", http: 0, mensaje: "ECONNRESET" }], payAttempts: [{ at: "b", medio: "tarjeta", resultado: "riesgo", paso: "pago", http: 201, mensaje: "rejected: cc_rejected_high_risk", detalle: "cc_rejected_high_risk" }] }).map((x) => [x.medio, x.resultado, x.motivo, x.detalle]), [["Yape", "sin respuesta", "Mercado Pago no respondió", null], ["Tarjeta", "rechazado por riesgo", "Mercado Pago lo marcó como riesgo", "cc_rejected_high_risk"]]);
  t("sin intentos: nada", [S.yapeAttemptText({}), S.yapeAttemptText(null), S.payAttemptsView({})], [null, null, []]);

  // ---------- riesgo: un solo intento
  t("riesgo = high_risk o blacklist", [MP.isRiskRejection("cc_rejected_high_risk"), MP.isRiskRejection("cc_rejected_blacklist"), MP.isRiskRejection("cc_rejected_insufficient_amount"), MP.isRiskRejection(null)], [true, true, false, false]);
  t("código nuevo para el rechazo por riesgo", [S.YAPE_RISK, S.CARD_RISK, S.CARD_REJECTED, S.CARD_UNAVAILABLE], ["YAPE_RISK", "CARD_RISK", "CARD_REJECTED", "CARD_UNAVAILABLE"]);

  // ---------- datos que mejoran la aprobación
  t("nombre y apellido", [MP.splitBuyerName("Juan Pérez"), MP.splitBuyerName("Juan Carlos Pérez García"), MP.splitBuyerName("Ana"), MP.splitBuyerName("")], [{ first: "Juan", last: "Pérez" }, { first: "Juan Carlos", last: "Pérez García" }, { first: "Ana", last: "" }, { first: "", last: "" }]);
  t("teléfono con código de país", [MP.splitBuyerPhone("+51980742446"), MP.splitBuyerPhone("573001234567"), MP.splitBuyerPhone("123"), MP.splitBuyerPhone(null)], [{ area_code: "51", number: "980742446" }, { area_code: "57", number: "3001234567" }, null, null]);
  t("categoría por rubro", [MP.mpCategoryFor("INFOPRODUCT"), MP.mpCategoryFor("STREAMER"), MP.mpCategoryFor("SERVICE"), MP.mpCategoryFor("PHYSICAL_GOODS"), MP.mpCategoryFor(null)], ["virtual_goods", "virtual_goods", "services", "others", "others"]);
  const ctx = MP.mpPaymentContext({ name: "Juan Pérez", email: "a@b.pe", phone: "+51980742446" }, [{ id: "p1", title: "Pack DJ", quantity: 1, unitPrice: 45 }, { id: "p2", title: "Pack Remixes", quantity: 1, unitPrice: 20 }], "virtual_goods");
  t("comprador completo", ctx.payer, { email: "a@b.pe", first_name: "Juan", last_name: "Pérez", phone: { area_code: "51", number: "980742446" } });
  t("productos con id, título, descripción, categoría, cantidad y precio", ctx.additional_info.items, [{ id: "p1", title: "Pack DJ", description: "Pack DJ", category_id: "virtual_goods", quantity: 1, unit_price: 45 }, { id: "p2", title: "Pack Remixes", description: "Pack Remixes", category_id: "virtual_goods", quantity: 1, unit_price: 20 }]);
  t("solo correo: no inventa datos", MP.mpPaymentContext({ email: "a@b.pe" }, [], "others"), { payer: { email: "a@b.pe" }, additional_info: { items: [] } });
  const sent = []; const rf = global.fetch; global.fetch = async (url, init) => { sent.push({ url, init }); return { ok: true, status: 201, text: async () => JSON.stringify({ id: 9, status: "approved" }) }; };
  const common = { amount: 65, description: "Pack DJ +1 más", buyer: { name: "Juan Pérez", email: "a@b.pe", phone: "+51980742446" }, items: [{ id: "p1", title: "Pack DJ", quantity: 1, unitPrice: 45 }], category: "virtual_goods", externalReference: "ref", idempotencyKey: "o1:123456" };
  await MP.mpCreateYapePayment("AT", { ...common, token: "tok", deviceId: "armor.abc123" });
  const yb = JSON.parse(sent[0].init.body);
  t("el cobro de Yape lleva dispositivo, comprador y productos", [sent[0].init.headers["X-meli-session-id"], yb.payer.first_name, yb.payer.phone.number, yb.additional_info.items.length, yb.payment_method_id, yb.installments], ["armor.abc123", "Juan", "980742446", 1, "yape", 1]);
  await MP.mpCreateYapePayment("AT", { ...common, token: "tok" });
  t("sin dispositivo: el cobro sale igual, sin la cabecera", "X-meli-session-id" in sent[1].init.headers, false);

  // ---------- tarjeta
  await MP.mpCreateCardPayment("AT", { ...common, token: "cardtok", paymentMethodId: "visa", issuerId: "310", installments: 3, deviceId: "dev" });
  const cb = JSON.parse(sent[2].init.body);
  t("cobro con tarjeta: token, medio, emisor, cuotas y verificación del banco opcional", [cb.token, cb.payment_method_id, cb.issuer_id, cb.installments, cb.three_d_secure_mode, cb.capture, cb.binary_mode, cb.payer.identification, sent[2].init.headers["X-meli-session-id"]], ["cardtok", "visa", "310", 3, "optional", true, false, undefined, "dev"]);
  await MP.mpCreateCardPayment("AT", { ...common, token: "cardtok", paymentMethodId: "master", installments: 1, identification: { type: "DNI", number: "12345678" } });
  t("documento solo si se envía", JSON.parse(sent[3].init.body).payer.identification, { type: "DNI", number: "12345678" });
  t("el cuerpo nunca lleva número de tarjeta ni CVV", /card_number|security_code|cvv/i.test(sent[2].init.body), false);
  global.fetch = rf;
  const tok = "a".repeat(32);
  t("datos de tarjeta limpios y cuotas dentro del tope", S.cardInput({ token: tok, paymentMethodId: "VISA", issuerId: 310, installments: 24 }, 12), { token: tok, paymentMethodId: "visa", issuerId: "310", installments: 12, identification: null });
  t("cuotas apagadas: siempre 1", S.cardInput({ token: tok, paymentMethodId: "visa", installments: 6 }, 1).installments, 1);
  t("documento con formato", S.cardInput({ token: tok, paymentMethodId: "visa", identification: { type: "dni", number: "12.345.678" } }, 1).identification, { type: "DNI", number: "12345678" });
  const SC = require(root + "/dist/src/modules/storefront/storefront.schemas.js").storeCheckoutSchema;
  const cardBody = { productId: "11111111-1111-4111-8111-111111111111", name: "Juan Perez", phone: "+51980742446", method: "CARD_MP", card: { token: tok, paymentMethodId: "visa", issuerId: "12347", installments: 1, identification: null } };
  t("el identificador del dispositivo nunca bloquea la compra, venga como venga", [SC.safeParse({ ...cardBody, deviceId: "armor." + "a".repeat(600) }).success, SC.safeParse({ ...cardBody, deviceId: 12345 }).success, SC.safeParse({ ...cardBody, deviceId: null }).success, SC.safeParse(cardBody).success], [true, true, true, true]);
  t("identificador largo de Mercado Pago: se usa; uno raro se descarta", [S.cleanDeviceId("armor." + "a".repeat(600)).length, S.cleanDeviceId("con espacio dentro"), S.cleanDeviceId("x".repeat(1001)), S.cleanDeviceId(12345), S.cleanDeviceId(null)], [606, null, null, null, null]);
  t("sin token o con un token raro: no se cobra", [S.cardInput({ paymentMethodId: "visa" }, 1), S.cardInput({ token: "4009 1753 3280 6176", paymentMethodId: "visa" }, 1), S.cardInput(null, 1)], [null, null, null]);
  t("interruptores de tarjeta apagados por defecto", [X.salesSettingsOf({}).cardInForm, X.salesSettingsOf({}).cardInstallments, X.salesSettingsOf({}).cardInstallmentsMax, X.salesSettingsOf({}).cardInstallmentsTeaser, X.salesSettingsOf({}).cardAskDocument], [false, false, 12, false, false]);
  t("tope de cuotas: solo valores que ofrece Mercado Pago", [X.salesSettingsOf({ cardInstallmentsMax: 6 }).cardInstallmentsMax, X.salesSettingsOf({ cardInstallmentsMax: 5 }).cardInstallmentsMax, X.salesSettingsOf({ cardInstallmentsMax: 24 }).cardInstallmentsMax], [6, 12, 24]);
  t("mensajes de rechazo de tarjeta", [/saldo/.test(MP.cardRejectionText("cc_rejected_insufficient_amount")), /CVV/.test(MP.cardRejectionText("cc_rejected_bad_filled_security_code")), /cuotas/.test(MP.cardRejectionText("cc_rejected_invalid_installments")), /no aprobó/.test(MP.cardRejectionText("raro"))], [true, true, true, true]);
  t("motivos para el dueño", [MP.rejectionReasonText("cc_rejected_high_risk"), MP.rejectionReasonText("cc_rejected_bad_filled_security_code"), MP.rejectionReasonText("nuevo_codigo"), MP.rejectionReasonText(null)], ["Mercado Pago lo marcó como riesgo", "código incorrecto o vencido", "rechazado (nuevo_codigo)", "rechazado"]);
  t("códigos que lee la tienda", [S.YAPE_REJECTED, S.YAPE_UNAVAILABLE], ["YAPE_REJECTED", "YAPE_UNAVAILABLE"]);

  console.log(`tienda yape: ${ok} ok, ${bad} fallas`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

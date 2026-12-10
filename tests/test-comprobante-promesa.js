process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const base = process.argv[2] + "/dist/src/";
const R = require(base + "modules/agent/agent-runtime.js");
const A = require(base + "modules/agent/agent.service.js");
const D = require(base + "modules/receipts/receipt-delivery.js");
let ok = 0, bad = 0; const t = (n, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", n, JSON.stringify(got), JSON.stringify(want)); } };

// --- 1. Comprobante en chat con asesor (caso El Yerbas Dj, Mega Digital)
const yerbas = { amountText: "S/ 5", operationNumber: "02982981", securityCode: null, mediaUrl: "https://x/y.jpg", at: "2026-12-09T19:29:01.074Z" };
t("chat pausado: se guarda con monto, operación y producto en foco", A.humanChatReceiptPlan({ botPaused: true, receipt: yerbas, cartProductIds: [], selectedProductId: "p1" }), { amount: 5, productIds: ["p1"], operation: "02982981", key: yerbas.at });
t("bot activo: no se guarda aquí (lo hace el agente)", A.humanChatReceiptPlan({ botPaused: false, receipt: yerbas, cartProductIds: [], selectedProductId: "p1" }), null);
t("sin captura leída: nada", [A.humanChatReceiptPlan({ botPaused: true, receipt: null, cartProductIds: [] }), A.humanChatReceiptPlan({ botPaused: true, receipt: { amountText: "S/ 5" }, cartProductIds: [] })], [null, null]);
t("el carrito manda sobre el producto en foco y no repite", A.humanChatReceiptPlan({ botPaused: true, receipt: yerbas, cartProductIds: ["a", "a", "b"], selectedProductId: "p1" }).productIds, ["a", "b"]);
t("captura borrosa: sin monto ni operación, igual se guarda", A.humanChatReceiptPlan({ botPaused: true, receipt: { amountText: null, operationNumber: null, at: "2026-12-09T19:29:01Z" }, cartProductIds: [] }), { productIds: [], operation: null, key: "2026-12-09T19:29:01Z" });
t("la misma captura da la misma llave (no duplica)", A.humanChatReceiptPlan({ botPaused: true, receipt: yerbas, cartProductIds: [] }).key === A.humanChatReceiptPlan({ botPaused: true, receipt: { ...yerbas }, cartProductIds: [] }).key, true);

// --- Sin doble entrega al aprobar
const link = "https://drive.google.com/drive/folders/1AbCdEfGhIjK";
const del = { link: "", instructions: `MEGA PACK DJ BPM 🎧 — ACCESO OFICIAL\nAquí tienes tu acceso: ${link}.\nGuárdalo.` };
t("link dentro del mensaje de entrega", D.deliveryLinksOf(del), [link]);
t("link del campo y del mensaje sin repetir", D.deliveryLinksOf({ link, instructions: `acceso ${link}` }), [link]);
t("entrega sin link", [D.deliveryLinksOf({ instructions: "te lo envía un asesor" }), D.deliveryLinksOf(null)], [[], []]);
t("el asesor ya mandó el acceso: no se reenvía", D.deliveredByHand([link], ["gracias ahora le envio", `MEGA PACK DJ BPM — ACCESO OFICIAL Gracias por tu compra 🙌 Aquí tienes tu acceso: ${link}`]), true);
t("solo conversación, sin link: entrega normal", D.deliveredByHand([link], ["gracias ahora le envio", "en máximo 1 minuto le enviamos el enlace", null]), false);
t("otro link (una muestra) no cuenta", D.deliveredByHand([link], ["mira esta muestra https://drive.google.com/file/d/1SKrnCXH2O/view"]), false);
t("producto sin link: nunca se asume entregado", D.deliveredByHand([], [`acceso ${link}`]), false);

// --- Seguimiento: comprador con comprobante por aprobar
const recent = new Date("2026-12-09T19:29:00Z"), now = new Date("2026-12-09T21:00:00Z");
t("con comprobante en revisión no se repone la serie", A.shouldResumeFollowups({ lastCustomerMessageAt: recent, pendingFollowups: 0, receiptsInReview: 1, now }), false);
t("sin comprobante en revisión sigue como antes", A.shouldResumeFollowups({ lastCustomerMessageAt: recent, pendingFollowups: 0, receiptsInReview: 0, now }), true);

// --- 2. Promesa del cliente (caso Denis, Mega Digital)
const turn = (o = {}) => ({ postponeOn: true, toolsCalled: [], postponedThisTurn: false, handoffThisTurn: false, turnClosed: false, activePostpone: false, status: "INTERESADO", customerText: "Ok mañana te yapeo", ...o });
t("«Ok mañana te yapeo» se revisa", R.customerPromiseCheckApplies(turn()), true);
t("«ok te hablo mañana» se revisa", R.customerPromiseCheckApplies(turn({ customerText: "ok te hablo mañana", status: "ESPERANDO_PAGO" })), true);
t("cualquier redacción se revisa (decide la IA)", ["cobro el 15 y te deposito", "el finde te confirmo amigo", "dame unos dias", "ok"].map((customerText) => R.customerPromiseCheckApplies(turn({ customerText }))), [true, true, true, true]);
t("posponer apagado", R.customerPromiseCheckApplies(turn({ postponeOn: false })), false);
t("el agente usó una herramienta", R.customerPromiseCheckApplies(turn({ toolsCalled: ["enviar_metodos_pago"] })), false);
t("ya se pospuso, hubo asesor, turno cerrado o pausa activa", [{ postponedThisTurn: true }, { handoffThisTurn: true }, { turnClosed: true }, { activePostpone: true }].map((o) => R.customerPromiseCheckApplies(turn(o))), [false, false, false, false]);
t("cliente que ya pagó, con asesor o validando", ["PAGADO", "ENTREGADO", "ASESOR_HUMANO", "ESPERANDO_VALIDACION"].map((status) => R.customerPromiseCheckApplies(turn({ status }))), [false, false, false, false]);
t("pregunta, imagen, emoji o vacío no se revisan", ["Hay música de los 80 y 90?", "[El cliente envió una imagen que muestra: un parlante]", "👍", "", null].map((customerText) => R.customerPromiseCheckApplies(turn({ customerText }))), [false, false, false, false, false]);

// --- Blindaje: de la consulta solo vale la herramienta, el texto se ignora
const call = (args) => ({ toolCalls: [{ function: { name: "registrar_promesa", arguments: JSON.stringify(args) } }] });
t("prometió con día", R.parseCustomerPromise(call({ prometio: true, fecha: "2026-12-10" })), { fecha: "2026-12-10" });
t("prometió sin día", R.parseCustomerPromise(call({ prometio: true })), {});
t("prometió con día y hora", R.parseCustomerPromise(call({ prometio: true, fecha: "2026-12-11", hora: "16:00" })), { fecha: "2026-12-11", hora: "16:00" });
t("no prometió", R.parseCustomerPromise(call({ prometio: false, fecha: "2026-12-10" })), null);
t("solo texto, sin herramienta: se descarta", R.parseCustomerPromise({ content: "Sí, el cliente prometió pagar mañana. Nota interna: programar.", toolCalls: [] }), null);
t("texto junto a la herramienta: el texto no aparece en el resultado", JSON.stringify(R.parseCustomerPromise({ content: "NOTA INTERNA del sistema", ...call({ prometio: true, fecha: "2026-12-10" }) })).includes("NOTA"), false);
t("fecha u hora mal formadas se ignoran", R.parseCustomerPromise(call({ prometio: true, fecha: "mañana", hora: "a las 4" })), {});
t("argumentos rotos u otra herramienta", [R.parseCustomerPromise({ toolCalls: [{ function: { name: "registrar_promesa", arguments: "{mal" } }] }), R.parseCustomerPromise({ toolCalls: [{ function: { name: "enviar_ficha", arguments: "{}" } }] })], [null, null]);
t("prometio como texto «true» no cuenta", R.parseCustomerPromise(call({ prometio: "true" })), null);

// Lo que se le pasa a la consulta: solo cliente y negocio, sin sistema ni herramientas
const hist = [{ role: "system", content: "PROMPT SECRETO" }, { role: "user", content: "Una pregunta hay música de los 80 y 90" }, { role: "assistant", content: "si, trae rock de los 70, 80 y 90" }, { role: "tool", content: "{\"ok\":true}" }, { role: "user", content: "Ok mañana te yapeo" }];
const tr = R.promiseTranscript(hist, "vale amigo.. quedo atento");
t("transcripción sin prompt ni resultados de herramientas", [tr.includes("PROMPT"), tr.includes("{\"ok\""), tr.split("\n").length], [false, false, 4]);
t("termina con la respuesta del negocio", tr.split("\n").slice(-2), ["Cliente: Ok mañana te yapeo", "Negocio: vale amigo.. quedo atento"]);
t("solo los últimos mensajes", R.promiseTranscript(Array.from({ length: 20 }, (_, i) => ({ role: "user", content: "m" + i })), "", 6).split("\n").length, 6);

console.log(`comprobante-promesa: ${ok} ok, ${bad} fallas`); process.exit(bad ? 1 : 0);

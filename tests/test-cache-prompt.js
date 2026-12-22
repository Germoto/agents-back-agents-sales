process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const { prisma } = require(root + "/dist/src/lib/prisma.js");
const openai = require(root + "/dist/src/lib/openai.js");
const N = require(root + "/dist/src/lib/anthropic-native.js");
const A = require(root + "/dist/src/modules/agent/agent-prompt.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g)?.slice(0, 400), "want:", JSON.stringify(w)?.slice(0, 400)); } };
const tick = () => new Promise((r) => setTimeout(r, 20));

// --- Negocio de ejemplo (18 productos, como un catálogo real mediano)
const product = (i) => ({
  id: "p" + i, slug: "prod-" + i, name: "Pack " + i, price: String(10 + i), priceText: "S/ " + (10 + i), productType: "digital", active: true,
  shortDescription: "Descripción corta " + i, fullDescription: "Descripción larga del pack " + i + ". ".repeat(40), category: i % 2 ? "Música" : "Video",
  aliases: ["pack" + i], benefits: ["beneficio a", "beneficio b"], includes: ["incluye a"], bonuses: ["bono a"],
  faqs: [{ question: "¿Sirve en celular " + i + "?", answer: "Sí." }], objections: [{ question: "Está caro", answer: "Vale cada sol." }],
  attributes: { Formato: "mp3" }, files: [], verticalData: null, digitalDelivery: null,
});
const config = {
  business: { id: "c1", name: "Negocio Demo", currency: "PEN", vertical: "INFOPRODUCT", timezone: "America/Lima" },
  agent: { basePrompt: "Eres el vendedor del negocio.\nSé amable.", salesStyle: "cercano", rules: ["No des descuentos", "Saluda por el nombre"] },
  payment: { enabled: true, paymentMode: "before_delivery", methods: [{ method: "Yape", holder: "Demo" }] },
  products: Array.from({ length: 18 }, (_, i) => product(i + 1)),
  openai: { model: "claude-haiku-5-5", baseUrl: "https://api.anthropic.com/v1", temperature: 0.4 },
};
const states = {
  nuevo: {},
  conFoco: { selectedProductId: "p3", status: "INTERESADO", presentedProductIds: ["p3"] },
  otroChatMismoFoco: { selectedProductId: "p3", status: "ESPERANDO_PAGO", lastPaymentPromptAt: "2026-12-01T10:00:00Z", cartText: "1 x Pack 3", presentedProductIds: ["p3", "p5"] },
  otroFoco: { selectedProductId: "p9", status: "INTERESADO" },
  conOferta: { selectedProductId: "p3", activeOffer: { productId: "p3", priceText: "S/ 7", num: 7, source: "reminder" }, lastReceipt: { amountText: "S/ 8", securityCode: "123" } },
};
const RealDate = Date;
const at = (iso) => { global.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [iso])); } static now() { return new RealDate(iso).getTime(); } }; };
const DATE_LINE = /^Fecha y hora actual/;

(async () => {
  at("2026-12-22T15:04:00Z");
  // 1) Apagado: ni una marca, y la fecha sigue donde estaba (4.ª línea tras el prompt del dueño).
  for (const [name, st] of Object.entries(states)) {
    const off = A.buildSystemPrompt(config, st, {});
    t(`apagado sin marcas (${name})`, off.includes("\u0000"), false);
    t(`apagado: opción ausente = opción en false (${name})`, A.buildSystemPrompt(config, st), A.buildSystemPrompt(config, st, { cacheLayout: false }));
    const lines = off.split("\n");
    t(`apagado: la fecha va tras la línea del negocio (${name})`, DATE_LINE.test(lines[lines.findIndex((l) => l.startsWith("Negocio: ")) + 1]), true);
    t(`apagado: un solo bloque (${name})`, A.splitCacheBlocks(off), [off]);

    // 2) Encendido: mismo contenido y mismo orden; solo la línea de fecha cambia de lugar.
    const blocks = A.splitCacheBlocks(A.buildSystemPrompt(config, st, { cacheLayout: true }));
    const on = blocks.join("");
    t(`encendido: tres bloques (${name})`, blocks.length, 3);
    t(`encendido sin marcas en el texto (${name})`, on.includes("\u0000"), false);
    t(`encendido: mismas líneas sin la fecha (${name})`, on.split("\n").filter((l) => !DATE_LINE.test(l)), lines.filter((l) => !DATE_LINE.test(l)));
    t(`encendido: la misma línea de fecha, una sola vez (${name})`, on.split("\n").filter((l) => DATE_LINE.test(l)), lines.filter((l) => DATE_LINE.test(l)));
    t(`encendido: la fecha abre el tercer bloque (${name})`, DATE_LINE.test(blocks[2]), true);
    t(`encendido: el segundo bloque es el catálogo (${name})`, blocks[1].startsWith("Catálogo disponible:"), true);
    t(`encendido: los bloques fijos no llevan fecha (${name})`, DATE_LINE.test(blocks[0]) || /Fecha y hora actual/.test(blocks[0] + blocks[1]), false);
  }

  // 3) Bloques estables: lo que debe repetirse entre chats y entre minutos.
  const B = (st) => A.splitCacheBlocks(A.buildSystemPrompt(config, st, { cacheLayout: true }));
  const a1 = B(states.conFoco), a2 = B(states.otroChatMismoFoco), a3 = B(states.otroFoco), a4 = B(states.nuevo), a5 = B(states.conOferta);
  t("bloque 1 igual entre chats", [a2[0] === a1[0], a3[0] === a1[0], a4[0] === a1[0], a5[0] === a1[0]], [true, true, true, true]);
  t("bloque 2 igual con el mismo producto en foco", [a2[1] === a1[1], a5[1] === a1[1]], [true, true]);
  t("bloque 2 distinto con otro producto en foco", [a3[1] === a1[1], a4[1] === a1[1]], [false, false]);
  t("bloque 3 distinto entre chats", a2[2] === a1[2], false);
  at("2026-12-22T15:47:00Z");
  const later = B(states.conFoco);
  t("43 minutos después: bloques 1 y 2 idénticos", [later[0] === a1[0], later[1] === a1[1]], [true, true]);
  t("43 minutos después: cambia el bloque 3", later[2] === a1[2], false);
  global.Date = RealDate;

  // 4) Traducción de la petición
  const tools = [{ type: "function", function: { name: "enviar_ficha", description: "Envía la ficha", parameters: { type: "object", properties: { productId: { type: "string" } }, required: ["productId"] } } }];
  const sys = a1.join("");
  const msgs = [
    { role: "system", content: sys },
    { role: "assistant", content: "Hola, soy el asistente" },
    { role: "user", content: "hola" },
    { role: "user", content: "quiero el pack 3" },
    { role: "system", content: "Aviso A" },
    { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "enviar_ficha", arguments: "{\"productId\":\"p3\"}" } }, { id: "t2", type: "function", function: { name: "enviar_ficha", arguments: "" } }] },
    { role: "tool", tool_call_id: "t1", content: "{\"ok\":true}" },
    { role: "tool", tool_call_id: "t2", content: "{\"ok\":false}" },
    { role: "system", content: "Aviso B" },
  ];
  const inp = { model: "claude-haiku-5-5", baseUrl: "https://api.anthropic.com/v1", temperature: 0.4, maxTokens: 900, messages: msgs, tools, toolChoice: "auto", systemBlocks: a1 };
  const req = N.toNativeRequest(inp);
  t("modelo, tope y thinking apagado", [req.model, req.max_tokens, req.thinking, "temperature" in req], ["claude-haiku-5-5", 900, { type: "disabled" }, false]);
  // Lo que hoy arma la capa compatible: todos los mensajes de sistema unidos con salto de línea.
  t("texto de sistema = el de la capa compatible", req.system.map((b) => b.text).join(""), [sys, "Aviso A", "Aviso B"].join("\n"));
  t("marcas de caché en los dos bloques fijos", req.system.map((b) => b.cache_control ?? null), [{ type: "ephemeral", ttl: "1h" }, { type: "ephemeral", ttl: "1h" }, null]);
  t("bloques fijos sin tocar", [req.system[0].text === a1[0], req.system[1].text === a1[1]], [true, true]);
  t("mensajes", req.messages, [
    { role: "assistant", content: [{ type: "text", text: "Hola, soy el asistente" }] },
    { role: "user", content: [{ type: "text", text: "hola" }, { type: "text", text: "quiero el pack 3" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "enviar_ficha", input: { productId: "p3" } }, { type: "tool_use", id: "t2", name: "enviar_ficha", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "{\"ok\":true}" }, { type: "tool_result", tool_use_id: "t2", content: "{\"ok\":false}" }] },
  ]);
  t("herramientas", req.tools, [{ name: "enviar_ficha", description: "Envía la ficha", input_schema: tools[0].function.parameters }]);
  t("herramienta libre", req.tool_choice, { type: "auto" });
  t("herramienta forzada", N.toNativeRequest({ ...inp, toolChoice: { type: "function", function: { name: "enviar_ficha" } } }).tool_choice, { type: "tool", name: "enviar_ficha" });
  t("sin herramientas no se envía tool_choice", ["tools" in N.toNativeRequest({ ...inp, tools: [] }), "tool_choice" in N.toNativeRequest({ ...inp, tools: [] })], [false, false]);
  t("misma petición, mismos bytes", JSON.stringify(N.toNativeRequest(inp)), JSON.stringify(req));
  const throws = (f) => { try { f(); return false; } catch { return true; } };
  t("bloques que no coinciden con el texto: no se envía", throws(() => N.toNativeRequest({ ...inp, systemBlocks: [a1[0], "otro"] })), true);
  t("sin texto de sistema inicial: no se envía", throws(() => N.toNativeRequest({ ...inp, messages: msgs.slice(1) })), true);
  t("con imagen: no se traduce", throws(() => N.toNativeRequest({ ...inp, messages: [msgs[0], { role: "user", content: [{ type: "image_url", image_url: { url: "https://x/y.png" } }] }] })), true);
  t("argumentos rotos: no se envía", throws(() => N.toNativeRequest({ ...inp, messages: [msgs[0], msgs[2], { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "x", arguments: "{mal" } }] }] })), true);
  t("mensaje vacío del cliente se omite", N.toNativeRequest({ ...inp, messages: [msgs[0], { role: "user", content: "  " }, { role: "user", content: "hola" }] }).messages, [{ role: "user", content: [{ type: "text", text: "hola" }] }]);
  t("solo aplica a Haiku 5.5 de Anthropic", [N.nativeCacheEligible("https://api.anthropic.com/v1", "claude-haiku-5-5"), N.nativeCacheEligible("https://api.anthropic.com/v1", "claude-sonnet-5-5"), N.nativeCacheEligible("https://api.openai.com/v1", "claude-haiku-5-5"), N.nativeCacheEligible(undefined, "gpt-4.1-mini"), N.nativeCacheEligible("https://api.anthropic.com/v1", "claude-haiku-5-50")], [true, false, false, false, false]);

  // 5) Traducción de la respuesta
  t("texto", N.fromNativeResponse({ type: "message", content: [{ type: "text", text: "Hola " }, { type: "text", text: "Ana" }], stop_reason: "end_turn" }), { content: "Hola Ana", toolCalls: [], finishReason: "stop" });
  t("herramientas", N.fromNativeResponse({ type: "message", content: [{ type: "text", text: "Te la envío" }, { type: "tool_use", id: "tu1", name: "enviar_ficha", input: { productId: "p3" } }], stop_reason: "tool_use" }), { content: "Te la envío", toolCalls: [{ id: "tu1", type: "function", function: { name: "enviar_ficha", arguments: "{\"productId\":\"p3\"}" } }], finishReason: "tool_calls" });
  t("respuesta vacía", N.fromNativeResponse({ type: "message", content: [], stop_reason: "end_turn" }), { content: null, toolCalls: [], finishReason: "stop" });
  t("cortada por tope", N.fromNativeResponse({ type: "message", content: [{ type: "text", text: "a" }], stop_reason: "max_tokens" }).finishReason, "length");
  t("bloques de pensamiento se ignoran", N.fromNativeResponse({ type: "message", content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text: "ok" }], stop_reason: "end_turn" }).content, "ok");
  t("respuesta rara: lanza", [throws(() => N.fromNativeResponse({ type: "error", error: {} })), throws(() => N.fromNativeResponse(null)), throws(() => N.fromNativeResponse({ choices: [] }))], [true, true, true]);

  // 6) chatCompletion: sin `cache` nada cambia; con `cache` va directo; si falla, sigue por el camino de siempre.
  let rows = []; prisma.aiUsage.create = (a) => (rows.push(a.data), Promise.resolve(a.data));
  let calls = [], nativeReply = null, nativeStatus = 200, nativeThrows = false;
  const compatAnswer = { choices: [{ message: { role: "assistant", content: "hola!" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 5 } };
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers, body: init.body });
    if (String(url).endsWith("/messages")) {
      if (nativeThrows) throw new Error("red caída");
      return new Response(JSON.stringify(nativeReply), { status: nativeStatus, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify(compatAnswer), { status: 200, headers: { "content-type": "application/json" } });
  };
  const base = { apiKey: "clave-secreta", model: "claude-haiku-5-5", baseUrl: "https://api.anthropic.com/v1", messages: [msgs[0], msgs[2]], tools };
  const track = { companyId: "c1", conversationId: "v1", purpose: "agente" };
  const w = console.warn; let warns = []; console.warn = (...a) => warns.push(a.join(" "));

  const plain = await openai.chatCompletion(base);
  t("sin cache: una sola llamada, por el camino de siempre", calls.map((c) => c.url), ["https://api.anthropic.com/v1/chat/completions"]);
  const bodyBefore = calls[0].body;
  calls = [];
  await openai.chatCompletion({ ...base, cache: null });
  t("cache null: petición idéntica", [calls.length, calls[0].body === bodyBefore], [1, true]);

  calls = []; N.resetNativeBreaker();
  nativeReply = { type: "message", content: [{ type: "text", text: "hola!" }], stop_reason: "end_turn", usage: { input_tokens: 900, output_tokens: 5, cache_read_input_tokens: 80000, cache_creation_input_tokens: 0 } };
  const cached = await openai.chatCompletion({ ...base, track, cache: { systemBlocks: a1 } });
  await tick();
  t("con cache: va directo y no repite", calls.map((c) => c.url), ["https://api.anthropic.com/v1/messages"]);
  t("con cache: mismo resultado", cached, plain);
  t("con cache: cabeceras de Anthropic, sin Authorization", [calls[0].headers["x-api-key"], calls[0].headers["anthropic-version"], "Authorization" in calls[0].headers], ["clave-secreta", "2026-10-21", false]);
  t("con cache: consumo anotado con lo leído de caché", rows.map((r) => [r.inputTokens, r.outputTokens, r.cacheReadTokens, r.cacheWriteTokens, r.purpose]), [[900, 5, 80000, 0, "agente"]]);

  for (const [name, setup] of [["error HTTP", () => { nativeStatus = 400; nativeReply = { type: "error", error: { message: "no" } }; }], ["respuesta rara", () => { nativeStatus = 200; nativeReply = { hola: 1 }; }], ["red caída", () => { nativeThrows = true; }]]) {
    N.resetNativeBreaker(); calls = []; rows = []; warns = []; nativeThrows = false; nativeStatus = 200; setup();
    const r = await openai.chatCompletion({ ...base, track, cache: { systemBlocks: a1 } });
    await tick();
    t(`respaldo (${name}): intenta directo y sigue por el de siempre`, calls.map((c) => c.url.split("/v1/")[1]), ["messages", "chat/completions"]);
    t(`respaldo (${name}): mismo resultado`, r, plain);
    t(`respaldo (${name}): petición de respaldo idéntica a la de hoy`, calls[1].body === bodyBefore, true);
    t(`respaldo (${name}): deja aviso sin la clave`, [warns.length >= 1, warns.join(" ").includes("clave-secreta")], [true, false]);
    t(`respaldo (${name}): el consumo se anota una vez`, rows.length, 1);
  }

  // Freno: tras 3 fallos seguidos deja de intentar la conexión directa.
  N.resetNativeBreaker(); nativeThrows = true; calls = [];
  for (let i = 0; i < 5; i++) await openai.chatCompletion({ ...base, cache: { systemBlocks: a1 } });
  t("freno: 3 intentos directos y luego solo el camino de siempre", [calls.filter((c) => c.url.endsWith("/messages")).length, calls.filter((c) => c.url.endsWith("/chat/completions")).length], [3, 5]);
  t("freno: disponible otra vez pasada la pausa", [N.nativeAvailable(Date.now()), N.nativeAvailable(Date.now() + 11 * 60_000)], [false, true]);
  N.resetNativeBreaker(); nativeThrows = false;

  // Otro proveedor o modelo: el interruptor no hace nada.
  calls = [];
  await openai.chatCompletion({ ...base, model: "gpt-4.1-mini", baseUrl: "https://api.openai.com/v1", cache: { systemBlocks: a1 } });
  await openai.chatCompletion({ ...base, model: "claude-sonnet-5-5", cache: { systemBlocks: a1 } });
  t("otro proveedor o modelo: nunca la conexión directa", calls.some((c) => c.url.endsWith("/messages")), false);
  console.warn = w;

  console.log(`caché del texto fijo: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.log("FALLA excepción", e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e); process.exit(1); });

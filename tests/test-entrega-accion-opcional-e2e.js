process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const base = process.argv[2] + "/dist/src/";
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), JSON.stringify(want)); } };

// La entrega completa, sin base de datos ni red: se sustituyen la API y las lecturas.
const svc = require(base + "modules/http-actions/http-actions.service.js");
const opt = require(base + "modules/agent/delivery-optional.js");
const { prisma } = require(base + "lib/prisma.js");
let apiCalls = 0;
let api = async () => ({ result: { ok: true, vars: { "api.link": "https://app/act" } } });
svc.executeAction = async (input) => { apiCalls++; return api(input); };
svc.contextVars = async () => ({});
let saved = null;
let savedCalls = [];
opt.savedDeliveryVars = async (input) => { savedCalls.push(input); return saved; };
opt.actionVarPrefix = async () => "api";
Object.defineProperty(opt, "OPTIONAL_ACTION_WAIT_MS", { value: 80, configurable: true });
const stub = (model, method, fn) => { try { prisma[model][method] = fn; } catch { Object.defineProperty(prisma[model], method, { value: fn, configurable: true }); } };
stub("customer", "findUnique", async () => ({ name: "Ana", phone: "51999", email: null, metadata: {} }));
const T = require(base + "modules/agent/agent-tools.js");

const MSG = "✅ Gracias\n\n📁 Drive: https://drive/x\n\n🎧 App:\nActívala: {api.link}\n\nDudas me escribes";
const FU = [{ message: "Bonus https://b" }, { message: "Tu app otra vez: {api.link}", mediaUrl: "https://img/app.png", mediaType: "image" }];
const product = (over) => ({ id: "p1", slug: "dj", name: "Megapack", price: "10", productType: "digital", digitalDelivery: { instructions: MSG, assignmentMode: "HTTP_ACTION", httpActionId: "a1", httpActionOptional: false, followupMessages: FU, ...over } });
const cfg = (over) => ({ business: { name: "Neg", timezone: "America/Lima" }, products: [product(over)] });
const opts = (extra) => ({ companyId: "c1", customerId: "ana", conversationId: "cv", receiptId: "r1", ...extra });
const texts = (del) => del.outbox.map((m) => (m.kind === "text" ? m.text : `[${m.mediaKind}] ${m.caption ?? ""}`));
const DONE = "✅ Gracias\n\n📁 Drive: https://drive/x\n\n🎧 App:\nActívala: https://app/act\n\nDudas me escribes";
const CUT = "✅ Gracias\n\n📁 Drive: https://drive/x\n\nDudas me escribes";
const fails = async () => ({ result: { ok: false, error: "HTTP 500", httpStatus: 500 } });
const okApi = api;

(async () => {
  // ---------- opción APAGADA: lo de siempre
  let del = await T.assignAndBuildDelivery(cfg(), ["p1"], opts());
  t("apagada, API bien: mensaje resuelto", texts(del)[0], DONE);
  t("apagada, API bien: los adicionales NO resuelven la variable (como hoy)", texts(del).slice(1, 3), ["Bonus https://b", "[image] Tu app otra vez: {api.link}"]);
  t("apagada, API bien: entregado", [del.delivered, del.manualNeeded], [["Megapack"], []]);
  api = fails;
  del = await T.assignAndBuildDelivery(cfg(), ["p1"], opts());
  t("apagada, API falla: no hay entrega, pasa a asesor", [del.delivered, del.manualNeeded, del.outOfStock], [[], ["Megapack"], ["Megapack"]]);
  t("apagada, API falla: mensaje de asesor", texts(del), ["¡Listo! ✅ Un asesor te enviará tu acceso de *Megapack* en breve 🙏"]);
  t("apagada, API falla: aviso de siempre", [del.autoSales[0].error, del.autoSales[0].delivered], ["HTTP 500", undefined]);
  del = await T.assignAndBuildDelivery(cfg({ httpActionId: null }), ["p1"], opts());
  t("apagada, sin acción: manual", [del.delivered, del.manualNeeded, del.autoSales[0].error], [[], ["Megapack"], "sin acción HTTP configurada"]);
  apiCalls = 0; savedCalls = [];
  del = await T.assignAndBuildDelivery(cfg(), ["p1"], opts({ resend: true, receiptId: null }));
  t("apagada, reenvío: bloqueado, sin API ni lecturas", [del.delivered, del.manualNeeded, del.outbox.length, apiCalls, savedCalls.length], [[], ["Megapack"], 0, 0, 0]);

  // ---------- opción ENCENDIDA
  const on = { httpActionOptional: true };
  api = okApi;
  del = await T.assignAndBuildDelivery(cfg(on), ["p1"], opts());
  t("encendida, API bien: mensaje y adicionales resueltos", texts(del).slice(0, 3), [DONE, "Bonus https://b", "[image] Tu app otra vez: https://app/act"]);
  t("encendida, API bien: aviso normal de venta", [del.delivered, del.manualNeeded, del.autoSales], [["Megapack"], [], [{ name: "Megapack", plan: null, account: null, remaining: -1 }]]);
  api = fails;
  del = await T.assignAndBuildDelivery(cfg(on), ["p1"], opts());
  t("encendida, API falla: sale sin el párrafo y sin el adicional de la app", texts(del).slice(0, 2), [CUT, "Bonus https://b"]);
  t("encendida, API falla: ninguna variable a la vista", texts(del).some((x) => /\{api/.test(x)), false);
  t("encendida, API falla: entregado, sin asesor", [del.delivered, del.manualNeeded, del.outOfStock, del.shouldPauseHuman], [["Megapack"], [], [], false]);
  t("encendida, API falla: aviso de que faltó el extra", [del.autoSales.length, del.autoSales[0].delivered, del.autoSales[0].error], [1, true, "HTTP 500"]);
  t("texto del aviso", T.autoSaleNotice(del.autoSales[0], "51999"), "⚠️ Venta de *Megapack* a 51999: el cliente recibió su entrega, pero la acción falló (HTTP 500). No recibió esa parte: envíasela a mano si hace falta.");
  api = async () => { throw new Error("red caída"); };
  del = await T.assignAndBuildDelivery(cfg(on), ["p1"], opts());
  t("encendida, la llamada revienta: igual entrega", [texts(del)[0], del.delivered, del.autoSales[0].error], [CUT, ["Megapack"], "red caída"]);
  api = () => new Promise((r) => setTimeout(() => r({ result: { ok: true, vars: { "api.link": "TARDE" } } }), 400));
  let t0 = Date.now();
  del = await T.assignAndBuildDelivery(cfg(on), ["p1"], opts());
  t("encendida, API lenta: no espera y entrega sin la parte", [texts(del)[0], del.delivered, Date.now() - t0 < 350], [CUT, ["Megapack"], true]);
  t("encendida, API lenta: el aviso dice que no respondió", /no respondió en/.test(del.autoSales[0].error), true);
  t0 = Date.now();
  del = await T.assignAndBuildDelivery(cfg(), ["p1"], opts());
  t("apagada, API lenta: espera a la API como hoy", [texts(del)[0], Date.now() - t0 >= 380], [DONE.replace("https://app/act", "TARDE"), true]);
  await new Promise((r) => setTimeout(r, 450));
  del = await T.assignAndBuildDelivery(cfg({ ...on, httpActionId: null }), ["p1"], opts());
  t("encendida, sin acción configurada: entrega el mensaje", [texts(del)[0], del.delivered, del.manualNeeded, del.autoSales[0].error], [CUT, ["Megapack"], [], "sin acción HTTP configurada"]);
  api = async () => ({ result: { ok: true, vars: { "api.otro": "x" } } });
  del = await T.assignAndBuildDelivery(cfg(on), ["p1"], opts());
  t("encendida, la respuesta no trae el campo: sin el párrafo y con aviso", [texts(del)[0], del.autoSales[0].delivered], [CUT, true]);
  api = fails;
  del = await T.assignAndBuildDelivery(cfg({ ...on, instructions: "Tu licencia: {api.license}" }), ["p1"], opts());
  t("encendida, todo dependía de la acción: manual como hoy", [del.delivered, del.manualNeeded, texts(del)], [[], ["Megapack"], ["¡Listo! ✅ Un asesor te enviará tu acceso de *Megapack* en breve 🙏"]]);

  // ---------- reenvío con la opción encendida: jamás llama a la API
  apiCalls = 0; savedCalls = []; saved = { "api.link": "https://app/guardado" };
  api = okApi;
  del = await T.assignAndBuildDelivery(cfg(on), ["p1"], opts({ resend: true, receiptId: null }));
  t("reenvío: usa la respuesta guardada", texts(del).slice(0, 3), [DONE.replace("https://app/act", "https://app/guardado"), "Bonus https://b", "[image] Tu app otra vez: https://app/guardado"]);
  t("reenvío: no llama a la API ni avisa de venta", [apiCalls, del.autoSales, del.manualNeeded], [0, [], []]);
  t("reenvío: busca por negocio, cliente y producto exactos", savedCalls, [{ companyId: "c1", customerId: "ana", productId: "p1" }]);
  saved = null;
  del = await T.assignAndBuildDelivery(cfg(on), ["p1"], opts({ resend: true, receiptId: null }));
  t("reenvío sin respuesta guardada: sin esa parte, sin API", [texts(del).slice(0, 2), apiCalls, del.delivered], [[CUT, "Bonus https://b"], 0, ["Megapack"]]);

  // ---------- otros modos: intactos aunque el campo venga encendido
  del = await T.assignAndBuildDelivery(cfg({ ...on, assignmentMode: "STATIC" }), ["p1"], opts());
  t("mensaje fijo: sale tal cual", [texts(del).slice(0, 3), del.autoSales], [[MSG, "Bonus https://b", "[image] Tu app otra vez: {api.link}"], []]);
  del = await T.assignAndBuildDelivery(cfg({ ...on, assignmentMode: "MANUAL" }), ["p1"], opts());
  t("manual: sigue manual", [del.delivered, del.manualNeeded], [[], ["Megapack"]]);

  // ---------- reenvío: sale la entrega, no la oferta de otro producto
  const st = { business: { name: "Neg", timezone: "America/Lima" }, products: [
    { id: "p1", slug: "dj", name: "Megapack", price: "10", productType: "digital", digitalDelivery: { instructions: "Tu acceso: https://drive/x", assignmentMode: "STATIC", crossSellProductId: "p2", crossSellPitch: "Oferta: Visuales a 17.50" } },
    { id: "p2", slug: "vis", name: "Visuales", price: "25", productType: "digital", digitalDelivery: { instructions: "x" } },
  ] };
  del = await T.assignAndBuildDelivery(st, ["p1"], opts({ simulate: true }));
  t("entrega normal: incluye la oferta del otro producto", [texts(del), del.offeredCrossSellId], [["Tu acceso: https://drive/x", "Oferta: Visuales a 17.50"], "p2"]);
  del = await T.assignAndBuildDelivery(st, ["p1"], opts({ resend: true, receiptId: null }));
  t("reenvío: solo la entrega, sin oferta ni invitación al catálogo", [texts(del), del.offeredCrossSellId, del.offeredCatalog, del.linkOffers], [["Tu acceso: https://drive/x"], null, false, []]);

  console.log(`entrega con acción opcional (completa): ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.log("FALLA", e); process.exit(1); });

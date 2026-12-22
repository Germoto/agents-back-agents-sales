process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const base = process.argv[2] + "/dist/src/";
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), JSON.stringify(want)); } };

// Tienda web + «Generar por API», sin base de datos ni red: se sustituyen la API y las lecturas.
const svc = require(base + "modules/http-actions/http-actions.service.js");
const opt = require(base + "modules/agent/delivery-optional.js");
const { prisma } = require(base + "lib/prisma.js");
const stub = (model, method, fn) => { try { prisma[model][method] = fn; } catch { Object.defineProperty(prisma[model], method, { value: fn, configurable: true }); } };
const DA = require(base + "modules/agent/delivery-action.js");
const ED = require(base + "modules/agent/email-delivery.js");
const SF = require(base + "modules/storefront/storefront.service.js");

// ---------- regla de elegibilidad
const ok_ = DA.storeDeliveryModeOk;
t("mensaje fijo + correo: elegible", ok_({ assignmentMode: "STATIC", emailEnabled: true }), true);
t("Generar por API + correo: elegible", ok_({ assignmentMode: "HTTP_ACTION", emailEnabled: true }), true);
t("Generar por API sin correo: no", ok_({ assignmentMode: "HTTP_ACTION", emailEnabled: false }), false);
t("inventario + correo: no", ok_({ assignmentMode: "POOL_AUTO", emailEnabled: true }), false);
t("manual + correo: no", ok_({ assignmentMode: "MANUAL", emailEnabled: true }), false);
t("sin entrega: no", ok_(null), false);

const MSG = "✅ Gracias\n\n📁 Drive: https://drive/x\n\n🎧 App:\nActívala: {api.link}\n\nDudas me escribes";
const CUT = "✅ Gracias\n\n📁 Drive: https://drive/x\n\nDudas me escribes";
const DONE = MSG.replace("{api.link}", "https://app/act");
const dd = (over) => ({ assignmentMode: "HTTP_ACTION", emailEnabled: true, httpActionId: "a1", httpActionOptional: true, instructions: MSG, emailBody: null, ...over });
let catalog = [];
const prod = (id, over) => ({ id, name: "P-" + id, price: "10", productType: "DIGITAL", active: true, showInCatalog: true, files: [], digitalDelivery: dd(over) });

// Base de datos de mentira: productos, comprobante y ejecuciones guardadas.
let runs = [];
let productWheres = [];
stub("product", "findMany", async (args) => {
  productWheres.push(args.where);
  const ids = args.where?.id?.in;
  let rows = catalog.filter((p) => !ids || ids.includes(p.id));
  const mode = args.where?.digitalDelivery?.is?.assignmentMode;
  if (typeof mode === "string") rows = rows.filter((p) => p.digitalDelivery.assignmentMode === mode);
  if (args.where?.digitalDelivery?.is?.emailEnabled === true) rows = rows.filter((p) => p.digitalDelivery.emailEnabled);
  return rows;
});
stub("company", "findUnique", async () => ({ name: "Neg", timezone: "America/Lima" }));
let customer = { name: "Ana", phone: "51999888777", email: "ana@x.pe", metadata: {} };
stub("customer", "findFirst", async () => customer);
stub("paymentReceipt", "findFirst", async () => ({ id: "r1", status: "APROBADO", customerId: "ana", productId: null, productIds: catalog.map((p) => p.id) }));
stub("httpActionRun", "findFirst", async (args) => runs.find((r) => r.receiptId === args.where.receiptId && r.productId === args.where.productId && r.status === "OK") ?? null);
opt.actionVarPrefix = async () => "api";
Object.defineProperty(opt, "OPTIONAL_ACTION_WAIT_MS", { value: 80, configurable: true });
svc.contextVars = async () => ({});
let calls = [];
let api = async () => ({ ok: true, vars: { "api.link": "https://app/act" } });
// Como la real: con la misma llave y una ejecución OK previa, no vuelve a llamar a la API.
svc.executeAction = async (input) => {
  const prev = runs.find((r) => r.key === input.idempotencyKey && r.status === "OK");
  if (prev) return { result: { ok: true, vars: prev.response.vars, replayed: true } };
  calls.push(input);
  const result = await api(input);
  if (result.ok) runs.push({ key: input.idempotencyKey, receiptId: input.refs.receiptId, productId: input.refs.productId, status: "OK", response: { vars: result.vars } });
  return { result };
};
const run = () => DA.runDeliveryActionsForReceipt({ companyId: "c1", customerId: "ana", receiptId: "r1", productIds: catalog.map((p) => p.id) });
const emailBody = async () => {
  const r = await ED.findEmailDeliverableReceipt("c1", "ana", "r1");
  return r.eligible.map((p) => {
    const d = p.digitalDelivery; const vars = r.httpVarsByProduct[p.id] ?? {};
    const text = svc.__render ? "" : require(base + "lib/http-template.js").renderSingleBrace(d.instructions, vars);
    return d.httpActionOptional ? opt.stripActionParts(text, "api").text : text;
  });
};

(async () => {
  // ---------- la tienda lista el producto «Generar por API»
  catalog = [prod("api"), prod("fijo", { assignmentMode: "STATIC" }), prod("pool", { assignmentMode: "POOL_AUTO" }), prod("apiSinCorreo", { emailEnabled: false })];
  const el = await SF.eligibleProducts("c1", [], "DIGITAL");
  t("tienda: elegibles = fijo y Generar por API con correo", el.map((p) => p.id).sort(), ["api", "fijo"]);

  // ---------- la acción corre antes del correo
  catalog = [prod("p1"), prod("p2", { assignmentMode: "STATIC", instructions: "Hola" })];
  runs = []; calls = [];
  let out = await run();
  t("se ejecuta solo en el producto con acción, una vez", [calls.length, out], [1, [{ productId: "p1", ok: true }]]);
  t("origen, llave y referencias de la venta", [calls[0].source, calls[0].idempotencyKey, calls[0].refs.receiptId, calls[0].refs.productId, calls[0].refs.customerId], ["DELIVERY", "delivery:r1:p1", "r1", "p1", "ana"]);
  t("variables del cliente y del producto", [calls[0].vars.telefono, calls[0].vars.correo, calls[0].vars.producto, calls[0].vars.pedido], ["51999888777", "ana@x.pe", "P-p1", "r1"]);
  t("el correo lleva el enlace", await emailBody(), [DONE, "Hola"]);
  out = await run();
  t("misma venta otra vez: no llama de nuevo a la API", [calls.length, out[0].ok], [1, true]);

  // ---------- la acción falla, siendo extra
  runs = []; calls = []; api = async () => ({ ok: false, error: "HTTP 500", httpStatus: 500 });
  out = await run();
  t("falla: queda el motivo y no lanza", out, [{ productId: "p1", ok: false, error: "HTTP 500" }]);
  let bodies = await emailBody();
  t("falla: el correo sale sin el párrafo", bodies, [CUT, "Hola"]);
  t("falla: ninguna variable a la vista", bodies.some((x) => /\{api/.test(x)), false);

  // ---------- la acción tarda más que el tope
  runs = []; calls = []; api = () => new Promise((res) => setTimeout(() => res({ ok: true, vars: { "api.link": "https://tarde" } }), 3000));
  const t0 = Date.now(); out = await run(); const waited = Date.now() - t0;
  t("tarda: no retiene la entrega", [out[0].ok, /no respondió/.test(out[0].error), waited < 2000], [false, true, true]);
  t("tarda: el correo sale sin el párrafo", (await emailBody())[0], CUT);

  // ---------- acción obligatoria que falla: el producto no va en el correo (como hoy)
  catalog = [prod("p1", { httpActionOptional: false })];
  runs = []; calls = []; api = async () => ({ ok: false, error: "HTTP 500", httpStatus: 500 });
  await run();
  let r = await ED.findEmailDeliverableReceipt("c1", "ana", "r1");
  t("obligatoria que falla: fuera del correo", [r.eligible.length, r.skipped], [0, ["P-p1"]]);
  api = async () => ({ ok: true, vars: { "api.link": "https://app/act" } });
  await run();
  r = await ED.findEmailDeliverableReceipt("c1", "ana", "r1");
  t("obligatoria que responde: va en el correo con su enlace", [r.eligible.length, r.httpVarsByProduct.p1["api.link"]], [1, "https://app/act"]);

  // ---------- sin acción configurada, comprador sin WhatsApp, y errores inesperados
  catalog = [prod("p1", { httpActionId: null })]; runs = []; calls = [];
  out = await run();
  t("sin acción: no llama y deja el motivo", [calls.length, out[0].error], [0, "sin acción HTTP configurada"]);
  catalog = [prod("p1")]; customer = { name: "Web", phone: "web:abc", email: "w@x.pe", metadata: {} };
  await run();
  t("comprador sin WhatsApp: teléfono vacío, nunca el marcador", calls[0].vars.telefono, "");
  customer = { name: "Ana", phone: "51999888777", email: "ana@x.pe", metadata: {} };
  svc.executeAction = async () => { throw new Error("boom"); };
  out = await run();
  t("error inesperado: no lanza", out, [{ productId: "p1", ok: false, error: "boom" }]);
  stub("company", "findUnique", async () => { throw new Error("sin base"); });
  t("fallo al preparar: no lanza, lista vacía", await run(), []);
  t("sin productos: nada que hacer", await DA.runDeliveryActionsForReceipt({ companyId: "c1", customerId: "ana", receiptId: "r1", productIds: [] }), []);

  console.log(`tienda entrega API: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

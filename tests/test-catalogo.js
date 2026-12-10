process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const crypto = require("crypto");
const base = process.argv[2] + "/dist/src/";
const M = require(base + "modules/http-actions/integration-manifest.service.js");
const B = require(base + "modules/integration-catalog/builtin/index.js");
const MAP = require(base + "modules/inbound-hooks/inbound-hook-mapping.js");
const SIG = require(base + "modules/inbound-hooks/inbound-hook-signature.js");
const H = require(base + "modules/inbound-hooks/inbound-hooks.service.js");
const SH = require(base + "modules/integration-catalog/integration-showcase.service.js");
const UP = require(base + "modules/integration-catalog/integration-logo-upload.js");
const R = require(base + "modules/http-actions/http-action-runner.js");
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), JSON.stringify(want)); } };

// --- Plantillas incluidas ---
t("hay 3 plantillas", B.BUILTIN_TEMPLATES.length, 3);
t("slugs únicos", new Set(B.BUILTIN_TEMPLATES.map((b) => b.slug)).size, 3);
for (const b of B.BUILTIN_TEMPLATES) {
  const c = M.checkManifest(b.manifest);
  t(`manifiesto válido ${b.slug} ${c.errores.join("|")}`, c.ok, true);
  t(`slug válido ${b.slug}`, /^[a-z0-9]+(-[a-z0-9]+)*$/.test(b.slug), true);
  t(`descripción ${b.slug}`, b.description.length > 20 && b.description.length <= 600, true);
  t(`guía ${b.slug}`, b.setupGuide.split("\n").length >= 4 && b.setupGuide.length <= 2000, true);
  t(`categoría ${b.slug}`, b.category.length > 2 && b.category.length <= 40, true);
  // Nada nace con acceso del agente ni con secretos.
  t(`sin agentEnabled ${b.slug}`, (b.manifest.acciones || []).some((a) => a.agentEnabled === true), false);
  t(`sin secretos ${b.slug}`, /authSecret|\bc[ks]_[a-f0-9]{16,}/i.test(JSON.stringify(b.manifest)), false);
}
const woo = B.BUILTIN_TEMPLATES.find((b) => b.slug === "woocommerce");
t("woo resumen", M.checkManifest(woo.manifest).resumen, { conexiones: 1, acciones: 3, webhooks: 0 });
t("woo cuerpo es JSON", typeof JSON.parse(woo.manifest.acciones[2].body), "object");
t("woo crear pide confirmación", woo.manifest.acciones[2].requireConfirmation, true);
const hot = B.BUILTIN_TEMPLATES.find((b) => b.slug === "hotmart");
t("hotmart resumen", M.checkManifest(hot.manifest).resumen, { conexiones: 1, acciones: 0, webhooks: 0 });
t("hotmart secreto externo", hot.manifest.conexiones[0].avisos.secretoExterno, true);
const auto = B.BUILTIN_TEMPLATES.find((b) => b.slug === "make-zapier-n8n");
t("auto resumen", M.checkManifest(auto.manifest).resumen, { conexiones: 1, acciones: 1, webhooks: 1 });
t("auto cuerpo es JSON", typeof JSON.parse(auto.manifest.acciones[0].body), "object");

// --- Manifiesto: cabeceraEvento ---
const conAvisos = (extra) => ({ formato: "flowapp-integracion", version: 1, conexiones: [{ name: "Avisos X", baseUrl: "", authType: "NONE", avisos: { reglas: [], ...extra } }], acciones: [], webhooks: [] });
t("cabeceraEvento aceptada", M.checkManifest(conAvisos({ cabeceraEvento: "X-WC-Webhook-Topic" })).ok, true);
t("sin cabeceraEvento sigue válido", M.checkManifest(conAvisos({})).ok, true);
t("avisos sin firma se rechazan", M.checkManifest(conAvisos({ firma: { modo: "NONE", cabecera: "X" } })).ok, false);

// --- Evento por cabecera ---
t("evento del cuerpo", MAP.eventNameOf({ evento: "a.b" }, "evento"), "a.b");
t("evento del cuerpo si la cabecera no llega", MAP.eventNameOf({ status: "processing" }, "status", undefined), "processing");
t("la cabecera manda", MAP.eventNameOf({ status: "processing" }, "status", "order.updated"), "order.updated");
t("cabecera vacía no manda", MAP.eventNameOf({ status: "processing" }, "status", "  "), "processing");
t("sin nada", MAP.eventNameOf({}, "status", null), "");
t("regla por evento de cabecera", MAP.matchRule(woo.manifest.conexiones[0].avisos.reglas, "order.updated")?.evento, "order.updated");
t("id por cabecera", MAP.externalIdOf({ id: 9 }, "id", "order.updated", "{}", "del-1"), "order.updated:del-1");

// --- Firmas ---
const body = Buffer.from(JSON.stringify({ id: 77, number: "77", status: "processing", billing: { phone: "987654321" } }));
const secret = "s3cr3t-woo";
const b64 = crypto.createHmac("sha256", secret).update(body).digest("base64");
t("woo firma base64 ok", SIG.verifyHookSignature({ mode: "HMAC_BASE64", secret, header: b64, rawBody: body }).ok, true);
t("woo firma mala", SIG.verifyHookSignature({ mode: "HMAC_BASE64", secret, header: b64.slice(0, -3) + "AAA", rawBody: body }).ok, false);
t("woo otro secreto", SIG.verifyHookSignature({ mode: "HMAC_BASE64", secret: "otro", header: b64, rawBody: body }).ok, false);
t("hotmart token ok", SIG.verifyHookSignature({ mode: "TOKEN", secret: "hottok-123", header: "hottok-123", rawBody: body }).ok, true);
t("hotmart token malo", SIG.verifyHookSignature({ mode: "TOKEN", secret: "hottok-123", header: "hottok-124", rawBody: body }).ok, false);
t("hotmart sin cabecera", SIG.verifyHookSignature({ mode: "TOKEN", secret: "hottok-123", header: "", rawBody: body }).ok, false);
const now = 1800000000;
const v1 = (s) => crypto.createHmac("sha256", s).update(`${now}.`).update(body).digest("hex");
t("timestamp un v1", SIG.verifyHookSignature({ mode: "HMAC_TIMESTAMP", secret, header: `t=${now},v1=${v1(secret)}`, rawBody: body, nowSec: now }).ok, true);
t("timestamp dos v1, vale el primero", SIG.verifyHookSignature({ mode: "HMAC_TIMESTAMP", secret, header: `t=${now},v1=${v1(secret)},v1=${v1("viejo")}`, rawBody: body, nowSec: now }).ok, true);
t("timestamp dos v1, vale el segundo", SIG.verifyHookSignature({ mode: "HMAC_TIMESTAMP", secret, header: `t=${now},v1=${v1("viejo")},v1=${v1(secret)},v0=abc`, rawBody: body, nowSec: now }).ok, true);
t("timestamp ningún v1 vale", SIG.verifyHookSignature({ mode: "HMAC_TIMESTAMP", secret, header: `t=${now},v1=${v1("a")},v1=${v1("b")}`, rawBody: body, nowSec: now }).ok, false);
t("timestamp sin v1", SIG.verifyHookSignature({ mode: "HMAC_TIMESTAMP", secret, header: `t=${now},v0=abc`, rawBody: body, nowSec: now }).ok, false);
t("timestamp antiguo", SIG.verifyHookSignature({ mode: "HMAC_TIMESTAMP", secret, header: `t=${now},v1=${v1(secret)}`, rawBody: body, nowSec: now + 301 }).ok, false);

// --- Ping de alta ---
t("ping woo", H.isSetupPing({ webhook_id: "12" }), true);
t("no es ping: más campos", H.isSetupPing({ webhook_id: "12", id: 1 }), false);
t("no es ping: vacío", H.isSetupPing({}), false);
t("no es ping: null", H.isSetupPing(null), false);
t("no es ping: lista", H.isSetupPing(["webhook_id"]), false);

// --- Vitrina ---
t("mezcla sin repetir", SH.mergeShowcase([{ id: "1", name: "WhatsApp", logoUrl: "a" }, { id: "2", name: "woocommerce", logoUrl: null }], [{ name: "WooCommerce", category: "Tienda online", logoUrl: "w" }, { name: "Hotmart", category: "Infoproductos", logoUrl: null }]), [
  { name: "WhatsApp", category: null, logoUrl: "a" }, { name: "woocommerce", category: null, logoUrl: null }, { name: "Hotmart", category: "Infoproductos", logoUrl: null },
]);
t("vitrina vacía", SH.mergeShowcase([], []), []);
t("extras tolera basura", SH.asExtras([null, { name: "" }, { name: " Yape ", id: "y", logoUrl: "" }, 5]).map((e) => [e.id, e.name, e.logoUrl]), [["y", "Yape", null]]);
t("extras no lista", SH.asExtras({}), []);
t("esquema: nombre corto", SH.showcaseExtrasSchema.safeParse([{ name: "a" }]).success, false);
t("esquema: tope", SH.showcaseExtrasSchema.safeParse(Array.from({ length: 41 }, (_, i) => ({ name: `App ${i}` }))).success, false);
const own = UP.logoPublicUrl("0f8fad5b-d9cb-469f-a165-70867728950e.png");
t("logo propio", UP.isOwnLogoUrl(own), true);
t("logo ajeno", UP.isOwnLogoUrl("https://evil.test/uploads/platform/integrations/0f8fad5b-d9cb-469f-a165-70867728950e.png"), false);
t("logo con ruta", UP.isOwnLogoUrl(own.replace("0f8fad5b", "../0f8fad5b")), false);
t("logo svg", UP.isOwnLogoUrl(own.replace(".png", ".svg")), false);
t("logo null", UP.isOwnLogoUrl(null), false);

const CS = require(base + "modules/integration-catalog/integration-catalog.service.js");
t("canónico: orden de claves", CS.canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: null } }), CS.canonicalJson({ a: { c: null, d: [1, { y: 2, z: 1 }] }, b: 1 }));
t("canónico: valor distinto", CS.canonicalJson({ a: 1 }) === CS.canonicalJson({ a: 2 }), false);
t("canónico: orden de lista importa", CS.canonicalJson([1, 2]) === CS.canonicalJson([2, 1]), false);
for (const b of B.BUILTIN_TEMPLATES) t("canónico estable tras ida y vuelta " + b.slug, CS.canonicalJson(JSON.parse(JSON.stringify(b.manifest))), CS.canonicalJson(b.manifest));
console.log(`test-catalogo: ${ok} OK, ${bad} fallas`); process.exit(bad ? 1 : 0);

process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const crypto = require("crypto");
const base = process.argv[2] + "/dist/src/";
const R = require(base + "modules/http-actions/http-action-runner.js");
const O = require(base + "modules/http-actions/http-oauth.js");
const H = require(base + "lib/hmac-signature.js");
const W = require(base + "modules/outgoing-webhooks/outgoing-webhooks.service.js");
const K = require(base + "modules/inbound-api/inbound-keys.service.js");
const A = require(base + "modules/inbound-api/inbound-api.service.js");
const C = require(base + "lib/credentials-crypto.js");
const SC = require(base + "modules/http-actions/http-actions.schemas.js");
const REV = require(base + "modules/http-actions/integration-revisions.service.js");
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), JSON.stringify(want)); } };
const throws = (fn) => { try { fn(); return ""; } catch (e) { return e.message || "error"; } };

// --- firma
const sig = H.signPayload("whsec_abc", '{"a":1}', 1700000000);
const mac = crypto.createHmac("sha256", "whsec_abc").update('1700000000.{"a":1}').digest("hex");
t("firma formato", sig, `t=1700000000,v1=${mac}`);
t("misma firma que webhooks", W.signPayload("whsec_abc", '{"a":1}', 1700000000), sig);
t("secreto nuevo", /^whsec_[A-Za-z0-9_-]{30,}$/.test(H.newSigningSecret()), true);
t("secretos distintos", H.newSigningSecret() !== H.newSigningSecret(), true);

const enc = (v) => C.encryptCredential(v);
const req = (method, url, body) => ({ method, url, query: [], headers: [], bodyType: body == null ? "NONE" : "JSON", body, responseVar: "api", retries: 0 });
const baseConn = { baseUrl: "https://api.erp.com", authType: "NONE", authName: null, authSecret: null, headers: {}, timeoutMs: 5000, allowedHosts: [] };

// --- firma aplicada a la petición
let b = R.buildHttpRequest(req("POST", "/pedidos", '{"x":1}'), baseConn, {});
R.applySignature(b, { ...baseConn, signSecret: enc("whsec_abc") }, 1700000000);
t("cabecera de firma", b.headers["X-FlowApp-Signature"], H.signPayload("whsec_abc", '{"x":1}', 1700000000));
t("firma tapada en el registro", b.masked.headers["X-FlowApp-Signature"], "t=1700000000,v1=•••");
b = R.buildHttpRequest(req("GET", "/pedidos", null), baseConn, {});
R.applySignature(b, { ...baseConn, signSecret: enc("whsec_abc") }, 1700000000);
t("GET firma cuerpo vacío", b.headers["X-FlowApp-Signature"], H.signPayload("whsec_abc", "", 1700000000));
b = R.buildHttpRequest(req("GET", "/pedidos", null), baseConn, {});
R.applySignature(b, baseConn, 1700000000);
t("sin firma no agrega cabecera", "X-FlowApp-Signature" in b.headers, false);

// --- conexión: la firma solo viaja si está encendida
const row = { baseUrl: "https://api.erp.com", authType: "OAUTH2", authName: "cid", authSecret: enc("csecret"), headers: {}, timeoutMs: 5000, allowedHosts: [], oauthTokenUrl: " https://auth.erp.com/token ", oauthScope: "pedidos", signRequests: false, signSecret: enc("whsec_abc") };
let rc = R.toRunnableConnection(row);
t("tipo OAUTH2 reconocido", rc.authType, "OAUTH2");
t("url del token limpia", rc.oauthTokenUrl, "https://auth.erp.com/token");
t("firma apagada no carga secreto", rc.signSecret, null);
t("firma encendida carga secreto", !!R.toRunnableConnection({ ...row, signRequests: true }).signSecret, true);
t("tipo desconocido = NONE", R.toRunnableConnection({ ...row, authType: "RARO" }).authType, "NONE");

// --- OAuth2 en el armado: a la API viaja el token, nunca el client secret
b = R.buildHttpRequest(req("POST", "/pedidos", '{"x":1}'), rc, {}, { accessToken: "tok_123" });
t("bearer con token", b.headers.Authorization, "Bearer tok_123");
t("no viaja el client secret", JSON.stringify(b.headers).includes("csecret") || (b.body || "").includes("csecret") || b.url.includes("csecret"), false);
t("token tapado en registro", b.masked.headers.Authorization, "•••");
t("lo que se tapa es el token", b.secret, "tok_123");
b = R.buildHttpRequest(req("POST", "/eco", '{"t":"{{x}}"}'), rc, { x: "tok_123" }, { accessToken: "tok_123" });
t("token tapado en el cuerpo del registro", b.masked.body.includes("tok_123"), false);
b = R.buildHttpRequest(req("POST", "/pedidos", "{}"), rc, {});
t("vista previa sin token usa marcador", b.headers.Authorization, "Bearer •••");
t("OAuth2 respeta el dominio", /no es el dominio/.test(throws(() => R.buildHttpRequest(req("POST", "https://evil.example.com/x", "{}"), rc, {}, { accessToken: "tok_123" }))), true);
const oc = R.oauthClientOf(rc);
t("cliente oauth", [oc.tokenUrl, oc.clientId, oc.clientSecret, oc.scope], ["https://auth.erp.com/token", "cid", "csecret", "pedidos"]);

// --- respuesta del servidor de autorización
t("token ok", O.parseTokenResponse(200, '{"access_token":" abc ","expires_in":3600}'), { token: "abc", ttlS: 3600 });
t("sin expires_in", O.parseTokenResponse(200, '{"access_token":"abc"}').ttlS, 300);
t("expires enorme se acota", O.parseTokenResponse(200, '{"access_token":"abc","expires_in":99999999}').ttlS, 86400);
t("401 con motivo", /invalid_client/.test(throws(() => O.parseTokenResponse(401, '{"error":"invalid_client"}'))), true);
t("200 sin token", /sin access_token/.test(throws(() => O.parseTokenResponse(200, '{"ok":true}'))), true);
t("html no es token", /no dio un token/.test(throws(() => O.parseTokenResponse(200, "<html>"))), true);
t("llave de caché cambia con el secreto", O.oauthCacheKey(oc) !== O.oauthCacheKey({ ...oc, clientSecret: "otro" }), true);
t("llave de caché no trae el secreto", O.oauthCacheKey(oc).includes("csecret"), false);

// --- token: rechaza antes de llamar si falta algo
(async () => {
  const rej = async (c) => { try { await O.oauthAccessToken(c); return ""; } catch (e) { return e.message; } };
  t("sin url del token", /URL del token/.test(await rej({ ...oc, tokenUrl: "" })), true);
  t("url del token http", /URL del token/.test(await rej({ ...oc, tokenUrl: "http://auth.erp.com/t" })), true);
  t("sin client secret", /client id o el client secret/.test(await rej({ ...oc, clientSecret: "" })), true);

  // --- esquemas de conexión
  const mk = (x) => SC.createConnectionSchema.safeParse({ name: "ERP", baseUrl: "https://api.erp.com", ...x });
  t("acepta OAUTH2", mk({ authType: "OAUTH2", authName: "cid", oauthTokenUrl: "https://auth.erp.com/token" }).success, true);
  t("url del token debe ser https", mk({ authType: "OAUTH2", oauthTokenUrl: "http://auth.erp.com/token" }).success, false);
  t("edición no pisa la firma", "signRequests" in SC.updateConnectionSchema.parse({ name: "ERP 2" }), false);
  t("historial sin secreto de firma", Object.keys(REV.cleanSnapshot({ name: "x", signSecret: "zzz", authSecret: "a", signRequests: true })).sort(), ["name", "signRequests"]);

  // --- claves entrantes
  const k = K.newInboundKey();
  t("formato de clave", K.looksLikeInboundKey(k), true);
  t("huella sha256", K.hashInboundKey(k), crypto.createHash("sha256").update(k).digest("hex"));
  t("clave rara no pasa", [K.looksLikeInboundKey(""), K.looksLikeInboundKey("Bearer x"), K.looksLikeInboundKey("fa_corta"), K.looksLikeInboundKey("sk_" + "a".repeat(40))], [false, false, false, false]);
  t("clave inválida no consulta la base", await K.resolveInboundKey("no-es-clave"), null);

  // --- validación de la API entrante
  const p = (s, v) => s.safeParse(v).success;
  t("mensaje ok", p(A.sendMessageSchema, { cliente: { telefono: "51999888777" }, texto: "Hola" }), true);
  t("mensaje sin cliente", p(A.sendMessageSchema, { cliente: {}, texto: "Hola" }), false);
  t("mensaje vacío", p(A.sendMessageSchema, { cliente: { id: "x" } }), false);
  t("media http rechazada", p(A.sendMessageSchema, { cliente: { id: "x" }, mediaUrl: "http://a.com/x.png" }), false);
  t("media https ok", p(A.sendMessageSchema, { cliente: { referenciaExterna: "R7K2M9" }, mediaUrl: "https://a.com/x.png" }), true);
  t("recordatorio ok", p(A.scheduleReminderSchema, { cliente: { id: "x" }, mensaje: "Hola", enMinutos: 30 }), true);
  t("recordatorio sin fecha", p(A.scheduleReminderSchema, { cliente: { id: "x" }, mensaje: "Hola" }), false);
  t("recordatorio con dos fechas", p(A.scheduleReminderSchema, { cliente: { id: "x" }, mensaje: "Hola", enMinutos: 30, enviarEn: "2027-01-01T10:00:00-05:00" }), false);
  t("pedido estado ok", p(A.updateOrderSchema, { estado: "PAGADO" }), true);
  t("pedido estado inventado", p(A.updateOrderSchema, { estado: "REGALADO" }), false);
  t("pedido vacío", p(A.updateOrderSchema, { nota: "x" }), false);
  t("pedido solo guía", p(A.updateOrderSchema, { guia: "ABC123" }), true);
  t("humano ok", p(A.handoffSchema, { cliente: { telefono: "51999888777" }, activar: true }), true);
  t("humano sin activar", p(A.handoffSchema, { cliente: { telefono: "51999888777" } }), false);
  t("crm etiquetas", p(A.crmSchema, { cliente: { id: "x" }, agregarEtiquetas: ["VIP"] }), true);
  t("crm sin nada", p(A.crmSchema, { cliente: { id: "x" } }), false);
  t("crm sin columna", p(A.crmSchema, { cliente: { id: "x" }, crm: "Ventas" }), false);
  t("crm con tablero y columna", p(A.crmSchema, { cliente: { id: "x" }, crm: "Ventas", columna: "Pagó" }), true);

  console.log(`E7b: ${ok} OK, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})();

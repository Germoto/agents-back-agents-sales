process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const crypto = require("crypto");
const base = process.argv[2] + "/dist/src/";
const G = require(base + "modules/inbound-hooks/inbound-hook-signature.js");
const K = require(base + "modules/inbound-hooks/inbound-hook-mapping.js");
const A = require(base + "lib/aviso-context.js");
const N = require(base + "modules/agent/external-notes.js");
const PR = require(base + "modules/agent/agent-prompt.js");
const M = require(base + "modules/http-actions/integration-manifest.service.js");
const P = require(base + "modules/copilot/copilot-permissions.js");
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), JSON.stringify(want)); } };

// --- firma
const secret = "avsec_prueba_123", body = JSON.stringify({ evento: "reserva.cancelada", id: "ev_1", codigo: "R7K2M9" });
const hex = crypto.createHmac("sha256", secret).update(body).digest("hex");
const b64 = crypto.createHmac("sha256", secret).update(body).digest("base64");
const v = (mode, header, extra = {}) => G.verifyHookSignature({ mode, secret, header, rawBody: Buffer.from(body), ...extra }).ok;
t("hex válida", v("HMAC_HEX", hex), true);
t("hex con prefijo sha256=", v("HMAC_HEX", "sha256=" + hex), true);
t("hex en mayúsculas", v("HMAC_HEX", hex.toUpperCase()), true);
t("hex inválida", v("HMAC_HEX", hex.replace(/.$/, hex.endsWith("0") ? "1" : "0")), false);
t("hex sin cabecera", v("HMAC_HEX", ""), false);
t("hex cuerpo alterado", G.verifyHookSignature({ mode: "HMAC_HEX", secret, header: hex, rawBody: body + " " }).ok, false);
t("hex otro secreto", G.verifyHookSignature({ mode: "HMAC_HEX", secret: "otro", header: hex, rawBody: body }).ok, false);
t("base64 válida", v("HMAC_BASE64", b64), true);
t("base64url válida", v("HMAC_BASE64", b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")), true);
t("base64 inválida", v("HMAC_BASE64", "AAAA" + b64.slice(4)), false);
const now = 1_800_000_000, mac = (ts) => crypto.createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
t("timestamp válida", v("HMAC_TIMESTAMP", `t=${now},v1=${mac(now)}`, { nowSec: now + 10 }), true);
t("timestamp vieja", v("HMAC_TIMESTAMP", `t=${now},v1=${mac(now)}`, { nowSec: now + 301 }), false);
t("timestamp mal formada", v("HMAC_TIMESTAMP", mac(now), { nowSec: now }), false);
t("timestamp firma de otro t", v("HMAC_TIMESTAMP", `t=${now + 1},v1=${mac(now)}`, { nowSec: now }), false);
t("token válido", v("TOKEN", secret), true);
t("token con Bearer", v("TOKEN", "Bearer " + secret), true);
t("token inválido", v("TOKEN", secret + "x"), false);
t("sin firma", v("NONE", ""), true);
t("sin secreto guardado", G.verifyHookSignature({ mode: "HMAC_HEX", secret: "", header: hex, rawBody: body }).ok, false);

// --- lectura del aviso
const aviso = { evento: "reserva.cancelada", id: "ev_1", codigo: "R7K2M9", origen: "PANEL", data: { event: "x.y", reserva: { codigo: "ABC" }, items: [{ sku: "s1" }] } };
t("ruta simple", K.getPath(aviso, "codigo"), "R7K2M9");
t("ruta anidada", K.getPath(aviso, "data.reserva.codigo"), "ABC");
t("ruta con índice", K.getPath(aviso, "data.items[0].sku"), "s1");
t("ruta inexistente", K.getPath(aviso, "a.b.c"), undefined);
t("evento", K.eventNameOf(aviso, "evento"), "reserva.cancelada");
t("evento anidado", K.eventNameOf(aviso, "data.event"), "x.y");
t("evento ausente", K.eventNameOf(aviso, "type"), "");
t("id del aviso", K.externalIdOf(aviso, "id", "reserva.cancelada", body), "reserva.cancelada:ev_1");
const h1 = K.externalIdOf(aviso, "", "e", body), h2 = K.externalIdOf(aviso, "noexiste", "e", body), h3 = K.externalIdOf(aviso, "", "e", body + " ");
t("sin id usa huella", [h1.startsWith("sha:"), h1 === h2, h1 === h3], [true, true, false]);
t("origen ignorado", K.shouldIgnore({ campo: "origen", valores: ["AGENTE"] }, { origen: "agente" }), true);
t("origen distinto", K.shouldIgnore({ campo: "origen", valores: ["AGENTE"] }, aviso), false);
t("sin filtro", K.shouldIgnore(null, aviso), false);
t("filtro sin el campo", K.shouldIgnore({ campo: "origen", valores: ["AGENTE"] }, {}), false);

// --- reglas
const rules = [{ evento: "Reserva.Cancelada", acciones: [{ tipo: "actualizar_pedido", pedido: "{{aviso.codigo}}", estado: "CANCELADO" }] }, { evento: "*", acciones: [{ tipo: "nota_conversacion", texto: "Llegó {{aviso.evento}}", cliente: { telefono: "{{aviso.tel}}" } }] }];
t("regla sin distinguir mayúsculas", K.matchRule(rules, "reserva.cancelada").evento, "Reserva.Cancelada");
t("comodín", K.matchRule(rules, "otro").evento, "*");
t("sin regla", K.matchRule([rules[0]], "otro"), null);
t("reglas válidas", K.checkRules(rules).ok, true);
t("evento repetido", K.checkRules([rules[0], { ...rules[0], evento: "reserva.cancelada" }]).ok, false);
t("tipo desconocido", K.checkRules([{ evento: "x", acciones: [{ tipo: "borrar_todo" }] }]).ok, false);
t("sin acciones", K.checkRules([{ evento: "x", acciones: [] }]).ok, false);
t("mensaje vacío", K.checkRules([{ evento: "x", acciones: [{ tipo: "enviar_mensaje" }] }]).ok, false);
t("recordatorio con dos tiempos", K.checkRules([{ evento: "x", acciones: [{ tipo: "programar_recordatorio", mensaje: "hola", enMinutos: 5, enviarEn: "2027-01-01T10:00:00-05:00" }] }]).ok, false);
t("cancelar sin id ni todos", K.checkRules([{ evento: "x", acciones: [{ tipo: "cancelar_recordatorio" }] }]).ok, false);
t("crm sin columna", K.checkRules([{ evento: "x", acciones: [{ tipo: "crm", crm: "Ventas" }] }]).ok, false);
t("pedido sin cambio", K.checkRules([{ evento: "x", acciones: [{ tipo: "actualizar_pedido", pedido: "{{aviso.codigo}}" }] }]).ok, false);
t("estado inventado", K.checkRules([{ evento: "x", acciones: [{ tipo: "actualizar_pedido", pedido: "a", estado: "VOLANDO" }] }]).ok, false);
t("nota válida", K.checkRules([{ evento: "x", acciones: [{ tipo: "nota_conversacion", texto: "ok" }] }]).ok, true);
t("nota demasiado larga", K.checkRules([{ evento: "x", acciones: [{ tipo: "nota_conversacion", texto: "a".repeat(501) }] }]).ok, false);
t("asRules descarta basura", K.asRules([rules[0], { evento: "", acciones: [] }, "x"]).length, 1);
t("asRules sin lista", K.asRules(null), []);

// --- variables
const vars = K.avisoVars(aviso);
t("variable anidada", vars["aviso.data.reserva.codigo"], "ABC");
let r = K.renderAction({ tipo: "enviar_mensaje", texto: "Tu reserva {{aviso.codigo}} fue cancelada ({{ aviso.data.reserva.codigo }})", cliente: { referenciaExterna: "{{aviso.codigo}}" } }, vars);
t("render", [r.value.texto, r.value.cliente.referenciaExterna, r.faltan], ["Tu reserva R7K2M9 fue cancelada (ABC)", "R7K2M9", []]);
r = K.renderAction({ tipo: "enviar_mensaje", texto: "Motivo: {{aviso.motivo}}" }, vars);
t("variable faltante", r.faltan, ["aviso.motivo"]);
r = K.renderAction({ tipo: "atencion_humana", activar: true, motivo: "fijo" }, vars);
t("no toca booleanos", [r.value.activar, r.value.motivo, r.faltan], [true, "fijo", []]);
r = K.renderAction({ tipo: "crm", agregarEtiquetas: ["{{aviso.origen}}", "VIP"] }, vars);
t("render en listas", r.value.agregarEtiquetas, ["PANEL", "VIP"]);
t("variable vacía cuenta como faltante", K.renderAction({ texto: "{{aviso.x}}" }, { "aviso.x": "  " }).faltan, ["aviso.x"]);

// --- estado final
t("todo bien", K.overallStatus([{ ok: true }, { ok: true }]), "PROCESADO");
t("parcial", K.overallStatus([{ ok: true }, { ok: false }, { ok: false, omitida: true }]), "PARCIAL");
t("error", K.overallStatus([{ ok: false }, { ok: false, omitida: true }]), "ERROR");

// --- anti-bucles
const ctx = { connectionId: "c1", hosts: A.connectionHosts({ baseUrl: "https://API.Canchas.com/v1", testBaseUrl: "https://test.canchas.com", allowedHosts: ["pagos.canchas.com"] }) };
t("dominios de la conexión", ctx.hosts, ["api.canchas.com", "test.canchas.com", "pagos.canchas.com"]);
const own = new Set(["a1"]);
t("acción de la misma conexión", A.hookGoesToSameSystem({ url: null, actionId: "a1" }, ctx, own), true);
t("acción de otra conexión", A.hookGoesToSameSystem({ url: null, actionId: "a9" }, ctx, own), false);
t("URL del mismo dominio", A.hookGoesToSameSystem({ url: "https://api.canchas.com/hooks", actionId: null }, ctx, own), true);
t("URL de dominio permitido", A.hookGoesToSameSystem({ url: "https://pagos.canchas.com/x", actionId: null }, ctx, own), true);
t("URL de otro sistema", A.hookGoesToSameSystem({ url: "https://contabilidad.com/x", actionId: null }, ctx, own), false);
t("fuera de un aviso no hay contexto", A.currentAviso(), null);
t("dentro de un aviso", A.runInAviso(ctx, () => A.currentAviso().connectionId), "c1");

// --- notas para el agente
const notes = N.formatExternalNotes([{ message: "🔔 El local canceló la reserva R7K2M9", createdAt: new Date("2026-12-02T15:30:00Z") }, { message: "   ", createdAt: new Date() }], "America/Lima");
t("nota formateada", [notes.length, notes[0].text, /2\/12/.test(notes[0].when), /10:30/.test(notes[0].when)], [1, "El local canceló la reserva R7K2M9", true, true]);
t("nota recortada", N.formatExternalNotes([{ message: "a".repeat(900), createdAt: new Date() }], null)[0].text.length, 500);

// --- manifiesto
const man = (avisos) => ({ formato: "flowapp-integracion", version: 1, conexiones: [{ name: "API Canchas", baseUrl: "https://api.canchas.com", authType: "BEARER", ...(avisos ? { avisos } : {}) }], acciones: [] });
t("paquete con avisos", M.checkManifest(man({ campoEvento: "evento", reglas: rules })).ok, true);
t("paquete sin avisos sigue igual", M.checkManifest(man()).ok, true);
let c = M.checkManifest(man({ reglas: [{ evento: "x", acciones: [{ tipo: "inventada" }] }] }));
t("avisos con mapeo inválido", [c.ok, /Avisos de «API Canchas»/.test(c.errores.join())], [false, true]);
t("avisos sin firma no viajan", M.checkManifest(man({ firma: { modo: "NONE", cabecera: "X" }, reglas: [] })).ok, false);

// --- permisos del Copiloto
const isRead = (n, a = {}) => (P.isReadCall(n, a));
if (P.isReadCall) {
  t("ver_avisos_recibidos es lectura", isRead("ver_avisos_recibidos"), true);
  t("probar_mapeo_avisos es lectura", isRead("probar_mapeo_avisos"), true);
  t("crear_url_avisos escribe", isRead("crear_url_avisos"), false);
  t("configurar_mapeo_avisos escribe", isRead("configurar_mapeo_avisos"), false);
} else console.log("AVISO: copilot-permissions exporta", Object.keys(P).join(", "));


// --- firma con el timestamp en su propia cabecera
const wsecret = "whsec_c2VjcmV0by1kZS1wcnVlYmE", T = 1_800_000_000;
const sign = (tpl, ts, enc = "hex", sec = wsecret) => crypto.createHmac("sha256", sec).update(tpl.replace("{timestamp}", ts).replace("{cuerpo}", body)).digest(enc);
const O = (x = {}) => G.signOptionsSchema.parse(x);
const vc = (header, ts, opts = {}, extra = {}) => G.verifyHookSignature({ mode: "HMAC_TIMESTAMP_CABECERA", secret: wsecret, header, timestampHeader: ts, rawBody: Buffer.from(body), options: O(opts), nowSec: T + 5, ...extra });
const D = "{timestamp}.{cuerpo}";
t("cabeceras separadas: válida con sha256=", vc("sha256=" + sign(D, String(T)), String(T), { prefijo: "sha256=" }).ok, true);
t("sin prefijo configurado y sin prefijo", vc(sign(D, String(T)), String(T)).ok, true);
t("prefijo configurado pero el valor llega sin él", vc(sign(D, String(T)), String(T), { prefijo: "sha256=" }).ok, true);
t("hex en mayúsculas", vc("SHA256=" + sign(D, String(T)).toUpperCase(), String(T), { prefijo: "sha256=" }).ok, true);
t("el secreto se usa tal cual (no decodificado)", vc(sign(D, String(T), "hex", Buffer.from("c2VjcmV0by1kZS1wcnVlYmE", "base64")), String(T)).ok, false);
t("salida base64", vc(sign(D, String(T), "base64"), String(T), { salida: "base64" }).ok, true);
t("base64 con prefijo", vc("v1," + sign(D, String(T), "base64"), String(T), { salida: "base64", prefijo: "v1," }).ok, true);
t("plantilla con dos puntos", vc(sign("{timestamp}:{cuerpo}", String(T)), String(T), { plantilla: "{timestamp}:{cuerpo}" }).ok, true);
t("plantilla solo cuerpo", vc(sign("{cuerpo}", String(T)), String(T), { plantilla: "{cuerpo}" }).ok, true);
t("plantilla con texto antes y después", vc(sign("v0:{timestamp}:{cuerpo}:fin", String(T)), String(T), { plantilla: "v0:{timestamp}:{cuerpo}:fin" }).ok, true);
t("plantilla equivocada no coincide", vc(sign("{timestamp}:{cuerpo}", String(T)), String(T)).ok, false);
const ms = String(T * 1000), iso = new Date(T * 1000).toISOString();
t("timestamp en milisegundos", vc(sign(D, ms), ms).ok, true);
t("timestamp ISO", vc(sign(D, iso), iso).ok, true);
t("aviso viejo", vc(sign(D, String(T)), String(T), {}, { nowSec: T + 301 }).ok, false);
t("aviso viejo con tolerancia mayor", vc(sign(D, String(T)), String(T), { toleranciaSeg: 3600 }, { nowSec: T + 301 }).ok, true);
t("tolerancia 0 no mira la antigüedad", vc(sign(D, String(T)), String(T), { toleranciaSeg: 0 }, { nowSec: T + 999999 }).ok, true);
t("tolerancia 0 acepta timestamp no numérico", vc(sign(D, "abc"), "abc", { toleranciaSeg: 0 }).ok, true);
t("timestamp ilegible con tolerancia", vc(sign(D, "abc"), "abc").ok, false);
t("falta la cabecera del timestamp", [vc(sign(D, String(T)), "").ok, /X-Timestamp/.test(vc(sign(D, String(T)), "").error)], [false, true]);
t("firma de otro timestamp", vc(sign(D, String(T)), String(T + 1)).ok, false);
t("cuerpo alterado", G.verifyHookSignature({ mode: "HMAC_TIMESTAMP_CABECERA", secret: wsecret, header: sign(D, String(T)), timestampHeader: String(T), rawBody: body + " ", options: O(), nowSec: T }).ok, false);
t("otro secreto", G.verifyHookSignature({ mode: "HMAC_TIMESTAMP_CABECERA", secret: "whsec_otro", header: sign(D, String(T)), timestampHeader: String(T), rawBody: body, options: O(), nowSec: T }).ok, false);
t("sin opciones usa los valores por defecto", G.verifyHookSignature({ mode: "HMAC_TIMESTAMP_CABECERA", secret: wsecret, header: sign(D, String(T)), timestampHeader: String(T), rawBody: body, nowSec: T }).ok, true);
t("valores por defecto", O(), { cabeceraTimestamp: "X-Timestamp", plantilla: "{timestamp}.{cuerpo}", prefijo: "", salida: "hex", toleranciaSeg: 300 });
t("plantilla sin {cuerpo} se rechaza", G.signOptionsSchema.safeParse({ plantilla: "{timestamp}" }).success, false);
t("plantilla con {cuerpo} dos veces se rechaza", G.signOptionsSchema.safeParse({ plantilla: "{cuerpo}{cuerpo}" }).success, false);
t("cabecera del timestamp inválida", G.signOptionsSchema.safeParse({ cabeceraTimestamp: "X Bad:" }).success, false);
t("salida inventada", G.signOptionsSchema.safeParse({ salida: "binario" }).success, false);
t("tolerancia negativa", G.signOptionsSchema.safeParse({ toleranciaSeg: -1 }).success, false);
t("opciones guardadas rotas vuelven al valor por defecto", G.asSignOptions({ plantilla: "x" }).plantilla, "{timestamp}.{cuerpo}");
t("timestampToSec", [G.timestampToSec("1800000000"), G.timestampToSec("1800000000000"), G.timestampToSec("2027-01-15T08:00:00Z"), G.timestampToSec("x"), G.timestampToSec("")], [1800000000, 1800000000, 1800000000, null, null]);
// los modos anteriores no cambian
t("HMAC_HEX sigue igual", v("HMAC_HEX", "sha256=" + hex), true);
t("HMAC_TIMESTAMP sigue igual", v("HMAC_TIMESTAMP", `t=${now},v1=${mac(now)}`, { nowSec: now }), true);

// --- id del aviso por cabecera
t("id por cabecera manda", K.externalIdOf(aviso, "id", "reserva.cancelada", body, "hdr_9"), "reserva.cancelada:hdr_9");
t("sin cabecera usa el campo", K.externalIdOf(aviso, "id", "reserva.cancelada", body, undefined), "reserva.cancelada:ev_1");
t("cabecera vacía usa el campo", K.externalIdOf(aviso, "id", "reserva.cancelada", body, "  "), "reserva.cancelada:ev_1");
t("sin cabecera ni campo usa la huella", K.externalIdOf(aviso, "", "e", body, null).startsWith("sha:"), true);

// --- manifiesto con las opciones
c = M.checkManifest(man({ firma: { modo: "HMAC_TIMESTAMP_CABECERA", cabecera: "X-Microapps-Signature", opciones: { cabeceraTimestamp: "X-Microapps-Timestamp", prefijo: "sha256=" } }, cabeceraId: "X-Microapps-Event-Id", reglas: rules }));
t("paquete con firma en cabeceras separadas", c.ok, true);
t("paquete con plantilla inválida", M.checkManifest(man({ firma: { modo: "HMAC_TIMESTAMP_CABECERA", cabecera: "X-S", opciones: { plantilla: "nada" } }, reglas: [] })).ok, false);


// --- pago acumulado en actualizar_pedido
t("monto numérico", K.parseAmount(150.5), 150.5);
t("monto en texto", K.parseAmount("150.50"), 150.5);
t("monto con coma decimal", K.parseAmount("150,50"), 150.5);
t("monto con miles", K.parseAmount("1,500.00"), 1500);
t("monto con símbolo", K.parseAmount("S/ 80.00"), 80);
t("monto cero", K.parseAmount("0"), 0);
t("monto vacío", K.parseAmount(""), null);
t("monto negativo", K.parseAmount("-5"), null);
t("monto no numérico", K.parseAmount("pendiente"), null);
t("redondeo a céntimos", K.parseAmount(10.005), 10.01);
t("primer pago", K.paymentDelta(50, 0), 50);
t("segundo pago suma solo la diferencia", K.paymentDelta(120, 50), 70);
t("aviso repetido no suma", K.paymentDelta(50, 50), 0);
t("acumulado menor no resta", K.paymentDelta(30, 50), 0);
t("diferencia de redondeo no cuenta", K.paymentDelta(50.004, 50), 0);
t("sin decimales raros", K.paymentDelta(0.3, 0.1), 0.2);
t("regla solo con pago es válida", K.checkRules([{ evento: "pago", acciones: [{ tipo: "actualizar_pedido", pedido: "{{aviso.codigo}}", pagado: "{{aviso.datos.pagado.decimal}}", referenciaPago: "{{aviso.op}}", metodo: "yape" }] }]).ok, true);
t("pago numérico fijo", K.checkRules([{ evento: "pago", acciones: [{ tipo: "actualizar_pedido", pedido: "a", pagado: 80 }] }]).ok, true);
t("pago negativo fijo se rechaza", K.checkRules([{ evento: "pago", acciones: [{ tipo: "actualizar_pedido", pedido: "a", pagado: -1 }] }]).ok, false);
r = K.renderAction({ tipo: "actualizar_pedido", pedido: "{{aviso.codigo}}", pagado: "{{aviso.datos.pagado.decimal}}" }, K.avisoVars({ codigo: "R1", datos: { pagado: { decimal: "80.00" } } }));
t("pago tomado del aviso", [r.value.pagado, K.parseAmount(r.value.pagado), r.faltan], ["80.00", 80, []]);
t("pago que el aviso no trae", K.renderAction({ pagado: "{{aviso.datos.pagado.decimal}}" }, K.avisoVars({ codigo: "R1" })).faltan, ["aviso.datos.pagado.decimal"]);

console.log(`${ok} OK, ${bad} fallas`); process.exit(bad ? 1 : 0);

process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const R = require(process.argv[2] + "/dist/src/modules/http-actions/http-action-runner.js");
const S = require(process.argv[2] + "/dist/src/modules/http-actions/http-actions.service.js");
const L = require(process.argv[2] + "/dist/src/modules/secure-links/secure-links.service.js");
const C = require(process.argv[2] + "/dist/src/lib/credentials-crypto.js");
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), JSON.stringify(want)); } };
// la credencial solo viaja a su dominio
const conn = { baseUrl: "https://api.canchas.com/v1", allowedHosts: ["pagos.canchas.com"] };
t("mismo dominio", R.credentialHostAllowed(conn, "https://api.canchas.com/v1/reservas"), true);
t("dominio permitido", R.credentialHostAllowed(conn, "https://pagos.canchas.com/cobro"), true);
t("otro dominio", R.credentialHostAllowed(conn, "https://evil.example.com/robar"), false);
t("subdominio distinto", R.credentialHostAllowed(conn, "https://api.canchas.com.evil.com/x"), false);
t("mayúsculas", R.credentialHostAllowed(conn, "https://API.Canchas.com/x"), true);
t("sin base ni lista no restringe", R.credentialHostAllowed({ baseUrl: "", allowedHosts: [] }, "https://loquesea.com"), true);
t("sin base con lista", R.credentialHostAllowed({ baseUrl: "", allowedHosts: ["a.com"] }, "https://b.com"), false);
t("limpia dominios", R.cleanHosts(["https://Pagos.Canchas.com/ruta", " a.com ", "sin-punto", "b.com:8443", 5, "a.com"]), ["pagos.canchas.com", "a.com", "b.com:8443"]);
t("no es lista", R.cleanHosts("a.com"), []);
// de punta a punta en el armado de la petición: bloquea antes de enviar
const secret = C.encryptCredential("clave-secreta-123");
const req = (url) => ({ method: "POST", url, query: [], headers: [], bodyType: "JSON", body: "{}", responseVar: "api", retries: 0 });
const rc = { baseUrl: "https://api.canchas.com", authType: "BEARER", authName: null, authSecret: secret, headers: {}, timeoutMs: 5000, allowedHosts: [] };
let b = R.buildHttpRequest(req("/reservas"), rc, {});
t("relativa lleva credencial", b.headers.Authorization, "Bearer clave-secreta-123");
t("registro enmascarado", b.masked.headers.Authorization, "•••");
let threw = ""; try { R.buildHttpRequest(req("https://evil.example.com/x"), rc, {}); } catch (e) { threw = e.message; }
t("absoluta a otro dominio se bloquea", /no es el dominio de su conexión/.test(threw), true);
threw = ""; try { R.buildHttpRequest(req("https://{{param.host}}/x"), rc, { "param.host": "evil.example.com" }); } catch (e) { threw = e.message; }
t("dominio inyectado por variable se bloquea", /no es el dominio/.test(threw), true);
b = R.buildHttpRequest(req("https://otro.com/x"), { ...rc, authSecret: null }, {});
t("sin credencial no restringe", b.url, "https://otro.com/x");
// alcance
t("sin alcance", S.actionInScope(null, { productIds: [], adSourceIds: [] }), true);
const sc = S.asActionScope({ productIds: ["p1"], adSourceIds: ["ad9"] });
t("por producto", S.actionInScope(sc, { productIds: ["p1"], adSourceIds: [] }), true);
t("por anuncio", S.actionInScope(sc, { productIds: ["p2"], adSourceIds: ["ad9"] }), true);
t("fuera de alcance", S.actionInScope(sc, { productIds: ["p2"], adSourceIds: ["ad1"] }), false);
t("chat sin datos", S.actionInScope(sc, { productIds: [], adSourceIds: [] }), false);
t("alcance vacío = sin alcance", S.asActionScope({ productIds: [], adSourceIds: [] }), null);
t("alcance inválido", S.asActionScope("x"), null);
// enlaces: solo se guarda la huella
const h = L.hashToken("token-de-prueba-123456789");
t("huella", [/^[0-9a-f]{64}$/.test(h), h !== "token-de-prueba-123456789", h === L.hashToken("token-de-prueba-123456789")], [true, true, true]);
console.log(`${ok} OK, ${bad} fallas`); process.exit(bad ? 1 : 0);

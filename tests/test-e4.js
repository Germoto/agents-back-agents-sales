process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const A = require(process.argv[2] + "/dist/src/modules/http-actions/http-alerts.service.js");
const R = require(process.argv[2] + "/dist/src/modules/http-actions/http-action-runner.js");
const V = require(process.argv[2] + "/dist/src/modules/http-actions/integration-revisions.service.js");
const X = require(process.argv[2] + "/dist/src/modules/http-actions/http-action-response.js");
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), JSON.stringify(want)); } };
const now = new Date("2026-12-05T12:00:00Z"); const h = (n) => new Date(now.getTime() - n * 3600_000);
const base = { enabled: true, threshold: 3, failures: 1, httpStatus: 500, alertedAt: null, now };
t("apagadas", A.shouldAlert({ ...base, enabled: false, failures: 9 }), false);
t("bajo el umbral", A.shouldAlert(base), false);
t("llega al umbral", A.shouldAlert({ ...base, failures: 3 }), true);
t("401 al primero", A.shouldAlert({ ...base, httpStatus: 401 }), true);
t("403 al primero", A.shouldAlert({ ...base, httpStatus: 403 }), true);
t("ya avisó hace 1 h", A.shouldAlert({ ...base, failures: 8, alertedAt: h(1) }), false);
t("avisó hace 7 h", A.shouldAlert({ ...base, failures: 8, alertedAt: h(7) }), true);
t("401 ya avisado", A.shouldAlert({ ...base, httpStatus: 401, alertedAt: h(2) }), false);
t("timeout cuenta", A.shouldAlert({ ...base, httpStatus: null, failures: 3 }), true);
t("texto 401", /sin acceso[\s\S]*conexión «API Canchas»/.test(A.alertText({ actionName: "crear reserva", connectionName: "API Canchas", failures: 1, httpStatus: 401, error: null })), true);
t("texto fallos", /falló 3 veces seguidas \(último error: La API respondió HTTP 500\)/.test(A.alertText({ actionName: "crear reserva", connectionName: null, failures: 3, httpStatus: 500, error: "La API respondió HTTP 500" })), true);
// entorno de prueba
const row = { baseUrl: "https://api.x.com", authType: "BEARER", authName: null, authSecret: "enc:prod", headers: { a: "1" }, timeoutMs: 9000, testBaseUrl: "https://sandbox.x.com", testAuthSecret: "enc:test", useTest: false };
t("prod por defecto", [R.toRunnableConnection(row).baseUrl, R.toRunnableConnection(row).isTest], ["https://api.x.com", undefined]);
let c = R.toRunnableConnection({ ...row, useTest: true });
t("interruptor en prueba", [c.baseUrl, c.authSecret, c.isTest, c.timeoutMs], ["https://sandbox.x.com", "enc:test", true, 9000]);
c = R.toRunnableConnection(row, { forceTest: true }); t("prueba forzada", [c.baseUrl, c.isTest], ["https://sandbox.x.com", true]);
c = R.toRunnableConnection({ ...row, testAuthSecret: null, useTest: true }); t("sin credencial de prueba usa la principal", c.authSecret, "enc:prod");
c = R.toRunnableConnection({ ...row, testBaseUrl: "", useTest: true }); t("sin URL de prueba sigue en prod", [c.baseUrl, c.isTest], ["https://api.x.com", undefined]);
c = R.toRunnableConnection({ ...row, testBaseUrl: null }, { forceTest: true }); t("forzada sin URL sigue en prod", c.baseUrl, "https://api.x.com");
// el historial nunca guarda credenciales
t("historial sin credenciales", Object.keys(V.cleanSnapshot({ name: "A", authSecret: "x", testAuthSecret: "y", testBaseUrl: "https://s", consecutiveFailures: 2, alertedAt: new Date() })).sort(), ["name", "testBaseUrl"]);
// vista previa
const cfg = { responseSelect: ["items[*].id"], responseMaxItems: 2, replyField: "mensaje", saveVars: [{ var: "codigo", path: "codigo" }], errorMap: [{ status: 422, conducta: "explicar_motivo" }] };
const pv = X.previewAgentOutcome(cfg, { ok: true, httpStatus: 200, json: { items: [{ id: 1, x: 9 }, { id: 2 }, { id: 3 }], mensaje: "Listo", codigo: "R1" } });
t("vista previa ok", [pv.veElAgente, pv.recortado, pv.mensajeListoParaElCliente, pv.variablesQueGuardaria], [{ items: [{ id: 1 }, { id: 2 }] }, { items: 1 }, "Listo", { "var.codigo": "R1" }]);
const pe = X.previewAgentOutcome(cfg, { ok: false, httpStatus: 422, json: { message: "Fuera de horario" } });
t("vista previa error", [pe.conducta, pe.motivoParaElCliente], ["explicar_motivo", "Fuera de horario"]);
t("vista previa sin regla", /genérico/.test(X.previewAgentOutcome(cfg, { ok: false, httpStatus: 500, json: null }).conducta), true);
console.log(`${ok} OK, ${bad} fallas`); process.exit(bad ? 1 : 0);

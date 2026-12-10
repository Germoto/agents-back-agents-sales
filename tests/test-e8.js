process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const base = process.argv[2] + "/dist/src/";
const M = require(base + "modules/http-actions/integration-manifest.service.js");
const C = require(base + "modules/integration-catalog/integration-catalog.service.js");
const T = require(base + "modules/http-actions/integration-test.service.js");
const P = require(base + "modules/copilot/copilot-permissions.js");
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), JSON.stringify(want)); } };
const action = (name, extra = {}) => ({ name, method: "GET", url: "/disponibilidad", query: [], headers: [], bodyType: "NONE", responseVar: "api", retries: 0, conexion: "API Canchas", ...extra });
const man = (x = {}) => ({ formato: "flowapp-integracion", version: 1, conexiones: [{ name: "API Canchas", baseUrl: "https://api.canchas.com", authType: "BEARER" }], acciones: [action("consultar disponibilidad"), action("confirmar reserva", { method: "POST", url: "/reservas/confirmar", bodyType: "JSON", body: "{}" })], webhooks: [{ name: "Confirmar al aprobar", eventos: ["comprobante.aprobado"], accion: "confirmar reserva" }], ...x });

// --- manifiesto
let c = M.checkManifest(man());
t("paquete válido", [c.ok, c.resumen], [true, { conexiones: 1, acciones: 2, webhooks: 1 }]);
t("formato desconocido", M.checkManifest({ formato: "otro", version: 1 }).ok, false);
t("versión futura", M.checkManifest(man({ version: 99 })).ok, false);
c = M.checkManifest(man({ webhooks: [{ name: "X al aprobar", eventos: ["comprobante.aprobado"], accion: "no existe" }] }));
t("webhook sin su acción", [c.ok, /no está en el paquete/.test(c.errores.join())], [false, true]);
t("evento inventado", M.checkManifest(man({ webhooks: [{ name: "Raro", eventos: ["algo.raro"], accion: "confirmar reserva" }] })).ok, false);
c = M.checkManifest(man({ acciones: [action("dup"), action("DUP")] , webhooks: [] }));
t("acciones repetidas", [c.ok, /dos acciones/.test(c.errores.join())], [false, true]);
c = M.checkManifest(man({ acciones: [action("suelta", { conexion: "Otra API" })], webhooks: [] }));
t("conexión que no viene", [c.ok, /no está en el paquete/.test(c.errores.join())], [false, true]);
t("paquete vacío", M.checkManifest({ formato: "flowapp-integracion", version: 1 }).ok, false);
c = M.checkManifest(man({ acciones: [action("mala", { method: "TELETRANSPORTAR" })], webhooks: [] }));
t("acción inválida", c.ok, false);
t("sin webhooks también vale", M.checkManifest(man({ webhooks: undefined })).ok, true);
t("webhook de URL no entra", M.checkManifest(man({ webhooks: [{ name: "A mi servidor", eventos: ["cliente.nuevo"], url: "https://x.com/h" }] })).ok, false);

// --- catálogo: esquemas
const ts = (x) => C.templateCreateSchema.safeParse({ slug: "reservas-canchas", name: "Reservas", manifest: man(), ...x });
t("plantilla ok", ts({}).success, true);
t("slug con espacios", ts({ slug: "Reservas Canchas" }).success, false);
t("slug se normaliza", ts({ slug: " Reservas-Canchas " }).data?.slug, "reservas-canchas");
t("slug con guion al final", ts({ slug: "reservas-" }).success, false);
t("edición no cambia el slug", "slug" in C.templateUpdateSchema.parse({ slug: "otro", name: "Nuevo" }), false);

// --- lo creado se acumula entre versiones
t("une sin repetir", C.mergeItems({ connectionIds: ["c1"], actionIds: ["a1"], webhookIds: [] }, { connectionIds: ["c1"], actionIds: ["a2"], webhookIds: ["w1"] }), { connectionIds: ["c1"], actionIds: ["a1", "a2"], webhookIds: ["w1"] });

// --- valores de muestra para probar
const d = "2026-12-20";
t("valor por defecto", T.sampleParamValue({ name: "x", default: "abc" }, d), "abc");
t("primera opción", T.sampleParamValue({ name: "x", type: "enum", enum: ["futbol", "tenis"] }, d), "futbol");
t("fecha", T.sampleParamValue({ name: "x", type: "date" }, d), d);
t("fecha y hora", T.sampleParamValue({ name: "x", type: "datetime" }, d), "2026-12-20T10:00:00");
t("número con mínimo", T.sampleParamValue({ name: "x", type: "integer", min: 5 }, d), "5");
t("número sin mínimo", T.sampleParamValue({ name: "x", type: "number" }, d), "1");
t("sí/no", T.sampleParamValue({ name: "x", type: "boolean" }, d), "true");
t("texto", T.sampleParamValue({ name: "x" }, d), "prueba");
t("defecto vacío no cuenta", T.sampleParamValue({ name: "x", default: "" }, d), "prueba");

// --- candado del Copiloto del panel
t("catálogo es lectura", P.gateFor("ver_catalogo_integraciones", {}, "consulta"), "run");
t("vista previa de instalar es lectura", P.gateFor("instalar_integracion", { integracion: "x" }, "consulta"), "run");
t("instalar pide confirmación", P.gateFor("instalar_integracion", { integracion: "x", aplicar: true }, "confirmar"), "ask");
t("instalar en modo consulta se niega", P.gateFor("instalar_integracion", { integracion: "x", aplicar: true }, "consulta"), "deny");
t("vista previa de desinstalar es lectura", P.gateFor("desinstalar_integracion", { integracion: "x" }, "consulta"), "run");
t("desinstalar pregunta también en automático", P.gateFor("desinstalar_integracion", { integracion: "x", aplicar: true }, "auto"), "ask");
t("revocar clave pregunta en automático", P.gateFor("revocar_clave_api_entrante", { clave: "x" }, "auto"), "ask");
t("probar integración pide confirmación", P.gateFor("probar_integracion", { conexion: "x" }, "confirmar"), "ask");
console.log(`E8: ${ok} OK, ${bad} fallas`); process.exit(bad ? 1 : 0);

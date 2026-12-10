process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const P = require(process.argv[2] + "/dist/src/modules/http-actions/http-action-params.js");
const R = require(process.argv[2] + "/dist/src/modules/http-actions/integration-revisions.service.js");
const T = require(process.argv[2] + "/dist/src/lib/http-template.js");
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), JSON.stringify(want)); } };
const v = (params, args, opts) => P.validateAgentParams(params, args, opts);
// formato viejo sigue igual
t("viejo ok", v([{ name: "correo", description: "", required: true }], { correo: " a@b.com " }), { ok: true, values: { correo: "a@b.com" } });
t("viejo falta", v([{ name: "correo", required: true }], {}).missing, ["correo"]);
t("opcional vacío", v([{ name: "nota", required: false }], {}), { ok: true, values: { nota: "" } });
// tipos
t("integer", v([{ name: "n", type: "integer", min: 2, max: 14 }], { n: 10 }).values, { n: "10" });
t("integer decimal", v([{ name: "n", type: "integer" }], { n: "2.5" }).ok, false);
t("integer min", v([{ name: "n", type: "integer", min: 2 }], { n: 1 }).errors, ["n: el mínimo es 2"]);
t("number coma", v([{ name: "n", type: "number" }], { n: "12,5" }).values, { n: "12.5" });
t("number texto", v([{ name: "n", type: "number" }], { n: "doce" }).ok, false);
t("boolean", v([{ name: "b", type: "boolean" }], { b: true }).values, { b: "true" });
t("boolean si", v([{ name: "b", type: "boolean" }], { b: "Sí" }).values, { b: "true" });
t("boolean malo", v([{ name: "b", type: "boolean" }], { b: "quizás" }).ok, false);
t("date ok", v([{ name: "d", type: "date" }], { d: "2026-12-05" }).ok, true);
t("date formato", v([{ name: "d", type: "date" }], { d: "05/12/2026" }).ok, false);
t("date irreal", v([{ name: "d", type: "date" }], { d: "2026-02-30" }).ok, false);
t("datetime ok", v([{ name: "d", type: "datetime" }], { d: "2026-12-05T20:00:00-05:00" }).ok, true);
t("datetime sin zona ok", v([{ name: "d", type: "datetime" }], { d: "2026-12-05T20:00" }).ok, true);
t("datetime malo", v([{ name: "d", type: "datetime" }], { d: "sábado 8pm" }).ok, false);
t("enum ok", v([{ name: "t", type: "enum", enum: ["mañana", "noche"] }], { t: "NOCHE" }).values, { t: "noche" });
t("enum malo", v([{ name: "t", type: "enum", enum: ["mañana", "noche"] }], { t: "madrugada" }).ok, false);
t("pattern", v([{ name: "c", pattern: "^[A-Z]\\d{3}$" }], { c: "R123" }).ok, true);
t("pattern malo", v([{ name: "c", pattern: "^[A-Z]\\d{3}$" }], { c: "r123" }).ok, false);
t("largo max", v([{ name: "c", max: 3 }], { c: "abcd" }).ok, false);
t("default", v([{ name: "n", type: "integer", default: "10", required: true }], {}).values, { n: "10" });
t("requerido con default", P.isRequiredParam({ name: "n", required: true, default: "10" }), false);
// source
const flat = T.flattenJson({ fecha: "2026-12-05", disponibles: [{ canchaId: "C-01", inicio: "2026-12-05T20:00:00-05:00" }, { canchaId: "C-02", inicio: "2026-12-05T21:00:00-05:00" }], total: 2 }, "api");
const src = { sourceResults: { consultar_disponibilidad: flat }, slugOf: (n) => n.toLowerCase().replace(/ /g, "_") };
const pc = [{ name: "cancha", source: { accion: "Consultar disponibilidad", campo: "disponibles[*].canchaId" } }];
t("ruta comodín", P.valuesAtPath(flat, "disponibles[*].canchaId"), ["C-01", "C-02"]);
t("ruta índice", P.valuesAtPath(flat, "disponibles[1].inicio"), ["2026-12-05T21:00:00-05:00"]);
t("ruta simple", P.valuesAtPath(flat, "fecha"), ["2026-12-05"]);
t("ruta inexistente", P.valuesAtPath(flat, "nada.aqui"), []);
t("source ok", v(pc, { cancha: "C-02" }, src), { ok: true, values: { cancha: "C-02" } });
t("source inventado", v(pc, { cancha: "C-09" }, src).ok, false);
t("source reformateado", v([{ name: "inicio", type: "datetime", source: { accion: "Consultar disponibilidad", campo: "disponibles[*].inicio" } }], { inicio: "2026-12-06T01:00:00Z" }, src).ok, false);
t("source tal cual", v([{ name: "inicio", type: "datetime", source: { accion: "Consultar disponibilidad", campo: "disponibles[*].inicio" } }], { inicio: "2026-12-05T20:00:00-05:00" }, src).ok, true);
t("source sin acción previa", /primero ejecuta/.test(v(pc, { cancha: "C-01" }, { sourceResults: {}, slugOf: src.slugOf }).errors[0]), true);
t("source lista valores", /C-01 \| C-02/.test(v(pc, { cancha: "X" }, src).errors[0]), true);
t("source omitido por el dueño", v(pc, { cancha: "C-09" }, { skipSource: true }).ok, true);
// esquema de la herramienta
t("prop enum", P.paramToolProperty({ name: "t", type: "enum", enum: ["a", "b"], description: "turno" }), { type: "string", enum: ["a", "b"], description: "turno" });
t("prop integer", P.paramToolProperty({ name: "n", type: "integer", min: 2, description: "personas" }), { type: "integer", description: "personas (mínimo 2)" });
t("prop viejo", P.paramToolProperty({ name: "correo", description: "Correo" }), { type: "string", description: "Correo" });
t("prop source", /TAL CUAL/.test(P.paramToolProperty(pc[0]).description), true);
// zod
t("zod viejo", P.agentParamsSchema.safeParse([{ name: "correo", description: "x", required: true }]).success, true);
t("zod enum sin valores", P.agentParamsSchema.safeParse([{ name: "t", type: "enum" }]).success, false);
t("zod regex mala", P.agentParamsSchema.safeParse([{ name: "t", pattern: "([" }]).success, false);
t("zod min>max", P.agentParamsSchema.safeParse([{ name: "t", min: 5, max: 1 }]).success, false);
t("zod source", P.agentParamsSchema.safeParse([{ name: "t", source: { accion: "a", campo: "x[*].y" } }]).success, true);
// historial
const a = R.cleanSnapshot({ id: "1", companyId: "c", name: "A", url: "/x", authSecret: "enc:v1:zzz", updatedAt: new Date(), lastRunOk: true, agentParams: [{ name: "a" }] });
t("copia sin secreto ni volátiles", Object.keys(a).sort(), ["agentParams", "name", "url"]);
t("cambios", R.changedFields(a, { ...a, url: "/y", body: "{}" }), ["body", "url"]);
t("sin cambios", R.changedFields(a, JSON.parse(JSON.stringify(a))), []);
console.log(`${ok} OK, ${bad} fallas`); process.exit(bad ? 1 : 0);

process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const R = require(process.argv[2] + "/dist/src/modules/http-actions/http-action-response.js");
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, "\n  got ", JSON.stringify(got), "\n  want", JSON.stringify(want)); } };
const resp = { fecha: "2026-12-05", total: 4, sede: { nombre: "Norte", dir: "Av. 1", mapa: { lat: 1, lng: 2 } }, disponibles: [
  { canchaId: "C-01", inicio: "20:00", precio: 80, extra: { luz: true } },
  { canchaId: "C-02", inicio: "21:00", precio: 90, extra: { luz: true } },
  { canchaId: "C-03", inicio: "22:00", precio: 90, extra: { luz: false } },
  { canchaId: "C-04", inicio: "23:00", precio: 70, extra: { luz: false } } ], mensaje: "Listo ✅\nTu reserva R7K2M9 quedó separada." };
// rutas
t("valuesAt simple", R.valuesAt(resp, "sede.nombre"), ["Norte"]);
t("valuesAt comodín", R.valuesAt(resp, "disponibles[*].canchaId"), ["C-01", "C-02", "C-03", "C-04"]);
t("valuesAt índice", R.valuesAt(resp, "disponibles[1].precio"), [90]);
t("valuesAt inexistente", R.valuesAt(resp, "x.y"), []);
t("textAt", R.textAt(resp, "total"), "4");
t("textAt objeto", R.textAt(resp, "sede.mapa"), '{"lat":1,"lng":2}');
t("textAt vacío", R.textAt(resp, "nada"), "");
// selección
let s = R.selectResponse(resp, ["disponibles[*].canchaId", "disponibles[*].inicio", "total"], 2);
t("select campos + tope", s.data, { disponibles: [{ canchaId: "C-01", inicio: "20:00" }, { canchaId: "C-02", inicio: "21:00" }], total: 4 });
t("select recortado", s.truncated, { disponibles: 2 });
s = R.selectResponse(resp, ["sede.nombre", "fecha"], null);
t("select anidado", s.data, { sede: { nombre: "Norte" }, fecha: "2026-12-05" });
t("select sin recorte", s.truncated, {});
s = R.selectResponse(resp, ["disponibles"], 1);
t("select lista entera con tope", s.data, { disponibles: [{ canchaId: "C-01", inicio: "20:00", precio: 80, extra: { luz: true } }] });
s = R.selectResponse(resp, ["disponibles[*].extra.luz"], 2);
t("select profundo", s.data, { disponibles: [{ extra: { luz: true } }, { extra: { luz: true } }] });
s = R.selectResponse(resp, ["no.existe"], null);
t("select inexistente", s.data, {});
s = R.selectResponse(resp, [], 1);
t("sin rutas solo tope", s.data.disponibles.length, 1);
t("sin rutas conserva resto", s.data.sede.nombre, "Norte");
s = R.selectResponse([{ a: 1, b: 2 }, { a: 3, b: 4 }, { a: 5, b: 6 }], ["[*].a"], 2);
t("raíz lista", s.data, [{ a: 1 }, { a: 3 }]);
t("raíz lista recorte", s.truncated, { "(raíz)": 1 });
// errores
const rules = [
  { status: 409, code: "error.code", valor: "SLOT_TAKEN", conducta: "consultar_accion", accion: "consultar disponibilidad" },
  { status: 422, conducta: "explicar_motivo" },
  { status: 500, conducta: "reintentar" },
  { conducta: "derivar_humano" } ];
t("regla código", R.matchErrorRule(rules, 409, { error: { code: "slot_taken" } }).conducta, "consultar_accion");
t("regla 409 otro código cae al final", R.matchErrorRule(rules, 409, { error: { code: "OTHER" } }).conducta, "derivar_humano");
t("regla 422", R.matchErrorRule(rules, 422, {}).conducta, "explicar_motivo");
t("regla 500", R.matchErrorRule(rules, 500, null).conducta, "reintentar");
t("regla por defecto", R.matchErrorRule(rules, null, null).conducta, "derivar_humano");
t("sin reglas", R.matchErrorRule([], 500, {}), null);
t("solo 422 no aplica a 500", R.matchErrorRule([{ status: 422, conducta: "silencioso" }], 500, {}), null);
t("mensaje message", R.errorMessageOf({ message: "La cancha ya no está libre" }), "La cancha ya no está libre");
t("mensaje anidado", R.errorMessageOf({ error: { message: "Fuera de horario" } }), "Fuera de horario");
t("mensaje campo propio", R.errorMessageOf({ detalle: { txt: "Sin cupo" }, message: "x" }, "detalle.txt"), "Sin cupo");
t("mensaje ausente", R.errorMessageOf({ code: 1 }), "");
t("mensaje error texto", R.errorMessageOf({ error: "No autorizado" }), "No autorizado");
// variables
t("vars a guardar", R.varsToSave({ reserva: { codigo: "R7K2M9", total: 80 } }, [{ var: "reservaCodigo", path: "reserva.codigo" }, { var: "reservaTotal", path: "reserva.total" }, { var: "nada", path: "x" }]), { "var.reservaCodigo": "R7K2M9", "var.reservaTotal": "80" });
// texto listo: sin cambios
t("texto listo tal cual", R.textAt(resp, "mensaje"), "Listo ✅\nTu reserva R7K2M9 quedó separada.");
// zod
t("zod errorMap ok", R.errorMapSchema.safeParse(rules).success, true);
t("zod consultar sin acción", R.errorMapSchema.safeParse([{ conducta: "consultar_accion" }]).success, false);
t("zod código sin valor", R.errorMapSchema.safeParse([{ code: "error.code", conducta: "silencioso" }]).success, false);
t("zod conducta mala", R.errorMapSchema.safeParse([{ conducta: "gritar" }]).success, false);
t("zod saveVars", R.saveVarsSchema.safeParse([{ var: "reservaCodigo", path: "reserva.codigo" }]).success, true);
t("zod saveVars nombre malo", R.saveVarsSchema.safeParse([{ var: "mi var", path: "a" }]).success, false);
t("zod select ruta mala", R.responseSelectSchema.safeParse(["a b"]).success, false);
console.log(`${ok} OK, ${bad} fallas`); process.exit(bad ? 1 : 0);

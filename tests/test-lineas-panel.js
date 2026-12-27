// Líneas de WhatsApp: reglas del panel (vincular, cupo, quitar).
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const S = require(root + "/dist/src/modules/whatsapp-lines/lines.service.js");
const Z = require(root + "/dist/src/modules/whatsapp-lines/lines.schemas.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const def = (k, v) => Object.defineProperty(db, k, { configurable: true, value: v });
const fails = async (fn) => { try { await fn(); return null; } catch (e) { return e.statusCode ?? e.status ?? "error"; } };

(async () => {
  t("connected", S.isConnectedStatus("connected"), true);
  t("Connected con mayúscula", S.isConnectedStatus("Connected"), true);
  t("disconnected", S.isConnectedStatus("disconnected"), false);
  t("sin estado", S.isConnectedStatus(undefined), false);

  // Inicio del día en Lima (UTC-5): a las 03:30 UTC del 10 todavía es 9 en Lima
  const d = S.startOfTodayIn("America/Lima", new Date("2026-12-10T03:30:00Z"));
  t("inicio del día en Lima", d.toISOString(), "2026-12-09T05:00:00.000Z");
  t("inicio del día a mediodía", S.startOfTodayIn("America/Lima", new Date("2026-12-10T17:00:00Z")).toISOString(), "2026-12-10T05:00:00.000Z");

  // ---- Qué cuenta puede quedar como línea
  const base = { mainAccount: "acc-main", mainPhone: "51900000001", otherLines: [{ id: "l2", account: "acc-2", phone: "51900000002" }], lineId: "l3" };
  const P = (account, over = {}) => S.linkProblem({ ...base, ...over, account });
  t("cuenta nueva válida", P({ unique: "acc-3", phone: "+51 900 000 003" }), null);
  t("cuenta inexistente", !!P(null), true);
  t("es la cuenta principal", !!P({ unique: "acc-main", phone: "51900000001" }), true);
  t("es el número principal con otra cuenta", !!P({ unique: "acc-x", phone: "900000001" }), true);
  t("cuenta ya usada por otra línea", !!P({ unique: "acc-2", phone: "51900000009" }), true);
  t("número ya usado por otra línea", !!P({ unique: "acc-9", phone: "51900000002" }), true);
  t("sin número todavía", !!P({ unique: "acc-3" }), true);
  t("re-vincular la misma línea vale", P({ unique: "acc-2", phone: "51900000002" }, { lineId: "l2" }), null);

  // ---- Validación de entrada
  t("nombre vacío no pasa", Z.createLineSchema.safeParse({ label: "  " }).success, false);
  t("nombre válido", Z.createLineSchema.safeParse({ label: "Línea 2" }).success, true);
  t("tope 0 no pasa", Z.updateLineSchema.safeParse({ maxPerHour: 0 }).success, false);
  t("tope 601 no pasa", Z.updateLineSchema.safeParse({ maxPerHour: 601 }).success, false);
  t("tope 60", Z.updateLineSchema.safeParse({ maxPerHour: 60 }).success, true);
  t("tope vacío = el del negocio", Z.updateLineSchema.safeParse({ maxPerHour: null }).success, true);
  t("sin cambios no pasa", Z.updateLineSchema.safeParse({}).success, false);
  t("cuenta con espacios no pasa", Z.linkLineSchema.safeParse({ unique: "a b c" }).success, false);

  // ---- Negocio sin cupo: el panel recibe vacío y no puede crear
  let lineQueries = 0;
  def("company", { findUnique: async () => ({ extraWhatsappLines: 0, timezone: "America/Lima" }) });
  def("whatsappConfig", { findUnique: async () => ({ provider: "SMSTOOLS", apiUrl: "u", secret: "s", account: "acc-main", rejectCalls: true, provisionPending: false }) });
  def("whatsappLine", { findMany: async () => { lineQueries++; return []; }, count: async () => { lineQueries++; return 0; }, create: async () => { lineQueries++; return { id: "x", label: "x" }; } });
  t("cupo 0: lista vacía", await S.listLinesForPanel("c1"), { quota: 0, used: 0, lines: [], sharePurchases: false, ownerNotifyPhone: null });
  t("cupo 0: no se consulta la tabla", lineQueries, 0);
  t("cupo 0: no puede crear (403)", await fails(() => S.createLine("c1", "Línea 2")), 403);

  // ---- Con cupo: tope al llegar al límite
  def("company", { findUnique: async () => ({ extraWhatsappLines: 2, timezone: "America/Lima" }) });
  let used = 2;
  def("whatsappLine", { count: async () => used, create: async ({ data }) => ({ id: "n1", label: data.label, _max: data.maxPerHour }), findMany: async () => [] });
  t("cupo lleno: 409", await fails(() => S.createLine("c1", "Línea 3")), 409);
  used = 1;
  const created = await S.createLine("c1", "Línea 3");
  t("crea con cupo libre", created.label, "Línea 3");
  t("nace con tope bajo", S.NEW_LINE_MAX_PER_HOUR, 30);
  def("whatsappConfig", { findUnique: async () => ({ provider: "META", apiUrl: "u", secret: "s", account: null, rejectCalls: true, provisionPending: false }) });
  t("con Meta no se crean líneas (400)", await fails(() => S.createLine("c1", "Línea 3")), 400);

  // ---- Quitar: con chats se archiva, sin chats se borra
  const ops = [];
  def("whatsappLine", { findFirst: async () => ({ id: "l2" }), update: async ({ data }) => { ops.push(["update", data]); }, delete: async () => { ops.push(["delete"]); } });
  def("conversation", { count: async () => 5 });
  t("con chats: se archiva", await S.removeLine("c1", "l2"), { archived: true });
  t("archivar libera cuenta y número", [ops[0][1].account, ops[0][1].phone, ops[0][1].isActive], [null, null, false]);
  def("conversation", { count: async () => 0 });
  t("sin chats: se borra", await S.removeLine("c1", "l2"), { archived: false });
  t("sin chats: delete", ops[1][0], "delete");
  def("whatsappLine", { findFirst: async () => null });
  t("línea de otro negocio: 404", await fails(() => S.removeLine("c1", "ajena")), 404);
  t("editar línea ajena: 404", await fails(() => S.updateLine("c1", "ajena", { label: "x" })), 404);

  console.log(`lineas-panel: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

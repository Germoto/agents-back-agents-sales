// Líneas de WhatsApp: grupos por línea (cuenta que opera cada grupo y conteo por número).
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const G = require(root + "/dist/src/modules/whatsapp-groups/whatsapp-groups.service.js");
const L = require(root + "/dist/src/modules/whatsapp-lines/lines.core.js");
const Z = require(root + "/dist/src/modules/whatsapp-groups/whatsapp-groups.schemas.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const def = (k, v) => Object.defineProperty(db, k, { configurable: true, value: v });
const fails = async (fn) => { try { await fn(); return null; } catch (e) { return e.statusCode ?? e.status ?? "error"; } };

const L2 = "11111111-1111-4111-8111-111111111111";
const L3 = "22222222-2222-4222-8222-222222222222";
const line = (over) => ({ id: L2, companyId: "c1", label: "Línea 2", account: "acc-2", phone: "51900000002", isActive: true, connected: true, maxPerHour: null, archivedAt: null, ...over });
let quota = 0, lines = [];
const memberWheres = [];
def("whatsappConfig", { findUnique: async () => ({ provider: "SMSTOOLS", apiUrl: "https://gw.test", secret: "s", account: "acc-main", provisionPending: false, groupAddPacing: null }) });
def("company", { findUnique: async () => ({ extraWhatsappLines: quota, timezone: "America/Lima" }) });
def("whatsappLine", { findMany: async () => lines, findFirst: async () => ({ groupAddPacing: { gapMinutes: 45 } }) });
def("whatsappGroupMember", { count: async (a) => { memberWheres.push(a.where); return 0; }, findFirst: async (a) => { memberWheres.push(a.where); return null; } });

(async () => {
  // ---- Negocio sin líneas: todo como siempre
  L.invalidateLines();
  t("sin líneas: cuenta principal", (await G.loadGroupCreds("c1"))?.account, "acc-main");
  await G.groupAddUsage("c1");
  t("sin líneas: el conteo no filtra por línea", memberWheres.every((w) => !("group" in w)), true);
  t("sin líneas: una línea pedida no existe", await fails(() => G.requireLane("c1", L2)), 404);
  t("sin línea pedida: principal", await G.requireLane("c1", null), null);

  // ---- Negocio con líneas
  quota = 3; lines = [line({}), line({ id: L3, label: "Apagada", account: "acc-3", isActive: false })]; L.invalidateLines();
  t("grupo de la principal: cuenta principal", (await G.loadGroupCreds("c1", null))?.account, "acc-main");
  t("grupo de la línea 2: su cuenta", (await G.loadGroupCreds("c1", L2))?.account, "acc-2");
  t("línea apagada: no opera con otra cuenta", await G.loadGroupCreds("c1", L3), null);
  t("línea apagada: error claro", await fails(() => G.requireGroupCreds("c1", L3)), 400);
  t("línea inexistente: sin cuenta", await G.loadGroupCreds("c1", "33333333-3333-4333-8333-333333333333"), null);
  t("línea válida", await G.requireLane("c1", L2), L2);
  memberWheres.length = 0;
  await G.groupAddUsage("c1", new Date(), { lineId: L2 });
  t("conteo de altas solo de esa línea", memberWheres.every((w) => w.group?.lineId === L2), true);
  memberWheres.length = 0;
  await G.groupAddUsage("c1", new Date(), { lineId: null });
  t("conteo de la principal excluye líneas", memberWheres.every((w) => w.group && w.group.lineId === null), true);
  t("ritmo propio de la línea", (await G.loadGroupPacing("c1", L2)).gapMinutes, 45);

  // ---- Esquema
  const base = { gid: "120363000000000000@g.us", name: "Clientes" };
  t("guardar sin línea", Z.saveGroupSchema.safeParse(base).success, true);
  t("guardar con línea", Z.saveGroupSchema.safeParse({ ...base, lineId: L2 }).data?.lineId, L2);
  t("línea inválida", Z.saveGroupSchema.safeParse({ ...base, lineId: "x" }).success, false);

  console.log(`lineas-grupos: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

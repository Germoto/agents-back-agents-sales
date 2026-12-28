// Grupos de WhatsApp por línea: grupo de compradores de cada línea, respaldo con link
// cuando la cuenta no es admin y aviso de grupo casi lleno.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const P = require(root + "/dist/src/modules/whatsapp-groups/group-pacing.js");
const L = require(root + "/dist/src/modules/whatsapp-lines/lines.core.js");
const C = require(root + "/dist/src/modules/agent/conversation.service.js");
const S = require(root + "/dist/src/lib/smstools-client.js");
const Z = require(root + "/dist/src/modules/whatsapp-groups/whatsapp-groups.schemas.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const def = (k, v) => Object.defineProperty(db, k, { configurable: true, value: v });
const tick = () => new Promise((r) => setTimeout(r, 60));

const L2 = "11111111-1111-4111-8111-111111111111";
const L3 = "22222222-2222-4222-8222-222222222222";
const GP = "gp-principal"; // grupo del producto, de la principal
const GL3 = "g-linea-3"; // grupo de compradores de la Línea 3
const LINK = "https://chat.whatsapp.com/AbCdEfGhIjKlMnOp";
const line = (id, label, over) => ({ id, companyId: "c1", label, account: "acc-" + label, phone: "5190000000" + label.slice(-1), isActive: true, connected: true, maxPerHour: null, archivedAt: null, ...over });

// ---- Estado simulado
let quota = 0, lines = [];
let groups = [];
let convLine = null; // línea del chat de WhatsApp más reciente del cliente
let mainPacing = { hours: { from: 0, to: 24 } };
let queueRow = null; // fila que espera en la cola (solo la ve la línea dueña del grupo)
let groupInfo = null;
let markOnce = {}; // marcas «avisado» ya puestas
const created = [], memberUpdates = [], notices = [], sent = [], groupUpdates = [];
let addCalls = 0;

def("whatsappConfig", { findUnique: async () => ({ provider: "SMSTOOLS", apiUrl: "https://gw.test", secret: "s", account: "acc-main", provisionPending: false, groupAddPacing: mainPacing }) });
def("company", { findUnique: async () => ({ extraWhatsappLines: quota, timezone: "America/Lima" }) });
def("whatsappLine", { findMany: async () => lines, findFirst: async () => ({ groupAddPacing: { hours: { from: 0, to: 24 } } }) });
def("customer", {
  findMany: async () => [{ id: "cu1", phone: "51999111222", optOutAt: null }],
  findFirst: async () => ({ name: "Ana Pérez", optOutAt: null }),
});
def("conversation", {
  findMany: async () => (convLine === undefined ? [] : [{ customerId: "cu1", lineId: convLine }]),
  findFirst: async (a) => (a.where.id ? { channel: convLine ? "whatsapp:" + convLine : "whatsapp", lineId: convLine } : { id: "conv1" }),
});
const matches = (g, w) => Object.entries(w).every(([k, v]) => (v && typeof v === "object" && "not" in v ? g[k] !== v.not : (g[k] ?? null) === (v ?? null)));
def("whatsappGroup", {
  findMany: async (a) => groups.filter((g) => matches(g, a.where)),
  findFirst: async (a) => groups.find((g) => matches(g, a.where)) ?? null,
  findUnique: async (a) => groups.find((g) => g.id === a.where.id) ?? null,
  update: async (a) => { groupUpdates.push(a); const g = groups.find((x) => x.id === a.where.id); Object.assign(g, a.data); return g; },
  updateMany: async (a) => {
    groupUpdates.push(a);
    const flag = ["nearFullNotifiedAt", "notAdminNotifiedAt"].find((k) => k in a.where);
    if (flag) { const key = a.where.id + flag; if (markOnce[key]) return { count: 0 }; markOnce[key] = true; return { count: 1 }; }
    let n = 0; for (const g of groups) if (matches(g, a.where)) { Object.assign(g, a.data); n++; }
    return { count: n };
  },
});
def("whatsappGroupMember", {
  findMany: async () => [],
  count: async () => 0,
  createMany: async (a) => { created.push(...a.data.map((d) => d.groupId)); return { count: a.data.length }; },
  findFirst: async (a) => (a.include && queueRow && a.where.group?.lineId === queueRow.group.lineId ? queueRow : null),
  updateMany: async (a) => { memberUpdates.push(a.data); return { count: 1 }; },
  update: async (a) => { memberUpdates.push(a.data); if (queueRow && a.data.status && a.data.status !== "PROCESANDO") queueRow = null; return {}; },
});
def("$transaction", async (ops) => Promise.all(ops));
C.notifyOwner = async (companyId, msg, opts) => { notices.push({ msg, lineId: opts?.lineId ?? null }); };
C.sendHumanReply = async (companyId, convId, text) => { sent.push(text); return {}; };
C.recordMessage = async () => ({});
S.smsTools.getGroupInfo = async () => groupInfo;
S.smsTools.addToGroup = async () => { addCalls++; return [{ status: "added" }]; };

(async () => {
  const G = require(root + "/dist/src/modules/whatsapp-groups/whatsapp-groups.service.js");
  const sale = async (productGroups, opts) => { created.length = 0; await G.autoGroupAddOnSale("c1", productGroups, "cu1", opts); await tick(); return [...created]; };

  // ---- Reglas puras
  const buyers = [{ id: GL3, lineId: L3 }];
  t("la línea con grupo de compradores gana al producto", P.pickSaleGroups(L3, buyers, [GP]), [GL3]);
  t("línea sin grupo: el del producto", P.pickSaleGroups(L2, buyers, [GP]), [GP]);
  t("principal sin grupo marcado: el del producto", P.pickSaleGroups(null, buyers, [GP, GP]), [GP]);
  t("principal con grupo marcado", P.pickSaleGroups(null, [{ id: "gm", lineId: null }], [GP]), ["gm"]);
  t("sin grupo en ningún lado", P.pickSaleGroups(L2, buyers, []), []);
  t("979: sin aviso", P.nearFullStep(979, null), null);
  t("980: avisa", P.nearFullStep(980, null), "notify");
  t("980 ya avisado: no repite", P.nearFullStep(1000, new Date()), null);
  t("970 ya avisado: sigue marcado", P.nearFullStep(970, new Date()), null);
  t("959 ya avisado: se rearma", P.nearFullStep(959, new Date()), "rearm");
  t("sin conteo: nada", P.nearFullStep(null, null), null);
  t("esquema del interruptor", Z.groupBuyersSchema.safeParse({ enabled: true }).success, true);
  t("esquema del interruptor: exige booleano", Z.groupBuyersSchema.safeParse({ enabled: "si" }).success, false);

  // ---- Negocio sin líneas ni grupo marcado: todo como siempre
  groups = [{ id: GP, companyId: "c1", name: "Comunidad", lineId: null, buyersGroup: false }];
  convLine = null; L.invalidateLines();
  t("sin líneas: entra al grupo del producto", await sale([GP]), [GP]);
  t("sin líneas y producto sin grupo: nada", await sale([null]), []);

  // ---- Negocio sin líneas con grupo de compradores en la principal
  groups.push({ id: "g-main-buyers", companyId: "c1", name: "Compradores", lineId: null, buyersGroup: true });
  t("sin líneas: el grupo de compradores gana", await sale([GP]), ["g-main-buyers"]);
  t("sin líneas: entra aunque el producto no tenga grupo", await sale([]), ["g-main-buyers"]);

  // ---- Negocio con líneas: Línea 3 con grupo de compradores, Línea 2 sin él
  quota = 3; lines = [line(L2, "Línea 2"), line(L3, "Línea 3")]; L.invalidateLines();
  groups = [
    { id: GP, companyId: "c1", name: "Pack digital comunidad", lineId: null, buyersGroup: false },
    { id: GL3, companyId: "c1", name: "Comunidad L3", gid: "1203@g.us", lineId: L3, buyersGroup: true, inviteLink: LINK, inviteMessage: null, participantCount: 100, nearFullNotifiedAt: null },
  ];
  convLine = L3;
  t("compra en Línea 3: entra al grupo de Línea 3", await sale([GP], { conversationId: "conv-l3" }), [GL3]);
  t("compra en Línea 3 sin grupo en el producto", await sale([], { conversationId: "conv-l3" }), [GL3]);
  t("línea indicada por el llamador", await sale([GP], { lineId: L3 }), [GL3]);
  t("sin dato de línea: la del chat más reciente", await sale([GP]), [GL3]);
  convLine = L2;
  t("compra en Línea 2 (sin grupo): no entra al de la principal", await sale([GP], { conversationId: "conv-l2" }), []);
  const r = await G.autoGroupAdd("c1", GP, "cu1", "VENTA", { customerLineId: L2 });
  t("motivo claro cuando el grupo es de otra línea", r.reason, "otra_linea");
  convLine = null;
  t("compra en la principal: sigue en su grupo de siempre", await sale([GP], { conversationId: "conv-main" }), [GP]);

  // ---- Un grupo de compradores por línea
  groups.push({ id: "g-l3-b", companyId: "c1", name: "Comunidad L3 (2)", lineId: L3, buyersGroup: false });
  await G.setBuyersGroup("c1", "g-l3-b", true);
  t("marcar otro desmarca el anterior de esa línea", groups.filter((g) => g.buyersGroup).map((g) => g.id), ["g-l3-b"]);
  await G.setBuyersGroup("c1", GL3, true);
  t("volver a marcar el primero", groups.filter((g) => g.buyersGroup).map((g) => g.id), [GL3]);
  groups.push({ id: "g-main-b", companyId: "c1", name: "Principal compradores", lineId: null, buyersGroup: false });
  await G.setBuyersGroup("c1", "g-main-b", true);
  t("la principal tiene el suyo sin tocar el de la línea", groups.filter((g) => g.buyersGroup).map((g) => g.id).sort(), ["g-linea-3", "g-main-b"].sort());
  await G.setBuyersGroup("c1", "g-main-b", false);
  t("desmarcar", groups.filter((g) => g.buyersGroup).map((g) => g.id), [GL3]);

  // ---- Despacho: la Principal en pausa no frena a la Línea 3; sin admin sale el link
  mainPacing = { hours: { from: 0, to: 24 }, pausedUntil: new Date(Date.now() + 3600_000).toISOString(), pauseKind: "bloqueo", pauseReason: "x" };
  const g3 = groups.find((g) => g.id === GL3);
  const row = () => ({ id: "m1", companyId: "c1", customerId: "cu1", phone: "51999111222", source: "MANUAL", createdAt: new Date(Date.now() - 3600_000), attempts: 0, immediate: false, lastResult: null, group: { id: GL3, companyId: "c1", name: g3.name, gid: g3.gid, inviteMessage: null, inviteLink: g3.inviteLink, lineId: L3 }, customer: { waIsLid: false } });
  queueRow = row();
  groupInfo = { participantCount: 985, isAdmin: false, announce: false, suspended: false, participants: [] };
  let n = await G.processCompanyQueue("c1"); await tick();
  t("la Línea 3 despacha con la Principal en pausa", n, 1);
  t("sin admin y con link: no llama a agregar", addCalls, 0);
  t("el cliente recibe el link", sent.length === 1 && sent[0].includes(LINK), true);
  t("queda invitado", memberUpdates.some((d) => d.status === "INVITADO" && d.lastResult === "link_sent"), true);
  t("el grupo no se pausa", groupUpdates.some((u) => u.data?.pausedReason), false);
  t("aviso de grupo casi lleno con línea y nombre", notices.filter((x) => /casi lleno/.test(x.msg) && x.msg.includes("Comunidad L3") && x.msg.includes("(Línea 3)") && x.msg.includes("985") && x.lineId === L3).length, 1);
  t("aviso de cuenta sin admin, por su línea", notices.filter((x) => /sin administrador/.test(x.msg) && x.lineId === L3).length, 1);

  // Segunda pasada: los avisos no se repiten.
  queueRow = row(); queueRow.id = "m2"; sent.length = 0;
  n = await G.processCompanyQueue("c1"); await tick();
  t("segunda pasada: sigue saliendo el link", sent.length, 1);
  t("los avisos salen una sola vez", notices.length, 2);

  // Venta recién hecha: el link espera a la entrega.
  queueRow = row(); queueRow.id = "m3"; queueRow.source = "VENTA"; queueRow.createdAt = new Date(); sent.length = 0; memberUpdates.length = 0;
  n = await G.processCompanyQueue("c1"); await tick();
  t("venta recién hecha: el link aún no sale", sent.length, 0);
  t("se aparta con hora de reintento", memberUpdates.some((d) => d.nextAttemptAt instanceof Date && d.nextAttemptAt > new Date()), true);

  // Sin admin y sin link guardado: se pausa como siempre.
  g3.inviteLink = null; queueRow = row(); queueRow.id = "m4"; groupUpdates.length = 0; sent.length = 0;
  n = await G.processCompanyQueue("c1"); await tick();
  t("sin link: el grupo se pausa", groupUpdates.some((u) => typeof u.data?.pausedReason === "string"), true);
  t("sin link: no se envía nada", sent.length, 0);

  // Admin de nuevo: alta directa y aviso rearmado.
  g3.inviteLink = LINK; queueRow = row(); queueRow.id = "m5"; groupUpdates.length = 0;
  groupInfo = { participantCount: 950, isAdmin: true, announce: false, suspended: false, participants: [] };
  n = await G.processCompanyQueue("c1"); await tick();
  t("con admin: alta directa", addCalls, 1);
  t("al recuperar el admin se rearma su aviso", groupUpdates.some((u) => u.data && "notAdminNotifiedAt" in u.data && u.data.notAdminNotifiedAt === null), true);

  console.log(`grupos-por-linea: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

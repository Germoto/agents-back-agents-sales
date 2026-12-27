// Avisos al dueño desde cada línea: por qué línea salen y a qué número llegan (base simulada).
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const L = require(root + "/dist/src/modules/whatsapp-lines/lines.core.js");
const S = require(root + "/dist/src/modules/whatsapp-lines/line-state.js");
const outbound = require(root + "/dist/src/modules/agent/outbound.js");
const N = require(root + "/dist/src/modules/whatsapp-lines/owner-notice.js");
const convSvc = require(root + "/dist/src/modules/agent/conversation.service.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const def = (k, v) => Object.defineProperty(db, k, { configurable: true, value: v });
const silent = async (fn) => { const w = console.warn; const warns = []; console.warn = (...a) => warns.push(a.join(" ")); try { return [await fn(), warns]; } finally { console.warn = w; } };

// ---- Orden de los caminos (puro)
const ls = (...xs) => xs.map(([id, canSend]) => ({ id, canSend }));
t("chat de L3, principal caída: sale por L3", N.ownerRoutes("L3", ls(["L2", true], ["L3", true]), false), ["L3", "L2"]);
t("chat de L3, todo bien: L3, luego principal, luego el resto", N.ownerRoutes("L3", ls(["L2", true], ["L3", true]), true), ["L3", null, "L2"]);
t("línea del chat caída: principal y luego otra", N.ownerRoutes("L3", ls(["L2", true], ["L3", false]), true), [null, "L2"]);
t("línea del chat y principal caídas: otra conectada", N.ownerRoutes("L3", ls(["L2", true], ["L3", false]), false), ["L2"]);
t("chat de la principal: principal primero", N.ownerRoutes(null, ls(["L2", true]), true), [null, "L2"]);
t("sin chat y principal caída: la primera conectada", N.ownerRoutes(null, ls(["L2", false], ["L3", true], ["L4", true]), false), ["L3", "L4"]);
t("nada puede enviar: sin caminos", N.ownerRoutes("L2", ls(["L2", false]), false), []);
t("línea desconocida: no rompe", N.ownerRoutes("X", ls(["L2", true]), true), [null, "L2"]);
// ---- Número destino (puro)
t("número propio de la línea manda", N.ownerPhoneFor("+51 911 111 111", "51963000953", "51900000000"), "51911111111");
t("sin propio: el del negocio", N.ownerPhoneFor(null, "+51 963 000 953", "51900000000"), "51963000953");
t("sin ninguno: el del administrador", N.ownerPhoneFor("", null, "51900000000"), "51900000000");
t("sin nada: vacío", N.ownerPhoneFor(null, null, null), "");

(async () => {
  let lines = []; let main; let general = "51963000953"; let convoLine = null; const sent = []; let failing = new Set();
  const line = (id, over = {}) => ({ id, companyId: "c1", label: "Línea " + id, account: "acc-" + id, phone: "5190000000" + id.slice(-1), isActive: true, connected: true, maxPerHour: null, reconnectedAt: null, notifyPhone: null, archivedAt: null, ...over });
  def("company", { findUnique: async () => ({ extraWhatsappLines: lines.length ? 5 : 0 }) });
  def("whatsappLine", { findMany: async () => lines, findFirst: async () => null });
  def("whatsappConfig", { findUnique: async () => main });
  def("paymentConfig", { findUnique: async () => ({ notificationPhone: general }) });
  def("conversation", { findUnique: async () => ({ companyId: "c1", lineId: convoLine }) });
  outbound.loadWhatsappSender = async (_c, opts) => ({ provider: "SMSTOOLS", account: opts?.lineId ?? "principal" });
  outbound.sendText = async (s, to, body) => { if (failing.has(s.account)) throw new Error("WhatsApp account is disconnected!"); sent.push([s.account, to, body]); return { gatewayId: "g" }; };
  outbound.sendMedia = async (s, to, kind, url) => { if (failing.has(s.account)) throw new Error("WhatsApp account is disconnected!"); sent.push([s.account, to, kind + ":" + url]); return { gatewayId: "g" }; };
  const reset = (ls2, mainOver = {}, o = {}) => { lines = ls2; main = { provider: "SMSTOOLS", connected: true, downSince: null, reconnectedAt: null, reconnectMaxPerHour: 10, ...mainOver }; general = o.general === undefined ? "51963000953" : o.general; convoLine = o.convoLine ?? null; failing = new Set(o.failing ?? []); sent.length = 0; L.invalidateLines(); S.invalidateMainHealth(); };

  // Pack Digital: principal baneada, el cliente pagó por la Línea 3.
  reset([line("L2"), line("L3")], { connected: false }, { convoLine: "L3" });
  let [r] = await silent(() => N.sendOwnerNotice("c1", "pago", { conversationId: "v1" }));
  t("principal caída: el aviso sale por la línea del chat al número del negocio", [r, sent], [true, [["L3", "51963000953", "pago"]]]);
  t("un aviso, un solo envío", sent.length, 1);

  // Línea con su propio «Avisar a».
  reset([line("L2"), line("L3", { notifyPhone: "51911111111" })], {}, { convoLine: "L3" });
  await silent(() => N.sendOwnerNotice("c1", "pago", { conversationId: "v1" }));
  t("«Avisar a» propio: llega a ese número", sent, [["L3", "51911111111", "pago"]]);
  reset([line("L2"), line("L3", { notifyPhone: "51911111111" })], {}, { convoLine: "L2" });
  await silent(() => N.sendOwnerNotice("c1", "pago", { conversationId: "v1" }));
  t("otra línea sin propio: al del negocio", sent, [["L2", "51963000953", "pago"]]);

  // La línea del chat no puede enviar: se usa otra, al número de la línea de origen.
  reset([line("L2"), line("L3", { connected: false, notifyPhone: "51911111111" })], {}, { convoLine: "L3" });
  await silent(() => N.sendOwnerNotice("c1", "pago", { conversationId: "v1" }));
  t("línea del chat caída: sale por la principal, al número de esa línea", sent, [["principal", "51911111111", "pago"]]);
  reset([line("L2"), line("L3")], {}, { convoLine: "L3", failing: ["L3", "principal"] });
  await silent(() => N.sendOwnerNotice("c1", "pago", { conversationId: "v1" }));
  t("el gateway rechaza L3 y la principal: sale por L2, una sola vez", sent, [["L2", "51963000953", "pago"]]);
  reset([line("L2", { isActive: false }), line("L3", { archivedAt: new Date() }), line("L4")], { connected: false }, {});
  await silent(() => N.sendOwnerNotice("c1", "falla de la IA"));
  t("sin chat y principal caída: primera línea que puede enviar", sent, [["L4", "51963000953", "falla de la IA"]]);

  // Línea indicada sin chat (grupos, tienda).
  reset([line("L2"), line("L3")], {}, {});
  await silent(() => N.sendOwnerNotice("c1", "grupo", { lineId: "L2" }));
  t("aviso de una línea sin chat: sale por esa línea", sent, [["L2", "51963000953", "grupo"]]);

  // Nada puede enviar: no lanza y deja rastro.
  reset([line("L2", { connected: false })], { connected: false }, { convoLine: "L2" });
  let warns; [r, warns] = await silent(() => N.sendOwnerNotice("c1", "pago", { conversationId: "v1" }));
  t("sin caminos: false, sin envíos, con rastro", [r, sent.length, warns.some((w) => w.includes("sin camino"))], [false, 0, true]);
  reset([line("L2")], {}, { general: null });
  [r] = await silent(() => N.sendOwnerNotice("c1", "pago"));
  t("sin número de avisos: no envía", [r, sent.length], [false, 0]);
  [r] = await silent(() => N.sendOwnerNotice("c1", "pago", { adminPhone: "+51 900 000 000" }));
  t("sin número de avisos: usa el del administrador", sent, [["principal", "51900000000", "pago"]]);

  // Negocio con un solo número: igual que siempre.
  reset([], {}, {});
  await silent(() => N.sendOwnerNotice("c1", "pago", { conversationId: "v1" }));
  t("un solo número: sale por la principal", sent, [["principal", "51963000953", "pago"]]);
  reset([], { connected: false }, { failing: ["principal"] });
  [r] = await silent(() => N.sendOwnerNotice("c1", "pago"));
  t("un solo número y falla: no lanza", [r, sent.length], [false, 0]);

  // Adjunto (comprobante reenviado).
  reset([line("L2"), line("L3")], { connected: false }, { convoLine: "L3" });
  await silent(() => N.sendOwnerNotice("c1", "", { conversationId: "v1", media: { kind: "image", url: "u.jpg", caption: "c" } }));
  t("comprobante sin texto: un envío por la línea del chat", sent, [["L3", "51963000953", "image:u.jpg"]]);
  reset([line("L2")], {}, {});
  await silent(() => N.sendOwnerNotice("c1", "pedido", { lineId: "L2", media: { kind: "image", url: "u.jpg" } }));
  t("texto y adjunto: ambos por la misma línea", sent.map((s) => s[0]), ["L2", "L2"]);

  // Respuesta a un comando del dueño: por la línea donde escribió y a quien escribió.
  reset([line("L2"), line("L3", { notifyPhone: "51911111111" })], { connected: false }, {});
  await silent(() => N.sendOwnerNotice("c1", "✅ Bot reactivado", { lineId: "L3", to: "+51 911 111 111" }));
  t("comando: se contesta por esa línea a quien escribió", sent, [["L3", "51911111111", "✅ Bot reactivado"]]);

  // notifyOwner (la función común) pasa el chat.
  reset([line("L2"), line("L3")], { connected: false }, { convoLine: "L2" });
  await silent(() => convSvc.notifyOwner("c1", "entrega falló", { conversationId: "v1" }));
  t("notifyOwner con chat: sale por la línea del chat", sent, [["L2", "51963000953", "entrega falló"]]);
  reset([line("L2"), line("L3")], {}, {});
  await silent(() => convSvc.notifyOwner("c1", "general"));
  t("notifyOwner sin chat: principal", sent, [["principal", "51963000953", "general"]]);

  console.log(`avisos-por-linea: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

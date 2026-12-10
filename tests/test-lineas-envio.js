// Líneas de WhatsApp: por qué número sale cada envío.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const L = require(root + "/dist/src/modules/whatsapp-lines/lines.core.js");
const O = require(root + "/dist/src/modules/agent/outbound.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const MAIN = { provider: "SMSTOOLS", apiUrl: "https://gw", secret: "s3", account: "acc-main" };
const q = { convo: 0, lines: 0 };
function world({ quota, lines, convos, config = { companyId: "c1", isActive: true, provider: "SMSTOOLS", apiUrl: "https://gw", secret: "s3", account: "acc-main" } }) {
  const def = (k, v) => Object.defineProperty(db, k, { configurable: true, value: v });
  def("whatsappConfig", { findFirst: async () => config });
  def("company", { findUnique: async () => ({ extraWhatsappLines: quota }) });
  def("whatsappLine", { findMany: async () => { q.lines++; return lines; }, count: async () => lines.length });
  def("conversation", { findUnique: async ({ where }) => { q.convo++; return convos[where.id] ?? null; } });
  L.invalidateLines(); q.convo = 0; q.lines = 0;
}
const line = (id, over = {}) => ({ id, companyId: "c1", label: id, account: "acc-" + id, phone: "5190000000" + id.slice(-1), isActive: true, connected: true, maxPerHour: null, ...over });

(async () => {
  // ---- Negocio SIN líneas: todo igual que hoy
  world({ quota: 0, lines: [], convos: { k1: { companyId: "c1", lineId: null } } });
  const before = await O.loadWhatsappSender("c1");
  t("sin líneas: remitente principal", before, MAIN);
  t("sin líneas: con chat da lo mismo", await O.loadWhatsappSender("c1", { conversationId: "k1" }), before);
  t("sin líneas: no se consulta el chat", q.convo, 0);
  t("sin líneas: no se consulta la tabla de líneas", q.lines, 0);
  const main = { ...MAIN };
  t("sin líneas: senderForChat devuelve el mismo objeto", (await O.senderForChat("c1", "k1", main)) === main, true);
  t("sin líneas: senderForChat sin principal = null", await O.senderForChat("c1", "k1", null), null);

  // ---- Negocio CON líneas
  world({ quota: 3, lines: [line("l2"), line("l3", { isActive: false }), line("l4", { account: null })],
    convos: { kMain: { companyId: "c1", lineId: null }, k2: { companyId: "c1", lineId: "l2" }, k3: { companyId: "c1", lineId: "l3" }, k4: { companyId: "c1", lineId: "l4" }, kGone: { companyId: "c1", lineId: "borrada" }, kOtro: { companyId: "c9", lineId: "l2" } } });
  t("chat de la principal sale por la principal", await O.loadWhatsappSender("c1", { conversationId: "kMain" }), MAIN);
  t("chat de Línea 2 sale por su cuenta", await O.loadWhatsappSender("c1", { conversationId: "k2" }), { ...MAIN, account: "acc-l2" });
  t("misma clave del negocio", (await O.loadWhatsappSender("c1", { conversationId: "k2" })).secret, "s3");
  t("línea apagada: no se envía (ni por otra)", await O.loadWhatsappSender("c1", { conversationId: "k3" }), null);
  t("línea sin vincular: no se envía", await O.loadWhatsappSender("c1", { conversationId: "k4" }), null);
  t("línea quitada: no se envía por otro número", await O.loadWhatsappSender("c1", { conversationId: "kGone" }), null);
  t("chat de otro negocio: principal", await O.loadWhatsappSender("c1", { conversationId: "kOtro" }), MAIN);
  t("chat inexistente: principal", await O.loadWhatsappSender("c1", { conversationId: "nada" }), MAIN);
  t("sin chat (avisos al dueño): principal", await O.loadWhatsappSender("c1"), MAIN);
  t("línea explícita (nueva conversación)", await O.loadWhatsappSender("c1", { lineId: "l2" }), { ...MAIN, account: "acc-l2" });
  t("línea explícita inexistente = null", await O.loadWhatsappSender("c1", { lineId: "zzz" }), null);
  t("senderForChat: línea 2", await O.senderForChat("c1", "k2", MAIN), { ...MAIN, account: "acc-l2" });
  t("senderForChat: línea caída = null", await O.senderForChat("c1", "k3", MAIN), null);
  t("senderForChat: sin chat = principal", await O.senderForChat("c1", null, MAIN), MAIN);

  // ---- Proveedor Meta en la principal: las líneas extra no envían
  world({ quota: 3, lines: [line("l2")], convos: { k2: { companyId: "c1", lineId: "l2" } }, config: { companyId: "c1", isActive: true, provider: "META", metaAccessToken: "tok", metaPhoneNumberId: "pn1" } });
  t("con Meta activo, la línea extra no envía", await O.loadWhatsappSender("c1", { conversationId: "k2" }), null);

  // ---- Sin configuración principal
  world({ quota: 3, lines: [line("l2")], convos: { k2: { companyId: "c1", lineId: "l2" } }, config: null });
  t("sin cuenta principal = null", await O.loadWhatsappSender("c1", { conversationId: "k2" }), null);

  console.log(`lineas-envio: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

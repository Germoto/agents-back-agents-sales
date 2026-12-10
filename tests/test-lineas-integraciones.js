// Líneas de WhatsApp: lo que ven las integraciones (canal público, línea en variables, `linea` en la API).
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const W = require(root + "/dist/src/lib/wa-channel.js");
const L = require(root + "/dist/src/modules/whatsapp-lines/lines.core.js");
const H = require(root + "/dist/src/modules/http-actions/http-actions.service.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const def = (k, v) => Object.defineProperty(db, k, { configurable: true, value: v });

const L2 = "11111111-1111-4111-8111-111111111111";
const line = (over) => ({ id: L2, companyId: "c1", label: "Línea 2", account: "acc-2", phone: "51900000002", isActive: true, connected: true, maxPerHour: null, archivedAt: null, ...over });
let quota = 0, lines = [];
def("company", { findUnique: async () => ({ extraWhatsappLines: quota, timezone: "America/Lima" }) });
def("whatsappLine", { findMany: async () => lines });

(async () => {
  // ---- El identificador interno del canal no sale hacia afuera
  t("principal", W.publicChannel("whatsapp"), "whatsapp");
  t("línea adicional", W.publicChannel("whatsapp:" + L2), "whatsapp");
  t("chat web", W.publicChannel("web"), "web");
  t("simulación", W.publicChannel("sim"), "sim");
  t("vacío", W.publicChannel(null), "whatsapp");

  // ---- Variables de las acciones
  const base = H.contextVarsFrom({ companyId: "c1", channel: "whatsapp", phone: "51987654321" });
  t("sin líneas: canal de siempre", base.canal, "whatsapp");
  t("sin líneas: línea vacía", [base.linea, base.lineaNumero], ["", ""]);
  const withLine = H.contextVarsFrom({ companyId: "c1", channel: "whatsapp:" + L2, phone: "51987654321", line: { label: "Línea 2", phone: "51900000002" } });
  t("con línea: canal público", withLine.canal, "whatsapp");
  t("con línea: nombre y número", [withLine.linea, withLine.lineaNumero], ["Línea 2", "51900000002"]);
  t("el teléfono del cliente no cambia", withLine.telefonoE164, base.telefonoE164);

  // ---- Línea de un chat
  L.invalidateLines();
  t("negocio sin líneas: nada que decir", await L.lineInfoOfChannel("c1", "whatsapp"), null);
  quota = 2; lines = [line({})]; L.invalidateLines();
  t("chat de la principal", await L.lineInfoOfChannel("c1", "whatsapp"), { label: "Principal", phone: null });
  t("chat de la línea 2", await L.lineInfoOfChannel("c1", "whatsapp:" + L2), { label: "Línea 2", phone: "51900000002" });
  t("chat web", await L.lineInfoOfChannel("c1", "web"), null);
  t("línea que ya no existe", (await L.lineInfoOfChannel("c1", "whatsapp:22222222-2222-4222-8222-222222222222")).label, "Línea quitada");

  // ---- `linea` en la API y el Copiloto
  const all = [line({}), line({ id: "33333333-3333-4333-8333-333333333333", label: "Vieja", archivedAt: new Date() })];
  t("por nombre", L.channelForLineRef(all, "línea 2"), "whatsapp:" + L2);
  t("por nombre con espacios y mayúsculas", L.channelForLineRef(all, "  LÍNEA 2 "), "whatsapp:" + L2);
  t("por id", L.channelForLineRef(all, L2), "whatsapp:" + L2);
  t("principal", L.channelForLineRef(all, "Principal"), "whatsapp");
  t("inexistente", L.channelForLineRef(all, "otra"), null);
  t("archivada no cuenta", L.channelForLineRef(all, "Vieja"), null);
  t("vacío", L.channelForLineRef(all, "  "), null);

  console.log(`lineas-integraciones: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

// Líneas de WhatsApp: canal del chat y resolución de la línea de un mensaje entrante.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const C = require(root + "/dist/src/lib/wa-channel.js");
const prismaMod = require(root + "/dist/src/lib/prisma.js");
const L = require(root + "/dist/src/modules/whatsapp-lines/lines.core.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const ID = "11111111-2222-3333-4444-555555555555";

(async () => {
  // ---- Canal
  t("principal = whatsapp", C.lineChannel(null), "whatsapp");
  t("principal (undefined)", C.lineChannel(undefined), "whatsapp");
  t("línea extra", C.lineChannel(ID), "whatsapp:" + ID);
  t("whatsapp es WhatsApp", C.isWhatsappChannel("whatsapp"), true);
  t("línea extra es WhatsApp", C.isWhatsappChannel("whatsapp:" + ID), true);
  t("web no es WhatsApp", C.isWhatsappChannel("web"), false);
  t("null no es WhatsApp", C.isWhatsappChannel(null), false);
  t("otro canal parecido no cuenta", C.isWhatsappChannel("whatsapp_grupo"), false);
  t("línea de la principal = null", C.lineIdOfChannel("whatsapp"), null);
  t("línea de una extra", C.lineIdOfChannel("whatsapp:" + ID), ID);
  t("línea de web = null", C.lineIdOfChannel("web"), null);
  t("ida y vuelta", C.lineIdOfChannel(C.lineChannel(ID)), ID);
  // Equivalencia: sin líneas extra, el filtro nuevo elige los mismos chats que channel = "whatsapp"
  const soloHoy = ["whatsapp", "web", "whatsapp", "web"];
  const starts = (ch) => ch.startsWith(C.waChannelWhere().startsWith);
  t("filtro equivalente sin líneas", soloHoy.filter(starts), soloHoy.filter((ch) => ch === "whatsapp"));
  t("filtro incluye líneas", ["whatsapp", "web", "whatsapp:" + ID].filter(starts).length, 2);

  // ---- Teléfonos
  t("igual exacto", L.samePhone("51900000002", "+51 900 000 002"), true);
  t("con y sin código de país", L.samePhone("900000002", "51900000002"), true);
  t("sufijo corto no vale", L.samePhone("0000002", "51900000002"), false);
  t("otro número con final parecido", L.samePhone("51911000002", "51900000002"), false);
  t("vacío", L.samePhone("", "51900000002"), false);
  t("null", L.samePhone(null, null), false);

  // ---- Elegir la línea de un mensaje
  const lines = [
    { id: "a", companyId: "c1", label: "Línea 2", account: "acc-2", phone: "51900000002", isActive: true, connected: true, maxPerHour: null },
    { id: "b", companyId: "c1", label: "Apagada", account: "acc-3", phone: "51900000003", isActive: false, connected: false, maxPerHour: 30 },
    { id: "c", companyId: "c1", label: "Sin vincular", account: null, phone: null, isActive: true, connected: false, maxPerHour: null },
  ];
  t("por cuenta", L.matchLine(lines, { account: "acc-2" })?.id, "a");
  t("por número receptor", L.matchLine(lines, { businessPhone: "51900000002" })?.id, "a");
  t("por número sin código de país", L.matchLine(lines, { businessPhone: "900000002" })?.id, "a");
  t("la cuenta manda sobre el número", L.matchLine(lines, { account: "acc-2", businessPhone: "51900000003" })?.id, "a");
  t("línea apagada no recibe", L.matchLine(lines, { account: "acc-3", businessPhone: "51900000003" }), null);
  t("línea sin vincular no recibe", L.matchLine(lines, { businessPhone: "" }), null);
  t("número de nadie", L.matchLine(lines, { businessPhone: "51999999999" }), null);
  t("sin datos", L.matchLine(lines, {}), null);
  t("lista vacía", L.matchLine([], { account: "acc-2", businessPhone: "51900000002" }), null);

  // ---- Negocio sin cupo: no se consulta la tabla de líneas
  let lineQueries = 0, companyQueries = 0;
  const db = prismaMod.prisma;
  const fake = (quota, rows) => {
    Object.defineProperty(db, "company", { configurable: true, value: { findUnique: async () => { companyQueries++; return { extraWhatsappLines: quota }; } } });
    Object.defineProperty(db, "whatsappLine", { configurable: true, value: { findMany: async () => { lineQueries++; return rows; }, count: async () => { lineQueries++; return rows.filter((r) => r.isActive && r.account).length; } } });
    L.invalidateLines(); lineQueries = 0; companyQueries = 0;
  };
  fake(0, lines);
  t("cupo 0: no tiene líneas", await L.companyHasLines("c1"), false);
  t("cupo 0: lista vacía", await L.listLines("c1"), []);
  t("cupo 0: la tabla de líneas ni se consulta", lineQueries, 0);
  await L.companyHasLines("c1"); await L.getLine("c1", "a"); await L.lineQuota("c1");
  t("cupo 0: una sola consulta al negocio (memoria)", companyQueries, 1);
  t("cupo 0: getLine = null", await L.getLine("c1", "a"), null);

  fake(3, lines);
  t("con cupo: tiene líneas", await L.companyHasLines("c1"), true);
  t("con cupo: cupo", await L.lineQuota("c1"), 3);
  t("con cupo: getLine", (await L.getLine("c1", "a"))?.label, "Línea 2");
  t("con cupo: línea de otro id", await L.getLine("c1", "zzz"), null);
  t("con cupo: sin id", await L.getLine("c1", null), null);
  t("con cupo: una consulta de líneas (memoria)", lineQueries, 1);

  // ---- Canales para las listas de chats
  fake(0, lines);
  t("sin cupo: canales = los de siempre", await L.chatChannelsOf("c1"), ["whatsapp", "web"]);
  fake(3, []);
  t("con cupo y sin líneas: canales = los de siempre", await L.chatChannelsOf("c1"), ["whatsapp", "web"]);
  fake(3, lines);
  t("con líneas: suma un canal por línea", await L.chatChannelsOf("c1"), ["whatsapp", "web", "whatsapp:a", "whatsapp:b", "whatsapp:c"]);
  t("incluye líneas apagadas (sus chats se siguen viendo)", (await L.chatChannelsOf("c1")).includes("whatsapp:b"), true);

  // ---- Plataforma sin ninguna línea: la entrada no busca nada
  fake(3, []);
  t("plataforma sin líneas", await L.platformHasLines(), false);
  const before = lineQueries;
  t("entrada sin líneas en la plataforma = null", await L.findLineForInbound({ businessPhone: "51900000002" }), null);
  t("y no volvió a consultar", lineQueries, before);
  fake(3, lines);
  t("entrada con línea", (await L.findLineForInbound({ businessPhone: "51900000002" }))?.id, "a");
  t("entrada sin cuenta ni número", await L.findLineForInbound({}), null);

  console.log(`lineas: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

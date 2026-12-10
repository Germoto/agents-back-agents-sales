// Líneas de WhatsApp: dashboard por línea (cálculo puro y esquema del filtro).
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const D = require(root + "/dist/src/modules/dashboard/dashboard-lines.js");
const Z = require(root + "/dist/src/modules/dashboard/dashboard.schemas.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };

const L2 = "11111111-1111-4111-8111-111111111111";
const L3 = "22222222-2222-4222-8222-222222222222";

// ---- Línea de un cliente
const lines = new Map([["c2", L2], ["c3", null]]);
t("cliente sin chat en líneas: principal", D.lineKeyOf(lines, "c1"), "main");
t("cliente en línea 2", D.lineKeyOf(lines, "c2"), L2);
t("cliente que volvió a la principal", D.lineKeyOf(lines, "c3"), "main");
t("venta sin cliente: principal", D.lineKeyOf(lines, null), "main");
t("canal de la principal", D.channelOfLineKey("main"), "whatsapp");
t("canal de una línea", D.channelOfLineKey(L2), "whatsapp:" + L2);
t("clics de la principal", D.touchLineWhere("main"), { lineId: null });
t("clics de una línea", D.touchLineWhere(L2), { lineId: L2 });

// ---- Estado
const info = (over) => ({ id: L2, label: "Línea 2", phone: "51900000002", isActive: true, connected: true, linked: true, archived: false, ...over });
t("conectada", D.lineStatusOf(info({})), "connected");
t("desconectada", D.lineStatusOf(info({ connected: false })), "disconnected");
t("apagada", D.lineStatusOf(info({ isActive: false })), "off");
t("sin vincular", D.lineStatusOf(info({ linked: false })), "unlinked");
t("archivada", D.lineStatusOf(info({ archived: true })), "archived");

// ---- Filas «Por línea»
const rows = D.buildLineRows({
  lines: [info({}), info({ id: L3, label: "Vieja", archived: true })],
  mainPhone: null,
  leads: [{ lineKey: "main", bought: true }, { lineKey: "main", bought: false }, { lineKey: L2, bought: true }, { lineKey: L2, bought: true }, { lineKey: L2, bought: false }, { lineKey: L2, bought: false }],
  sales: [{ lineKey: "main", amount: 10 }, { lineKey: L2, amount: 10.5 }, { lineKey: L2, amount: 9.5 }],
  sent: new Map([["main", 40], [L2, 25]]),
});
t("principal primero y archivada sin movimiento fuera", rows.map((r) => r.lineId), ["main", L2]);
t("principal", [rows[0].leads, rows[0].bought, rows[0].conversionRate, rows[0].sales, rows[0].revenue, rows[0].sent, rows[0].status], [2, 1, 50, 1, 10, 40, null]);
t("línea 2", [rows[1].leads, rows[1].bought, rows[1].conversionRate, rows[1].sales, rows[1].revenue, rows[1].sent, rows[1].status], [4, 2, 50, 2, 20, 25, "connected"]);
t("la suma de ventas por línea cuadra con el total", rows.reduce((a, r) => a + r.revenue, 0), 30);
const withOld = D.buildLineRows({ lines: [info({ id: L3, label: "Vieja", archived: true })], mainPhone: null, leads: [], sales: [{ lineKey: L3, amount: 5 }], sent: new Map() });
t("archivada con ventas sí aparece", withOld.map((r) => [r.lineId, r.status]), [["main", null], [L3, "archived"]]);
const empty = D.buildLineRows({ lines: [info({})], mainPhone: null, leads: [], sales: [], sent: new Map() });
t("sin datos: ceros, sin dividir por cero", [empty[1].leads, empty[1].conversionRate, empty[1].revenue], [0, 0, 0]);

// ---- Líneas por anuncio
const byAd = D.linesByAd([{ adSourceId: "a1", lineId: null }, { adSourceId: "a1", lineId: L2 }, { adSourceId: "a1", lineId: L2 }, { adSourceId: "a2", lineId: L2 }, { adSourceId: null, lineId: L2 }]);
t("anuncio por dos líneas", byAd.get("a1"), ["main", L2]);
t("anuncio por una línea", byAd.get("a2"), [L2]);
t("orgánico no entra", byAd.size, 2);

// ---- Esquema del filtro
const parse = (q) => Z.dashboardQuerySchema.safeParse(q);
t("sin línea", parse({ period: "week" }).success, true);
t("línea principal", parse({ period: "week", lineId: "main" }).data?.lineId, "main");
t("línea por id", parse({ period: "week", lineId: L2 }).data?.lineId, L2);
t("línea vacía = sin filtro", parse({ period: "week", lineId: "" }).data?.lineId, undefined);
t("línea inválida", parse({ period: "week", lineId: "otra" }).success, false);

console.log(`lineas-dashboard: ${ok} ok, ${bad} fallas`);
process.exit(bad ? 1 : 0);

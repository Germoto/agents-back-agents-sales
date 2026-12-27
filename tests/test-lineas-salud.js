// Líneas de WhatsApp: vigilancia de conexión y avisos al dueño.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const L = require(root + "/dist/src/modules/whatsapp-lines/lines.core.js");
const H = require(root + "/dist/src/modules/whatsapp-lines/lines.health.js");
const sms = require(root + "/dist/src/lib/smstools-client.js").smsTools;
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const quiet = async (fn) => { const w = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = w; } };
const NOW = new Date("2026-12-10T15:00:00Z");
const min = (n) => new Date(NOW.getTime() - n * 60_000);

(async () => {
  // ---- Transiciones
  const up = { connected: true, downSince: null, downNotifiedAt: null };
  t("conectada y sigue conectada: nada", H.healthStep(up, true, NOW), { patch: {}, notify: null });
  let s = H.healthStep(up, false, NOW);
  t("recién cae: se anota, sin aviso todavía", [s.patch.connected, s.patch.downSince.toISOString(), s.notify], [false, NOW.toISOString(), null]);
  s = H.healthStep({ connected: false, downSince: min(3), downNotifiedAt: null }, false, NOW);
  t("caída de 3 min: aún sin aviso", [s.patch, s.notify], [{}, null]);
  s = H.healthStep({ connected: false, downSince: min(6), downNotifiedAt: null }, false, NOW);
  t("caída de 6 min: aviso", [s.notify, s.patch.downNotifiedAt.toISOString()], ["down", NOW.toISOString()]);
  s = H.healthStep({ connected: false, downSince: min(60), downNotifiedAt: min(54) }, false, NOW);
  t("ya avisada: no repite", [s.patch, s.notify], [{}, null]);
  s = H.healthStep({ connected: false, downSince: min(60), downNotifiedAt: min(54) }, true, NOW);
  t("vuelve tras aviso: aviso de reconexión y hora de vuelta", [s.notify, s.patch], ["up", { connected: true, downSince: null, downNotifiedAt: null, reconnectedAt: NOW }]);
  s = H.healthStep({ connected: false, downSince: min(2), downNotifiedAt: null }, true, NOW);
  t("corte breve sin aviso: vuelve en silencio y sin ritmo reducido", [s.notify, s.patch.connected, s.patch.reconnectedAt], [null, true, undefined]);
  s = H.healthStep({ connected: false, downSince: null, downNotifiedAt: null }, true, NOW);
  t("recién vinculada desconectada que conecta", [s.notify, s.patch.connected], [null, true]);

  // ---- Textos
  const down = H.lineDownMessage({ label: "Anuncios DJ", phone: "51900000003", held: 37, ads: [{ title: "Pack BPM", leads: 58 }, { title: "Fiestero", leads: 37 }] });
  t("aviso: nombre de la línea", down.includes("Anuncios DJ"), true);
  t("aviso: número", down.includes("+51900000003"), true);
  t("aviso: recordatorios en espera", down.includes("37 recordatorios en espera"), true);
  t("aviso: no desde otro número", down.includes("No se enviarán desde otro número"), true);
  t("aviso: anuncios", down.includes("Pack BPM (58), Fiestero (37)"), true);
  t("aviso: cómo reconectar", down.includes("Canales → Líneas → Re-vincular"), true);
  const down0 = H.lineDownMessage({ label: "L2", phone: null, held: 0, ads: [] });
  t("aviso sin anuncios ni pendientes", [down0.includes("Anuncios que"), down0.includes("sin número"), down0.includes("quedan en espera")], [false, true, true]);
  t("un solo recordatorio en singular", H.lineDownMessage({ label: "L2", phone: "1", held: 1, ads: [] }).includes("1 recordatorio en espera"), true);
  t("reconexión con pendientes", H.lineUpMessage({ label: "L2", held: 37 }).includes("37 recordatorios en espera vuelven a salir"), true);
  t("reconexión sin pendientes: una línea", H.lineUpMessage({ label: "L2", held: 0 }).includes("\n"), false);

  // ---- Por dónde sale el aviso
  const routes = [{ lineId: null, connected: false }, { lineId: "l2", connected: true }, { lineId: "l3", connected: false }];
  t("cae la principal: avisa por otra línea conectada", H.noticeRoutes(routes, null, true), ["l2"]);
  t("cae una línea: nunca avisa por ella misma", H.noticeRoutes([{ lineId: null, connected: true }, { lineId: "l2", connected: true }], "l2", true), [null]);
  t("vuelve la principal: avisa por ella", H.noticeRoutes([{ lineId: null, connected: true }], null, false), [null]);
  t("nada conectado: sin camino por WhatsApp (va por correo)", H.noticeRoutes([{ lineId: null, connected: false }], null, true), []);
  t("reconexión con ritmo reducido", H.lineUpMessage({ label: "Principal", held: 5, capPerHour: 10 }).includes("máximo 10 por hora"), true);

  // ---- Pasada completa con todo simulado
  const def = (k, v) => Object.defineProperty(db, k, { configurable: true, value: v });
  const updates = []; const mainUpdates = []; let lineQueries = 0; const notices = []; let apiCalls = 0;
  const baseMain = { companyId: "c1", apiUrl: "u", secret: "s", account: "acc-1", connected: true, statusCheckedAt: min(3), downSince: null, downNotifiedAt: null, reconnectMaxPerHour: 10 };
  const setup = (lines, accounts, main = baseMain, quota = lines.length ? 2 : 0) => {
    def("whatsappLine", { count: async () => lines.length, findMany: async () => { lineQueries++; return lines; }, update: async ({ where, data }) => { updates.push({ id: where.id, ...data }); } });
    def("whatsappConfig", { findMany: async () => (main ? [{ ...main, company: { extraWhatsappLines: quota } }] : []), update: async ({ data }) => { mainUpdates.push(data); } });
    def("paymentConfig", { findUnique: async () => { notices.push("aviso"); return null; } });
    def("user", { findFirst: async () => null });
    def("adTouch", { findMany: async () => [] });
    db.$queryRaw = async () => [{ n: 4n }];
    sms.getAccounts = async (...a) => { apiCalls++; return accounts(...a); };
    L.invalidateLines(); updates.length = 0; mainUpdates.length = 0; notices.length = 0; lineQueries = 0; apiCalls = 0;
  };
  const mainOk = { unique: "acc-1", status: "connected" };

  setup([], async () => [], null);
  await H.checkLinesHealth(NOW);
  t("ningún negocio con SMS Tools: no consulta nada", [lineQueries, apiCalls, updates.length], [0, 0, 0]);

  setup([], async () => [mainOk], { ...baseMain, account: null });
  await H.checkLinesHealth(NOW);
  t("principal sin vincular y sin líneas: no se vigila", [apiCalls, mainUpdates.length], [0, 0]);

  setup([], async () => [mainOk]);
  await H.checkLinesHealth(NOW);
  t("negocio sin líneas: vigila la principal y no consulta líneas", [lineQueries, mainUpdates.length, mainUpdates[0].connected, notices.length], [0, 1, undefined, 0]);

  setup([], async () => [{ unique: "acc-1", status: "disconnected" }]);
  await quiet(() => H.checkLinesHealth(NOW));
  t("principal recién caída: se anota, sin aviso aún", [mainUpdates[0].connected, !!mainUpdates[0].downSince, notices.length], [false, true, 0]);

  setup([], async () => [{ unique: "acc-1", status: "disconnected" }], { ...baseMain, connected: false, downSince: min(10) });
  await quiet(() => H.checkLinesHealth(NOW));
  t("principal caída 10 min: marca el aviso e intenta avisar", [!!mainUpdates[0].downNotifiedAt, notices.length], [true, 1]);

  setup([], async () => [{ unique: "acc-1", status: "disconnected" }], { ...baseMain, statusCheckedAt: null });
  await quiet(() => H.checkLinesHealth(NOW));
  t("primera lectura y ya estaba caída: queda como avisada, sin mandar aviso", [mainUpdates[0].connected, !!mainUpdates[0].downNotifiedAt, notices.length], [false, true, 0]);

  setup([], async () => [mainOk], { ...baseMain, connected: false, downSince: min(600), downNotifiedAt: min(590) });
  await quiet(() => H.checkLinesHealth(NOW));
  t("principal vuelve: guarda la hora de vuelta y avisa", [mainUpdates[0].connected, mainUpdates[0].reconnectedAt?.toISOString(), notices.length], [true, NOW.toISOString(), 1]);

  const line = { id: "l2", companyId: "c1", label: "Línea 2", phone: "51900000002", account: "acc-2", connected: true, downSince: null, downNotifiedAt: null };
  setup([line], async () => [mainOk, { unique: "acc-2", status: "connected" }]);
  await H.checkLinesHealth(NOW);
  t("conectada: solo marca la revisión", [updates.length, updates[0].connected, notices.length, apiCalls], [1, undefined, 0, 1]);

  setup([{ ...line, connected: false, downSince: min(10) }], async () => [mainOk, { unique: "acc-2", status: "disconnected" }]);
  await quiet(() => H.checkLinesHealth(NOW));
  t("caída de 10 min: marca el aviso e intenta avisar", [!!updates[0].downNotifiedAt, notices.length], [true, 1]);

  setup([line], async () => { throw new Error("SMS Tools no responde"); });
  await quiet(() => H.checkLinesHealth(NOW));
  t("proveedor caído: no se marca nada como desconectado", [updates.length, mainUpdates.length], [0, 0]);

  setup([line], async () => [mainOk]);
  await quiet(() => H.checkLinesHealth(NOW));
  t("cuenta que ya no existe en el proveedor = desconectada", updates[0].connected, false);

  console.log(`lineas-salud: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const base = process.argv[2] + "/dist/src/";
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), JSON.stringify(want)); } };

(async () => {
  // --- medidor del proceso: solo avisa cuando hubo un bloqueo real
  const L = require(base + "lib/loop-monitor.js");
  t("sin bloqueo no hay línea", L.loopLagLine(40, 25, 21), null);
  t("justo bajo el umbral", L.loopLagLine(L.LOOP_LAG_WARN_MS - 1, 30, 21), null);
  t("bloqueo de 935 ms", L.loopLagLine(935.4, 310.2, 24.6), "[proceso] bloqueo en el último minuto: máximo 935 ms, p99 310 ms, media 25 ms");
  t("valores inválidos", [L.loopLagLine(NaN, 1, 1), L.loopLagLine(500, NaN, NaN)], [null, "[proceso] bloqueo en el último minuto: máximo 500 ms, p99 0 ms, media 0 ms"]);

  // --- catálogo de anuncios: copia en memoria que se limpia al editar
  const { prisma } = require(base + "lib/prisma.js");
  let reads = 0;
  let rows = [{ id: "e1", description: "Anuncio A", matchers: ["123456", "Titulo A"], productId: null, product: null, tagIds: [], crmId: null, crmColumnId: null }];
  prisma.adCatalogEntry.findMany = async () => { reads++; return rows; };
  prisma.adCatalogEntry.findFirst = async () => rows[0];
  prisma.adCatalogEntry.create = async ({ data }) => ({ id: "e2", ...data });
  prisma.adCatalogEntry.update = async ({ data }) => ({ ...rows[0], ...data });
  prisma.adCatalogEntry.delete = async () => rows[0];
  prisma.company.findUnique = async () => ({ extraWhatsappLines: 0 });
  const A = require(base + "modules/ad-catalog/ad-catalog.service.js");

  const m1 = await A.resolveAdDescriptions("c1");
  t("resuelve por id y por título", [m1.get("123456"), m1.get("titulo a")], ["Anuncio A", "Anuncio A"]);
  await A.resolveAdDescriptions("c1"); await A.resolveAdCatalog("c1");
  t("tres pedidos, una sola consulta", reads, 1);
  await A.resolveAdCatalog("c2");
  t("otro negocio consulta aparte", reads, 2);

  rows = [{ ...rows[0], description: "Anuncio B" }];
  await A.updateAdCatalogEntry("c1", "e1", { description: "Anuncio B" });
  t("editar limpia la copia", (await A.resolveAdDescriptions("c1")).get("123456"), "Anuncio B");
  const r = reads;
  await A.createAdCatalogEntry("c1", { description: "Nuevo", matchers: ["999999"] });
  await A.resolveAdCatalog("c1");
  t("crear limpia la copia", reads, r + 1);
  await A.deleteAdCatalogEntry("c1", "e1");
  await A.resolveAdCatalog("c1");
  t("borrar limpia la copia", reads, r + 2);
  A.clearAdCatalogCache("c2"); await A.resolveAdCatalog("c2");
  t("limpieza manual", reads, r + 3);

  console.log(`conversaciones en vivo: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})();

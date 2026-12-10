process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const fs = require("fs"), os = require("os"), path = require("path");
const base = process.argv[2] + "/dist/src/";
const C = require(base + "modules/product-library/product-library.core.js");
const T = require(base + "modules/products/product-transfer.service.js");
const L = require(base + "modules/product-library/product-library.service.js");
const { productBodySchema } = require(base + "modules/products/products.schemas.js");
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), JSON.stringify(want)); } };
const CID = "11111111-1111-4111-8111-111111111111";
const SRC = `https://api.example.test/uploads/products/${CID}/`;

(async () => {
  // --- Manifiesto tolerante ---
  t("manifiesto basura", C.asManifest(null), { product: {}, media: {} });
  t("manifiesto: nombre con ruta se descarta", C.asManifest({ product: { a: 1 }, media: { u1: { file: "../x.png", size: 3 }, u2: { file: "ab-12.png", size: 5 }, u3: { file: "a/b.png" } } }), { product: { a: 1 }, media: { u2: { file: "ab-12.png", size: 5 } } });

  // --- Resumen ---
  const prod = {
    id: "p1", companyId: CID, slug: "pack-dj", name: "Megapack DJ", price: "20", productType: "DIGITAL", active: true,
    shortDescription: "35 géneros", fullDescription: "Todo ordenado",
    presentationMessage: "hola", presentationMessageMediaUrl: SRC + "a.mp4", presentationMessageMediaType: "video",
    presentationFollowups: [{ message: "mira", mediaUrl: SRC + "b.jpg", mediaType: "image" }],
    whatsappGroupConfig: { onSale: "g1" }, offerActive: true,
    reminderConfig: { abandonedCart: { enabled: true, steps: [{ delaySeconds: 60, message: "x", mediaUrl: SRC + "b.jpg" }, { delaySeconds: 90, message: "y" }] }, leftOnRead: { enabled: false, steps: [{ delaySeconds: 1, message: "z" }] } },
    faqs: [{ question: "q", answer: "a" }], objections: [{ question: "o", answer: "r" }, { question: "o2", answer: "r2" }], benefits: ["b1"], aliases: ["dj"], includes: [], bonuses: [],
    files: [
      { id: "f1", type: "VIDEO", url: SRC + "a.mp4", storagePath: `products/${CID}/a.mp4`, originalName: "a.mp4", size: 10, showInPresentation: true },
      { id: "f2", type: "PDF", url: "https://api.example.test/api/public/dl/f2?t=abc", privateDownload: true, originalName: "guia.pdf" },
    ],
    digitalDelivery: { link: "https://drive.google.com/x", instructions: "entra", followupMessages: [{ message: "gracias" }], crossSellProductId: "zzz", onSaleCrmId: "crm1", onSaleTagIds: ["t1"], httpActionId: "h1", emailEnabled: true },
  };
  t("pasos de recordatorio (solo activos)", C.countReminderSteps(prod.reminderConfig), 2);
  t("pasos: basura", C.countReminderSteps("x"), 0);
  const sum = C.summarizeProduct(prod, { privadosOmitidos: 1 });
  t("resumen", [sum.archivos, sum.preguntas, sum.objeciones, sum.beneficios, sum.pasosRecordatorio, sum.mensajesEntrega, sum.tieneFicha, sum.tieneEntrega, sum.privadosOmitidos, sum.multimediaFaltante], [2, 1, 2, 1, 2, 1, true, true, 1, 0]);
  t("resumen vacío", C.summarizeProduct({}).tieneEntrega, false);
  t("resumen guardado tolerante", C.asSummary({ archivos: "3", tieneFicha: true }).archivos, 3);
  t("resumen guardado basura", C.asSummary(null).tieneFicha, false);

  // --- Identidad del origen ---
  const stripped = C.stripSourceIdentity(prod);
  t("sin id/companyId/grupos/oferta", ["id", "companyId", "whatsappGroupConfig", "offerActive"].some((k) => k in stripped), false);
  t("conserva el resto", stripped.name, "Megapack DJ");

  // --- Reescritura de enlaces + producto a crear ---
  t("url propia", T.urlToStoragePath(SRC + "a.mp4", CID), `products/${CID}/a.mp4`);
  t("url ajena", T.urlToStoragePath("https://drive.google.com/x", CID), null);
  t("url con traversal", T.urlToStoragePath(SRC + "../x", CID), null);
  const found = new Set(); T.walkStrings(stripped, (s) => { if (T.urlToStoragePath(s, CID)) found.add(s); });
  t("multimedia encontrada (sin repetir)", [...found].sort(), [SRC + "a.mp4", SRC + "b.jpg"]);
  const DEST = "22222222-2222-4222-8222-222222222222";
  const urlMap = new Map([
    [SRC + "a.mp4", { newUrl: `https://api.example.test/uploads/products/${DEST}/n1.mp4`, newStoragePath: `products/${DEST}/n1.mp4` }],
    [SRC + "b.jpg", { newUrl: `https://api.example.test/uploads/products/${DEST}/n2.jpg`, newStoragePath: `products/${DEST}/n2.jpg` }],
  ]);
  const rewritten = T.walkStrings(stripped, (s) => urlMap.get(s)?.newUrl);
  t("enlace externo intacto", rewritten.digitalDelivery.link, "https://drive.google.com/x");
  const cand = T.buildImportCandidate(rewritten, "pack-dj", "Megapack DJ", urlMap);
  t("el producto a crear no guarda nada del negocio de origen", JSON.stringify(cand).includes(CID), false);
  t("archivos: solo los que viajaron (el privado no)", cand.files.map((f) => f.storagePath), [`products/${DEST}/n1.mp4`]);
  t("sin enganche ni CRM ni etiquetas", [cand.digitalDelivery.crossSellProductId, cand.digitalDelivery.onSaleCrmId, cand.digitalDelivery.onSaleTagIds], [null, null, []]);
  t("sin acción HTTP", "httpActionId" in cand.digitalDelivery, false);
  t("sin grupos", "whatsappGroupConfig" in cand, false);
  t("entrega conservada", [cand.digitalDelivery.link, cand.digitalDelivery.instructions, cand.digitalDelivery.emailEnabled], ["https://drive.google.com/x", "entra", true]);
  t("recordatorios reescritos", cand.reminderConfig.abandonedCart.steps[0].mediaUrl, `https://api.example.test/uploads/products/${DEST}/n2.jpg`);
  const parsed = productBodySchema.safeParse({ ...cand, active: false, price: "15" });
  t("el producto pasa la validación del panel", parsed.success, true);
  t("nace apagado y con el precio sugerido", parsed.success && [parsed.data.active, parsed.data.price], [false, "15"]);
  const taken = new Set(["pack-dj"]);
  t("nombre interno repetido", [T.uniqueSlug("pack-dj", taken), T.uniqueSlug("pack-dj", taken)], ["pack-dj-2", "pack-dj-3"]);
  t("extensión saneada", [T.safeExtension("a/b.MP4"), T.safeExtension("x"), T.safeExtension("x.tar$%")], [".mp4", ".bin", ".tar"]);

  // --- Enlace duro con respaldo a copia ---
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lib-"));
  fs.writeFileSync(path.join(tmp, "src.bin"), "hola");
  const how = await L.linkOrCopy(path.join(tmp, "src.bin"), path.join(tmp, "dst.bin"));
  t("enlace duro creado", how, "link");
  t("mismo archivo en disco", fs.statSync(path.join(tmp, "src.bin")).ino === fs.statSync(path.join(tmp, "dst.bin")).ino, true);
  fs.unlinkSync(path.join(tmp, "src.bin"));
  t("borrar el original no afecta a la copia", fs.readFileSync(path.join(tmp, "dst.bin"), "utf8"), "hola");
  fs.mkdirSync(path.join(tmp, "dir"));
  // Un directorio no se puede enlazar ni copiar: debe fallar (el instalador lo trata como aviso).
  let failed = false; try { await L.linkOrCopy(path.join(tmp, "dir"), path.join(tmp, "dir2")); } catch { failed = true; }
  t("origen inválido falla", failed, true);
  let failed2 = false; try { await L.linkOrCopy(path.join(tmp, "nada.bin"), path.join(tmp, "x.bin")); } catch { failed2 = true; }
  t("origen inexistente falla", failed2, true);
  fs.rmSync(tmp, { recursive: true, force: true });

  // --- Turnos de importación ---
  const gate = C.createInstallGate(2);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let running = 0, peak = 0;
  const job = async () => { running++; peak = Math.max(peak, running); await sleep(20); running--; return "ok"; };
  const busy = () => new Error("busy");
  const p1 = gate.run("a", busy, job);
  let sameBusy = false; try { await gate.run("a", busy, job); } catch (e) { sameBusy = e.message === "busy"; }
  t("una a la vez por negocio", sameBusy, true);
  t("ocupado mientras corre", gate.isBusy("a"), true);
  const all = await Promise.all([p1, gate.run("b", busy, job), gate.run("c", busy, job), gate.run("d", busy, job), gate.run("e", busy, job)]);
  t("todas terminan", all, ["ok", "ok", "ok", "ok", "ok"]);
  t("tope global de 2", peak, 2);
  t("libre al terminar", gate.isBusy("a"), false);
  let threw = false; try { await gate.run("a", busy, async () => { throw new Error("boom"); }); } catch (e) { threw = e.message === "boom"; }
  t("si falla, libera el turno", [threw, gate.isBusy("a"), await gate.run("a", busy, job)], [true, false, "ok"]);

  // --- Recursos extra ---
  const R = require(base + "modules/product-library/product-library-resources.js");
  t("tipo por archivo", ["image/png", "video/mp4", "audio/mpeg", "application/pdf", ""].map(R.kindOfUpload), ["IMAGE", "VIDEO", "AUDIO", "FILE", "FILE"]);
  const okCopy = R.resourceCreateSchema.safeParse({ kind: "COPY", title: "Copy corto", body: "Hola" });
  t("copy válido", okCopy.success, true);
  t("copy sin texto", R.resourceCreateSchema.safeParse({ kind: "COPY", title: "Copy corto" }).success, false);
  t("enlace válido", R.resourceCreateSchema.safeParse({ kind: "LINK", title: "Videos", url: "https://drive.google.com/drive/folders/abc" }).success, true);
  t("enlace sin url", R.resourceCreateSchema.safeParse({ kind: "LINK", title: "Videos" }).success, false);
  t("enlace que no es http", R.resourceCreateSchema.safeParse({ kind: "LINK", title: "Videos", url: "javascript:alert(1)" }).success, false);
  t("no se crea un archivo por esta vía", R.resourceCreateSchema.safeParse({ kind: "IMAGE", title: "Banner", url: "https://x.test/a.png" }).success, false);
  t("título corto", R.resourceCreateSchema.safeParse({ kind: "COPY", title: "x", body: "Hola" }).success, false);
  t("editar: orden válido", R.resourceUpdateSchema.safeParse({ sortOrder: 3 }).success, true);
  t("editar: enlace inválido", R.resourceUpdateSchema.safeParse({ url: "ftp://x" }).success, false);
  t("los archivos son IMAGE/VIDEO/AUDIO/FILE", ["COPY", "LINK", "IMAGE", "FILE"].map((k) => R.FILE_KINDS.has(k)), [false, false, true, true]);
  // --- Visibilidad ---
  const vis = (visibility, companyIds, sourceCompanyId = null) => ({ visibility, companyIds, sourceCompanyId });
  t("todos", C.isVisibleTo(vis("ALL", []), "a"), true);
  t("solo: en la lista", C.isVisibleTo(vis("ONLY", ["a"]), "a"), true);
  t("solo: fuera de la lista", C.isVisibleTo(vis("ONLY", ["a"]), "b"), false);
  t("menos: en la lista", C.isVisibleTo(vis("EXCEPT", ["a"]), "a"), false);
  t("menos: fuera de la lista", C.isVisibleTo(vis("EXCEPT", ["a"]), "b"), true);
  t("el origen nunca lo ve (todos)", C.isVisibleTo(vis("ALL", [], "a"), "a"), false);
  t("el origen nunca lo ve (aunque esté en «solo»)", C.isVisibleTo(vis("ONLY", ["a"], "a"), "a"), false);
  t("otro negocio sí, con origen definido", C.isVisibleTo(vis("ALL", [], "a"), "b"), true);
  t("modo desconocido = todos", C.isVisibleTo(vis("???", []), "a"), true);

  // --- Datos del origen dentro de los textos ---
  const leaky = {
    slug: "pack-digital-dj", name: "Megapack DJ",
    presentationMessage: "Hola, somos PACK DIGITAL 🎧",
    digitalDelivery: { instructions: "Yapea al 963 337 953 a nombre de Irving Molano", link: "https://drive.google.com/x", followupMessages: [{ message: "Escríbenos: https://wa.me/51963337953", mediaUrl: "https://api.example.test/uploads/products/x/pack-digital-963337953.jpg" }] },
    faqs: [{ question: "¿Quién vende?", answer: "Pack Digital" }],
    reminderConfig: { abandonedCart: { steps: [{ message: "sigue ahí?" }] } },
  };
  const leaks = C.findSourceLeaks(leaky, { names: ["Pack Digital", "Irving Molano", "ab"], numbers: ["+51 963337953", "12"] });
  const byDato = Object.fromEntries(leaks.map((l) => [l.dato, l.campos.sort()]));
  t("nombre del negocio (sin importar mayúsculas)", byDato["Pack Digital"], ["Ficha de presentación", "Preguntas frecuentes"]);
  t("titular del método de pago", byDato["Irving Molano"], ["Entrega"]);
  t("número con otro formato y con código de país", byDato["963337953"], ["Entrega"]);
  t("enlace de WhatsApp", byDato["enlace de WhatsApp"], ["Entrega"]);
  t("nombres o números muy cortos no cuentan", ["ab", "12"].some((k) => k in byDato), false);
  t("el nombre interno y la multimedia no cuentan", leaks.some((l) => l.campos.includes("slug") || l.campos.includes("Archivos")), false);
  t("producto limpio", C.findSourceLeaks({ name: "Curso", fullDescription: "Aprende hoy" }, { names: ["Pack Digital"], numbers: ["963337953"] }), []);
  t("avisos guardados: lectura tolerante", [C.asLeaks(null), C.asLeaks({ datosDelOrigen: [{ dato: "x", campos: ["a", 3] }, "basura"] })], [[], [{ dato: "x", campos: ["a"] }]]);
  t("el resumen que ve el negocio no lleva los avisos", "datosDelOrigen" in C.asSummary({ archivos: 1, datosDelOrigen: [{ dato: "Pack Digital", campos: ["x"] }] }), false);

  // --- Aviso al negocio ---
  t("aviso corto y sin origen", [C.PERSONAL_DATA_NOTICE.length < 170, /negocio de origen|otro negocio|copiado|Pack Digital/i.test(C.PERSONAL_DATA_NOTICE + C.NEXT_STEPS.join(" "))], [true, false]);
  t("el primer paso es cambiar los datos", [C.NEXT_STEPS.length, C.NEXT_STEPS[0]], [4, C.PERSONAL_DATA_STEP]);
  // --- Precio vigente ---
  const now = new Date("2026-12-10T12:00:00Z");
  const P = (o) => ({ access: "PAID", pricePen: 49, offerPricePen: null, offerEndsAt: null, includedPlanIds: [], ...o });
  t("gratis", C.currentPrice(P({ access: "FREE" }), now).price, 0);
  t("de pago sin precio = gratis", C.currentPrice(P({ pricePen: null }), now).price, 0);
  t("de pago", C.currentPrice(P({}), now), { price: 49, regular: null, offerEndsAt: null });
  t("precio como texto o decimal", C.currentPrice(P({ pricePen: "49.90" }), now).price, 49.9);
  t("oferta vigente sin fecha", C.currentPrice(P({ offerPricePen: 29 }), now), { price: 29, regular: 49, offerEndsAt: null });
  t("oferta vigente con fecha", C.currentPrice(P({ offerPricePen: 29, offerEndsAt: new Date("2026-12-11T00:00:00Z") }), now).price, 29);
  t("oferta vencida", C.currentPrice(P({ offerPricePen: 29, offerEndsAt: new Date("2026-12-09T00:00:00Z") }), now), { price: 49, regular: null, offerEndsAt: null });
  t("oferta mayor o igual al precio no cuenta", [C.currentPrice(P({ offerPricePen: 49 }), now).price, C.currentPrice(P({ offerPricePen: 60 }), now).price], [49, 49]);

  // --- Cómo accede el negocio ---
  t("acceso: gratis", C.accessKind(P({ access: "FREE" }), { owned: false, planId: null }, now), "gratis");
  t("acceso: pago", C.accessKind(P({}), { owned: false, planId: "plan-a" }, now), "pago");
  t("acceso: incluido en su plan", C.accessKind(P({ includedPlanIds: ["plan-a"] }), { owned: false, planId: "plan-a" }, now), "incluido");
  t("acceso: otro plan paga", C.accessKind(P({ includedPlanIds: ["plan-a"] }), { owned: false, planId: "plan-b" }, now), "pago");
  t("acceso: sin plan vigente paga", C.accessKind(P({ includedPlanIds: ["plan-a"] }), { owned: false, planId: null }, now), "pago");
  t("acceso: ya desbloqueado no vuelve a pagar", C.accessKind(P({}), { owned: true, planId: null }, now), "comprado");

  // --- Configuración comercial ---
  const CM = require(base + "modules/product-library/product-library-commerce.js");
  t("gratis válido", CM.commerceSchema.safeParse({ access: "FREE" }).success, true);
  t("de pago sin precio", CM.commerceSchema.safeParse({ access: "PAID" }).success, false);
  t("de pago con precio 0", CM.commerceSchema.safeParse({ access: "PAID", pricePen: 0 }).success, false);
  t("de pago válido", CM.commerceSchema.safeParse({ access: "PAID", pricePen: "49.999", includedPlanIds: [] }).data?.pricePen, 50);
  t("oferta mayor al precio", CM.commerceSchema.safeParse({ access: "PAID", pricePen: 49, offerPricePen: 60 }).success, false);
  t("oferta válida con fecha", CM.commerceSchema.safeParse({ access: "PAID", pricePen: 49, offerPricePen: 29, offerEndsAt: "2026-12-31" }).success, true);
  const ctxA = { planId: "plan-a", balancePen: 10, owned: new Set(["lib-2"]), paidPlan: true };
  const libOf = (id, o) => ({ id, name: "X", ...P(o) });
  t("vista: pago con oferta", CM.accessView(libOf("lib-1", { offerPricePen: 29 }), ctxA), { tipo: "pago", precio: 29, precioRegular: 49, ofertaHasta: null, entrega: "completa", precioCompletar: null });
  t("vista: comprado", CM.accessView(libOf("lib-2", {}), ctxA).tipo, "comprado");
  t("vista: incluido", CM.accessView(libOf("lib-3", { includedPlanIds: ["plan-a"] }), ctxA).tipo, "incluido");

  // --- Cupones de producto ---
  const BS = require(base + "modules/billing/billing.schemas.js");
  const LID = "33333333-3333-4333-8333-333333333333";
  t("cupón de producto válido", BS.voucherBatchSchema.safeParse({ name: "Promo DJ", count: 5, type: "LIBRARY", libraryProductId: LID }).success, true);
  t("cupón de producto sin producto", BS.voucherBatchSchema.safeParse({ name: "Promo DJ", count: 5, type: "LIBRARY" }).success, false);
  t("vale de créditos sigue igual", BS.voucherBatchSchema.safeParse({ name: "Recarga", type: "CREDIT", creditAmountPen: 50 }).success, true);
  t("vale de paquete sigue pidiendo paquete", BS.voucherBatchSchema.safeParse({ name: "Pro", type: "PLAN" }).success, false);
  // --- Vitrina pública (landing) ---
  const PUB = require(base + "modules/product-library/product-library.public.routes.js");
  const pub = PUB.toPublicItem({ name: "Megapack DJ", category: "Música", description: "35 géneros", coverUrl: "https://x/c.webp", suggestedPrice: "10", currency: "PEN", ...P({ offerPricePen: 29 }), sourceCompanyId: "a", manifest: { product: {} }, slug: "pack-digital-dj", summary: { datosDelOrigen: [] }, includedPlanIds: ["p"] }, now);
  t("solo datos de vitrina", Object.keys(pub).sort(), ["category", "coverUrl", "currency", "description", "name", "pricePen", "suggestedPrice"]);
  t("precio vigente en la landing", pub.pricePen, 29);
  t("gratis en la landing", PUB.toPublicItem({ name: "X", category: null, description: null, coverUrl: null, ...P({ access: "FREE" }) }, now).pricePen, 0);

  // --- Entrega retenida en cuentas de prueba ---
  t("gratis en prueba llega sin la entrega", C.deliveryMode("gratis", false), "sin_entrega");
  t("gratis con plan pagado llega completo", C.deliveryMode("gratis", true), "completa");
  t("comprado en prueba llega completo", C.deliveryMode("comprado", false), "completa");
  t("de pago no cambia", C.deliveryMode("pago", false), "completa");
  t("incluido en su plan llega completo", C.deliveryMode("incluido", false), "completa");
  const ctxTrial = { planId: "trial", balancePen: 0, owned: new Set(), paidPlan: false };
  const free = (o) => ({ id: "lib-9", name: "X", ...P({ access: "FREE", pricePen: null }), ...o });
  t("vista en prueba: sin entrega y sin precio", CM.accessView(free({}), ctxTrial), { tipo: "gratis", precio: 0, precioRegular: null, ofertaHasta: null, entrega: "sin_entrega", precioCompletar: null });
  t("vista en prueba: con precio para completar", CM.accessView(free({ trialPricePen: "15.00" }), ctxTrial).precioCompletar, 15);
  t("vista con plan: el precio de prueba no aplica", CM.accessView(free({ trialPricePen: 15 }), ctxA), { tipo: "gratis", precio: 0, precioRegular: null, ofertaHasta: null, entrega: "completa", precioCompletar: null });
  t("precio de prueba válido en la consola", CM.commerceSchema.safeParse({ access: "FREE", trialPricePen: "15.555" }).data?.trialPricePen, 15.56);

  const F = (originalName, type, o = {}) => ({ originalName, type, size: 10, url: "u/" + originalName, showInPresentation: true, sendByEmail: false, ...o });
  const filesX = [F("guia.pdf", "PDF"), F("bonos.zip", "OTHER"), F("banner.jpg", "IMAGE"), F("demo.mp4", "VIDEO"), F("audio-bono.mp3", "AUDIO", { sendByEmail: true })];
  t("regla: documentos y adjuntos del correo", C.guessHeldFiles(filesX), ["guia.pdf", "bonos.zip", "audio-bono.mp3"]);
  t("regla sin archivos", C.guessHeldFiles(null), []);
  t("lista manual manda sobre la regla", C.heldFileNames({ files: filesX }, ["banner.jpg"]), ["banner.jpg"]);
  t("lista manual vacía = no retener archivos", C.heldFileNames({ files: filesX }, []), []);
  t("sin lista manual usa la regla", C.heldFileNames({ files: filesX }, null).length, 3);

  const tpl = C.deliveryTemplate("Guía Fitness", 2);
  t("plantilla nombra el producto", tpl.instructions.includes("Guía Fitness") && tpl.instructions.includes("[AQUÍ VA TU ENLACE DE ENTREGA]"), true);
  t("plantilla: misma cantidad de mensajes", tpl.followups.length, 2);
  t("plantilla numera los mensajes", tpl.followups[1].includes("(2 de 2)"), true);
  t("plantilla sin mensajes", C.deliveryTemplate("X", 0).followups, []);

  const libProd = {
    name: "Guía Fitness", fullDescription: "Rutinas para casa", presentationMessageMediaUrl: "u/ficha.mp4",
    files: filesX,
    digitalDelivery: { link: "https://drive.google.com/drive/folders/REAL", instructions: "Tu acceso: {link}", assignmentMode: "STATIC", followupMessages: [{ message: "Bono 1", mediaUrl: "u/bono1.pdf", mediaType: "document" }, { message: "Soporte", mediaUrl: "", mediaType: "" }], followupMessage: "", crossSellPitch: "Mira esto", crossSellPitchMediaUrl: "u/cs.jpg", emailEnabled: true, emailSubject: "Tu compra", emailBody: "Aquí tu enlace REAL", storeInviteEnabled: true, storeInviteText: "Visita {tienda}" },
  };
  const before = JSON.stringify(libProd);
  const sp = C.splitDelivery(libProd, C.guessHeldFiles(libProd.files), "Guía Fitness");
  t("no modifica el original", JSON.stringify(libProd), before);
  t("sin enlace real", sp.product.digitalDelivery.link, "");
  t("mensaje de entrega = plantilla", sp.product.digitalDelivery.instructions, sp.template.instructions);
  t("mensajes adicionales de ejemplo y sin multimedia", sp.product.digitalDelivery.followupMessages.map((m) => [m.message === "Bono 1", m.mediaUrl]), [[false, ""], [false, ""]]);
  t("correo de entrega vacío", [sp.product.digitalDelivery.emailSubject, sp.product.digitalDelivery.emailBody], [null, null]);
  t("venta cruzada fuera", [sp.product.digitalDelivery.crossSellPitch, sp.product.digitalDelivery.crossSellPitchMediaUrl], ["", ""]);
  t("lo que no es entrega se conserva", [sp.product.digitalDelivery.emailEnabled, sp.product.digitalDelivery.storeInviteText, sp.product.fullDescription, sp.product.presentationMessageMediaUrl], [true, "Visita {tienda}", "Rutinas para casa", "u/ficha.mp4"]);
  t("archivos de entrega fuera, ficha dentro", sp.product.files.map((f) => f.originalName), ["banner.jpg", "demo.mp4"]);
  t("cuenta los archivos retenidos", sp.archivosRetenidos, 3);
  t("nada real queda en la copia de prueba", /REAL|Bono 1|bono1\.pdf|guia\.pdf|u\/cs\.jpg/.test(JSON.stringify(sp.product)), false);
  const legacy = C.splitDelivery({ files: [], digitalDelivery: { link: "x", instructions: "y", followupMessages: [], followupMessage: "Único", followupMediaUrl: "u/a.pdf" } }, [], "X");
  t("mensaje único heredado cuenta como uno", [legacy.template.followups.length, legacy.product.digitalDelivery.followupMessage, legacy.product.digitalDelivery.followupMediaUrl], [1, "", ""]);
  t("producto sin sección de entrega", C.splitDelivery({ files: filesX }, ["guia.pdf"], "X").product.files.length, 4);

  // Completar: rellena lo intacto, respeta lo editado y no duplica.
  const held = C.guessHeldFiles(libProd.files);
  const real = { digitalDelivery: libProd.digitalDelivery, files: libProd.files.filter((f) => held.includes(f.originalName)) };
  const m1 = C.mergeDelivery({ digitalDelivery: sp.product.digitalDelivery, files: sp.product.files }, sp.template, real, held);
  t("intacto: llega el enlace", [m1.delivery.link, m1.enlace], ["https://drive.google.com/drive/folders/REAL", true]);
  t("intacto: llega el mensaje real", m1.delivery.instructions, "Tu acceso: {link}");
  t("intacto: llegan los mensajes adicionales", [m1.mensajes, m1.delivery.followupMessages[0].mediaUrl], [2, "u/bono1.pdf"]);
  t("intacto: llega el correo", [m1.delivery.emailSubject, m1.delivery.emailBody], ["Tu compra", "Aquí tu enlace REAL"]);
  t("intacto: llegan los archivos de entrega", m1.files.map((f) => f.originalName), ["guia.pdf", "bonos.zip", "audio-bono.mp3"]);
  t("intacto: nada respetado", m1.respetados, []);
  const edited = { ...sp.product.digitalDelivery, link: "https://mi-enlace.test/x", instructions: "Mi propio mensaje", followupMessages: [{ message: "Mi bono", mediaUrl: "", mediaType: "" }] };
  const m2 = C.mergeDelivery({ digitalDelivery: edited, files: sp.product.files }, sp.template, real, held);
  t("editado: no pisa enlace, mensaje ni adicionales", [m2.delivery.link, m2.delivery.instructions, m2.delivery.followupMessages], [undefined, undefined, undefined]);
  t("editado: avisa qué se respetó", m2.respetados, ["Enlace de entrega", "Mensaje de entrega", "Mensajes adicionales"]);
  t("editado: los archivos sí llegan", m2.files.length, 3);
  const m3 = C.mergeDelivery({ digitalDelivery: { ...sp.product.digitalDelivery, ...m1.delivery }, files: [...sp.product.files, ...m1.files] }, sp.template, real, held);
  t("completar dos veces no duplica archivos", m3.files, []);
  t("completar dos veces no marca nada como respetado", m3.respetados, []);
  const m4 = C.mergeDelivery({ digitalDelivery: { ...sp.product.digitalDelivery, instructions: "" }, files: [] }, sp.template, real, held);
  t("mensaje borrado se rellena", m4.delivery.instructions, "Tu acceso: {link}");
  t("plantilla guardada tolera basura", C.asDeliveryTemplate(null), { instructions: "", followups: [] });

  // Enlaces de descarga fuera de la sección Entrega.
  t("enlace de Drive en la descripción", C.findLooseDownloadLinks({ fullDescription: "Muestra: https://drive.google.com/file/d/1", faqs: [{ question: "¿Dónde?", answer: "en mega.nz/folder/x" }], digitalDelivery: { link: "https://drive.google.com/x" }, files: [{ url: "https://dropbox.com/x" }] }), ["Descripción", "Preguntas frecuentes"]);
  t("sin enlaces fuera de la entrega", C.findLooseDownloadLinks(libProd), []);
  t("pasos sin la entrega", [C.NEXT_STEPS_PARTIAL.length, C.NEXT_STEPS_PARTIAL[2] === C.PARTIAL_STEP, C.NEXT_STEPS.includes(C.PARTIAL_STEP)], [4, true, false]);
  t("esquema de archivos retenidos", [L.heldFilesSchema.safeParse({ archivos: ["a.pdf"] }).success, L.heldFilesSchema.safeParse({ archivos: null }).success, L.heldFilesSchema.safeParse({}).success], [true, true, false]);
  t("rubro con acceso", C.LIBRARY_VERTICAL, "INFOPRODUCT");
  console.log(`biblioteca: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})();

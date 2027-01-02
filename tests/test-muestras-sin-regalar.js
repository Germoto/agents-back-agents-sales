// Falla 33: las muestras no regalan parte del producto. Muestras propias primero y, a quien
// no compró, de un PDF de la entrega sale solo una muestra recortada con marca de agua.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
process.env.GOOGLE_DRIVE_API_KEY ||= "clave-de-prueba";
const os = require("os"), fs = require("fs"), path = require("path");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "muestras-"));
process.env.UPLOAD_DIR = tmp;
const root = process.argv[2];
const base = root + "/dist/src/";
const G = require(base + "modules/drive/drive-guard.js");
const S = require(base + "modules/drive/drive-search.js");
const P = require(base + "modules/drive/drive-pdf-sample.js");
const I = require(base + "modules/drive/drive-index.service.js");
const D = require(base + "lib/google-drive.js");
const T = require(base + "modules/agent/agent-tools.js");
const { PDFDocument } = require(root + "/node_modules/pdf-lib");
let ok = 0, bad = 0; const t = (n, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", n, JSON.stringify(got), "!=", JSON.stringify(want)); } };
const PDF = "application/pdf";
const makePdf = async (pages) => { const d = await PDFDocument.create(); for (let i = 0; i < pages; i++) d.addPage([300, 400]).drawText("pagina " + (i + 1)); return d.save(); };
const pagesOf = async (bytes) => (await PDFDocument.load(bytes)).getPageCount();

(async () => {
  // ---------- 1. Cuántas páginas lleva la muestra
  t("10 páginas dan 3", P.samplePageCount(10), 3);
  t("6 páginas dan 3", P.samplePageCount(6), 3);
  t("4 páginas dan 2", P.samplePageCount(4), 2);
  t("2 páginas dan 1", P.samplePageCount(2), 1);
  t("1 página: no hay muestra", P.samplePageCount(1), 0);
  t("dato inválido: no hay muestra", P.samplePageCount(NaN), 0);

  // ---------- 2. Recorte real
  const big = await makePdf(10);
  const cut = await P.buildPdfSample(big);
  t("recorta a 3 de 10", [cut.pages, cut.total, await pagesOf(cut.bytes)], [3, 10, 3]);
  t("la marca de agua agrega contenido a la página", cut.bytes.length > (await (async () => { const d = await PDFDocument.create(); const [a, b, c] = await d.copyPages(await PDFDocument.load(big), [0, 1, 2]); d.addPage(a); d.addPage(b); d.addPage(c); return (await d.save()).length; })()), true);
  // La marca usa una fuente que el original no trae: se busca en el archivo sin comprimir.
  const flat = async (b) => Buffer.from(await (await PDFDocument.load(b)).save({ useObjectStreams: false })).includes("Helvetica-Bold");
  t("la muestra lleva la marca de agua y el original no", [await flat(cut.bytes), await flat(big)], [true, false]);
  t("PDF de una página: sin muestra", await P.buildPdfSample(await makePdf(1)), null);
  t("archivo que no es PDF: lanza", await P.buildPdfSample(new Uint8Array([1, 2, 3])).then(() => "ok", () => "error"), "error");

  // ---------- 3. Preparar, guardar y reutilizar
  let downloads = 0, fail = null, bytes = big;
  P.drivePdfDeps.download = async () => { downloads++; if (fail) throw new Error(fail); return bytes; };
  const entry = (id, mb = 1) => ({ id, size: mb * 1024 * 1024 });
  let r = await P.prepareDrivePdfSample("neg1", entry("f1"));
  t("prepara la muestra", [r.ok, r.pages, r.total, r.url], [true, 3, 10, "https://api.example.test/uploads/drive-pdf-sample/neg1/f1-1048576.pdf"]);
  t("queda guardada con 3 páginas", await pagesOf(fs.readFileSync(P.drivePdfSampleLocation("neg1", "f1", 1024 * 1024).abs)), 3);
  r = await P.prepareDrivePdfSample("neg1", entry("f1"));
  t("segundo pedido: reutiliza, no descarga de nuevo", [r.ok, r.pages, downloads], [true, 3, 1]);
  r = await P.prepareDrivePdfSample("neg1", entry("f1", 2));
  t("si el archivo cambió de peso, se prepara de nuevo", [r.ok, downloads], [true, 2]);
  r = await P.prepareDrivePdfSample("neg1", entry("caligrafia", 23.5));
  t("un PDF de 23.5 MB entra en el tope", r.ok, true);
  downloads = 0;
  r = await P.prepareDrivePdfSample("neg1", entry("pesado", 51));
  t("más de 50 MB: no se prepara ni se descarga", [r.ok, r.motivo, downloads], [false, "pesa más del tope", 0]);
  bytes = await makePdf(1);
  r = await P.prepareDrivePdfSample("neg1", entry("unahoja"));
  t("una sola página: no hay muestra", [r.ok, r.motivo], [false, "una sola página"]);
  fail = "Input document to `PDFDocument.load` is encrypted";
  r = await P.prepareDrivePdfSample("neg1", entry("protegido"));
  t("PDF protegido: motivo claro", [r.ok, r.motivo], [false, "PDF protegido"]);
  fail = "Drive 404";
  r = await P.prepareDrivePdfSample("neg1", entry("borrado"));
  t("Drive no responde: no lanza", [r.ok, r.motivo], [false, "Drive 404"]);
  fail = null; bytes = big;
  P.drivePdfDeps.download = async () => { await new Promise((res) => setTimeout(res, 120)); return big; };
  r = await P.prepareDrivePdfSample("neg1", entry("lento"), 20);
  t("si tarda más que la espera: responde que no alcanzó", [r.ok, r.motivo], [false, "tardó demasiado"]);
  await new Promise((res) => setTimeout(res, 300));
  downloads = 0;
  P.drivePdfDeps.download = async () => { downloads++; return big; };
  r = await P.prepareDrivePdfSample("neg1", entry("lento"), 500);
  t("y queda lista para el siguiente pedido, sin descargar de nuevo", [r.ok, downloads], [true, 0]);
  P.drivePdfDeps.download = async () => { downloads++; return bytes; };

  // ---------- 4. Qué es un documento
  const f = (id, name, mimeType = "", parentId = "raiz") => ({ id, name, mimeType, isFolder: false, parentId, size: 1000, path: name });
  t("PDF", G.deliveryDocKind(f("a", "cuadernillo.pdf", PDF)), "pdf");
  t("Word", G.deliveryDocKind(f("a", "guia.docx")), "otro");
  t("Excel", G.deliveryDocKind(f("a", "plantilla.xlsx")), "otro");
  t("zip", G.deliveryDocKind(f("a", "pack.zip", "application/zip")), "otro");
  t("Documento de Google", G.deliveryDocKind(f("a", "Lista", "application/vnd.google-apps.document")), "otro");
  t("mp3 no es documento", G.deliveryDocKind(f("a", "tema.mp3", "audio/mpeg")), null);
  t("mp4 no es documento", G.deliveryDocKind(f("a", "video.mp4", "video/mp4")), null);
  t("jpg no es documento", G.deliveryDocKind(f("a", "foto.jpg", "image/jpeg")), null);
  t("una carpeta no es documento", G.deliveryDocKind({ id: "c", name: "Bonos", mimeType: "application/vnd.google-apps.folder", isFolder: true }), null);

  // ---------- 5. Vedado o no
  const LINK = "https://drive.google.com/drive/folders/RAIZ0000000000000000";
  const SAMPLE_FOLDER = "MUESTRAS00000000000000";
  const prod = (over = {}) => ({ id: "mate", slug: "mate", productType: "digital", digitalDelivery: { instructions: "Descárgalo aquí " + LINK }, files: [], faqs: [], objections: [], presentationFollowups: [], ...over });
  const pdf3 = f("PDF3ROxxxxxxxxxxxxxxx", "05 3er grado - Matemática Divertida.pdf", PDF, "RAIZ0000000000000000");
  t("PDF de la entrega sin compra: vedado", G.documentLocked(prod(), pdf3, false), "pdf");
  t("con compra de ese producto: libre", G.documentLocked(prod(), pdf3, true), null);
  t("zip sin compra: vedado", G.documentLocked(prod(), f("z", "todo.zip", "application/zip"), false), "otro");
  t("mp3 sin compra: libre, como hoy", G.documentLocked(prod(), f("m", "tema.mp3", "audio/mpeg"), false), null);
  const conMuestra = prod({ faqs: [{ question: "¿muestra?", answer: "mira aquí https://drive.google.com/drive/folders/" + SAMPLE_FOLDER }] });
  t("PDF dentro de la carpeta de muestra de la ficha: libre", G.documentLocked(conMuestra, f("pm", "demo.pdf", PDF, SAMPLE_FOLDER), false), null);
  t("PDF fuera de esa carpeta: vedado", G.documentLocked(conMuestra, pdf3, false), "pdf");
  t("PDF sin carpeta conocida: se trata como de la entrega", G.documentLocked(conMuestra, f("px", "algo.pdf", PDF, null), false), "pdf");
  const enlazado = prod({ presentationFollowups: [{ message: "mira esta muestra https://drive.google.com/file/d/" + pdf3.id + "/view" }] });
  t("PDF que el dueño enlazó en la ficha: libre", G.documentLocked(enlazado, pdf3, false), null);
  // «Compró» es por producto.
  t("compró otro producto: no abre este", G.drivePurchased({ purchasedProductIds: ["otro"] }, prod()), false);
  t("compró este: sí", G.drivePurchased({ purchasedProductIds: ["otro", "mate"] }, prod()), true);

  // ---------- 6. Links pegados en el texto
  const e = (x, depth = 1) => ({ ...x, words: [], pathNorm: "", depth, rootRefId: "RAIZ0000000000000000", rootLabel: "" });
  const mp3 = f("MP3xxxxxxxxxxxxxxxxxx", "tema.mp3", "audio/mpeg", "RAIZ0000000000000000");
  const zip = f("ZIPxxxxxxxxxxxxxxxxxx", "todo.zip", "application/zip", "RAIZ0000000000000000");
  const setIdx = (productId, list) => I._setDriveIndex({ productId, companyId: "neg1", status: "OK", startedAt: new Date(), finishedAt: new Date(), nextSyncAt: new Date(Date.now() + 9e6), entries: list, byId: new Map(list.map((x) => [x.id, x])), children: new Map(), rootRefs: [], files: list.length, folders: 0, truncated: false, unindexedFolderIds: [], inaccessible: [], refsHash: "x", error: null, buildMs: 1 });
  setIdx("mate", [e(pdf3), e(mp3), e(zip)]);
  const txt = `te paso el de 3ro:\n\nhttps://drive.google.com/file/d/${pdf3.id}/view\n\ny una cancion https://drive.google.com/file/d/${mp3.id}/view`;
  t("detecta los dos archivos", G.driveDocIdsIn(txt), [pdf3.id, mp3.id]);
  t("detecta un Documento de Google", G.driveDocIdsIn("https://docs.google.com/document/d/DOC0000000000000/edit"), ["DOC0000000000000"]);
  t("una carpeta no cuenta", G.driveDocIdsIn(LINK), []);
  let locked = G.lockedDocumentIdsFor([prod()], {}, [pdf3.id, mp3.id, zip.id, "DESCONOCIDO00000"]);
  t("sin compra: vedados el PDF y el zip, no el mp3 ni lo desconocido", [...locked].sort(), [pdf3.id, zip.id].sort());
  t("con compra: nada vedado", [...G.lockedDocumentIdsFor([prod()], { purchasedProductIds: ["mate"] }, [pdf3.id, zip.id])], []);
  setIdx("mega", [e(pdf3)]);
  t("si lo compró dentro de otro producto que comparte el archivo: libre", [...G.lockedDocumentIdsFor([prod(), prod({ id: "mega", slug: "mega" })], { purchasedProductIds: ["mega"] }, [pdf3.id])], []);
  t("quita el link del PDF y deja el del mp3", G.stripLockedDocumentLinks(txt, new Set([pdf3.id])), { text: `te paso el de 3ro:\n\ny una cancion https://drive.google.com/file/d/${mp3.id}/view`, removed: 1 });
  t("nada que quitar", G.stripLockedDocumentLinks(txt, new Set()), { text: txt, removed: 0 });

  // ---------- 7. Muestras propias
  const own = (id, description, originalName, extra = {}) => ({ id, type: "image", url: "https://api.example.test/uploads/" + id + ".jpg", description, originalName, showInPresentation: false, ...extra });
  const grados = [own("i34", "Muestra de Inicial 3 y 4 años", "Muestra inicial-3-4.jpg"), own("i5", "Muestra de Inicial 5 años", "Muestra inicial-5.jpg"), own("g1", "Muestra de 1er grado", "Muestra 1ro.jpg"), own("g2", "Muestra de 2do grado", "Muestra 2do.jpg"), own("g3", "Muestra de 3er grado", "Muestra 3ro.jpg"), own("g4", "Muestra de 4to grado", "Muestra 4to.jpg")];
  t("caso real: «muestra de 3er grado» da la de 3ro", S.pickOwnSample(grados, "muestra 3er grado").file?.id, "g3");
  t("«3ro» también (por el nombre del archivo)", S.pickOwnSample(grados, "3ro").file?.id, "g3");
  t("«inicial 5 años»", S.pickOwnSample(grados, "inicial 5 años").file?.id, "i5");
  const empate = S.pickOwnSample(grados, "tercer grado");
  t("«tercer grado»: empata en «grado», no elige a ciegas", [empate.file, empate.opciones.map((x) => x.id)], [null, ["g1", "g2", "g3", "g4"]]);
  const generica = S.pickOwnSample(grados, "muestra");
  t("«una muestra» sin tema: devuelve todas para elegir", [generica.file, generica.opciones.length], [null, 6]);
  t("una sola muestra propia y pedido genérico: esa", S.pickOwnSample([grados[0]], "muestra").file?.id, "i34");
  t("tema que no está en las propias: null, se busca en la entrega", S.pickOwnSample(grados, "salsa"), null);
  t("pedido genérico y los archivos a pedido no son muestras: se busca en la entrega", S.pickOwnSample([own("r15", "Imagen de la rebaja a S/15. No enviarla en el chat", "rebaja_15.webp")], "muestra"), null);
  t("los archivos de la presentación no cuentan", S.pickOwnSample([own("p", "Muestra de 3er grado", "x.jpg", { showInPresentation: true })], "3er grado"), null);
  t("producto sin archivos propios", S.pickOwnSample([], "3er grado"), null);

  // ---------- 8. Reemplazo cuando el PDF no se pudo preparar
  t("primero la muestra propia que coincide", S.fallbackSample({ files: grados }, "4to grado").file.id, "g4");
  t("si ninguna coincide, la primera muestra propia", S.fallbackSample({ files: grados }, "salsa").file.id, "i34");
  const rebajas = [own("r15", "Imagen de la rebaja a S/15. Solo sale con los recordatorios. No enviarla en el chat", "rebaja_15.webp")];
  const ficha = { files: rebajas, presentationMessageMediaUrl: "https://x/portada.jpg", presentationMessageMediaType: "IMAGE", presentationFollowups: [{ message: "beneficios", mediaUrl: "https://x/b.jpg", mediaType: "IMAGE" }, { message: "🧮 *MIRA UNA MUESTRA DEL CONTENIDO*", mediaUrl: "https://x/muestra.jpg", mediaType: "IMAGE" }] };
  t("un archivo propio que no es muestra no se usa: va la imagen de muestra de la ficha", S.fallbackSample(ficha, "3er grado"), { kind: "ficha", mediaUrl: "https://x/muestra.jpg", mediaType: "image" });
  t("sin mensaje que diga «muestra»: la primera imagen de la presentación", S.fallbackSample({ ...ficha, presentationFollowups: [ficha.presentationFollowups[0]] }, "x"), { kind: "ficha", mediaUrl: "https://x/portada.jpg", mediaType: "image" });
  t("producto sin nada: null", S.fallbackSample({ files: [], presentationFollowups: [] }, "x"), null);

  // ---------- 9. Las herramientas del agente
  const ctxOf = (product, state = {}) => ({ companyId: "neg1", customerId: "ana", conversationId: "cv1", state, outbox: [], config: { products: [product] } });
  const run = async (name, args, ctx) => JSON.parse(await T.executeTool(name, args, ctx));
  const mate = prod({ files: grados });
  let ctx = ctxOf(mate);
  let out = await run("obtener_muestra", { productId: "mate", tema: "muestra de 3er grado", adjuntar: true }, ctx);
  t("obtener_muestra: manda la muestra propia de 3ro y no toca Drive", [out.origen, out.enviado, ctx.outbox.length, ctx.outbox[0].mediaUrl, ctx.outbox[0].caption], ["archivo del producto", true, 1, "https://api.example.test/uploads/g3.jpg", "Muestra de 3er grado"]);
  ctx = ctxOf(mate);
  out = await run("obtener_muestra", { productId: "mate", tema: "tercer grado", adjuntar: true }, ctx);
  t("empate: no envía nada y devuelve las opciones", [out.encontrado, out.muestrasDelProducto.length, ctx.outbox.length], [false, 4, 0]);

  // enviar_archivo_drive con un PDF de la entrega
  let meta = { id: pdf3.id, name: pdf3.name, mimeType: PDF, size: String(1024 * 1024) };
  D.getFile = async () => meta;
  bytes = big;
  const sinPropios = prod();
  ctx = ctxOf(sinPropios);
  out = await run("enviar_archivo_drive", { productId: "mate", fileId: pdf3.id, texto: "mira" }, ctx);
  t("PDF sin compra: sale la muestra recortada, como documento", [out.enviado, out.esMuestra, out.paginas, out.archivo.link, ctx.outbox.length, ctx.outbox[0].mediaKind, ctx.outbox[0].fileName, /\/drive-pdf-sample\/neg1\//.test(ctx.outbox[0].mediaUrl)], [true, true, 3, null, 1, "document", "Muestra - " + pdf3.name, true]);
  t("no lleva link de respaldo al archivo completo", [ctx.outbox[0].fallbackLink, JSON.stringify(out).includes("drive.google.com")], [undefined, false]);
  t("queda en las guardias del turno", /muestra de 3 página/.test(ctx.guardEvents[0]), true);
  out = await run("enviar_archivo_drive", { productId: "mate", fileId: pdf3.id }, ctx);
  t("pedida otra vez: no se repite ni sale link", [out.enviado, ctx.outbox.length, JSON.stringify(out).includes("drive.google.com")], [false, 1, false]);
  // Con compra: el archivo completo, como siempre.
  ctx = ctxOf(sinPropios, { purchasedProductIds: ["mate"] });
  out = await run("enviar_archivo_drive", { productId: "mate", fileId: pdf3.id }, ctx);
  t("con compra: PDF completo desde Drive", [out.enviado, out.esMuestra, ctx.outbox[0].mediaUrl], [true, undefined, D.driveDownloadUrl(pdf3.id)]);
  ctx = ctxOf(sinPropios, { purchasedProductIds: ["otro-producto"] });
  out = await run("enviar_archivo_drive", { productId: "mate", fileId: pdf3.id }, ctx);
  t("compró otro producto: sigue saliendo solo la muestra", [out.esMuestra, /drive-pdf-sample/.test(ctx.outbox[0].mediaUrl)], [true, true]);

  // La muestra no se puede preparar: reemplazo sin explicaciones.
  meta = { id: "PROTEGIDOxxxxxxxxxxxx", name: "06 4to grado.pdf", mimeType: PDF, size: String(1024 * 1024) };
  P.drivePdfDeps.download = async () => { throw new Error("Input document to `PDFDocument.load` is encrypted"); };
  ctx = ctxOf(mate);
  out = await run("enviar_archivo_drive", { productId: "mate", fileId: meta.id }, ctx);
  t("PDF protegido: manda la muestra propia que coincide", [out.enviado, ctx.outbox.length, ctx.outbox[0].mediaUrl, /técnicos/.test(out.nota)], [true, 1, "https://api.example.test/uploads/g4.jpg", true]);
  meta = { id: "PESADOxxxxxxxxxxxxxxx", name: "todo.pdf", mimeType: PDF, size: String(60 * 1024 * 1024) };
  ctx = ctxOf(prod(ficha));
  out = await run("enviar_archivo_drive", { productId: "mate", fileId: meta.id }, ctx);
  t("PDF de 60 MB sin muestras propias: manda la imagen de muestra de la ficha", [out.enviado, ctx.outbox[0].mediaUrl, ctx.outbox[0].mediaKind], [true, "https://x/muestra.jpg", "image"]);
  ctx = ctxOf(sinPropios);
  out = await run("enviar_archivo_drive", { productId: "mate", fileId: meta.id }, ctx);
  t("sin nada que mandar: no envía y no da link", [out.enviado, ctx.outbox.length, JSON.stringify(out).includes("drive.google.com")], [false, 0, false]);

  // Otros documentos: bloqueados. Audio: igual que hoy.
  meta = { id: zip.id, name: "todo.zip", mimeType: "application/zip", size: "5000" };
  ctx = ctxOf(sinPropios);
  out = await run("enviar_archivo_drive", { productId: "mate", fileId: zip.id }, ctx);
  t("zip sin compra: rechazado, sin link", [out.ok, ctx.outbox.length, out.archivo.link], [false, 0, null]);
  meta = { id: "DOCXxxxxxxxxxxxxxxxxx", name: "guia.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: "5000" };
  out = await run("enviar_archivo_drive", { productId: "mate", fileId: meta.id }, ctx);
  t("Word sin compra: rechazado", [out.ok, ctx.outbox.length], [false, 0]);
  meta = { id: mp3.id, name: "tema.mp3", mimeType: "audio/mpeg", size: "3000000" };
  ctx = ctxOf(sinPropios);
  out = await run("enviar_archivo_drive", { productId: "mate", fileId: mp3.id }, ctx);
  t("mp3 sin compra: se adjunta como hoy", [out.enviado, ctx.outbox[0].mediaKind, ctx.outbox[0].mediaUrl], [true, "audio", D.driveDownloadUrl(mp3.id)]);

  // ---------- 10. «Busqué» sin buscar y negativa de muestra (simulación de Caligrafía, 2-ene-2027)
  const L = require(base + "modules/drive/drive-link-guard.js");
  const caso1 = "Eso que pides, el cuadernillo de 4to grado, no lo puedo mandar antes del pago. Lo que sí trae el pack es de 1ero a 6to.";
  const caso2 = "Busqué la muestra de 4to grado en el pack pero no tengo una muestra suelta de ese nivel que pueda mandarte ahora. Lo que sí te puedo pasar son las dos muestras de zurdos.\n\n¿lo llevas? te llega el pack completo por drive al instante.";
  t("caso real 1: negativa de muestra", [L.refusesSample(caso1), L.claimsSearched(caso1)], [true, false]);
  t("caso real 2: dice que buscó", L.claimsSearched(caso2), true);
  t("sin tilde", L.claimsSearched("ya busque y no aparece"), true);
  t("«he buscado»", L.claimsSearched("he buscado en todo el pack"), true);
  t("«revisé el pack»", L.claimsSearched("revise el pack y no esta"), true);
  t("«que te busque» no es afirmar que buscó", L.claimsSearched("dime cual quieres que te busque"), false);
  t("«quieres que busque» tampoco", L.claimsSearched("si quieres que busque otro me dices"), false);
  t("texto normal", [L.claimsSearched("te paso el yape?"), L.refusesSample("te paso el yape?")], [false, false]);
  t("«no tengo muestra»", L.refusesSample("no tengo muestra de ese nivel"), true);
  t("«no se puede enviar sin pagar»", L.refusesSample("eso no se puede enviar sin pagar primero"), true);
  t("«no hay problema» no es negativa", L.refusesSample("no hay problema, te espero"), false);
  t("«no puedo bajar más el precio» no es negativa de muestra", L.refusesSample("ya no puedo bajar mas, es lo minimo"), false);
  t("el cliente pidió muestra", [L.asksForSample("ok pero pasame una muestra de 4to"), L.asksForSample("y de 4to grado? mandame el cuadernillo"), L.asksForSample("cuanto cuesta")], [true, false, false]);
  t("quita solo la frase del «busqué»", L.stripSearchClaims(caso2), { text: "Lo que sí te puedo pasar son las dos muestras de zurdos.\n\n¿lo llevas? te llega el pack completo por drive al instante.", removed: 1 });
  t("si todo era el «busqué», queda vacío", L.stripSearchClaims("busque y no hay").text, "");
  t("sin «busqué» no toca nada", L.stripSearchClaims(caso1), { text: caso1, removed: 0 });
  t("la nota exige la herramienta", [/obtener_muestra con adjuntar=true/.test(L.sampleRetryNote(true)), /NO se envió/.test(L.sampleRetryNote(false))], [true, true]);

  // ---------- 11. Tope de muestras del negocio: con muestras ya enviadas no se fuerza
  t("chat sin muestras", L.sampleAlreadySent({}, ["hola, te cuento..", null]), false);
  t("el sistema ya contó una muestra", L.sampleAlreadySent({ samplesSent: 1 }, []), true);
  t("hay un adjunto de Drive anterior", L.sampleAlreadySent({ driveAttachedIds: ["x"] }, []), true);
  t("el agente ya pegó un link de archivo", L.sampleAlreadySent({}, ["mira este https://drive.google.com/file/d/1UyiIEzBu-PCtxOdGcJ4Xctre4To-KJuU/view"]), true);
  t("un link de carpeta no es una muestra", L.sampleAlreadySent({}, ["https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUv"]), false);
  const D0 = { usedTool: false, toolAvailable: true, sampled: false, customerText: "pasame una muestra de 4to" };
  t("negativa sin muestras en el chat: no sale y se fuerza la herramienta", L.sampleGuardDecision({ ...D0, final: caso1, customerText: "mandame el cuadernillo" }), { discard: true, force: true, motivo: "negativa" });
  const tope = "ya te pase dos videos amigo, no te puedo mandar mas antes del pago.. todo lo demas te llega apenas confirmes, lo quieres ya?";
  t("caso del tope (Pack Digital, 2 videos): ya hubo muestras, la negativa se respeta", L.sampleGuardDecision({ ...D0, final: tope, sampled: true, customerText: "pasame otra muestra" }), { discard: false });
  t("misma negativa sin ninguna muestra enviada: se fuerza", L.sampleGuardDecision({ ...D0, final: tope }), { discard: true, force: true, motivo: "negativa" });
  t("«busqué» con muestras ya enviadas: no sale, pero no se fuerza la herramienta", L.sampleGuardDecision({ ...D0, final: caso2, sampled: true }), { discard: true, force: false, motivo: "busque" });
  t("«busqué» sin muestras y el cliente pidió muestra: se fuerza", L.sampleGuardDecision({ ...D0, final: "busque y no aparece" }), { discard: true, force: true, motivo: "busque" });
  t("«busqué» y el cliente no pidió muestra: no sale, sin forzar", L.sampleGuardDecision({ ...D0, final: "busque y no aparece", customerText: "trae salsa?" }), { discard: true, force: false, motivo: "busque" });
  t("si usó una herramienta en el turno, la guardia no actúa", L.sampleGuardDecision({ ...D0, final: caso2, usedTool: true }), { discard: false });
  t("negocio sin obtener_muestra: la negativa sale", L.sampleGuardDecision({ ...D0, final: caso1, toolAvailable: false }), { discard: false });
  t("respuesta normal", L.sampleGuardDecision({ ...D0, final: "dale.. te paso el yape?" }), { discard: false });
  t("la nota sin forzar deja aplicar el tope del negocio", /ya se llegó a ese tope/.test(L.sampleRetryNote(false)), true);
  // El sistema cuenta las muestras que salen.
  ctx = ctxOf(mate);
  await run("obtener_muestra", { productId: "mate", tema: "muestra de 3er grado", adjuntar: true }, ctx);
  t("una muestra propia enviada queda contada en el chat", [ctx.state.samplesSent, L.sampleAlreadySent(ctx.state, [])], [1, true]);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`muestras sin regalar: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });

// Copia en disco del índice de Drive: tras un reinicio se carga al instante y no queda vacío.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
process.env.GOOGLE_DRIVE_API_KEY ||= "clave-de-prueba";
const fs = require("fs"); const os = require("os"); const path = require("path");
const root = process.argv[2];
const I = require(root + "/dist/src/modules/drive/drive-index.service.js");
const G = require(root + "/dist/src/lib/google-drive.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drive-index-"));
  const product = { id: "p1", companyId: "c1", digitalDelivery: { instructions: "Videos: https://drive.google.com/drive/folders/RAIZ1234567890abc", followupMessages: [] } };
  const refs = G.deliveryDriveRefs(product.digitalDelivery);
  const hash = I.refsHashFor(refs);
  const rootId = refs[0].id;
  const e = (id, name, parentId, depth, folder) => ({ id, name, mimeType: folder ? "application/vnd.google-apps.folder" : "video/mp4", size: folder ? null : 82 * 1048576, isFolder: !!folder, parentId, path: "", words: [], pathNorm: "", depth, rootRefId: rootId, rootLabel: "Videos" });
  const entries = [e(rootId, "PACK VIDEOS", null, 0, true), e("car1", "02 - REMIXES CLÁSICOS", rootId, 1, true), e("v1", "Chino & Nacho Feat Daddy Yankee - Andas En Mi Cabeza.mp4", "car1", 2, false)];
  const built = { productId: "p1", companyId: "c1", status: "OK", startedAt: new Date(), finishedAt: new Date(), nextSyncAt: new Date(Date.now() + 3600e3), entries, byId: new Map(), children: new Map(), rootRefs: refs, files: 1, folders: 2, truncated: false, unindexedFolderIds: [], inaccessible: [], refsHash: hash, error: null, buildMs: 5 };

  t("la carpeta por defecto es oculta: /uploads no la sirve", path.basename(I.defaultDriveIndexDir()).startsWith("."), true);

  // Sin encender la copia no se escribe nada (así corren las demás pruebas).
  await I.saveIndexToDisk(built);
  t("apagada: no escribe", fs.readdirSync(dir).length, 0);

  I.setDriveIndexDiskDir(dir);
  await I.saveIndexToDisk(built);
  t("encendida: guarda un archivo por producto", fs.readdirSync(dir), ["p1.json.gz"]);

  // «Reinicio»: memoria vacía, la copia se carga al primer uso.
  I._resetDriveIndexes();
  t("tras reiniciar la memoria está vacía", I.getIndex("p1"), undefined);
  const idx = I.ensureIndex(product);
  t("se carga de la copia al instante", [!!idx, idx && idx.files, idx && idx.folders, idx && idx.status], [true, 1, 2, "OK"]);
  const v = idx.byId.get("v1");
  t("conserva nombre, peso y carpeta", [v.name, v.size, v.parentId], ["Chino & Nacho Feat Daddy Yankee - Andas En Mi Cabeza.mp4", 82 * 1048576, "car1"]);
  t("rearma la ruta y las palabras para buscar", [v.path, v.words.includes("cabeza"), /andas en mi cabeza/.test(v.pathNorm)], ["PACK VIDEOS / 02 - REMIXES CLÁSICOS / Chino & Nacho Feat Daddy Yankee - Andas En Mi Cabeza.mp4", true, true]);
  t("rearma los hijos de cada carpeta", (idx.children.get("car1") || []).map((x) => x.id), ["v1"]);
  t("el estado ya no es «construyendo»", I.indexSummary("p1").estado, "listo");
  t("copia vigente: no se rehace", I.isBuilding("p1"), false);

  // Cambiaron los links de la entrega: la copia vieja no sirve.
  I._resetDriveIndexes();
  const cambiado = { ...product, digitalDelivery: { instructions: "Videos: https://drive.google.com/drive/folders/OTRA1234567890abcd", followupMessages: [] } };
  const origList = G.listFolder;
  t("otros links: la copia no se usa", I.ensureIndex(cambiado), undefined);
  void origList;

  // Copia dañada: se ignora sin romper.
  I._resetDriveIndexes(); I.setDriveIndexDiskDir(dir);
  fs.writeFileSync(path.join(dir, "p1.json.gz"), "basura");
  t("copia dañada: se ignora", I.ensureIndex(product), undefined);

  I.setDriveIndexDiskDir(null);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`${ok} ok, ${bad} fallas`); process.exit(bad ? 1 : 0);
})();

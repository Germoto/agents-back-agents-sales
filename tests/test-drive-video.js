// Videos pesados de Drive enviados como video: qué se manda, la caché, la cola y el envío cuando está listo.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const db = require(root + "/dist/src/lib/prisma.js").prisma;
const V = require(root + "/dist/src/modules/drive/drive-video.js");
const D = require(root + "/dist/src/modules/agent/delivery.js");
const O = require(root + "/dist/src/modules/agent/outbound.js");
const T = require(root + "/dist/src/modules/agent/agent-tools.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const def = (k, v) => Object.defineProperty(db, k, { configurable: true, value: v });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MB = 1024 * 1024;
const file = (id, sizeMb, over) => ({ id, name: id + ".mp4", mimeType: "video/mp4", size: sizeMb * MB, isFolder: false, parentId: null, path: id, ...over });

(async () => {
  // ---------- completo o recorte
  t("99 s: completo, con tope de calidad", V.planDriveVideo(99, 45), { mode: "full", videoKbps: 1175 });
  t("30 s: completo, sin pasar del máximo", V.planDriveVideo(30, 45), { mode: "full", videoKbps: 1400 });
  t("3:30: todavía completo", V.planDriveVideo(210, 45).mode, "full");
  t("4:10: recorte", V.planDriveVideo(250, 45), { mode: "clip", seconds: 45 });
  t("mix de 1 hora: recorte con los segundos del producto", V.planDriveVideo(3600, 30), { mode: "clip", seconds: 30 });
  t("duración desconocida: recorte", V.planDriveVideo(0, 45), { mode: "clip", seconds: 45 });
  // Cliente que aún no compró: siempre el recorte (caso real: salieron videos de 3:16 y 1:39 completos).
  t("sin compra, 99 s: recorte y no completo", V.planDriveVideo(99, 45, true), { mode: "clip", seconds: 45 });
  t("sin compra, 3:16: recorte", V.planDriveVideo(196, 45, true), { mode: "clip", seconds: 45 });
  t("sin compra, video de 20 s: entero", V.planDriveVideo(20, 45, true), { mode: "clip", seconds: 20 });
  t("el recorte forzado no comparte archivo con el completo", [V.driveVideoLocation("c1", "f1", 5, 45, true).rel.endsWith("f1-5-k45.mp4"), V.driveVideoLocation("c1", "f1", 5, 45).rel.endsWith("f1-5-c45.mp4")], [true, true]);
  t("segundos del recorte fuera de rango vuelven a 45", [V.cleanClipSeconds(20), V.cleanClipSeconds(5), V.cleanClipSeconds(99), V.cleanClipSeconds("x"), V.cleanClipSeconds(undefined)], [20, 45, 45, 45, 45]);

  // ---------- dónde empieza el recorte
  const quiet = new Array(300).fill(10);
  const song = quiet.slice(); for (let s = 150; s < 195; s++) song[s] = 900;       // coro fuerte en 150-195
  t("empieza en la parte con más energía", V.loudestWindowStart(song, 45, 300), 150);
  const intro = quiet.slice(); for (let s = 0; s < 45; s++) intro[s] = 5000;        // intro muy fuerte: fuera del 25-75 %
  for (let s = 100; s < 145; s++) intro[s] = 300;
  t("nunca la intro aunque sea lo más fuerte", V.loudestWindowStart(intro, 45, 300), 100);
  const outro = quiet.slice(); for (let s = 270; s < 300; s++) outro[s] = 5000; for (let s = 120; s < 165; s++) outro[s] = 200;
  t("tampoco el final", V.loudestWindowStart(outro, 45, 300), 120);
  t("sin medición: 40 % del video", [V.loudestWindowStart([], 45, 300), V.loudestWindowStart(new Array(300).fill(0), 45, 300)], [120, 120]);
  t("ventana siempre dentro del 25-75 %", (() => { const s = V.loudestWindowStart(song.map(() => Math.random()), 45, 300); return s >= 75 && s + 45 <= 225; })(), true);

  // ---------- qué es un video pesado
  t("pesado: video de más de 16 MB", [V.isHeavyDriveVideo(file("a", 101)), V.isHeavyDriveVideo(file("a", 12)), V.isHeavyDriveVideo(file("a", 101, { mimeType: "audio/mpeg", name: "a.mp3" })), V.isHeavyDriveVideo(file("a", 101, { isFolder: true })), V.isHeavyDriveVideo(file("a", 101, { size: null })), V.isHeavyDriveVideo(file("a", 80, { mimeType: "application/octet-stream", name: "a.MOV" }))], [true, false, false, false, false, true]);

  // ---------- caché y cola
  const loc = V.driveVideoLocation("c1", "f/1..", 101 * MB, 45);
  t("ubicación: por negocio, archivo, peso y segundos; sin caracteres raros", [loc.rel, loc.url], ["drive-video/c1/f1-105906176-c45.mp4", "https://api.example.test/uploads/drive-video/c1/f1-105906176-c45.mp4"]);
  t("otro peso u otro negocio = otro archivo", [V.driveVideoLocation("c1", "f1", 5, 45).rel === V.driveVideoLocation("c1", "f1", 6, 45).rel, V.driveVideoLocation("c1", "f1", 5, 45).rel === V.driveVideoLocation("c2", "f1", 5, 45).rel], [false, false]);
  const disk = new Set(); let builds = [], running = 0, peak = 0, buildMs = 30, fail = null;
  V.driveVideoDeps.exists = async (abs) => disk.has(abs);
  V.driveVideoDeps.touch = async () => {};
  V.driveVideoDeps.build = async (entry, abs) => { builds.push(entry.id); running++; peak = Math.max(peak, running); await sleep(buildMs); running--; if (fail) throw new Error(fail); disk.add(abs); return { mode: "full" }; };
  let a = await V.prepareDriveVideo("c1", file("v1", 101), 45);
  t("primera vez: se prepara", [a.fromCache, a.mode, builds], [false, "full", ["v1"]]);
  a = await V.prepareDriveVideo("c1", file("v1", 101), 45);
  t("otro cliente pide el mismo: sale de lo guardado, sin preparar de nuevo", [a.fromCache, builds.length], [true, 1]);
  builds = [];
  const [x, y] = await Promise.all([V.prepareDriveVideo("c1", file("v2", 101), 45), V.prepareDriveVideo("c1", file("v2", 101), 45)]);
  t("dos pedidos a la vez del mismo archivo: una sola preparación", [builds, x.url === y.url], [["v2"], true]);
  builds = []; peak = 0;
  await Promise.all(["a", "b", "c", "d", "e"].map((id) => V.prepareDriveVideo("c1", file(id, 101), 45)));
  t("cinco archivos distintos: todos se preparan, dos a la vez como mucho", [builds.length, peak], [5, 2]);
  fail = "Drive: downloadQuotaExceeded"; builds = [];
  const err = await V.prepareDriveVideo("c1", file("malo", 101), 45).catch((e) => e.message);
  t("si falla no queda guardado y se puede reintentar", [err, disk.has(V.driveVideoLocation("c1", "malo", 101 * MB, 45).abs)], ["Drive: downloadQuotaExceeded", false]);
  fail = null;
  await V.prepareDriveVideo("c1", file("malo", 101), 45);
  t("reintento tras el fallo: prepara", builds, ["malo", "malo"]);

  // ---------- listo a tiempo, tarde o con fallo
  let sent = [];
  D.deliver = async (_sender, to, msg, ids) => { sent.push({ to, msg, ids }); return true; };
  O.loadWhatsappSender = async () => ({ provider: "SMSTOOLS" });
  O.senderForChat = async (_c, _cv, main) => main;
  let convo = { channel: "whatsapp", customer: { phone: "+51 999 888 777", optOutAt: null } };
  def("conversation", { findFirst: async () => convo });
  const req = (id, over) => ({ companyId: "c1", customerId: "ana", conversationId: "cv1", entry: file(id, 101), clipSeconds: 45, caption: "mira", ...over });
  buildMs = 20;
  let r = await V.requestDriveVideo(req("r1"), 200);
  t("listo dentro de la espera: se adjunta en el turno, sin envío aparte", [r.status, r.video.fromCache, sent.length], ["ready", false, 0]);
  buildMs = 150;
  r = await V.requestDriveVideo(req("r2"), 40);
  t("tarda más: queda preparándose", [r.status, sent.length], ["pending", 0]);
  await sleep(220);
  t("y sale solo cuando está listo, como video, al chat correcto", [sent.length, sent[0].to, sent[0].msg.kind, sent[0].msg.mediaKind, sent[0].msg.caption, sent[0].msg.mediaUrl.endsWith("/drive-video/c1/r2-105906176-c45.mp4"), sent[0].ids], [1, "51999888777", "media", "video", "mira", true, { companyId: "c1", customerId: "ana", conversationId: "cv1" }]);
  t("lleva el link de respaldo por si no abre", sent[0].msg.fallbackLink, "https://drive.google.com/file/d/r2/view");
  // Segundo pedido del mismo chat mientras el primero se prepara: no inicia otro video.
  sent = []; buildMs = 150;
  const before = builds.length;
  r = await V.requestDriveVideo(req("d1", { conversationId: "cv-doble" }), 30);
  const r2 = await V.requestDriveVideo(req("d2", { conversationId: "cv-doble" }), 30);
  const otro = await V.requestDriveVideo(req("d3", { conversationId: "cv-otro" }), 300);
  await sleep(260);
  t("segundo pedido: avisa que ya hay uno y no prepara otro", [r.status, r2.status, r2.busy, builds.slice(before).includes("d2")], ["pending", "pending", true, false]);
  t("llega un solo video a ese chat", sent.filter((x) => x.ids.conversationId === "cv-doble").length, 1);
  t("otro chat no se ve afectado", otro.status, "ready");
  r = await V.requestDriveVideo(req("d4", { conversationId: "cv-doble" }), 300);
  t("terminado el primero, el chat puede pedir otro", r.status, "ready");
  sent = []; fail = "video dañado"; buildMs = 150;
  r = await V.requestDriveVideo(req("r3"), 40);
  await sleep(220);
  t("tarda y falla: sale el link, como hoy", [r.status, sent.length, sent[0].msg.kind, /drive\.google\.com\/file\/d\/r3\/view/.test(sent[0].msg.text)], ["pending", 1, "text", true]);
  sent = []; buildMs = 10;
  r = await V.requestDriveVideo(req("r4"), 200);
  t("falla rápido: lo informa y no envía nada (sigue el camino de siempre)", [r.status, r.error, sent.length], ["failed", "video dañado", 0]);
  fail = null; buildMs = 120; sent = [];
  convo = { channel: "whatsapp", customer: { phone: "51999", optOutAt: new Date() } };
  await V.requestDriveVideo(req("r5"), 30); await sleep(200);
  t("cliente que pidió no ser contactado: no se envía", sent.length, 0);
  convo = null;
  await V.requestDriveVideo(req("r6"), 30); await sleep(200);
  t("chat que ya no existe: no se envía", sent.length, 0);
  convo = { channel: "whatsapp", customer: { phone: "51999", optOutAt: null } };

  // ---------- la rama del agente
  let calls = [];
  let outcome = { status: "ready", video: { url: "https://api.example.test/uploads/drive-video/c1/x.mp4", mode: "full", fromCache: true } };
  V.requestDriveVideo = async (q) => { calls.push(q); return outcome; };
  const product = (dd) => ({ id: "p1", name: "Pack", digitalDelivery: dd });
  const ctx = (over) => ({ companyId: "c1", customerId: "ana", conversationId: "cv1", state: {}, outbox: [], ...over });
  let c = ctx();
  t("opción apagada: no hace nada y no llama a nada", [await T.driveVideoInstead(c, product({ driveVideoAttach: false }), file("z", 101), "x"), await T.driveVideoInstead(c, product(null), file("z", 101), "x"), calls.length, c.outbox.length], [null, null, 0, 0]);
  t("encendida pero el video es liviano o no es video: no aplica", [await T.driveVideoInstead(c, product({ driveVideoAttach: true }), file("z", 10), "x"), await T.driveVideoInstead(c, product({ driveVideoAttach: true }), file("z", 101, { mimeType: "audio/mpeg", name: "z.mp3" }), "x"), calls.length], [null, null, 0]);
  let res = await T.driveVideoInstead(c, product({ driveVideoAttach: true, driveClipSeconds: 30 }), file("z", 101), "  así suena  ");
  t("encendida y listo: adjunta el video con el texto del agente", [res, c.outbox.length, c.outbox[0].kind, c.outbox[0].mediaKind, c.outbox[0].mediaUrl, c.outbox[0].caption, c.outbox[0].fallbackLink, calls[0].clipSeconds, c.state.driveAttachedIds], [{ estado: "enviado" }, 1, "media", "video", "https://api.example.test/uploads/drive-video/c1/x.mp4", "así suena", "https://drive.google.com/file/d/z/view", 30, ["z"]]);
  outcome = { status: "pending" }; c = ctx();
  t("encendida y tarda: avisa que se prepara y no adjunta nada todavía", [await T.driveVideoInstead(c, product({ driveVideoAttach: true }), file("z", 101)), c.outbox.length], [{ estado: "preparando" }, 0]);
  outcome = { status: "failed", error: "x" }; c = ctx();
  t("encendida y falla: vuelve al camino de siempre (link)", [await T.driveVideoInstead(c, product({ driveVideoAttach: true }), file("z", 101)), c.outbox.length], [null, 0]);
  calls = []; c = ctx({ simulate: true });
  res = await T.driveVideoInstead(c, product({ driveVideoAttach: true }), file("z", 101));
  t("simulador: no prepara nada y lo anota", [res, calls.length, c.outbox.length, /Se enviaría «z\.mp4» como video comprimido/.test(c.systemNotes[0])], [{ estado: "enviado" }, 0, 0, true]);

  // ---------- descarga identificada con la cuenta de servicio
  const SA = require(root + "/dist/src/lib/google-service-account.js");
  const { generateKeyPairSync } = require("crypto");
  const jwtLib = require("jsonwebtoken");
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  const account = b64({ type: "service_account", client_email: "lector@proyecto.iam.gserviceaccount.com", private_key: pair.privateKey, token_uri: "https://oauth2.googleapis.com/token" });
  t("sin variable: no hay cuenta", SA.parseServiceAccount(""), null);
  t("texto que no es base64 de un JSON: no hay cuenta", SA.parseServiceAccount("no-es-json"), null);
  t("JSON de otro tipo de credencial: no hay cuenta", SA.parseServiceAccount(b64({ type: "authorized_user", client_email: "a@b.c", private_key: "x" })), null);
  t("cuenta válida", SA.parseServiceAccount(account).client_email, "lector@proyecto.iam.gserviceaccount.com");
  let clock = 1_800_000_000_000, source = "", exchanges = [], reply = () => ({ access_token: "tok-1", expires_in: 3600 });
  SA.serviceAccountDeps.now = () => clock; SA.serviceAccountDeps.source = () => source;
  SA.serviceAccountDeps.exchange = async (uri, assertion) => { exchanges.push({ uri, assertion }); return reply(); };
  SA.resetServiceAccountCache();
  t("sin cuenta: token nulo y no llama a Google", [await SA.driveAccessToken(), exchanges.length], [null, 0]);
  source = account;
  t("con cuenta: token", await SA.driveAccessToken(), "tok-1");
  const claims = jwtLib.verify(exchanges[0].assertion, pair.publicKey, { algorithms: ["RS256"], clockTimestamp: clock / 1000 });
  t("la firma lleva la cuenta, solo lectura de Drive y una hora", [claims.iss, claims.scope, claims.aud, claims.exp - claims.iat], ["lector@proyecto.iam.gserviceaccount.com", "https://www.googleapis.com/auth/drive.readonly", "https://oauth2.googleapis.com/token", 3600]);
  await SA.driveAccessToken(); clock += 50 * 60_000; await SA.driveAccessToken();
  t("el token se reutiliza mientras está vigente", exchanges.length, 1);
  clock += 6 * 60_000; reply = () => ({ access_token: "tok-2", expires_in: 3600 });
  t("cerca de vencer: se renueva", [await SA.driveAccessToken(), exchanges.length], ["tok-2", 2]);
  const both = await Promise.all([(SA.resetServiceAccountCache(), SA.driveAccessToken()), SA.driveAccessToken()]);
  t("dos pedidos a la vez: una sola llamada a Google", [both, exchanges.length], [["tok-2", "tok-2"], 3]);
  SA.resetServiceAccountCache(); reply = () => { throw new Error("HTTP 400"); };
  const warn = console.warn; let warned = ""; console.warn = (...a) => { warned += a.join(" "); };
  t("Google lo niega: token nulo, sin lanzar", await SA.driveAccessToken(), null);
  t("tras un fallo no insiste enseguida", [await SA.driveAccessToken(), exchanges.length], [null, 4]);
  console.warn = warn;
  t("el aviso no trae la clave privada", /PRIVATE KEY/.test(warned), false);
  clock += 61_000; reply = () => ({ access_token: "tok-3", expires_in: 3600 });
  t("pasada la pausa vuelve a intentar", await SA.driveAccessToken(), "tok-3");
  t("ffmpeg con token: cabecera y URL sin clave", V.driveInputArgs({ url: "https://x/files/a?alt=media", token: "tok" }), ["-headers", "Authorization: Bearer tok\r\n", "-i", "https://x/files/a?alt=media"]);
  t("ffmpeg sin token: igual que antes", V.driveInputArgs({ url: "https://x/files/a?alt=media&key=k", token: null }), ["-i", "https://x/files/a?alt=media&key=k"]);
  t("ffprobe: la URL va sin -i", V.driveInputArgs({ url: "u", token: "tok" }, false), ["-headers", "Authorization: Bearer tok\r\n", "u"]);

  console.log(`drive video: ${ok} ok, ${bad} fallas`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

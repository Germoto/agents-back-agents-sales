// Copia en «Enviados» por IMAP: pruebas con cliente simulado.
const path = require("path");
const root = process.argv[2];
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
process.env.MAIL_SAVE_SENT = "1";
process.env.SMTP_HOST = "smtp.prueba.local";
process.env.SMTP_USER = "no-reply@prueba.local";
process.env.SMTP_PASS = "x";
process.env.IMAP_SENT_FOLDER = "";
const sc = require(path.join(root, "dist/src/lib/mail-sent-copy.js"));
const nodemailer = require(path.join(root, "node_modules/nodemailer"));
const MailComposer = require(path.join(root, "node_modules/nodemailer/lib/mail-composer"));
let ok = 0, bad = 0;
const t = (name, cond) => { if (cond) ok++; else { bad++; console.log("FALLA:", name); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = async (fn) => { const w = console.warn, l = console.log; console.warn = () => {}; console.log = () => {}; try { return await fn(); } finally { console.warn = w; console.log = l; } };

function fake(opts = {}) {
  const stats = { created: 0, connects: 0, lists: 0, appends: [], logouts: 0, closes: 0, maxOpen: 0, open: 0 };
  const factory = () => {
    stats.created++;
    const c = {
      usable: false,
      on() {},
      async connect() { stats.connects++; if (opts.failConnect) throw new Error("auth"); c.usable = true; stats.open++; stats.maxOpen = Math.max(stats.maxOpen, stats.open); },
      async list() { stats.lists++; return opts.boxes ?? [{ path: "INBOX" }, { path: "INBOX.Sent", specialUse: "\\Sent" }, { path: "INBOX.Trash", specialUse: "\\Trash" }]; },
      async append(p, raw, flags, date) { if (opts.failAppendTimes > 0) { opts.failAppendTimes--; throw new Error("corte"); } await sleep(5); stats.appends.push({ p, raw, flags, date }); },
      async logout() { stats.logouts++; if (c.usable) stats.open--; c.usable = false; },
      close() { stats.closes++; if (c.usable) stats.open--; c.usable = false; },
    };
    return c;
  };
  return { stats, factory };
}

(async () => {
  // Carpeta de enviados
  const P = sc.pickSentFolder;
  t("gana la configurada", P([{ path: "INBOX.Sent", specialUse: "\\Sent" }], "Otra") === "Otra");
  t("marca \\Sent", P([{ path: "INBOX" }, { path: "INBOX.Sent", specialUse: "\\Sent" }], "") === "INBOX.Sent");
  t("marca gana al nombre", P([{ path: "Sent" }, { path: "INBOX.Enviados2", specialUse: "\\Sent" }], "") === "INBOX.Enviados2");
  t("por nombre con punto", P([{ path: "INBOX" }, { path: "INBOX.Sent" }], "") === "INBOX.Sent");
  t("por nombre Gmail", P([{ path: "[Gmail]/Sent Mail" }], "") === "[Gmail]/Sent Mail");
  t("por nombre en español", P([{ path: "Enviados" }], "") === "Enviados");
  t("no confunde", P([{ path: "INBOX" }, { path: "INBOX.Sentinel" }, { path: "INBOX.Trash" }], "") === null);
  t("sin carpetas", P([], "") === null);
  t("activo con la variable", sc.sentCopyEnabled() === true);

  // Mismos bytes por SMTP y en la copia
  const node = new MailComposer({ from: { name: "Pack Digital vía FlowApp", address: "no-reply@prueba.local" }, to: "cliente@correo.com", subject: "Tu acceso ñ", html: "<b>hola</b>", text: "hola", attachments: [{ filename: "a.txt", content: Buffer.from("adjunto") }] }).compile();
  const envelope = node.getEnvelope();
  const raw = await node.build();
  const sent = await nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "windows" }).sendMail({ envelope, raw });
  t("SMTP manda el mensaje tal cual", Buffer.compare(sent.message, raw) === 0);
  t("sobre: remitente", envelope.from === "no-reply@prueba.local");
  t("sobre: destinatario", envelope.to.length === 1 && envelope.to[0] === "cliente@correo.com");
  t("trae Message-ID y Date", /^Message-ID:/im.test(raw.toString()) && /^Date:/im.test(raw.toString()));

  // Una sola conexión, en serie, con \Seen
  let f = fake();
  sc.__setImapFactoryForTests(f.factory);
  await quiet(async () => {
    const d = new Date("2026-12-10T10:00:00Z");
    for (let i = 0; i < 5; i++) sc.queueSentCopy(Buffer.from("m" + i), d);
    await sc.flushSentCopies();
  });
  t("5 copias subidas", f.stats.appends.length === 5);
  t("en orden", f.stats.appends.map((a) => a.raw.toString()).join() === "m0,m1,m2,m3,m4");
  t("una sola conexión", f.stats.created === 1 && f.stats.connects === 1 && f.stats.maxOpen === 1);
  t("carpeta detectada una vez", f.stats.lists === 1 && f.stats.appends.every((a) => a.p === "INBOX.Sent"));
  t("marcado como leído", f.stats.appends.every((a) => a.flags.length === 1 && a.flags[0] === "\\Seen"));
  t("mismo contenido", Buffer.compare(f.stats.appends[0].raw, Buffer.from("m0")) === 0);
  t("conexión cerrada al terminar", f.stats.open === 0 && f.stats.logouts === 1);

  // Devuelve al instante
  f = fake();
  sc.__setImapFactoryForTests(f.factory);
  const t0 = Date.now();
  await quiet(async () => { sc.queueSentCopy(Buffer.from("x")); });
  t("no espera al IMAP", Date.now() - t0 < 5 && f.stats.appends.length === 0);
  await quiet(() => sc.flushSentCopies());
  t("luego sí se sube", f.stats.appends.length === 1);

  // Fallo de una subida: reintenta con conexión nueva y no lanza
  f = fake({ failAppendTimes: 1 });
  sc.__setImapFactoryForTests(f.factory);
  let threw = false;
  await quiet(async () => { try { sc.queueSentCopy(Buffer.from("a")); await sc.flushSentCopies(); } catch { threw = true; } });
  t("no lanza si falla", !threw);
  t("reintento con conexión nueva", f.stats.appends.length === 1 && f.stats.created === 2);
  t("sin conexiones colgadas tras el fallo", f.stats.open === 0);

  // Servidor caído: no lanza, se pausa y descarta
  f = fake({ failConnect: true });
  sc.__setImapFactoryForTests(f.factory);
  threw = false;
  await quiet(async () => { try { for (let i = 0; i < 10; i++) sc.queueSentCopy(Buffer.from("z" + i)); await sc.flushSentCopies(); } catch { threw = true; } });
  t("servidor caído no lanza", !threw);
  t("deja de insistir tras 3 fallos", f.stats.connects === 6);
  const before = f.stats.connects;
  await quiet(async () => { sc.queueSentCopy(Buffer.from("despues")); await sc.flushSentCopies(); });
  t("en pausa no reconecta", f.stats.connects === before);

  // Buzón sin carpeta de enviados
  f = fake({ boxes: [{ path: "INBOX" }] });
  sc.__setImapFactoryForTests(f.factory);
  threw = false;
  await quiet(async () => { try { sc.queueSentCopy(Buffer.from("a")); await sc.flushSentCopies(); } catch { threw = true; } });
  t("sin carpeta: no lanza ni sube", !threw && f.stats.appends.length === 0 && f.stats.open === 0);

  // Topes
  f = fake();
  sc.__setImapFactoryForTests(f.factory);
  await quiet(async () => { sc.queueSentCopy(Buffer.alloc(31 * 1024 * 1024)); await sc.flushSentCopies(); });
  t("mensaje gigante no se copia", f.stats.appends.length === 0 && f.stats.created === 0);
  f = fake();
  sc.__setImapFactoryForTests(f.factory);
  await quiet(async () => { for (let i = 0; i < 400; i++) sc.queueSentCopy(Buffer.from("q")); await sc.flushSentCopies(); });
  t("tope de espera", f.stats.appends.length <= 201 && f.stats.appends.length >= 200 && f.stats.created === 1);

  // Apagado
  process.env.MAIL_SAVE_SENT = "0";
  delete require.cache[require.resolve(path.join(root, "dist/src/config/env.js"))];
  delete require.cache[require.resolve(path.join(root, "dist/src/lib/mail-sent-copy.js"))];
  const off = require(path.join(root, "dist/src/lib/mail-sent-copy.js"));
  f = fake();
  off.__setImapFactoryForTests(f.factory);
  off.queueSentCopy(Buffer.from("a"));
  await off.flushSentCopies();
  t("apagado por defecto: no hace nada", off.sentCopyEnabled() === false && f.stats.created === 0);

  console.log(`${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

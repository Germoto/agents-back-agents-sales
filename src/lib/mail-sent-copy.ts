/**
 * Copia en «Enviados»: SMTP solo entrega, así que lo que manda el sistema no queda en la
 * carpeta de enviados del buzón. Tras cada envío aceptado se sube por IMAP (APPEND) el
 * MISMO mensaje que salió, marcado como leído.
 *
 * Es secundario al envío: corre aparte, nunca lanza hacia quien envía y un fallo solo se
 * registra. Una sola conexión IMAP, reutilizada y en serie (el servidor limita las
 * conexiones simultáneas del buzón); se cierra sola tras un rato sin uso. Si el servidor
 * falla varias veces seguidas, se pausa unos minutos en vez de insistir.
 *
 * Apagado por defecto: MAIL_SAVE_SENT=1 lo enciende. Usa el usuario y la clave del SMTP.
 */

import { env } from "../config/env";

type ImapBox = { path: string; specialUse?: string | null };
type ImapClient = {
  usable: boolean;
  connect(): Promise<unknown>;
  list(): Promise<ImapBox[]>;
  append(path: string, content: Buffer, flags?: string[], idate?: Date): Promise<unknown>;
  logout(): Promise<unknown>;
  close(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
};
type ImapFactory = () => ImapClient;

/** Tope de espera de cada paso (conectar, listar, subir). */
const STEP_TIMEOUT_MS = 30_000;
/** Sin envíos durante este rato, la conexión se cierra. */
const IDLE_CLOSE_MS = 60_000;
/** Copias en espera como máximo; por encima se descartan (protege la memoria). */
const MAX_QUEUE = 200;
/** Un mensaje más grande que esto no se copia (adjuntos pesados). */
const MAX_MESSAGE_BYTES = 30 * 1024 * 1024;
/** Fallos seguidos que disparan la pausa. */
const MAX_CONSECUTIVE_FAILURES = 3;
const PAUSE_MS = 10 * 60_000;

type Job = { raw: Buffer; date: Date };

let queue: Job[] = [];
let running = false;
let client: ImapClient | null = null;
let sentPath: string | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let failures = 0;
let pausedUntil = 0;
let idle: Promise<void> = Promise.resolve();
let factory: ImapFactory = defaultFactory;

export function sentCopyEnabled(): boolean {
  return env.MAIL_SAVE_SENT === "1" && Boolean(env.IMAP_HOST || env.SMTP_HOST) && Boolean(env.SMTP_USER && env.SMTP_PASS);
}

/** Datos no secretos, para el comando de prueba. */
export function sentCopyInfo() {
  return {
    enabled: sentCopyEnabled(),
    host: env.IMAP_HOST || env.SMTP_HOST,
    port: env.IMAP_PORT,
    carpeta: env.IMAP_SENT_FOLDER || sentPath || "(se detecta al primer envío)",
  };
}

/**
 * Carpeta de enviados del buzón. Gana la configurada (IMAP_SENT_FOLDER); si no, la que el
 * servidor marca como \Sent; si no, una con nombre conocido. null = no hay. Puro.
 */
export function pickSentFolder(boxes: ImapBox[], configured: string): string | null {
  const wanted = configured.trim();
  if (wanted) return wanted;
  const flagged = boxes.find((b) => (b.specialUse ?? "").toLowerCase() === "\\sent");
  if (flagged) return flagged.path;
  const byName = boxes.find((b) => /^(sent|sent items|sent messages|sent mail|enviados|elementos enviados)$/i.test(b.path.split(/[./]/).pop() ?? ""));
  return byName?.path ?? null;
}

function defaultFactory(): ImapClient {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ImapFlow } = require("imapflow") as { ImapFlow: new (options: Record<string, unknown>) => ImapClient };
  return new ImapFlow({
    host: env.IMAP_HOST || env.SMTP_HOST,
    port: env.IMAP_PORT,
    secure: env.IMAP_SECURE !== "0",
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: STEP_TIMEOUT_MS,
    greetingTimeout: STEP_TIMEOUT_MS,
    socketTimeout: STEP_TIMEOUT_MS * 2,
  });
}

function withTimeout<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`tiempo de espera agotado al ${what}`)), STEP_TIMEOUT_MS);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** Cierra la conexión sin esperar al servidor (queda libre aunque esté colgada). */
function dropClient(): void {
  const c = client;
  client = null;
  if (!c) return;
  try {
    c.close();
  } catch {
    /* ya estaba cerrada */
  }
}

async function closeClient(): Promise<void> {
  const c = client;
  client = null;
  if (!c) return;
  try {
    await withTimeout(Promise.resolve(c.logout()), "cerrar la sesión IMAP");
  } catch {
    try {
      c.close();
    } catch {
      /* ya estaba cerrada */
    }
  }
}

async function getClient(): Promise<ImapClient> {
  if (client?.usable) return client;
  dropClient();
  const c = factory();
  // Sin estos manejadores, un corte del servidor tumbaría el proceso.
  c.on("error", (err) => {
    console.warn("[mailer] conexión IMAP con error:", err instanceof Error ? err.message : err);
    if (client === c) client = null;
  });
  c.on("close", () => {
    if (client === c) client = null;
  });
  client = c;
  try {
    await withTimeout(Promise.resolve(c.connect()), "conectar por IMAP");
  } catch (err) {
    if (client === c) dropClient();
    else {
      try {
        c.close();
      } catch {
        /* nada */
      }
    }
    throw err;
  }
  return c;
}

async function appendOne(job: Job): Promise<void> {
  const c = await getClient();
  if (!sentPath) {
    const boxes = await withTimeout(Promise.resolve(c.list()), "listar las carpetas");
    sentPath = pickSentFolder(boxes, env.IMAP_SENT_FOLDER);
    if (!sentPath) throw new Error("el buzón no tiene carpeta de enviados; define IMAP_SENT_FOLDER");
    console.log(`[mailer] copia en enviados: carpeta "${sentPath}"`);
  }
  await withTimeout(Promise.resolve(c.append(sentPath, job.raw, ["\\Seen"], job.date)), "subir la copia");
}

async function drain(): Promise<void> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  while (queue.length) {
    const job = queue.shift()!;
    let lastError: unknown = null;
    // Un segundo intento con conexión nueva: la reutilizada pudo haberse cortado.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await appendOne(job);
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        dropClient();
      }
    }
    if (!lastError) {
      failures = 0;
      continue;
    }
    failures++;
    console.warn("[mailer] no se guardó la copia en enviados:", lastError instanceof Error ? lastError.message : lastError);
    if (failures >= MAX_CONSECUTIVE_FAILURES) {
      pausedUntil = Date.now() + PAUSE_MS;
      const dropped = queue.length;
      queue = [];
      failures = 0;
      console.warn(`[mailer] copia en enviados en pausa ${PAUSE_MS / 60_000} min por fallos seguidos (${dropped} copias descartadas). El envío de correos no se ve afectado.`);
    }
  }
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (!running) void closeClient();
  }, IDLE_CLOSE_MS);
  idleTimer.unref?.();
}

/**
 * Encola la copia del mensaje ya enviado. No espera, no lanza. `raw` es el mensaje
 * RFC822 tal como salió por SMTP.
 */
export function queueSentCopy(raw: Buffer, date: Date = new Date()): void {
  try {
    if (!sentCopyEnabled()) return;
    if (Date.now() < pausedUntil) return;
    if (raw.length > MAX_MESSAGE_BYTES) {
      console.warn(`[mailer] copia en enviados omitida: el mensaje pesa ${(raw.length / 1024 / 1024).toFixed(1)} MB`);
      return;
    }
    if (queue.length >= MAX_QUEUE) {
      console.warn("[mailer] copia en enviados omitida: hay demasiadas en espera");
      return;
    }
    queue.push({ raw, date });
    if (running) return;
    running = true;
    idle = drain()
      .catch((err) => console.warn("[mailer] copia en enviados:", err instanceof Error ? err.message : err))
      .finally(() => {
        running = false;
      });
  } catch (err) {
    console.warn("[mailer] copia en enviados:", err instanceof Error ? err.message : err);
  }
}

/** Espera a que terminen las copias pendientes y cierra la conexión (scripts y apagado). */
export async function flushSentCopies(): Promise<void> {
  await idle.catch(() => undefined);
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  await closeClient();
}

/** Solo para pruebas: cliente IMAP simulado y estado limpio. */
export function __setImapFactoryForTests(f: ImapFactory | null): void {
  factory = f ?? defaultFactory;
  queue = [];
  running = false;
  client = null;
  sentPath = null;
  failures = 0;
  pausedUntil = 0;
  idle = Promise.resolve();
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
}

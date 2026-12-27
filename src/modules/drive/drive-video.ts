/**
 * Videos pesados de Drive enviados como VIDEO en el chat (DigitalDelivery.driveVideoAttach).
 *
 * WhatsApp admite adjuntos de video de hasta 16 MB; los videos de un pack suelen pesar
 * mucho más y hoy salen como link. Con la opción del producto encendida, el servidor
 * prepara una versión que sí cabe. A quien aún no compró le va siempre un recorte de la
 * parte con más energía; a quien ya compró, el video completo comprimido si su duración
 * lo permite, o el recorte si es demasiado largo. Lo preparado
 * se guarda y lo reutilizan todos los clientes del negocio.
 *
 * Con la opción apagada nada de esto se ejecuta.
 */

import { spawn } from "child_process";
import fs from "fs/promises";
import path from "path";
import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { driveViewLink, type DriveEntry } from "../../lib/google-drive";
import { driveAccessToken } from "../../lib/google-service-account";
import * as delivery from "../agent/delivery";
import * as outbound from "../agent/outbound";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";

/** Espera dentro del turno; pasado esto el agente avisa y el video sale cuando esté listo. */
export const DRIVE_VIDEO_WAIT_MS = 8000;
/** Un video pedido hace más que esto ya no se envía solo (el cliente siguió con otra cosa). */
export const DRIVE_VIDEO_LATE_MS = 5 * 60_000;
/** Tope del adjunto de video en WhatsApp. */
export const DRIVE_VIDEO_MAX_BYTES = 16 * 1024 * 1024;
/** Peso objetivo, con margen bajo el tope. */
const TARGET_BYTES = 15 * 1024 * 1024;
const FULL_AUDIO_KBPS = 96;
/** Por debajo de esto el video completo a 480p ya se ve mal: mejor un recorte. */
const FULL_MIN_VIDEO_KBPS = 450;
const FULL_MAX_VIDEO_KBPS = 1400;
export const DRIVE_CLIP_DEFAULT_SECONDS = 45;
const MAX_PARALLEL = 2;
const KEEP_DAYS = 90;

export function cleanClipSeconds(v: unknown): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 15 && n <= 60 ? n : DRIVE_CLIP_DEFAULT_SECONDS;
}

export type DriveVideoPlan = { mode: "full"; videoKbps: number } | { mode: "clip"; seconds: number };

/**
 * ¿Va el video completo o un recorte? Completo si, repartiendo el peso objetivo en su
 * duración, la imagen a 480p conserva una calidad aceptable. Con `clipOnly` (cliente que
 * aún no compró) va siempre el recorte: sale rápido y no se regala el video entero. Puro.
 */
export function planDriveVideo(durationSec: number, clipSeconds: number, clipOnly: boolean = false): DriveVideoPlan {
  const clip = cleanClipSeconds(clipSeconds);
  if (!Number.isFinite(durationSec) || durationSec <= 0) return { mode: "clip", seconds: clip };
  if (clipOnly) return { mode: "clip", seconds: Math.min(clip, Math.max(1, Math.floor(durationSec))) };
  const kbps = Math.floor((TARGET_BYTES * 8) / 1000 / durationSec) - FULL_AUDIO_KBPS;
  if (kbps >= FULL_MIN_VIDEO_KBPS) return { mode: "full", videoKbps: Math.min(kbps, FULL_MAX_VIDEO_KBPS) };
  // Un video apenas más largo que el recorte se manda entero en la calidad del recorte.
  return { mode: "clip", seconds: Math.min(clip, Math.max(1, Math.floor(durationSec))) };
}

/**
 * Segundo donde empieza la ventana de `windowSec` con más energía, buscando entre el 25 %
 * y el 75 % del audio (ahí suele estar el coro; el inicio y el final son intro y salida).
 * `rms` trae un valor por segundo. Sin datos suficientes, el 40 % del video. Puro.
 */
export function loudestWindowStart(rms: number[], windowSec: number, durationSec: number): number {
  const fallback = Math.max(0, Math.floor(durationSec * 0.4));
  const n = rms.length;
  const w = Math.max(1, Math.floor(windowSec));
  if (n < w * 2) return Math.min(fallback, Math.max(0, Math.floor(durationSec) - w));
  const lo = Math.floor(n * 0.25);
  const hi = Math.max(lo, Math.floor(n * 0.75) - w);
  let sum = 0;
  for (let s = lo; s < lo + w; s++) sum += rms[s] ?? 0;
  let best = lo;
  let bestSum = sum;
  for (let s = lo + 1; s <= hi; s++) {
    sum += (rms[s + w - 1] ?? 0) - (rms[s - 1] ?? 0);
    if (sum > bestSum) {
      bestSum = sum;
      best = s;
    }
  }
  return bestSum > 0 ? best : fallback;
}

/** ¿Es un video de Drive que hoy saldría como link solo por su peso? */
export function isHeavyDriveVideo(entry: Pick<DriveEntry, "isFolder" | "mimeType" | "name" | "size">): boolean {
  if (entry.isFolder || entry.size == null) return false;
  const isVideo = (entry.mimeType ?? "").startsWith("video/") || /\.(mp4|mov|m4v|mkv|avi|webm|3gp)$/i.test(entry.name ?? "");
  return isVideo && entry.size > DRIVE_VIDEO_MAX_BYTES;
}

const safeId = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);

/**
 * Dónde vive el video preparado. La clave lleva el peso del original: si el archivo se
 * reemplaza en Drive, cambia y se prepara de nuevo. El recorte depende además de su duración.
 */
export function driveVideoLocation(companyId: string, fileId: string, size: number | null, clipSeconds: number, clipOnly: boolean = false): { rel: string; abs: string; url: string } {
  // «k» = solo recorte: no comparte archivo con la versión que puede ir completa («c»).
  const name = `${safeId(fileId)}-${size ?? 0}-${clipOnly ? "k" : "c"}${cleanClipSeconds(clipSeconds)}.mp4`;
  const rel = path.posix.join("drive-video", safeId(companyId), name);
  return {
    rel,
    abs: path.resolve(process.cwd(), env.UPLOAD_DIR, rel),
    url: `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/uploads/${rel}`,
  };
}

/** De dónde lee ffmpeg: con token de la cuenta de servicio si hay; si no, con la API key. */
interface DriveSource {
  url: string;
  token: string | null;
}

async function driveSource(fileId: string): Promise<DriveSource> {
  const base = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
  const token = await driveAccessToken();
  if (token) return { url: base, token };
  const key = env.GOOGLE_DRIVE_API_KEY?.trim() ?? "";
  return { url: `${base}&key=${encodeURIComponent(key)}`, token: null };
}

/** Argumentos de entrada de ffmpeg/ffprobe para una fuente de Drive. */
export function driveInputArgs(src: DriveSource, flag: boolean = true): string[] {
  const headers = src.token ? ["-headers", `Authorization: Bearer ${src.token}\r\n`] : [];
  return flag ? [...headers, "-i", src.url] : [...headers, src.url];
}

/** Quita la clave y el token de Drive de un texto antes de registrarlo. */
function redact(text: string): string {
  const key = env.GOOGLE_DRIVE_API_KEY?.trim();
  const out = key ? text.split(key).join("***") : text;
  return out.replace(/Bearer\s+[\w.\-~+/=]+/g, "Bearer ***");
}

function run(bin: string, args: string[], opts: { timeoutMs: number; onStdout?: (chunk: Buffer) => void }): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs);
    child.stdout.on("data", (c: Buffer) => {
      if (opts.onStdout) opts.onStdout(c);
      else if (stdout.length < 20_000) stdout += c.toString();
    });
    child.stderr.on("data", (c: Buffer) => {
      if (stderr.length < 4000) stderr += c.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function probeDuration(src: DriveSource): Promise<number> {
  const r = await run(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", ...driveInputArgs(src, false)], { timeoutMs: 60_000 });
  const n = Number(String(r.stdout).trim().split("\n")[0]);
  if (r.code !== 0 || !Number.isFinite(n) || n <= 0) throw new Error(`no se pudo leer el video: ${redact(r.stderr).slice(0, 160) || "sin duración"}`);
  return n;
}

/** Volumen por segundo del audio (mono, 8 kHz), leído en streaming para no cargar el archivo en memoria. */
async function audioEnergy(src: DriveSource): Promise<number[]> {
  const rms: number[] = [];
  let carry: Buffer = Buffer.alloc(0);
  const BYTES_PER_SEC = 8000 * 2;
  const r = await run(FFMPEG, ["-hide_banner", "-loglevel", "error", ...driveInputArgs(src), "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"], {
    timeoutMs: 180_000,
    onStdout: (chunk) => {
      carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      while (carry.length >= BYTES_PER_SEC) {
        let sum = 0;
        // Una muestra de cada ocho basta para comparar tramos.
        for (let i = 0; i < BYTES_PER_SEC; i += 16) {
          const v = carry.readInt16LE(i);
          sum += v * v;
        }
        rms.push(Math.sqrt(sum / (BYTES_PER_SEC / 16)));
        carry = carry.subarray(BYTES_PER_SEC);
      }
    },
  });
  if (r.code !== 0 && !rms.length) throw new Error("sin audio legible");
  return rms;
}

async function encode(src: DriveSource, out: string, plan: DriveVideoPlan, startSec: number): Promise<void> {
  const common = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast"];
  const args =
    plan.mode === "full"
      ? [...driveInputArgs(src), "-vf", "scale=-2:480", ...common, "-b:v", `${plan.videoKbps}k`, "-maxrate", `${plan.videoKbps}k`, "-bufsize", `${plan.videoKbps * 2}k`, "-c:a", "aac", "-b:a", `${FULL_AUDIO_KBPS}k`]
      : ["-ss", String(startSec), ...driveInputArgs(src), "-t", String(plan.seconds), "-vf", "scale=-2:720", ...common, "-crf", "27", "-maxrate", "1800k", "-bufsize", "3600k", "-c:a", "aac", "-b:a", "128k"];
  const r = await run(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", ...args, "-movflags", "+faststart", "-f", "mp4", out], { timeoutMs: 300_000 });
  if (r.code !== 0) throw new Error(`ffmpeg falló: ${redact(r.stderr).slice(0, 200) || `código ${r.code}`}`);
}

export interface PreparedDriveVideo {
  url: string;
  mode: "full" | "clip";
  /** Segundos del recorte (solo en modo clip). */
  seconds?: number;
  fromCache: boolean;
}

/** Prepara el archivo en disco. Lanza si no se puede (Drive niega la descarga, video dañado…). */
async function buildDriveVideo(entry: DriveEntry, abs: string, clipSeconds: number, clipOnly: boolean = false): Promise<{ mode: "full" | "clip"; seconds?: number; pasos?: string }> {
  const src = await driveSource(entry.id);
  // Cuánto tarda cada paso (leer, medir el audio, codificar): sale en el log para saber dónde se va el tiempo.
  const took = { leer: 0, audio: 0, codificar: 0 };
  const timed = async <T>(key: keyof typeof took, fn: () => Promise<T>): Promise<T> => {
    const t = Date.now();
    try {
      return await fn();
    } finally {
      took[key] += Date.now() - t;
    }
  };
  const pasos = () => `leer=${Math.round(took.leer / 1000)}s audio=${Math.round(took.audio / 1000)}s codificar=${Math.round(took.codificar / 1000)}s`;
  const duration = await timed("leer", () => probeDuration(src));
  let plan = planDriveVideo(duration, clipSeconds, clipOnly);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.tmp`;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      let start = 0;
      if (plan.mode === "clip" && duration > plan.seconds + 5) {
        const rms = await timed("audio", () => audioEnergy(src).catch(() => [] as number[]));
        start = loudestWindowStart(rms, plan.seconds, duration);
      }
      await timed("codificar", () => encode(src, tmp, plan, start));
      const size = (await fs.stat(tmp)).size;
      if (size > 0 && size <= DRIVE_VIDEO_MAX_BYTES) {
        await fs.rename(tmp, abs);
        return plan.mode === "clip" ? { mode: "clip", seconds: plan.seconds, pasos: pasos() } : { mode: "full", pasos: pasos() };
      }
      // El completo salió más pesado de lo calculado: un intento más, como recorte.
      if (plan.mode === "clip") throw new Error(`el recorte pesa ${Math.round(size / 1048576)} MB`);
      plan = { mode: "clip", seconds: Math.min(cleanClipSeconds(clipSeconds), Math.floor(duration)) };
    }
    throw new Error("no cabe en el tope de WhatsApp");
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
  }
}

// --- Cola: como mucho dos a la vez; dos pedidos del mismo archivo comparten el resultado.
let active = 0;
const waiting: Array<() => void> = [];
const inFlight = new Map<string, Promise<PreparedDriveVideo>>();

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= MAX_PARALLEL) await new Promise<void>((resolve) => waiting.push(resolve));
  active += 1;
  try {
    return await fn();
  } finally {
    active -= 1;
    waiting.shift()?.();
  }
}

/** Piezas reemplazables en las pruebas (sin ffmpeg ni Drive). */
export const driveVideoDeps = {
  build: buildDriveVideo,
  exists: async (abs: string): Promise<boolean> => fs.stat(abs).then((s) => s.isFile() && s.size > 0).catch(() => false),
  touch: async (abs: string): Promise<void> => {
    const now = new Date();
    await fs.utimes(abs, now, now).catch(() => undefined);
  },
};

/**
 * Devuelve el video preparado de un archivo de Drive, tomándolo de lo guardado si ya existe.
 * Lo guardado sirve para cualquier cliente del negocio.
 */
export function prepareDriveVideo(companyId: string, entry: DriveEntry, clipSeconds: number, clipOnly: boolean = false): Promise<PreparedDriveVideo> {
  const loc = driveVideoLocation(companyId, entry.id, entry.size, clipSeconds, clipOnly);
  const running = inFlight.get(loc.rel);
  if (running) return running;
  const job = (async (): Promise<PreparedDriveVideo> => {
    if (await driveVideoDeps.exists(loc.abs)) {
      // Marca de «alguien lo pidió»: la limpieza borra lo que nadie pide en 90 días.
      await driveVideoDeps.touch(loc.abs);
      return { url: loc.url, mode: clipOnly ? "clip" : "full", fromCache: true };
    }
    const t0 = Date.now();
    const { pasos, ...built } = await withSlot(() => driveVideoDeps.build(entry, loc.abs, clipSeconds, clipOnly));
    console.log(
      `[drive-video] preparado company=${companyId} file=${entry.id} modo=${built.mode}${built.seconds ? ` ${built.seconds}s` : ""} peso=${Math.round((entry.size ?? 0) / 1048576)}MB en ${Math.round((Date.now() - t0) / 1000)}s${pasos ? ` (${pasos})` : ""}`,
    );
    return { url: loc.url, ...built, fromCache: false };
  })();
  inFlight.set(loc.rel, job);
  const clear = () => {
    if (inFlight.get(loc.rel) === job) inFlight.delete(loc.rel);
  };
  job.then(clear, clear);
  return job;
}

export interface DriveVideoRequest {
  companyId: string;
  customerId: string;
  conversationId: string;
  entry: DriveEntry;
  clipSeconds: number;
  /** true = siempre el recorte (cliente que aún no compró). */
  clipOnly?: boolean;
  caption?: string;
}

/** `busy` = ya había otro video preparándose para ese chat: este pedido no inició nada. */
export type DriveVideoOutcome = { status: "ready"; video: PreparedDriveVideo } | { status: "pending"; busy?: boolean } | { status: "failed"; error: string };

// Chats con un video preparándose que saldrá solo. Mientras dure, otro pedido del mismo
// chat no inicia otro (pasó en prod: el cliente insistió y le llegaron dos videos).
const pendingChats = new Map<string, number>();

/**
 * Pide el video para un chat. Si está listo dentro de la espera, lo devuelve para adjuntarlo
 * en el mismo turno. Si tarda más, queda preparándose y se envía solo al terminar.
 */
export async function requestDriveVideo(req: DriveVideoRequest, waitMs: number = DRIVE_VIDEO_WAIT_MS): Promise<DriveVideoOutcome> {
  const busyAt = pendingChats.get(req.conversationId);
  if (busyAt && Date.now() - busyAt < DRIVE_VIDEO_LATE_MS) return { status: "pending", busy: true };
  const job = prepareDriveVideo(req.companyId, req.entry, req.clipSeconds, req.clipOnly === true);
  const settled = job.then(
    (video) => ({ status: "ready" as const, video }),
    (err: unknown) => ({ status: "failed" as const, error: err instanceof Error ? err.message : "error" }),
  );
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ status: "pending" }>((resolve) => {
    timer = setTimeout(() => resolve({ status: "pending" }), waitMs);
  });
  const first = await Promise.race([settled, timeout]);
  if (timer) clearTimeout(timer);
  if (first.status === "failed") console.warn(`[drive-video] no se pudo preparar company=${req.companyId} file=${req.entry.id}: ${redact(first.error)}`);
  if (first.status === "pending") {
    const askedAt = Date.now();
    pendingChats.set(req.conversationId, askedAt);
    void settled
      .then((done) => sendWhenReady(req, done, askedAt))
      .catch((err) => console.warn("[drive-video] envío diferido falló:", err instanceof Error ? err.message : err))
      .finally(() => {
        if (pendingChats.get(req.conversationId) === askedAt) pendingChats.delete(req.conversationId);
      });
  }
  return first;
}

/** Envío posterior al turno: el video cuando quedó listo, o el link si no se pudo preparar. */
async function sendWhenReady(req: DriveVideoRequest, done: { status: "ready"; video: PreparedDriveVideo } | { status: "failed"; error: string }, askedAt: number): Promise<void> {
  if (done.status === "failed") console.warn(`[drive-video] no se pudo preparar company=${req.companyId} file=${req.entry.id}: ${redact(done.error)}`);
  if (Date.now() - askedAt > DRIVE_VIDEO_LATE_MS) {
    console.warn(`[drive-video] listo demasiado tarde, no se envía company=${req.companyId} file=${req.entry.id}`);
    return;
  }
  const convo = await prisma.conversation.findFirst({
    where: { id: req.conversationId, companyId: req.companyId },
    select: { channel: true, customer: { select: { phone: true, optOutAt: true } } },
  });
  if (!convo || convo.customer.optOutAt) return;
  const isWeb = convo.channel === "web";
  const sender = isWeb ? outbound.webSender(req.conversationId) : await outbound.senderForChat(req.companyId, req.conversationId, await outbound.loadWhatsappSender(req.companyId));
  if (!sender) return;
  const to = isWeb ? "web" : convo.customer.phone.replace(/\D/g, "");
  if (!to) return;
  const ids = { companyId: req.companyId, customerId: req.customerId, conversationId: req.conversationId };
  const link = driveViewLink(req.entry);
  if (done.status === "ready") {
    await delivery.deliver(sender, to, { kind: "media", mediaUrl: done.video.url, mediaKind: "video", caption: req.caption, fileName: req.entry.name, fallbackLink: link }, ids);
  } else {
    // No se pudo preparar: lo de siempre, el link del archivo.
    await delivery.deliver(sender, to, { kind: "text", text: delivery.fallbackLinkText(link) }, ids);
  }
}

/** Borra los videos preparados que nadie pidió en 90 días. Devuelve cuántos borró. */
export async function purgeOldDriveVideos(now: number = Date.now()): Promise<number> {
  const root = path.resolve(process.cwd(), env.UPLOAD_DIR, "drive-video");
  let removed = 0;
  const companies = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const c of companies) {
    if (!c.isDirectory()) continue;
    const dir = path.join(root, c.name);
    for (const f of await fs.readdir(dir).catch(() => [] as string[])) {
      const abs = path.join(dir, f);
      const st = await fs.stat(abs).catch(() => null);
      if (!st?.isFile()) continue;
      const stale = f.endsWith(".tmp") ? now - st.mtimeMs > 60 * 60_000 : now - st.mtimeMs > KEEP_DAYS * 24 * 60 * 60_000;
      if (stale) {
        await fs.rm(abs, { force: true }).catch(() => undefined);
        removed += 1;
      }
    }
  }
  return removed;
}

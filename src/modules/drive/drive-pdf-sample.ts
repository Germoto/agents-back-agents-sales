/**
 * Muestra recortada de un PDF de la entrega de Drive.
 *
 * A quien aún no compró el producto no se le manda un PDF completo de la entrega (en un
 * pack de cuadernillos cada PDF es parte de lo que se vende). En su lugar sale una muestra
 * con las primeras páginas y la marca «MUESTRA» en cada una, igual que los videos salen
 * recortados. La muestra se prepara una vez, se guarda y la reutilizan todos los clientes
 * del negocio.
 *
 * No usa programas externos ni IA: copia páginas con pdf-lib.
 */

import fs from "fs/promises";
import path from "path";
import { PDFDocument, StandardFonts, degrees, rgb } from "pdf-lib";
import { env } from "../../config/env";
import type { DriveEntry } from "../../lib/google-drive";
import { driveAccessToken } from "../../lib/google-service-account";

/** Tope de peso del PDF de origen. Más pesado: no se prepara muestra. */
export const PDF_SAMPLE_MAX_SOURCE_BYTES = 50 * 1024 * 1024;
/** Páginas de la muestra, como máximo. */
export const PDF_SAMPLE_MAX_PAGES = 3;
/** Espera dentro del turno. Si no alcanza, sale el reemplazo y la muestra queda lista para la próxima. */
export const PDF_SAMPLE_WAIT_MS = 20_000;
const WATERMARK = "MUESTRA";
const KEEP_DAYS = 90;
const ROOT = "drive-pdf-sample";

/**
 * Cuántas páginas lleva la muestra: hasta 3 y nunca más de la mitad del archivo (uno de
 * 4 da 2, uno de 2 da 1). Un PDF de una página no tiene muestra: sería el archivo entero. Puro.
 */
export function samplePageCount(total: number): number {
  if (!Number.isFinite(total) || total < 2) return 0;
  return Math.min(PDF_SAMPLE_MAX_PAGES, Math.floor(total / 2));
}

/**
 * Arma la muestra a partir de los bytes del PDF: primeras páginas + marca de agua.
 * Devuelve null si el PDF no da para una muestra (una sola página). Lanza si el PDF está
 * protegido o dañado.
 */
export async function buildPdfSample(source: Uint8Array): Promise<{ bytes: Uint8Array; pages: number; total: number } | null> {
  const src = await PDFDocument.load(source, { updateMetadata: false });
  const total = src.getPageCount();
  const pages = samplePageCount(total);
  if (!pages) return null;
  const out = await PDFDocument.create();
  const copied = await out.copyPages(
    src,
    Array.from({ length: pages }, (_, i) => i),
  );
  const font = await out.embedFont(StandardFonts.HelveticaBold);
  const angle = Math.PI / 4;
  for (const page of copied) {
    out.addPage(page);
    const { width, height } = page.getSize();
    // La palabra cruza la página en diagonal, centrada.
    const size = Math.max(24, Math.min(width, height) / 5);
    const textWidth = font.widthOfTextAtSize(WATERMARK, size);
    page.drawText(WATERMARK, {
      x: width / 2 - (textWidth / 2) * Math.cos(angle) + (size / 3) * Math.sin(angle),
      y: height / 2 - (textWidth / 2) * Math.sin(angle) - (size / 3) * Math.cos(angle),
      size,
      font,
      color: rgb(0.55, 0.55, 0.55),
      opacity: 0.38,
      rotate: degrees(45),
    });
  }
  return { bytes: await out.save(), pages, total };
}

function safeId(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80) || "x";
}

/**
 * Dónde vive la muestra preparada. La clave lleva el peso del original: si el archivo se
 * reemplaza en Drive, cambia y se prepara de nuevo.
 */
export function drivePdfSampleLocation(companyId: string, fileId: string, size: number | null): { rel: string; abs: string; url: string } {
  const rel = path.posix.join(ROOT, safeId(companyId), `${safeId(fileId)}-${size ?? 0}.pdf`);
  return {
    rel,
    abs: path.resolve(process.cwd(), env.UPLOAD_DIR, rel),
    url: `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/uploads/${rel}`,
  };
}

/** Descarga el PDF de Drive (cuenta de servicio si hay; si no, la API key). */
async function downloadDrivePdf(fileId: string): Promise<Uint8Array> {
  const base = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
  const token = await driveAccessToken();
  const key = env.GOOGLE_DRIVE_API_KEY?.trim() ?? "";
  const res = await fetch(token ? base : `${base}&key=${encodeURIComponent(key)}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Drive ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > PDF_SAMPLE_MAX_SOURCE_BYTES) throw new Error("pesa más del tope");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > PDF_SAMPLE_MAX_SOURCE_BYTES) throw new Error("pesa más del tope");
  return bytes;
}

/** Puntos de entrada reemplazables en las pruebas. */
export const drivePdfDeps = { download: downloadDrivePdf };

export type PdfSampleOutcome = { ok: true; url: string; pages: number; total: number | null } | { ok: false; motivo: string };

const inFlight = new Map<string, Promise<PdfSampleOutcome>>();
const pagesByFile = new Map<string, number>();

async function prepare(companyId: string, entry: Pick<DriveEntry, "id" | "size">): Promise<PdfSampleOutcome> {
  const loc = drivePdfSampleLocation(companyId, entry.id, entry.size);
  const existing = await fs.stat(loc.abs).catch(() => null);
  if (existing?.isFile() && existing.size > 0) {
    // Se marca como usada para que la limpieza no la borre mientras se siga pidiendo.
    const now = new Date();
    await fs.utimes(loc.abs, now, now).catch(() => undefined);
    // Las páginas se leen del archivo una sola vez por proceso.
    let pages = pagesByFile.get(loc.abs);
    if (pages == null) {
      pages = await fs
        .readFile(loc.abs)
        .then((b) => PDFDocument.load(b, { updateMetadata: false }))
        .then((d) => d.getPageCount())
        .catch(() => PDF_SAMPLE_MAX_PAGES);
      pagesByFile.set(loc.abs, pages);
    }
    return { ok: true, url: loc.url, pages, total: null };
  }
  if (entry.size != null && entry.size > PDF_SAMPLE_MAX_SOURCE_BYTES) return { ok: false, motivo: "pesa más del tope" };
  try {
    const source = await drivePdfDeps.download(entry.id);
    const sample = await buildPdfSample(source);
    if (!sample) return { ok: false, motivo: "una sola página" };
    await fs.mkdir(path.dirname(loc.abs), { recursive: true });
    const tmp = `${loc.abs}.tmp`;
    await fs.writeFile(tmp, sample.bytes);
    await fs.rename(tmp, loc.abs);
    pagesByFile.set(loc.abs, sample.pages);
    return { ok: true, url: loc.url, pages: sample.pages, total: sample.total };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "error";
    return { ok: false, motivo: /encrypt/i.test(msg) ? "PDF protegido" : msg.slice(0, 120) };
  }
}

/**
 * Muestra recortada lista para enviar, o el motivo por el que no se pudo. Dos pedidos del
 * mismo archivo a la vez comparten la preparación. Pasado `waitMs` responde que no alcanzó,
 * pero la preparación sigue y queda guardada para el siguiente pedido. Nunca lanza.
 */
export async function prepareDrivePdfSample(companyId: string, entry: Pick<DriveEntry, "id" | "size">, waitMs: number = PDF_SAMPLE_WAIT_MS): Promise<PdfSampleOutcome> {
  const key = `${companyId}:${entry.id}:${entry.size ?? 0}`;
  let job = inFlight.get(key);
  if (!job) {
    job = prepare(companyId, entry)
      .catch((err): PdfSampleOutcome => ({ ok: false, motivo: err instanceof Error ? err.message.slice(0, 120) : "error" }))
      .finally(() => inFlight.delete(key));
    inFlight.set(key, job);
  }
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<PdfSampleOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, motivo: "tardó demasiado" }), waitMs);
  });
  try {
    return await Promise.race([job, late]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Borra las muestras que nadie pidió en 90 días. Devuelve cuántas borró. */
export async function purgeOldDrivePdfSamples(now: number = Date.now()): Promise<number> {
  const root = path.resolve(process.cwd(), env.UPLOAD_DIR, ROOT);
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

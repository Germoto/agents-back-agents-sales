/**
 * Biblioteca de productos: piezas PURAS (sin base de datos ni disco).
 * Resumen de vitrina, lectura tolerante del manifiesto, control de turnos.
 */

/** Único rubro con acceso a la biblioteca en esta fase. */
export const LIBRARY_VERTICAL = "INFOPRODUCT";
/** Por encima de este peso la consola avisa antes de publicar. */
export const HEAVY_PRODUCT_BYTES = 300 * 1024 * 1024;
/** Importaciones simultáneas en todo el servidor (las demás esperan su turno). */
export const MAX_PARALLEL_INSTALLS = 2;

export interface LibraryMediaEntry {
  /** Nombre del archivo dentro de la carpeta de la copia. */
  file: string;
  size: number;
}

export interface LibraryManifest {
  product: Record<string, unknown>;
  /** URL de la copia (la que aparece dentro de `product`) → archivo en disco. */
  media: Record<string, LibraryMediaEntry>;
}

/** Lee el manifiesto guardado tolerando basura. */
export function asManifest(raw: unknown): LibraryManifest {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const product = (o.product && typeof o.product === "object" && !Array.isArray(o.product) ? o.product : {}) as Record<string, unknown>;
  const media: Record<string, LibraryMediaEntry> = {};
  if (o.media && typeof o.media === "object" && !Array.isArray(o.media)) {
    for (const [url, v] of Object.entries(o.media as Record<string, unknown>)) {
      const e = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
      // El nombre de archivo nunca lleva rutas: evita salir de la carpeta de la copia.
      if (typeof e.file === "string" && /^[a-zA-Z0-9-]+\.[a-zA-Z0-9]{1,10}$/.test(e.file)) {
        media[url] = { file: e.file, size: Number(e.size) || 0 };
      }
    }
  }
  return { product, media };
}

export interface LibrarySummary {
  archivos: number;
  preguntas: number;
  objeciones: number;
  beneficios: number;
  pasosRecordatorio: number;
  mensajesEntrega: number;
  tieneFicha: boolean;
  tieneEntrega: boolean;
  /** Archivos privados del original que NO viajaron. */
  privadosOmitidos: number;
  /** Multimedia del original que ya no estaba en disco. */
  multimediaFaltante: number;
}

const len = (v: unknown): number => (Array.isArray(v) ? v.length : 0);

/** Cuenta los pasos de recordatorio de un reminderConfig ({ tipo: { steps: [...] } }). */
export function countReminderSteps(reminderConfig: unknown): number {
  if (!reminderConfig || typeof reminderConfig !== "object" || Array.isArray(reminderConfig)) return 0;
  let n = 0;
  for (const v of Object.values(reminderConfig as Record<string, unknown>)) {
    const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
    if (o.enabled === false) continue;
    n += len(o.steps);
  }
  return n;
}

/** Resumen de la copia para la vitrina (lo que el negocio ve antes de agregar). */
export function summarizeProduct(product: Record<string, unknown>, extra: { privadosOmitidos?: number; multimediaFaltante?: number } = {}): LibrarySummary {
  const dd = (product.digitalDelivery && typeof product.digitalDelivery === "object" ? product.digitalDelivery : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return {
    archivos: len(product.files),
    preguntas: len(product.faqs),
    objeciones: len(product.objections),
    beneficios: len(product.benefits),
    pasosRecordatorio: countReminderSteps(product.reminderConfig),
    mensajesEntrega: len(dd.followupMessages),
    tieneFicha: Boolean(text(product.presentationMessage) || text(product.presentationMessageMediaUrl)),
    tieneEntrega: Boolean(text(dd.link) || text(dd.instructions)),
    privadosOmitidos: extra.privadosOmitidos ?? 0,
    multimediaFaltante: extra.multimediaFaltante ?? 0,
  };
}

/** Lee un resumen guardado tolerando basura (para listados). */
export function asSummary(raw: unknown): LibrarySummary {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const n = (k: string) => Number(o[k]) || 0;
  return {
    archivos: n("archivos"),
    preguntas: n("preguntas"),
    objeciones: n("objeciones"),
    beneficios: n("beneficios"),
    pasosRecordatorio: n("pasosRecordatorio"),
    mensajesEntrega: n("mensajesEntrega"),
    tieneFicha: o.tieneFicha === true,
    tieneEntrega: o.tieneEntrega === true,
    privadosOmitidos: n("privadosOmitidos"),
    multimediaFaltante: n("multimediaFaltante"),
  };
}

/** Quita de la copia lo que identifica al negocio de origen. */
export function stripSourceIdentity(product: Record<string, unknown>): Record<string, unknown> {
  const { id: _id, companyId: _companyId, whatsappGroupConfig: _groups, offerActive: _offer, ...rest } = product;
  return rest;
}

/**
 * Turnos de importación: una a la vez por negocio y un tope global. `run` rechaza con
 * `busy` si ese negocio ya tiene una en curso; si el tope global está lleno, espera.
 */
export function createInstallGate(maxParallel = MAX_PARALLEL_INSTALLS) {
  const byCompany = new Set<string>();
  const waiters: Array<() => void> = [];
  let active = 0;
  const acquire = async () => {
    if (active >= maxParallel) await new Promise<void>((resolve) => waiters.push(resolve));
    else active++;
  };
  const release = () => {
    const next = waiters.shift();
    // El turno pasa directo al que espera (active no baja), así nadie se cuela.
    if (next) next();
    else active--;
  };
  return {
    isBusy: (companyId: string) => byCompany.has(companyId),
    async run<T>(companyId: string, busy: () => Error, fn: () => Promise<T>): Promise<T> {
      if (byCompany.has(companyId)) throw busy();
      byCompany.add(companyId);
      try {
        await acquire();
        try {
          return await fn();
        } finally {
          release();
        }
      } finally {
        byCompany.delete(companyId);
      }
    },
  };
}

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

// ---------------------------------------------------------------------------
// Visibilidad por negocio
// ---------------------------------------------------------------------------

export const VISIBILITY_MODES = ["ALL", "ONLY", "EXCEPT"] as const;
export type VisibilityMode = (typeof VISIBILITY_MODES)[number];

/**
 * ¿Este negocio ve el producto en su galería? El negocio de ORIGEN nunca lo ve: ya lo
 * tiene, y mostrárselo (aunque sea como «Ya lo tienes») le diría de dónde salió.
 */
export function isVisibleTo(lib: { visibility: string; sourceCompanyId: string | null; companyIds: string[] }, companyId: string): boolean {
  if (lib.sourceCompanyId && lib.sourceCompanyId === companyId) return false;
  if (lib.visibility === "ONLY") return lib.companyIds.includes(companyId);
  if (lib.visibility === "EXCEPT") return !lib.companyIds.includes(companyId);
  return true;
}

// ---------------------------------------------------------------------------
// Aviso al negocio y detector de datos del origen
// ---------------------------------------------------------------------------

/** Aviso corto que ve el negocio antes y después de agregar un producto. No menciona el origen. */
export const PERSONAL_DATA_NOTICE = "Este producto puede traer datos de pago o de contacto que no son tuyos, en los textos, banners o videos. Cámbialos por los tuyos.";
export const PERSONAL_DATA_STEP = "Cambia los datos de pago y de contacto por los tuyos (textos, banners y videos).";

/** Pasos que le faltan al negocio tras agregar un producto. */
export const NEXT_STEPS = [PERSONAL_DATA_STEP, "Revisa el precio.", "Revisa el mensaje y el enlace de entrega.", "Activa el producto."];

export interface SourceIdentity {
  /** Nombre del negocio de origen y de los titulares de sus métodos de pago. */
  names: string[];
  /** Teléfonos y números de pago del origen (cualquier formato). */
  numbers: string[];
}

export interface SourceLeak {
  /** Lo que se encontró: un nombre, un número o «enlace de WhatsApp». */
  dato: string;
  /** Campos de la copia donde aparece. */
  campos: string[];
}

const FIELD_LABEL: Record<string, string> = {
  name: "Nombre",
  shortDescription: "Descripción corta",
  fullDescription: "Descripción",
  presentationMessage: "Ficha de presentación",
  presentationFollowups: "Mensajes de presentación",
  digitalDelivery: "Entrega",
  reminderConfig: "Recordatorios",
  faqs: "Preguntas frecuentes",
  objections: "Objeciones",
  benefits: "Beneficios",
  includes: "Incluye",
  bonuses: "Bonos",
  support: "Soporte",
  deliveryMethod: "Forma de entrega",
  attributes: "Atributos",
  files: "Archivos",
  aliases: "Alias",
};

const fold = (v: string) => v.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const digits = (v: string) => v.replace(/\D/g, "");

/**
 * Busca en los TEXTOS de la copia datos que delaten al negocio de origen: su nombre, sus
 * teléfonos o números de pago, y enlaces de WhatsApp. No mira dentro de imágenes ni videos.
 */
export function findSourceLeaks(product: Record<string, unknown>, source: SourceIdentity): SourceLeak[] {
  const names = [...new Set(source.names.map((n) => n.trim()).filter((n) => n.length >= 4))];
  // Últimos 9 dígitos: el mismo número con o sin código de país.
  const numbers = [...new Set(source.numbers.map((n) => digits(n).slice(-9)).filter((n) => n.length >= 7))];
  const found = new Map<string, Set<string>>();
  const hit = (dato: string, campo: string) => {
    if (!found.has(dato)) found.set(dato, new Set());
    found.get(dato)!.add(campo);
  };
  const walk = (value: unknown, campo: string) => {
    if (typeof value === "string") {
      // Las URLs de multimedia propias no cuentan como texto.
      if (/^https?:\/\/\S+\/uploads\//.test(value)) return;
      const text = fold(value);
      const nums = digits(value);
      for (const n of names) if (text.includes(fold(n))) hit(n, campo);
      for (const n of numbers) if (nums.includes(n)) hit(n, campo);
      if (/wa\.me\/|api\.whatsapp\.com\/send|chat\.whatsapp\.com\//i.test(value)) hit("enlace de WhatsApp", campo);
      return;
    }
    if (Array.isArray(value)) return value.forEach((v) => walk(v, campo));
    if (value && typeof value === "object") for (const v of Object.values(value as Record<string, unknown>)) walk(v, campo);
  };
  for (const [key, value] of Object.entries(product)) {
    if (key === "slug") continue;
    walk(value, FIELD_LABEL[key] ?? key);
  }
  return [...found.entries()].map(([dato, campos]) => ({ dato, campos: [...campos] }));
}

/** Lee los avisos guardados en el resumen (solo los usa la consola). */
export function asLeaks(rawSummary: unknown): SourceLeak[] {
  const o = (rawSummary && typeof rawSummary === "object" ? rawSummary : {}) as Record<string, unknown>;
  if (!Array.isArray(o.datosDelOrigen)) return [];
  return (o.datosDelOrigen as unknown[]).flatMap((r) => {
    const e = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
    if (typeof e.dato !== "string" || !Array.isArray(e.campos)) return [];
    return [{ dato: e.dato, campos: (e.campos as unknown[]).filter((c): c is string => typeof c === "string") }];
  });
}

// ---------------------------------------------------------------------------
// Capa comercial (precios en soles: los créditos de la plataforma son en S/)
// ---------------------------------------------------------------------------

export interface PriceFields {
  access: string;
  pricePen: unknown;
  offerPricePen: unknown;
  offerEndsAt: Date | null;
}

const money = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
};

/**
 * Precio vigente de un producto. Gratis si `access` no es PAID o no tiene precio.
 * La oferta vale si es menor al precio y no venció (sin fecha de fin = sin vencimiento).
 */
export function currentPrice(lib: PriceFields, now = new Date()): { price: number; regular: number | null; offerEndsAt: Date | null } {
  const base = lib.access === "PAID" ? money(lib.pricePen) : 0;
  if (!base) return { price: 0, regular: null, offerEndsAt: null };
  const offer = money(lib.offerPricePen);
  const live = offer > 0 && offer < base && (!lib.offerEndsAt || lib.offerEndsAt.getTime() > now.getTime());
  return live ? { price: offer, regular: base, offerEndsAt: lib.offerEndsAt } : { price: base, regular: null, offerEndsAt: null };
}

/** Cómo accede un negocio a un producto. */
export type AccessKind = "gratis" | "comprado" | "incluido" | "pago";

/**
 * - gratis: no cuesta.
 * - comprado: ya lo desbloqueó (compra, cupón o regalo): no vuelve a pagar.
 * - incluido: viene con su plan vigente.
 * - pago: hay que comprarlo con créditos o canjear un cupón.
 */
export function accessKind(lib: PriceFields & { includedPlanIds: string[] }, ctx: { owned: boolean; planId: string | null }, now = new Date()): AccessKind {
  if (ctx.owned) return "comprado";
  if (!currentPrice(lib, now).price) return "gratis";
  if (ctx.planId && lib.includedPlanIds.includes(ctx.planId)) return "incluido";
  return "pago";
}

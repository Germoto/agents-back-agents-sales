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

// ---------------------------------------------------------------------------
// Entrega retenida en cuentas de prueba
// ---------------------------------------------------------------------------

/** completa = llega todo; sin_entrega = llega con plantilla y se completa después. */
export type DeliveryMode = "completa" | "sin_entrega";

/**
 * Un producto GRATUITO llega sin la entrega a una cuenta en prueba. Con plan pagado, ya
 * comprado o incluido en su plan llega completo. Los de pago no cambian: se paga primero.
 */
export function deliveryMode(tipo: AccessKind, paidPlan: boolean): DeliveryMode {
  return tipo === "gratis" && !paidPlan ? "sin_entrega" : "completa";
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const list = (v: unknown): Rec[] => (Array.isArray(v) ? v.map(rec) : []);

/** Archivos que parecen «de entrega»: los que van en el correo y los documentos (PDF, zip…). */
export function guessHeldFiles(files: unknown): string[] {
  return [...new Set(list(files).filter((f) => f.sendByEmail === true || f.type === "PDF" || f.type === "OTHER").map((f) => str(f.originalName)).filter(Boolean))];
}

/** Lista guardada por el superadmin (null = regla automática). */
export function heldFileNames(product: Rec, saved: unknown): string[] {
  return Array.isArray(saved) ? saved.filter((n): n is string => typeof n === "string") : guessHeldFiles(product.files);
}

export interface DeliveryTemplate {
  instructions: string;
  followups: string[];
}

/** Mensajes de ejemplo que ocupan el lugar de la entrega real. */
export function deliveryTemplate(name: string, followupCount: number): DeliveryTemplate {
  const n = Math.max(0, Math.min(followupCount, 20));
  return {
    instructions: `¡Gracias por tu compra! Aquí tienes tu acceso a ${name}: [AQUÍ VA TU ENLACE DE ENTREGA]. Este es un mensaje de ejemplo.`,
    followups: Array.from({ length: n }, (_, i) => `Mensaje adicional de ejemplo (${i + 1} de ${n}): aquí puedes enviar una guía, un bono o las instrucciones de uso.`),
  };
}

export function asDeliveryTemplate(raw: unknown): DeliveryTemplate {
  const o = rec(raw);
  return { instructions: str(o.instructions), followups: Array.isArray(o.followups) ? o.followups.filter((f): f is string => typeof f === "string") : [] };
}

/** Mensajes adicionales reales de una entrega (lista nueva o el mensaje único heredado). */
function realFollowups(dd: Rec): Rec[] {
  const arr = list(dd.followupMessages).filter((m) => str(m.message).trim() || str(m.mediaUrl).trim());
  if (arr.length) return arr;
  return str(dd.followupMessage).trim() || str(dd.followupMediaUrl).trim() ? [{ message: str(dd.followupMessage), mediaUrl: str(dd.followupMediaUrl), mediaType: str(dd.followupMediaType) }] : [];
}

/**
 * Quita la entrega de un producto de la biblioteca y pone la plantilla en su lugar.
 * No toca el original: devuelve una copia. Sin sección de entrega, solo retira los archivos.
 */
export function splitDelivery(product: Rec, held: string[], name: string): { product: Rec; template: DeliveryTemplate; archivosRetenidos: number } {
  const heldSet = new Set(held);
  const files = list(product.files);
  const kept = files.filter((f) => !heldSet.has(str(f.originalName)));
  const dd = product.digitalDelivery ? rec(product.digitalDelivery) : null;
  const template = deliveryTemplate(name, dd ? realFollowups(dd).length : 0);
  const out: Rec = { ...product, files: kept };
  if (dd) {
    out.digitalDelivery = {
      ...dd,
      link: "",
      instructions: template.instructions,
      followupMessages: template.followups.map((message) => ({ message, mediaUrl: "", mediaType: "" })),
      followupMessage: "",
      followupMediaUrl: "",
      followupMediaType: "",
      crossSellProductId: null,
      crossSellPitch: "",
      crossSellPitchMediaUrl: "",
      crossSellPitchMediaType: "",
      emailSubject: null,
      emailBody: null,
    };
  }
  return { product: out, template, archivosRetenidos: files.length - kept.length };
}

export interface DeliveryMerge {
  /** Campos de la entrega a escribir (solo los que se rellenan). */
  delivery: Rec;
  /** Archivos de entrega que faltan en el producto del negocio. */
  files: Rec[];
  /** Lo que no se tocó porque el negocio lo había cambiado. */
  respetados: string[];
  enlace: boolean;
  mensajes: number;
}

/**
 * Completa la entrega respetando lo que el negocio ya escribió: solo rellena lo que sigue
 * vacío o igual a la plantilla. `real` es la entrega de la biblioteca con sus URLs ya
 * apuntando a la copia del negocio.
 */
export function mergeDelivery(current: { digitalDelivery: unknown; files: unknown }, template: DeliveryTemplate, real: { digitalDelivery: unknown; files: unknown }, held: string[]): DeliveryMerge {
  const cur = rec(current.digitalDelivery);
  const dd = rec(real.digitalDelivery);
  const delivery: Rec = {};
  const respetados: string[] = [];
  let enlace = false;
  let mensajes = 0;

  const realLink = str(dd.link).trim();
  if (realLink) {
    if (!str(cur.link).trim()) {
      delivery.link = realLink;
      enlace = true;
    } else if (str(cur.link).trim() !== realLink) respetados.push("Enlace de entrega");
  }

  const curText = str(cur.instructions).trim();
  if (!curText || curText === template.instructions.trim()) {
    if (str(dd.instructions).trim()) delivery.instructions = str(dd.instructions);
  } else if (curText !== str(dd.instructions).trim()) respetados.push("Mensaje de entrega");

  const reals = realFollowups(dd);
  const curList = list(cur.followupMessages).filter((m) => str(m.message).trim() || str(m.mediaUrl).trim());
  const untouched = curList.length === template.followups.length && curList.every((m, i) => str(m.message).trim() === template.followups[i].trim() && !str(m.mediaUrl).trim());
  if (reals.length) {
    if (untouched || !curList.length) {
      delivery.followupMessages = reals.map((m) => ({ message: str(m.message), mediaUrl: str(m.mediaUrl), mediaType: str(m.mediaType) }));
      mensajes = reals.length;
    } else if (curList.length !== reals.length || curList.some((m, i) => str(m.message).trim() !== str(reals[i].message).trim())) respetados.push("Mensajes adicionales");
  } else if (untouched && curList.length) delivery.followupMessages = [];

  if (!str(cur.emailSubject).trim() && str(dd.emailSubject).trim()) delivery.emailSubject = str(dd.emailSubject);
  if (!str(cur.emailBody).trim() && str(dd.emailBody).trim()) delivery.emailBody = str(dd.emailBody);

  // Archivos: los de entrega que el negocio aún no tiene (mismo nombre y peso = ya está).
  const heldSet = new Set(held);
  const have = new Set(list(current.files).map((f) => `${str(f.originalName)}|${Number(f.size) || 0}`));
  const files = list(real.files).filter((f) => heldSet.has(str(f.originalName)) && !have.has(`${str(f.originalName)}|${Number(f.size) || 0}`));
  return { delivery, files, respetados, enlace, mensajes };
}

const DOWNLOAD_HOST_RE = /(drive\.google\.com|docs\.google\.com|mega\.nz|mega\.co\.nz|dropbox\.com|mediafire\.com|wetransfer\.com|we\.tl|1drv\.ms|onedrive\.live\.com|terabox\.com|t\.me\/|hotmart\.com|bit\.ly|cutt\.ly|tinyurl\.com)/i;

/**
 * Campos FUERA de la sección Entrega que traen enlaces de descarga: ahí la entrega no se
 * retiene, así que la consola avisa para moverlos en el negocio de origen.
 */
export function findLooseDownloadLinks(product: Rec): string[] {
  const campos = new Set<string>();
  const walk = (value: unknown, campo: string) => {
    if (typeof value === "string") {
      if (DOWNLOAD_HOST_RE.test(value)) campos.add(campo);
      return;
    }
    if (Array.isArray(value)) return value.forEach((v) => walk(v, campo));
    if (value && typeof value === "object") for (const v of Object.values(value as Rec)) walk(v, campo);
  };
  for (const [key, value] of Object.entries(product)) {
    if (key === "digitalDelivery" || key === "files" || key === "slug") continue;
    walk(value, FIELD_LABEL[key] ?? key);
  }
  return [...campos];
}

export const PARTIAL_NOTICE = "Estás en prueba: este producto se importa sin la entrega (enlace, mensajes y archivos de entrega). Llega con una plantilla de ejemplo y se completa sola al activar tu plan.";
export const PARTIAL_STEP = "Activa tu plan para recibir la entrega completa. Mientras tanto trae un mensaje de ejemplo.";
/** Pasos tras agregar sin la entrega: el de revisar la entrega cambia por el de activar el plan. */
export const NEXT_STEPS_PARTIAL = [PERSONAL_DATA_STEP, "Revisa el precio.", PARTIAL_STEP, "Activa el producto."];

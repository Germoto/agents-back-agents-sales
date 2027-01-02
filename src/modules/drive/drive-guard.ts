/**
 * Guarda de sistema (pedido del dueño, 2-nov-2026): un cliente que NO compró el
 * producto no recibe links de CARPETAS de la entrega de Drive, aunque el modelo
 * intente mandarlos. Excepción: las carpetas que el dueño puso como muestra en la
 * ficha (presentación, mensajes adicionales, descripciones de archivos, FAQs,
 * objeciones y recordatorios del producto).
 *
 * Documentos (2-ene-2027): a quien no compró tampoco le llega un DOCUMENTO de la entrega
 * completo. De un PDF sale solo una muestra recortada (drive-pdf-sample); Word, Excel, zip
 * y demás no salen. Audio, imagen y video no se tocan aquí.
 */

import { deliveryDriveRefs, extractDriveRefs, driveFileKind } from "../../lib/google-drive";
import { getIndex } from "./drive-index.service";

export const FOLDER_URL_RE = /https?:\/\/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/([A-Za-z0-9_-]{10,})[^\s)]*/g;

type GuardProduct = {
  id: string;
  slug?: string | null;
  productType?: string | null;
  digitalDelivery?: { instructions?: string | null; followupMessages?: Array<{ message?: string | null }> | null } | null;
  presentationMessage?: string | null;
  presentationFollowups?: Array<{ message?: string | null }> | null;
  files?: Array<{ description?: string | null }> | null;
  faqs?: Array<{ question?: string | null; answer?: string | null }> | null;
  objections?: Array<{ question?: string | null; answer?: string | null }> | null;
  reminderConfig?: Record<string, unknown> | null;
};

type GuardState = { purchasedProductIds?: string[]; status?: string; selectedProductId?: string | null };

/** ¿El cliente ya compró el producto? (comprobantes aprobados; fallback al estado legado). */
export function drivePurchased(state: GuardState, product: { id: string; slug?: string | null }): boolean {
  const purchased = Array.isArray(state.purchasedProductIds) ? state.purchasedProductIds : [];
  if (purchased.includes(product.id) || (product.slug && purchased.includes(product.slug))) return true;
  return !purchased.length && state.status === "ENTREGADO" && (state.selectedProductId === product.id || state.selectedProductId === product.slug);
}

function reminderTexts(cfg: Record<string, unknown> | null | undefined): string[] {
  if (!cfg) return [];
  const out: string[] = [];
  for (const key of ["abandonedCart", "leftOnRead"]) {
    const seq = cfg[key] as { steps?: Array<{ message?: string; extraMessages?: Array<{ message?: string }> }> } | undefined;
    for (const st of seq?.steps ?? []) {
      if (st?.message) out.push(st.message);
      // Mensajes adicionales del paso: también pueden traer la carpeta de muestra.
      if (Array.isArray(st?.extraMessages)) for (const m of st.extraMessages) if (m?.message) out.push(m.message);
    }
  }
  return out;
}

/** Carpetas que el dueño comparte como muestra en la ficha del producto (siempre permitidas). */
export function allowedFolderIds(product: GuardProduct): Set<string> {
  const texts: string[] = [
    product.presentationMessage ?? "",
    ...(product.presentationFollowups ?? []).map((f) => f?.message ?? ""),
    ...(product.files ?? []).map((f) => f?.description ?? ""),
    ...(product.faqs ?? []).flatMap((f) => [f?.question ?? "", f?.answer ?? ""]),
    ...(product.objections ?? []).flatMap((o) => [o?.question ?? "", o?.answer ?? ""]),
    ...reminderTexts(product.reminderConfig),
  ];
  const out = new Set<string>();
  for (const t of texts) for (const r of extractDriveRefs(t)) if (r.kind === "folder") out.add(r.id);
  return out;
}

/** Carpetas de la ENTREGA (nivel 0 + docs expandidos + todas las indexadas) menos las permitidas. */
export function blockedFolderIds(product: GuardProduct): Set<string> {
  const out = new Set<string>();
  for (const r of deliveryDriveRefs(product.digitalDelivery)) if (r.kind === "folder") out.add(r.id);
  const idx = getIndex(product.id);
  if (idx) {
    for (const r of idx.rootRefs) if (r.kind === "folder") out.add(r.id);
    for (const e of idx.entries) if (e.isFolder) out.add(e.id);
  }
  for (const id of allowedFolderIds(product)) out.delete(id);
  return out;
}

/** Unión de carpetas bloqueadas de todos los productos digitales que el cliente NO compró. */
export function blockedFolderIdsFor(products: GuardProduct[], state: GuardState): Set<string> {
  const out = new Set<string>();
  // Carpetas de lo que el cliente SÍ compró: nunca se bloquean, aunque otro producto
  // que no compró las comparta (p. ej. «Pack de Salsa» y «Megapack» con la misma entrega).
  const owned = new Set<string>();
  for (const p of products) {
    if (p.productType && p.productType !== "digital") continue;
    const target = drivePurchased(state, p) ? owned : out;
    for (const id of blockedFolderIds(p)) target.add(id);
  }
  for (const id of owned) out.delete(id);
  return out;
}

/**
 * Quita del texto las URLs de carpetas bloqueadas. Si una línea solo contenía el
 * link (con viñeta/puntuación), se elimina la línea entera.
 */
export function stripBlockedFolderLinks(text: string, blocked: Set<string>): { text: string; removed: number } {
  if (!text || !blocked.size || !text.includes("drive.google.com")) return { text, removed: 0 };
  let removed = 0;
  const lines = text.split("\n").map((line) => {
    const cleaned = line.replace(FOLDER_URL_RE, (m, id: string) => {
      if (!blocked.has(id)) return m;
      removed++;
      return "";
    });
    if (cleaned === line) return line;
    // Línea que quedó vacía o solo con viñeta/puntuación → fuera.
    return /^[\s•·\-*👉👇⬇️:.,;()\[\]]*$/u.test(cleaned) ? null : cleaned.replace(/[ \t]+$/g, "");
  });
  const out = lines
    .filter((l): l is string => l !== null)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text: out, removed };
}

// ---------------------------------------------------------------------------
// Documentos de la entrega a quien no compró
// ---------------------------------------------------------------------------

/** "pdf" = sale solo como muestra recortada; "otro" = no sale (Word, Excel, zip, rar…). */
export type DeliveryDocKind = "pdf" | "otro";

type DocEntry = { id: string; name: string; mimeType: string; isFolder: boolean; parentId?: string | null };

/** ¿Es un documento? null para carpetas, audio, imagen y video. Puro. */
export function deliveryDocKind(entry: Pick<DocEntry, "name" | "mimeType" | "isFolder">): DeliveryDocKind | null {
  const kind = driveFileKind(entry);
  if (kind === "pdf") return "pdf";
  return kind === "documento" || kind === "otro" ? "otro" : null;
}

const DOC_URL_RE =
  /https?:\/\/(?:drive|docs)\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:[\w=&]*?&)?id=|(?:document|spreadsheets|presentation)\/d\/)([A-Za-z0-9_-]{10,})[^\s)>\]]*/g;

/** Ids de archivos y documentos de Drive enlazados en el texto, sin repetir. Puro. */
export function driveDocIdsIn(text: string | null | undefined): string[] {
  if (!text || !text.includes("google.com")) return [];
  const ids: string[] = [];
  for (const m of text.matchAll(DOC_URL_RE)) if (!ids.includes(m[1])) ids.push(m[1]);
  return ids;
}

/** Archivos que el dueño enlazó él mismo en la ficha (muestras sueltas): siempre permitidos. */
function allowedFileIds(product: GuardProduct): Set<string> {
  const texts: string[] = [
    product.presentationMessage ?? "",
    ...(product.presentationFollowups ?? []).map((f) => f?.message ?? ""),
    ...(product.files ?? []).map((f) => f?.description ?? ""),
    ...(product.faqs ?? []).flatMap((f) => [f?.question ?? "", f?.answer ?? ""]),
    ...(product.objections ?? []).flatMap((o) => [o?.question ?? "", o?.answer ?? ""]),
    ...reminderTexts(product.reminderConfig),
  ];
  return new Set(texts.flatMap((t) => driveDocIdsIn(t)));
}

/**
 * ¿Este documento de la entrega está vedado para quien no compró? Devuelve su tipo, o null
 * si puede salir completo: el cliente ya compró ESTE producto, no es un documento, el dueño
 * lo enlazó en la ficha o está dentro de una carpeta de muestra de la ficha. Si no se conoce
 * la carpeta del archivo se trata como de la entrega.
 */
export function documentLocked(product: GuardProduct, entry: DocEntry, purchased: boolean): DeliveryDocKind | null {
  if (purchased) return null;
  const kind = deliveryDocKind(entry);
  if (!kind) return null;
  if (allowedFileIds(product).has(entry.id)) return null;
  const allowed = allowedFolderIds(product);
  if (allowed.size) {
    const idx = getIndex(product.id);
    let parent: string | null | undefined = idx?.byId.get(entry.id)?.parentId ?? entry.parentId;
    for (let hops = 0; parent && hops < 30; hops++) {
      if (allowed.has(parent)) return null;
      parent = idx?.byId.get(parent)?.parentId;
    }
  }
  return kind;
}

/**
 * De los ids dados, los que son documentos vedados: están en la entrega de un producto
 * digital que el cliente NO compró y no en la de uno que sí compró. Un id que no está en
 * ninguna entrega conocida no se toca (puede ser un link que el dueño puso a propósito).
 */
export function lockedDocumentIdsFor(products: GuardProduct[], state: GuardState, ids: string[]): Set<string> {
  const out = new Set<string>();
  if (!ids.length) return out;
  const owned = new Set<string>();
  for (const p of products) {
    if (p.productType && p.productType !== "digital") continue;
    const idx = getIndex(p.id);
    if (!idx) continue;
    const purchased = drivePurchased(state, p);
    for (const id of ids) {
      const entry = idx.byId.get(id);
      if (!entry || entry.isFolder) continue;
      if (purchased) owned.add(id);
      else if (documentLocked(p, entry, false)) out.add(id);
    }
  }
  for (const id of owned) out.delete(id);
  return out;
}

/** Quita del texto los links de esos documentos. Una línea que queda vacía se elimina. */
export function stripLockedDocumentLinks(text: string, ids: Set<string>): { text: string; removed: number } {
  if (!text || !ids.size || !text.includes("google.com")) return { text, removed: 0 };
  let removed = 0;
  const lines = text.split("\n").map((line) => {
    const cleaned = line.replace(DOC_URL_RE, (m, id: string) => {
      if (!ids.has(id)) return m;
      removed++;
      return "";
    });
    if (cleaned === line) return line;
    return /^[\s•·\-*👉👇⬇️:.,;()\[\]]*$/u.test(cleaned) ? null : cleaned.replace(/[ \t]+$/g, "");
  });
  const out = lines
    .filter((l): l is string => l !== null)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text: out, removed };
}

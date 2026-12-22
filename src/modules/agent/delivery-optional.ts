/**
 * Entrega «Generar por API» con la acción como EXTRA (DigitalDelivery.httpActionOptional).
 *
 * Cuando la acción solo aporta un dato más (un enlace de activación, una licencia de
 * regalo) y falla o tarda, el mensaje de entrega sale igual sin las partes que dependen
 * de su respuesta. Aquí viven las piezas puras de esa regla y la búsqueda de la respuesta
 * guardada para el reenvío. Con la opción apagada nada de esto se usa.
 */

import { prisma } from "../../lib/prisma";
import { renderSingleBrace, type FlatVars } from "../../lib/http-template";

/** Espera máxima a la acción antes de entregar sin su parte. */
export const OPTIONAL_ACTION_WAIT_MS = 8000;

const DEFAULT_PREFIX = "api";

function cleanPrefix(prefix: string | null | undefined): string {
  const p = (prefix ?? "").trim();
  return /^[a-zA-Z_][\w.-]*$/.test(p) ? p : DEFAULT_PREFIX;
}

/** `{api}` o `{api.campo}` (también dentro de `{{…}}`) para el prefijo de la acción. */
function actionVarRe(prefix: string | null | undefined): RegExp {
  const p = cleanPrefix(prefix).replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  return new RegExp(`\\{${p}(?:\\.[\\w.-]*)?\\}`);
}

export function hasActionVar(text: string | null | undefined, prefix: string | null | undefined): boolean {
  return !!text && actionVarRe(prefix).test(text);
}

/**
 * Quita el PÁRRAFO completo (texto entre líneas en blanco) donde aparezca una variable
 * de la acción: así el título y el enlace que van juntos salen juntos y nada queda
 * colgando. Un texto sin variables de la acción vuelve intacto, byte por byte.
 */
export function stripActionParts(text: string | null | undefined, prefix: string | null | undefined): { text: string; removed: boolean } {
  const src = text ?? "";
  const re = actionVarRe(prefix);
  if (!re.test(src)) return { text: src, removed: false };
  const kept = src
    .split(/\n(?:[ \t]*\n)+/)
    .filter((paragraph) => !re.test(paragraph));
  return { text: kept.join("\n\n").trim(), removed: true };
}

export interface FollowupLike {
  message?: string;
  mediaUrl?: string;
  mediaType?: string;
}

/**
 * Mensajes adicionales con la opción encendida: resuelven las variables de la acción y
 * pierden los párrafos que queden sin resolver. Un mensaje que dependía entero de la
 * acción no se envía (tampoco su imagen o video, que acompañaban a esa parte).
 */
export function renderOptionalFollowups<T extends FollowupLike>(
  items: T[] | null | undefined,
  vars: FlatVars,
  prefix: string | null | undefined,
): { items: T[]; removed: boolean } {
  const out: T[] = [];
  let removed = false;
  for (const f of items ?? []) {
    const original = f.message ?? "";
    if (!hasActionVar(original, prefix)) {
      out.push(f);
      continue;
    }
    const r = stripActionParts(renderSingleBrace(original, vars), prefix);
    if (r.removed) removed = true;
    if (!r.text.trim()) continue;
    out.push({ ...f, message: r.text });
  }
  return { items: out, removed };
}

/**
 * Espera `promise` como mucho `ms`. Si se pasa, devuelve `timedOut` y deja que la promesa
 * termine sola (su resultado queda guardado en la ejecución y sirve para el reenvío).
 */
export async function withDeadline<T>(promise: Promise<T>, ms: number): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms);
  });
  // Si gana el tope, el rechazo tardío de la acción no debe quedar sin manejar.
  promise.catch(() => undefined);
  try {
    return await Promise.race([promise.then((value) => ({ timedOut: false as const, value })), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Prefijo de las variables de respuesta de una acción (`api` si no existe o no lo define). */
export async function actionVarPrefix(companyId: string, actionId: string | null | undefined): Promise<string> {
  if (!actionId) return DEFAULT_PREFIX;
  const row = await prisma.httpAction.findFirst({ where: { id: actionId, companyId }, select: { responseVar: true } }).catch(() => null);
  return cleanPrefix(row?.responseVar);
}

/** Lo mínimo de Prisma que usa `savedDeliveryVars` (permite probarla sin base de datos). */
export interface SavedVarsDb {
  paymentReceipt: { findFirst(args: unknown): Promise<{ id: string } | null> };
  httpActionRun: { findFirst(args: unknown): Promise<{ response: unknown } | null> };
}

/**
 * Respuesta guardada de la acción para un REENVÍO, sin volver a llamar a la API.
 * Se busca por la venta exacta: el comprobante aprobado más reciente de ESE cliente con
 * ESE producto, y la ejecución exitosa de la entrega de ese mismo comprobante, producto,
 * cliente y negocio. Si esa venta no la tiene, devuelve null: nunca la de otra venta ni
 * la de otro cliente.
 */
export async function savedDeliveryVars(
  input: { companyId: string; customerId: string; productId: string },
  db: SavedVarsDb = prisma as unknown as SavedVarsDb,
): Promise<FlatVars | null> {
  const { companyId, customerId, productId } = input;
  if (!companyId || !customerId || !productId) return null;
  const receipt = await db.paymentReceipt.findFirst({
    where: { companyId, customerId, status: "APROBADO", OR: [{ productId }, { productIds: { has: productId } }] },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (!receipt) return null;
  return savedVarsForReceipt({ companyId, customerId, productId, receiptId: receipt.id }, db);
}

/** Respuesta guardada de la entrega de UN comprobante concreto (misma venta, producto y cliente). */
export async function savedVarsForReceipt(
  input: { companyId: string; customerId: string; productId: string; receiptId: string },
  db: SavedVarsDb = prisma as unknown as SavedVarsDb,
): Promise<FlatVars | null> {
  const { companyId, customerId, productId, receiptId } = input;
  if (!companyId || !customerId || !productId || !receiptId) return null;
  const run = await db.httpActionRun.findFirst({
    where: { companyId, customerId, productId, receiptId, source: "DELIVERY", status: "OK" },
    orderBy: { createdAt: "desc" },
    select: { response: true },
  });
  const vars = (run?.response as { vars?: FlatVars } | null)?.vars;
  return vars && typeof vars === "object" && Object.keys(vars).length ? vars : null;
}

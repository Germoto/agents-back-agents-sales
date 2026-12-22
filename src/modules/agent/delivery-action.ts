/**
 * Acción HTTP de la entrega («Generar por API») fuera del chat.
 *
 * La entrega por WhatsApp ejecuta la acción dentro de `assignAndBuildDelivery`. Una compra
 * de la tienda web envía antes el correo, y el correo solo LEE la respuesta guardada de esa
 * venta: aquí se ejecuta la acción primero, con las mismas variables, el mismo origen y la
 * misma llave (`delivery:<comprobante>:<producto>`), para que el correo la encuentre y la
 * entrega por WhatsApp que viene después la reutilice sin llamar otra vez a la API.
 */

import { prisma } from "../../lib/prisma";
import type { FlatVars } from "../../lib/http-template";
import * as httpActions from "../http-actions/http-actions.service";
import * as optional from "./delivery-optional";

/** Modos de entrega que la tienda web puede cumplir por correo. */
export function storeDeliveryModeOk(dd: { assignmentMode?: string | null; emailEnabled?: boolean | null } | null | undefined): boolean {
  if (!dd || dd.emailEnabled !== true) return false;
  const mode = dd.assignmentMode ?? "STATIC";
  return mode === "STATIC" || mode === "HTTP_ACTION";
}

export interface DeliveryActionOutcome {
  productId: string;
  ok: boolean;
  /** Motivo cuando no hubo respuesta (fallo, sin acción o tope de espera). */
  error?: string;
}

/**
 * Ejecuta, una vez por producto, la acción de los productos «Generar por API» de una venta.
 * Nunca lanza: lo que falle queda en el resultado y la entrega sigue (el correo quita los
 * párrafos de la acción si era un extra, o salta el producto si era obligatoria).
 */
export async function runDeliveryActionsForReceipt(input: {
  companyId: string;
  customerId: string;
  receiptId: string;
  productIds: string[];
  conversationId?: string | null;
}): Promise<DeliveryActionOutcome[]> {
  const out: DeliveryActionOutcome[] = [];
  try {
    const ids = [...new Set(input.productIds.filter(Boolean))];
    if (!ids.length || !input.receiptId) return out;
    const products = await prisma.product.findMany({
      where: { id: { in: ids }, companyId: input.companyId, digitalDelivery: { is: { assignmentMode: "HTTP_ACTION" } } },
      select: { id: true, name: true, price: true, digitalDelivery: { select: { httpActionId: true, httpActionOptional: true } } },
    });
    if (!products.length) return out;
    const [company, customer] = await Promise.all([
      prisma.company.findUnique({ where: { id: input.companyId }, select: { name: true, timezone: true } }),
      prisma.customer.findFirst({ where: { id: input.customerId, companyId: input.companyId }, select: { name: true, phone: true, email: true, metadata: true } }),
    ]);
    const md = (customer?.metadata && typeof customer.metadata === "object" && !Array.isArray(customer.metadata) ? customer.metadata : {}) as Record<string, unknown>;
    const flowVars = (md.flowVars && typeof md.flowVars === "object" ? md.flowVars : {}) as Record<string, unknown>;
    // Comprador de la web sin WhatsApp real: su «teléfono» es un marcador interno, no un número.
    const phone = customer?.phone && !customer.phone.startsWith("web:") ? customer.phone : null;
    const context = await httpActions.contextVars({
      companyId: input.companyId,
      conversationId: input.conversationId ?? null,
      customerId: input.customerId,
      timezone: company?.timezone ?? null,
    });
    for (const p of products) {
      const actionId = p.digitalDelivery?.httpActionId ?? null;
      if (!actionId) {
        out.push({ productId: p.id, ok: false, error: "sin acción HTTP configurada" });
        continue;
      }
      try {
        const vars: FlatVars = {
          ...httpActions.baseVars({
            companyName: company?.name ?? null,
            customer: { id: input.customerId, name: customer?.name ?? null, phone, email: customer?.email ?? null },
            conversationId: input.conversationId ?? null,
            product: { id: p.id, name: p.name, price: p.price },
            receiptId: input.receiptId,
          }),
          ...context,
          ...(phone ? {} : { telefono: "" }),
          ...Object.fromEntries(Object.entries(flowVars).filter(([k, v]) => !k.startsWith("_") && typeof v === "string")),
        };
        const running = httpActions.executeAction({
          companyId: input.companyId,
          actionId,
          vars,
          source: "DELIVERY",
          refs: { customerId: input.customerId, conversationId: input.conversationId ?? null, receiptId: input.receiptId, productId: p.id },
          idempotencyKey: `delivery:${input.receiptId}:${p.id}`,
        });
        if (p.digitalDelivery?.httpActionOptional) {
          // Un extra no retiene la entrega: se espera poco y, si no llega, el correo sale sin él.
          const waited = await optional.withDeadline(running, optional.OPTIONAL_ACTION_WAIT_MS);
          if (waited.timedOut) out.push({ productId: p.id, ok: false, error: `no respondió en ${optional.OPTIONAL_ACTION_WAIT_MS / 1000} segundos` });
          else if (waited.value.result.ok) out.push({ productId: p.id, ok: true });
          else out.push({ productId: p.id, ok: false, error: waited.value.result.error ?? `HTTP ${waited.value.result.httpStatus ?? "?"}` });
        } else {
          const { result } = await running;
          out.push(result.ok ? { productId: p.id, ok: true } : { productId: p.id, ok: false, error: result.error ?? `HTTP ${result.httpStatus ?? "?"}` });
        }
      } catch (err) {
        out.push({ productId: p.id, ok: false, error: err instanceof Error ? err.message : "error" });
      }
    }
  } catch (err) {
    console.warn(`[delivery-action] no se pudo preparar la acción de la entrega receipt=${input.receiptId}:`, err instanceof Error ? err.message : err);
  }
  for (const o of out) {
    if (!o.ok) console.warn(`[delivery-action] acción de entrega sin respuesta receipt=${input.receiptId} product=${o.productId}: ${o.error}`);
  }
  return out;
}

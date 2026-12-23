/**
 * Webhooks salientes: FlowApp avisa a un sistema externo cuando pasa algo en el negocio.
 *
 * Punto único: `emitBusinessEvent(companyId, evento, refs)`. Se llama desde cada lugar
 * donde ocurre el hecho (aprobar un comprobante, cambiar el estado de un pedido, pasar
 * un chat a una persona…). Nunca lanza ni bloquea a quien la llama: encola una fila por
 * webhook suscrito y la entrega aparte, con reintentos.
 *
 * Destino de un webhook: una URL (POST con firma HMAC) o una Acción HTTP guardada, que
 * se ejecuta con los datos del evento como variables ({{pedido.referenciaExterna}}…).
 *
 * Garantías:
 *  - Sin webhooks activos, un negocio no ejecuta nada de esto (consulta en caché).
 *  - `dedupeKey` único por webhook: el mismo hecho no se envía dos veces aunque se
 *    detecte por dos caminos.
 *  - El id del evento se repite en cada reintento (idempotencia en el destino).
 *  - Anti-bucles: una acción ejecutada por un evento no vuelve a emitir eventos.
 */
import { publicChannel } from "../../lib/wa-channel";
import { lineInfoOfChannel } from "../whatsapp-lines/lines.core";
import crypto from "crypto";
import { AsyncLocalStorage } from "async_hooks";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { decryptCredential, encryptCredential } from "../../lib/credentials-crypto";
import { safeFetch } from "../../lib/safe-fetch";
import { flattenJson, type FlatVars } from "../../lib/http-template";
import { recordRevision } from "../http-actions/integration-revisions.service";

export const WEBHOOK_EVENTS = [
  "comprobante.aprobado",
  "comprobante.rechazado",
  "pedido.estado_cambiado",
  "pago.mercadopago_aprobado",
  "chat.pasado_a_humano",
  "chat.devuelto_al_bot",
  "cliente.nuevo",
  "comprobante.sin_validar",
] as const;
export type WebhookEventName = (typeof WEBHOOK_EVENTS)[number];

/** Esperas entre reintentos: 1 min, 5 min, 30 min, 2 h. Después queda como fallido. */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];
const DELIVERY_TIMEOUT_MS = 10_000;

/**
 * «comprobante.sin_validar» suele abrir un trabajo en el destino (una sesión de un asistente):
 * un reintento de más lo duplica. Solo se reintenta sin respuesta o con 5xx, dos veces como
 * mucho, y la acción corre sin sus reintentos propios para que las dos capas no se sumen.
 */
export const UNVALIDATED_EVENT: WebhookEventName = "comprobante.sin_validar";
export const UNVALIDATED_RETRY_DELAYS_MS = [60_000, 5 * 60_000];

/** Esperas entre reintentos según el evento. */
export function retryDelaysFor(event: string): number[] {
  return event === UNVALIDATED_EVENT ? UNVALIDATED_RETRY_DELAYS_MS : RETRY_DELAYS_MS;
}

/** ¿Se reintenta este resultado para este evento? */
export function isRetryableFor(event: string, httpStatus: number | null): boolean {
  if (event === UNVALIDATED_EVENT) return httpStatus === null || httpStatus >= 500;
  return isRetryable(httpStatus);
}

// Token inválido en el destino de «comprobante.sin_validar»: un aviso al dueño cada 6 h como mucho.
const AUTH_ALERT_EVERY_MS = 6 * 60 * 60_000;
const lastAuthAlert = new Map<string, number>();
export function shouldAlertAuthFailure(input: { event: string; httpStatus: number | null; isAction: boolean; manual: boolean; key: string; now?: number }): boolean {
  if (input.event !== UNVALIDATED_EVENT || !input.isAction || input.manual) return false;
  if (input.httpStatus !== 401 && input.httpStatus !== 403) return false;
  const now = input.now ?? Date.now();
  const last = lastAuthAlert.get(input.key);
  if (last !== undefined && now - last < AUTH_ALERT_EVERY_MS) return false;
  lastAuthAlert.set(input.key, now);
  return true;
}

// ---------------------------------------------------------------------------
// Anti-bucles: lo que se ejecuta DENTRO de la entrega de un evento no emite eventos.
// ---------------------------------------------------------------------------
const insideDelivery = new AsyncLocalStorage<{ eventId: string }>();
export const isInsideEventDelivery = (): boolean => Boolean(insideDelivery.getStore());

// ---------------------------------------------------------------------------
// Negocios con webhooks activos (caché corto): emitir no debe costar una consulta
// en cada mensaje de un negocio que no usa webhooks.
// ---------------------------------------------------------------------------
const CACHE_MS = 30_000;
const activeCache = new Map<string, { at: number; hooks: ActiveHook[] }>();
type ActiveHook = { id: string; events: string[]; url: string | null; actionId: string | null };

function invalidate(companyId: string): void {
  activeCache.delete(companyId);
}

async function activeHooks(companyId: string): Promise<ActiveHook[]> {
  const hit = activeCache.get(companyId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.hooks;
  const rows = await prisma.outgoingWebhook.findMany({ where: { companyId, active: true }, select: { id: true, events: true, url: true, actionId: true } });
  const hooks = rows.map((r) => ({ id: r.id, events: Array.isArray(r.events) ? (r.events as unknown[]).map(String) : [], url: r.url, actionId: r.actionId }));
  activeCache.set(companyId, { at: Date.now(), hooks });
  return hooks;
}

// ---------------------------------------------------------------------------
// Firma
// ---------------------------------------------------------------------------
export function newWebhookSecret(): string {
  return `whsec_${crypto.randomBytes(24).toString("hex")}`;
}

/**
 * Firma del envío: `t=<segundos>,v1=<hmac>` donde hmac = HMAC-SHA256(secreto, "<t>.<cuerpo>").
 * El destino recalcula con su copia del secreto y rechaza si no coincide o si `t` es viejo.
 */
export { signPayload } from "../../lib/hmac-signature";
import { signPayload } from "../../lib/hmac-signature";
import { currentActor } from "../../lib/actor-context";
import { currentAviso, hookGoesToSameSystem } from "../../lib/aviso-context";
import { alertPaymentActionFailure, shouldAlertPaymentFailure } from "./payment-failure-alert";

// ---------------------------------------------------------------------------
// Carga del evento
// ---------------------------------------------------------------------------
export interface EventRefs {
  customerId?: string | null;
  conversationId?: string | null;
  orderId?: string | null;
  receiptId?: string | null;
  /** Datos propios del evento (estado nuevo del pedido, motivo de la derivación…). */
  extra?: Record<string, unknown>;
  /** Distingue dos hechos iguales del mismo elemento (por defecto, uno por elemento y evento). */
  dedupe?: string;
  /** Campos que se suman al bloque `comprobante` (solo los eventos que los pasan). */
  receiptExtra?: Record<string, unknown>;
  /** Campos que se suman a la raíz de la carga (solo los eventos que los pasan). */
  rootExtra?: Record<string, unknown>;
}

/**
 * Igual que emitBusinessEvent, pero unos segundos después. Para hechos que se anuncian
 * antes de que el dato quede completo (un comprobante se aprueba y enseguida se enlaza
 * a su pedido): si mientras tanto otro punto emitió el mismo hecho, este se descarta solo.
 */
export function emitBusinessEventLater(companyId: string, event: WebhookEventName, refs: EventRefs = {}, delayMs = 5_000): void {
  const t = setTimeout(() => void emitBusinessEvent(companyId, event, refs), delayMs);
  t.unref?.();
}

const num = (d: Prisma.Decimal | number | null | undefined): number | null => (d == null ? null : Number(d));

/** Estado del pedido en palabras del evento. Un pedido cancelado por vencimiento es «vencido». */
export function orderEventState(status: string, note?: string | null): string {
  if (status === "CANCELADO") return /venci/i.test(note ?? "") ? "vencido" : "cancelado";
  const map: Record<string, string> = { PAGADO: "pagado", ENTREGADO: "entregado", DESPACHADO: "despachado", PENDIENTE_PAGO: "pendiente_pago", PEDIDO_REGISTRADO: "registrado", EN_COORDINACION: "en_coordinacion", LISTO_PARA_RECOGER: "listo_para_recoger" };
  return map[status] ?? status.toLowerCase();
}

async function buildPayload(companyId: string, eventId: string, event: WebhookEventName, refs: EventRefs): Promise<Record<string, unknown>> {
  const [receipt, orderDirect, convo] = await Promise.all([
    refs.receiptId ? prisma.paymentReceipt.findFirst({ where: { id: refs.receiptId, companyId } }) : null,
    refs.orderId ? prisma.order.findFirst({ where: { id: refs.orderId, companyId } }) : null,
    refs.conversationId ? prisma.conversation.findFirst({ where: { id: refs.conversationId, companyId }, select: { id: true, customerId: true, channel: true } }) : null,
  ]);
  // Un comprobante puede traer su pedido (campo suelto orderId).
  const order = orderDirect ?? (receipt?.orderId ? await prisma.order.findFirst({ where: { id: receipt.orderId, companyId } }) : null);
  const customerId = refs.customerId ?? order?.customerId ?? receipt?.customerId ?? convo?.customerId ?? null;
  const customer = customerId ? await prisma.customer.findFirst({ where: { id: customerId, companyId }, select: { id: true, name: true, phone: true, email: true, waIsLid: true } }) : null;
  const digits = (customer?.phone ?? "").replace(/\D/g, "");
  const phoneOk = digits.length >= 8 && digits.length <= 12 && !customer?.waIsLid;

  const payload: Record<string, unknown> = {
    id: eventId,
    evento: event,
    fecha: new Date().toISOString(),
    negocioId: companyId,
    cliente: customer ? { id: customer.id, nombre: customer.name ?? null, telefonoE164: phoneOk ? `+${digits}` : null, telefonoValido: phoneOk, correo: customer.email ?? null } : null,
    referenciaExterna: order?.externalRef ?? null,
  };
  if (order) {
    const total = num(order.totalAmount);
    const paid = num(order.paidAmount) ?? 0;
    payload.pedido = {
      id: order.id,
      codigo: order.orderCode,
      estado: orderEventState(order.status, typeof refs.extra?.nota === "string" ? refs.extra.nota : null),
      estadoInterno: order.status,
      total,
      adelanto: num(order.advanceAmount),
      pagado: total != null ? paid : null,
      saldo: total != null ? Math.max(0, Math.round((total - paid) * 100) / 100) : null,
      referenciaExterna: order.externalRef ?? null,
      vence: order.expiresAt ? order.expiresAt.toISOString() : null,
    };
  }
  if (receipt) {
    payload.comprobante = {
      id: receipt.id,
      estado: receipt.status,
      monto: receipt.amountPaid ?? null,
      montoEsperado: receipt.amountExpected ?? null,
      moneda: receipt.currency ?? null,
      // Número de operación del banco o billetera, si se leyó.
      operacion: (receipt as { operationCode?: string | null; externalId?: string | null }).operationCode ?? receipt.externalId ?? null,
      origen: receipt.source ?? null,
      ...(refs.receiptExtra ?? {}),
    };
  }
  if (convo) {
    // Con líneas adicionales se agrega por qué número habló el cliente (campos nuevos).
    const line = await lineInfoOfChannel(companyId, convo.channel);
    payload.chat = { conversacionId: convo.id, canal: publicChannel(convo.channel), ...(line ? { linea: line.label, lineaNumero: line.phone } : {}) };
  }
  if (refs.extra && Object.keys(refs.extra).length) payload.datos = refs.extra;
  if (refs.rootExtra) Object.assign(payload, refs.rootExtra);
  return payload;
}

// ---------------------------------------------------------------------------
// Emisión
// ---------------------------------------------------------------------------

/**
 * Avisa de un hecho del negocio a los webhooks suscritos. Best-effort: nunca lanza.
 * Devuelve cuántos envíos encoló (0 si el negocio no tiene webhooks para ese evento).
 */
export async function emitBusinessEvent(companyId: string, event: WebhookEventName, refs: EventRefs = {}): Promise<number> {
  try {
    if (isInsideEventDelivery()) return 0;
    // Un cambio hecho por la API entrante (un sistema externo) no vuelve a ejecutar acciones
    // hacia afuera: sería el mismo sistema hablándose a sí mismo. Los avisos por URL sí salen,
    // marcados con su origen para que el destino pueda ignorar sus propios cambios.
    const actor = currentActor();
    const fromApi = actor.startsWith("API · ");
    let hooks = (await activeHooks(companyId)).filter((h) => h.events.includes(event) && !(fromApi && h.actionId));
    // Cambio causado por un aviso entrante: no se le avisa de vuelta al mismo sistema
    // (ni por sus acciones ni por una URL de su dominio). A los demás sí, con su origen.
    const aviso = currentAviso();
    if (aviso && hooks.length) {
      const own = new Set((await prisma.httpAction.findMany({ where: { companyId, connectionId: aviso.connectionId }, select: { id: true } })).map((a) => a.id));
      hooks = hooks.filter((h) => !hookGoesToSameSystem(h, aviso, own));
    }
    if (!hooks.length) return 0;
    const eventId = crypto.randomUUID();
    const subject = refs.receiptId ?? refs.orderId ?? refs.conversationId ?? refs.customerId ?? "negocio";
    const dedupeKey = `${event}:${subject}${refs.dedupe ? `:${refs.dedupe}` : ""}`.slice(0, 190);
    const payload = await buildPayload(companyId, eventId, event, refs);
    if (fromApi) payload.origen = "api";
    if (aviso) payload.origen = "aviso";
    let queued = 0;
    for (const h of hooks) {
      try {
        const row = await prisma.outgoingWebhookEvent.create({
          data: { companyId, webhookId: h.id, eventId, event, dedupeKey, payload: payload as Prisma.InputJsonValue },
          select: { id: true },
        });
        queued++;
        void deliverWebhookEvent(row.id);
      } catch (err) {
        // P2002 = ese hecho ya estaba encolado para este webhook: no se repite.
        if ((err as { code?: string }).code !== "P2002") console.error("[webhooks salientes] no se pudo encolar:", err instanceof Error ? err.message : err);
      }
    }
    return queued;
  } catch (err) {
    console.error("[webhooks salientes] emitir falló:", err instanceof Error ? err.message : err);
    return 0;
  }
}

/** Variables para una Acción HTTP ejecutada por un evento: la carga aplanada. */
export function eventVars(payload: Record<string, unknown>): FlatVars {
  const out: FlatVars = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v !== null && typeof v === "object") Object.assign(out, flattenJson(v, k));
    else out[k === "id" ? "eventoId" : k] = v == null ? "" : String(v);
  }
  return out;
}

/** ¿Se reintenta? Errores de red, 5xx, 408 y 429. Un 4xx es definitivo. */
export function isRetryable(httpStatus: number | null): boolean {
  if (httpStatus === null) return true;
  return httpStatus >= 500 || httpStatus === 408 || httpStatus === 429;
}

/** Entrega un envío de la cola. Lo toma con un candado optimista para no duplicar. */
export async function deliverWebhookEvent(deliveryId: string, opts: { manual?: boolean } = {}): Promise<{ ok: boolean; status: number | null; error: string | null }> {
  const row = await prisma.outgoingWebhookEvent.findUnique({ where: { id: deliveryId }, include: { webhook: true } });
  if (!row) return { ok: false, status: null, error: "envío no encontrado" };
  if (row.status === "SENT" && !opts.manual) return { ok: true, status: row.lastStatus, error: null };
  // Candado: solo un proceso avanza el contador de intentos de esta fila.
  const lease = await prisma.outgoingWebhookEvent.updateMany({
    where: { id: row.id, attempts: row.attempts },
    data: { attempts: { increment: 1 }, nextAttemptAt: new Date(Date.now() + 10 * 60_000) },
  });
  if (!lease.count) return { ok: false, status: null, error: "otro proceso ya lo está enviando" };
  const attempts = row.attempts + 1;
  const payload = (row.payload ?? {}) as Record<string, unknown>;

  let ok = false;
  let httpStatus: number | null = null;
  let error: string | null = null;
  try {
    if (!row.webhook.active && !opts.manual) throw new AppError("el webhook está apagado", 409);
    if (row.webhook.actionId) {
      const r = await insideDelivery.run({ eventId: row.eventId }, () => runActionForEvent(row.companyId, row.webhook.actionId!, payload, row.event));
      ok = r.ok;
      httpStatus = r.httpStatus;
      error = r.error;
    } else if (row.webhook.url) {
      const body = JSON.stringify(payload);
      const ts = Math.floor(Date.now() / 1000);
      const res = await safeFetch(row.webhook.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "FlowApp-Webhook/1.0",
          "X-FlowApp-Event": row.event,
          "X-FlowApp-Event-Id": row.eventId,
          "X-FlowApp-Delivery-Attempt": String(attempts),
          "X-FlowApp-Signature": signPayload(decryptCredential(row.webhook.secret), body, ts),
        },
        body,
        timeoutMs: DELIVERY_TIMEOUT_MS,
        retries: 0,
      });
      httpStatus = res.status;
      ok = res.status >= 200 && res.status < 300;
      if (!ok) error = `El destino respondió HTTP ${res.status}`;
    } else {
      throw new AppError("el webhook no tiene destino (URL ni acción)", 422);
    }
  } catch (err) {
    error = err instanceof Error ? err.message.slice(0, 300) : "error";
    // Configuración inválida o destino bloqueado: no tiene sentido reintentar.
    if (err instanceof AppError) httpStatus = httpStatus ?? 0;
  }

  const delay = retryDelaysFor(row.event)[attempts - 1];
  const retry = !ok && httpStatus !== 0 && isRetryableFor(row.event, httpStatus) && delay !== undefined && !opts.manual;
  await prisma.outgoingWebhookEvent.update({
    where: { id: row.id },
    data: {
      status: ok ? "SENT" : "FAILED",
      lastStatus: httpStatus === 0 ? null : httpStatus,
      lastError: ok ? null : error,
      sentAt: ok ? new Date() : null,
      nextAttemptAt: retry ? new Date(Date.now() + delay) : null,
    },
  });
  // El cliente pagó y la acción del sistema externo falló: el dueño se entera y el chat
  // pasa a una persona (solo en el primer intento; los reintentos siguen igual).
  if (shouldAlertPaymentFailure({ ok, isAction: Boolean(row.webhook.actionId), attempts, manual: opts.manual === true, event: row.event, payload })) {
    void alertPaymentActionFailure({ companyId: row.companyId, actionId: row.webhook.actionId!, payload, error, httpStatus: httpStatus === 0 ? null : httpStatus });
  }
  // Token rechazado por el destino del aviso de pagos sin validar: no se reintenta y el dueño se entera.
  if (!ok && shouldAlertAuthFailure({ event: row.event, httpStatus, isAction: Boolean(row.webhook.actionId), manual: opts.manual === true, key: `${row.companyId}:${row.webhook.actionId}` })) {
    void alertAuthFailure(row.companyId, row.webhook.actionId!, httpStatus);
  }
  return { ok, status: httpStatus === 0 ? null : httpStatus, error };
}

async function alertAuthFailure(companyId: string, actionId: string, httpStatus: number | null): Promise<void> {
  try {
    const action = await prisma.httpAction.findFirst({ where: { id: actionId, companyId }, select: { name: true, connection: { select: { name: true } } } });
    const { notifyOwner } = await import("../agent/conversation.service");
    const where = action?.connection?.name ? `la conexión «${action.connection.name}»` : `la acción «${action?.name ?? "HTTP"}»`;
    await notifyOwner(
      companyId,
      `⚠️ El aviso de pagos sin validar no se pudo enviar: el destino rechazó la credencial de ${where} (HTTP ${httpStatus}). El token no sirve o venció: cámbialo en Integraciones → Conexiones. No se reintenta.`,
    );
  } catch (err) {
    console.warn("[webhooks salientes] aviso de credencial rechazada falló:", err instanceof Error ? err.message : err);
  }
}

/**
 * Ejecuta una Acción HTTP con los datos del evento. Si la acción trae un mensaje listo
 * para el cliente (replyField), se le envía por el chat respetando «no contactar» y la
 * ventana de 24 h de Meta. No crea pedidos (eso lo hace el agente) ni emite eventos.
 */
async function runActionForEvent(companyId: string, actionId: string, payload: Record<string, unknown>, event?: string): Promise<{ ok: boolean; httpStatus: number | null; error: string | null }> {
  // Imports diferidos: estos módulos importan a su vez medio agente.
  const { baseVars, contextVars, executeAction } = await import("../http-actions/http-actions.service");
  const { textAt, varsToSave, asSaveVars } = await import("../http-actions/http-action-response");
  const cliente = (payload.cliente ?? null) as { id?: string } | null;
  const chat = (payload.chat ?? null) as { conversacionId?: string } | null;
  const customerId = cliente?.id ?? null;
  const [company, customer, convo] = await Promise.all([
    prisma.company.findUnique({ where: { id: companyId }, select: { name: true, timezone: true } }),
    customerId ? prisma.customer.findFirst({ where: { id: customerId, companyId }, select: { id: true, name: true, phone: true, email: true, metadata: true, optOutAt: true } }) : null,
    chat?.conversacionId
      ? prisma.conversation.findFirst({ where: { id: chat.conversacionId, companyId }, select: { id: true, channel: true } })
      : customerId
        ? prisma.conversation.findFirst({ where: { companyId, customerId }, orderBy: { lastMessageAt: "desc" }, select: { id: true, channel: true } })
        : null,
  ]);
  const md = (customer?.metadata && typeof customer.metadata === "object" && !Array.isArray(customer.metadata) ? customer.metadata : {}) as Record<string, unknown>;
  const stored = (md.flowVars && typeof md.flowVars === "object" ? md.flowVars : {}) as Record<string, unknown>;
  const savedVars = Object.fromEntries(Object.entries(stored).filter(([k, v]) => k.startsWith("var.") && typeof v === "string")) as FlatVars;
  const vars: FlatVars = {
    ...baseVars({ companyName: company?.name ?? "", customer: customer ? { id: customer.id, name: customer.name, phone: customer.phone, email: customer.email } : null, conversationId: convo?.id ?? null }),
    ...(await contextVars({ companyId, conversationId: convo?.id ?? null, customerId, timezone: company?.timezone ?? null })),
    ...savedVars,
    ...eventVars(payload),
  };
  const { action, result } = await executeAction({
    companyId,
    actionId,
    vars,
    source: "EVENT",
    refs: { customerId, conversationId: convo?.id ?? null },
    // Los reintentos de este evento los lleva la cola (ver UNVALIDATED_RETRY_DELAYS_MS).
    ...(event === UNVALIDATED_EVENT ? { retries: 0 } : {}),
  });
  if (!result.ok) return { ok: false, httpStatus: result.httpStatus, error: result.error ?? "la acción falló" };

  // Efectos de la respuesta: variables del cliente y mensaje listo. Fallar aquí no reintenta la acción.
  try {
    if (customer && result.json !== null) {
      const toSave = varsToSave(result.json, asSaveVars(action.saveVars));
      if (Object.keys(toSave).length) {
        await prisma.customer.update({ where: { id: customer.id }, data: { metadata: { ...md, flowVars: { ...stored, ...toSave, _updatedAt: new Date().toISOString() } } as unknown as Prisma.InputJsonValue } });
      }
    }
    const ready = action.replyField && result.json !== null && !result.isTest ? textAt(result.json, action.replyField).trim() : "";
    if (ready && customer && convo) {
      const { checkManualSendGate } = await import("../agent/manual-send-gate");
      const { loadWhatsappSender } = await import("../agent/outbound");
      const { sendHumanReply } = await import("../agent/conversation.service");
      const sender = convo.channel === "web" ? null : await loadWhatsappSender(companyId);
      const provider = convo.channel === "web" ? "WEB" : sender?.provider ?? null;
      if (provider) {
        // Mensaje transaccional (confirma algo que el cliente pagó): sin ritmo anti-ráfaga,
        // pero sí respeta «no contactar» y la ventana de 24 h de Meta.
        const gate = await checkManualSendGate({ companyId, customerId: customer.id, provider: provider as never, optOutAt: customer.optOutAt, skipPacing: true });
        if (gate.ok) await sendHumanReply(companyId, convo.id, ready.slice(0, 3500), { source: "evento" });
        else console.warn("[webhooks salientes] mensaje al cliente no enviado:", gate.error);
      }
    }
  } catch (err) {
    console.warn("[webhooks salientes] efecto posterior falló:", err instanceof Error ? err.message : err);
  }
  return { ok: true, httpStatus: result.httpStatus, error: null };
}

/** Reintenta lo pendiente (lo llama el worker cada minuto). */
export async function retryDueWebhookEvents(limit = 25): Promise<number> {
  const due = await prisma.outgoingWebhookEvent.findMany({
    where: { status: { in: ["PENDING", "FAILED"] }, nextAttemptAt: { lte: new Date() } },
    orderBy: { nextAttemptAt: "asc" },
    take: limit,
    select: { id: true },
  });
  for (const d of due) await deliverWebhookEvent(d.id).catch((err) => console.error("[webhooks salientes] reintento falló:", err instanceof Error ? err.message : err));
  return due.length;
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------
const view = (r: { id: string; name: string; events: unknown; url: string | null; actionId: string | null; active: boolean; createdAt: Date; updatedAt: Date }, actionName?: string | null) => ({
  id: r.id,
  name: r.name,
  events: (Array.isArray(r.events) ? r.events : []) as string[],
  url: r.url,
  actionId: r.actionId,
  actionName: actionName ?? null,
  active: r.active,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

export interface WebhookInput {
  name: string;
  events: string[];
  url?: string | null;
  actionId?: string | null;
  active?: boolean;
}

async function assertTarget(companyId: string, input: { url?: string | null; actionId?: string | null }): Promise<void> {
  const hasUrl = Boolean(input.url?.trim());
  const hasAction = Boolean(input.actionId);
  if (hasUrl === hasAction) throw new AppError("Elige UN destino: una URL o una acción HTTP", 422);
  if (hasUrl && !/^https:\/\/\S+$/i.test(input.url!.trim())) throw new AppError("La URL debe empezar con https://", 422);
  if (hasAction) {
    const a = await prisma.httpAction.findFirst({ where: { id: input.actionId!, companyId }, select: { id: true } });
    if (!a) throw new AppError("La acción elegida no existe", 404);
  }
}

const cleanEvents = (events: string[]): string[] => [...new Set(events.filter((e): e is WebhookEventName => (WEBHOOK_EVENTS as readonly string[]).includes(e)))];

export async function listWebhooks(companyId: string) {
  const rows = await prisma.outgoingWebhook.findMany({ where: { companyId }, orderBy: { createdAt: "asc" } });
  const ids = rows.map((r) => r.actionId).filter((x): x is string => !!x);
  const actions = ids.length ? await prisma.httpAction.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, name: true } }) : [];
  const names = new Map(actions.map((a) => [a.id, a.name]));
  return rows.map((r) => view(r, r.actionId ? names.get(r.actionId) ?? null : null));
}

/** Crea un webhook. Devuelve el secreto UNA sola vez (no se puede volver a leer). */
export async function createWebhook(companyId: string, input: WebhookInput) {
  const events = cleanEvents(input.events);
  if (!events.length) throw new AppError("Elige al menos un evento", 422);
  await assertTarget(companyId, input);
  const secret = newWebhookSecret();
  const row = await prisma.outgoingWebhook.create({
    data: { companyId, name: input.name.trim(), events, url: input.url?.trim() || null, actionId: input.actionId || null, secret: encryptCredential(secret), active: input.active ?? true },
  });
  invalidate(companyId);
  await recordRevision({ companyId, entityType: "OUTGOING_WEBHOOK", entityId: row.id, entityName: row.name, change: "CREATE", snapshot: { name: row.name, events, url: row.url, actionId: row.actionId, active: row.active } });
  return { ...view(row), secret };
}

export async function updateWebhook(companyId: string, id: string, input: Partial<WebhookInput>) {
  const existing = await prisma.outgoingWebhook.findFirst({ where: { id, companyId } });
  if (!existing) throw new AppError("Webhook no encontrado", 404);
  const data: Prisma.OutgoingWebhookUpdateInput = {};
  if (input.name !== undefined) data.name = input.name.trim();
  if (input.events !== undefined) {
    const events = cleanEvents(input.events);
    if (!events.length) throw new AppError("Elige al menos un evento", 422);
    data.events = events;
  }
  if (input.url !== undefined || input.actionId !== undefined) {
    const next = { url: input.url !== undefined ? input.url : existing.url, actionId: input.actionId !== undefined ? input.actionId : existing.actionId };
    // Cambiar a un destino deja vacío el otro.
    if (input.url?.trim()) next.actionId = null;
    if (input.actionId) next.url = null;
    await assertTarget(companyId, next);
    data.url = next.url?.trim() || null;
    data.actionId = next.actionId || null;
  }
  if (input.active !== undefined) data.active = input.active;
  const row = await prisma.outgoingWebhook.update({ where: { id }, data });
  invalidate(companyId);
  await recordRevision({ companyId, entityType: "OUTGOING_WEBHOOK", entityId: row.id, entityName: row.name, change: "UPDATE", snapshot: { name: row.name, events: row.events, url: row.url, actionId: row.actionId, active: row.active } });
  return view(row);
}

export async function deleteWebhook(companyId: string, id: string) {
  const existing = await prisma.outgoingWebhook.findFirst({ where: { id, companyId } });
  if (!existing) throw new AppError("Webhook no encontrado", 404);
  await prisma.outgoingWebhook.delete({ where: { id } });
  invalidate(companyId);
  await recordRevision({ companyId, entityType: "OUTGOING_WEBHOOK", entityId: id, entityName: existing.name, change: "DELETE", snapshot: { name: existing.name, events: existing.events, url: existing.url, actionId: existing.actionId, active: existing.active } });
  return { success: true };
}

/** Genera un secreto nuevo y lo devuelve UNA vez. El anterior deja de valer al instante. */
export async function rotateWebhookSecret(companyId: string, id: string) {
  const existing = await prisma.outgoingWebhook.findFirst({ where: { id, companyId }, select: { id: true, name: true } });
  if (!existing) throw new AppError("Webhook no encontrado", 404);
  const secret = newWebhookSecret();
  await prisma.outgoingWebhook.update({ where: { id }, data: { secret: encryptCredential(secret) } });
  await recordRevision({ companyId, entityType: "OUTGOING_WEBHOOK", entityId: id, entityName: existing.name, change: "UPDATE", snapshot: { name: existing.name }, extraChanged: ["secreto"] });
  return { id, secret };
}

export async function listWebhookEvents(companyId: string, filter: { webhookId?: string; event?: string; status?: string; page?: number; limit?: number } = {}) {
  const take = Math.min(Math.max(filter.limit ?? 20, 1), 100);
  const skip = Math.max((filter.page ?? 1) - 1, 0) * take;
  const rows = await prisma.outgoingWebhookEvent.findMany({
    where: { companyId, ...(filter.webhookId ? { webhookId: filter.webhookId } : {}), ...(filter.event ? { event: filter.event } : {}), ...(filter.status ? { status: filter.status } : {}) },
    orderBy: { createdAt: "desc" },
    skip,
    take: take + 1,
    include: { webhook: { select: { name: true } } },
  });
  const hasMore = rows.length > take;
  return {
    items: (hasMore ? rows.slice(0, take) : rows).map((r) => ({
      id: r.id,
      eventId: r.eventId,
      event: r.event,
      webhookId: r.webhookId,
      webhookName: r.webhook.name,
      status: r.status,
      attempts: r.attempts,
      lastStatus: r.lastStatus,
      lastError: r.lastError,
      nextAttemptAt: r.nextAttemptAt,
      sentAt: r.sentAt,
      createdAt: r.createdAt,
      payload: r.payload,
    })),
    hasMore,
  };
}

/** Reenvío manual de un envío (mismo id de evento). */
export async function resendWebhookEvent(companyId: string, deliveryId: string) {
  const row = await prisma.outgoingWebhookEvent.findFirst({ where: { id: deliveryId, companyId }, select: { id: true } });
  if (!row) throw new AppError("Envío no encontrado", 404);
  return deliverWebhookEvent(row.id, { manual: true });
}

/**
 * Operaciones de la API entrante (un sistema externo del negocio le habla a FlowApp).
 *
 * Todo pasa por los mismos servicios que usan el panel y el Copiloto, con las mismas
 * protecciones: «no contactar», ventana de 24 h de Meta y ritmo anti-bloqueo
 * (compuerta de envíos manuales). Nada de esto salta una regla del negocio.
 */
import { OrderStatus, ScheduledMessageStatus, ScheduledMessageType } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { COPILOT_SOURCE, checkManualSendGate } from "../agent/manual-send-gate";
import { loadWhatsappSender } from "../agent/outbound";
import { scheduleManualReminder, sendHumanMedia, sendHumanReply, setBotPaused, setHumanReason } from "../agent/conversation.service";
import { cancelRemindersByIds } from "../scheduler/scheduler.service";
import { getOrderDetail, updateOrderShipping, updateOrderStatus } from "../orders/orders.service";
import { applyCrmAndTagActions } from "../crm/crm.service";
import { channelForLineRef, chatChannelsOf, companyHasLines, listLines } from "../whatsapp-lines/lines.core";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// A quién: por id de cliente, teléfono o referencia externa de un pedido
// ---------------------------------------------------------------------------
export const clienteRefSchema = z
  .object({
    id: z.string().trim().max(60).optional(),
    telefono: z.string().trim().max(30).optional(),
    referenciaExterna: z.string().trim().max(120).optional(),
  })
  .refine((v) => Boolean(v.id || v.telefono || v.referenciaExterna), "Indica cliente.id, cliente.telefono o cliente.referenciaExterna");
export type ClienteRef = z.infer<typeof clienteRefSchema>;

const customerSelect = { id: true, name: true, phone: true, optOutAt: true } as const;

export async function resolveCustomer(companyId: string, ref: ClienteRef) {
  if (ref.id) {
    if (!UUID_RE.test(ref.id)) throw new AppError("cliente.id no es válido", 422);
    const c = await prisma.customer.findFirst({ where: { id: ref.id, companyId }, select: customerSelect });
    if (!c) throw new AppError("No existe un cliente con ese id", 404);
    return c;
  }
  if (ref.referenciaExterna) {
    const order = await prisma.order.findFirst({
      where: { companyId, externalRef: { equals: ref.referenciaExterna, mode: "insensitive" } },
      orderBy: { createdAt: "desc" },
      select: { customer: { select: customerSelect } },
    });
    if (!order?.customer) throw new AppError("No hay un pedido con esa referencia externa", 404);
    return order.customer;
  }
  const digits = (ref.telefono ?? "").replace(/\D/g, "");
  if (digits.length < 8) throw new AppError("cliente.telefono debe tener al menos 8 dígitos (con código de país)", 422);
  const c = await prisma.customer.findFirst({ where: { companyId, phone: { contains: digits } }, select: customerSelect });
  if (!c) throw new AppError("No existe un cliente con ese teléfono. La API no inicia chats con números nuevos.", 404);
  return c;
}

/** Cliente + su conversación más reciente (WhatsApp o chat web). */
export async function resolveChat(companyId: string, ref: ClienteRef, linea?: string | null) {
  const customer = await resolveCustomer(companyId, ref);
  // `linea` (nombre, id o «principal») elige entre los chats del cliente cuando el negocio
  // tiene varias líneas. Sin ella, o sin líneas adicionales, su chat más reciente.
  let channels = await chatChannelsOf(companyId);
  if (linea?.trim() && (await companyHasLines(companyId))) {
    const channel = channelForLineRef(await listLines(companyId), linea);
    if (!channel) throw new AppError("No existe una línea de WhatsApp con ese nombre. Usa el nombre de la línea o «principal».", 422);
    channels = [channel];
  }
  const convo = await prisma.conversation.findFirst({
    where: { companyId, customerId: customer.id, channel: { in: channels } },
    orderBy: { lastMessageAt: "desc" },
    select: { id: true, channel: true, botPaused: true, status: true },
  });
  if (!convo) throw new AppError("Ese cliente todavía no tiene una conversación", 404);
  return { customer, convo };
}

const clienteOut = (c: { id: string; name: string | null; phone: string }) => ({ id: c.id, nombre: c.name, telefono: c.phone });

function mediaKind(url: string): "image" | "video" | "audio" | "document" {
  const ext = (url.split("?")[0].split("#")[0].match(/\.([a-z0-9]{2,5})$/i)?.[1] ?? "").toLowerCase();
  if (["jpg", "jpeg", "png", "webp", "gif"].includes(ext)) return "image";
  if (["mp4", "mov", "3gp", "webm"].includes(ext)) return "video";
  if (["mp3", "ogg", "opus", "m4a", "aac", "wav"].includes(ext)) return "audio";
  return "document";
}

const mediaUrlSchema = z.string().trim().max(1000).regex(/^https:\/\/\S+$/i, "mediaUrl debe ser una dirección https pública").optional();

// ---------------------------------------------------------------------------
// Mensajes
// ---------------------------------------------------------------------------
export const sendMessageSchema = z
  .object({
    cliente: clienteRefSchema,
    /** Línea de WhatsApp (nombre o «principal») cuando el cliente tiene chat en varias. */
    linea: z.string().trim().max(80).optional(),
    texto: z.string().trim().max(3500).optional(),
    mediaUrl: mediaUrlSchema,
    nombreArchivo: z.string().trim().max(120).optional(),
    /** true = además pausa al agente IA en ese chat (queda en atención humana). */
    pasarAHumano: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.texto || v.mediaUrl), "Indica texto y/o mediaUrl");

export async function apiSendMessage(companyId: string, input: z.infer<typeof sendMessageSchema>) {
  const { customer, convo } = await resolveChat(companyId, input.cliente, input.linea);
  if (convo.status === "CLOSED") throw new AppError("La conversación está cerrada", 409);
  const provider = convo.channel === "web" ? ("WEB" as const) : (await loadWhatsappSender(companyId))?.provider ?? null;
  if (!provider) throw new AppError("El negocio no tiene un WhatsApp activo para enviar", 409);
  const gate = await checkManualSendGate({ companyId, customerId: customer.id, provider, optOutAt: customer.optOutAt });
  if (!gate.ok) throw new AppError(gate.error, gate.reintentarEnSeg ? 429 : 409, gate.reintentarEnSeg ? { code: "RATE_LIMITED", details: { retryAfterSec: gate.reintentarEnSeg } } : undefined);

  let mensajeId: string;
  if (input.mediaUrl) {
    const r = await sendHumanMedia(companyId, convo.id, { mediaUrl: input.mediaUrl, mediaKind: mediaKind(input.mediaUrl), caption: input.texto || undefined, fileName: input.nombreArchivo }, { source: COPILOT_SOURCE });
    mensajeId = r.messageId;
  } else {
    const r = await sendHumanReply(companyId, convo.id, input.texto ?? "", { source: COPILOT_SOURCE });
    mensajeId = r.messageId;
  }
  let atencionHumana = convo.botPaused;
  if (input.pasarAHumano && !convo.botPaused) {
    await setHumanReason(convo.id, "API", "Mensaje enviado por un sistema externo");
    await setBotPaused(companyId, convo.id, true, { reason: "Mensaje enviado por un sistema externo" });
    atencionHumana = true;
  }
  return { mensajeId, cliente: clienteOut(customer), canal: convo.channel, atencionHumana };
}

// ---------------------------------------------------------------------------
// Recordatorios
// ---------------------------------------------------------------------------
export const scheduleReminderSchema = z
  .object({
    cliente: clienteRefSchema,
    mensaje: z.string().trim().min(1, "Indica el mensaje").max(3500),
    mediaUrl: mediaUrlSchema,
    /** Fecha y hora ISO con zona (2026-12-20T18:30:00-05:00)… */
    enviarEn: z.string().trim().max(40).optional(),
    /** …o dentro de cuántos minutos. */
    enMinutos: z.coerce.number().int().min(1).max(60 * 24 * 90).optional(),
  })
  .refine((v) => Boolean(v.enviarEn) !== Boolean(v.enMinutos), "Indica enviarEn o enMinutos (solo uno)");

export async function apiScheduleReminder(companyId: string, input: z.infer<typeof scheduleReminderSchema>) {
  const sendAt = input.enviarEn ? new Date(input.enviarEn) : new Date(Date.now() + (input.enMinutos ?? 0) * 60_000);
  if (isNaN(sendAt.getTime())) throw new AppError("enviarEn no es una fecha válida (usa ISO, ej. 2026-12-20T18:30:00-05:00)", 422);
  const { customer, convo } = await resolveChat(companyId, input.cliente);
  if (customer.optOutAt) throw new AppError("El cliente pidió no ser contactado", 409);
  if (convo.channel === "web") throw new AppError("El chat web no admite recordatorios programados", 409);
  await scheduleManualReminder(companyId, convo.id, { message: input.mensaje, sendAt, mediaUrl: input.mediaUrl ?? null, mediaType: input.mediaUrl ? mediaKind(input.mediaUrl) : null });
  // El servicio no devuelve el id: es el recordatorio manual más reciente de ese chat.
  const row = await prisma.scheduledMessage.findFirst({
    where: { companyId, conversationId: convo.id, type: ScheduledMessageType.CUSTOM, status: ScheduledMessageStatus.PENDING },
    orderBy: { createdAt: "desc" },
    select: { id: true, dueAt: true },
  });
  return { recordatorioId: row?.id ?? null, enviaEl: (row?.dueAt ?? sendAt).toISOString(), cliente: clienteOut(customer), nota: "Si cae fuera del horario del negocio, se mueve a la apertura." };
}

export async function apiCancelReminder(companyId: string, id: string) {
  if (!UUID_RE.test(id)) throw new AppError("id de recordatorio no válido", 422);
  const count = await cancelRemindersByIds(companyId, [id], "Cancelado por un sistema externo (API)");
  if (!count) throw new AppError("No hay un recordatorio pendiente con ese id", 404);
  return { cancelado: true };
}

// ---------------------------------------------------------------------------
// Pedidos
// ---------------------------------------------------------------------------
const ORDER_STATES = ["PEDIDO_REGISTRADO", "EN_COORDINACION", "DESPACHADO", "LISTO_PARA_RECOGER", "CANCELADO", "PENDIENTE_PAGO", "PAGADO", "ENTREGADO"] as const;

export const updateOrderSchema = z
  .object({
    estado: z.enum(ORDER_STATES).optional(),
    nota: z.string().trim().max(500).optional(),
    /** true = se le avisa al cliente del cambio de estado (con el mensaje del negocio). */
    avisar: z.boolean().optional(),
    guia: z.string().trim().max(120).nullable().optional(),
    clave: z.string().trim().max(60).nullable().optional(),
    courier: z.string().trim().max(80).nullable().optional(),
    costoEnvio: z.coerce.number().min(0).max(100000).optional(),
  })
  .refine((v) => Boolean(v.estado) || v.guia !== undefined || v.clave !== undefined || v.courier !== undefined || v.costoEnvio !== undefined, "Indica estado y/o datos de envío (guia, clave, courier, costoEnvio)");

/** Pedido por id, código (P-0001) o referencia externa. */
export async function findOrder(companyId: string, ref: string) {
  const raw = ref.trim();
  if (!raw) throw new AppError("Indica el pedido", 422);
  const where = UUID_RE.test(raw) ? { id: raw } : { orderCode: { equals: raw, mode: "insensitive" as const } };
  const found = await prisma.order.findFirst({ where: { companyId, ...where }, select: { id: true } });
  if (found) return found;
  const byRef = await prisma.order.findFirst({ where: { companyId, externalRef: { equals: raw, mode: "insensitive" } }, orderBy: { createdAt: "desc" }, select: { id: true } });
  if (!byRef) throw new AppError("Pedido no encontrado (usa su id, su código o su referencia externa)", 404);
  return byRef;
}

async function orderOut(companyId: string, orderId: string) {
  const d = await getOrderDetail(companyId, orderId);
  const o = d as unknown as { id: string; orderCode: string; status: string; paymentStatus?: string | null; totalAmount?: unknown; paidAmount?: unknown; externalRef?: string | null; trackingCode?: string | null };
  const n = (v: unknown) => (v == null ? null : Number(v));
  return { id: o.id, codigo: o.orderCode, estado: o.status, pago: o.paymentStatus ?? null, total: n(o.totalAmount), pagado: n(o.paidAmount), referenciaExterna: o.externalRef ?? null, guia: o.trackingCode ?? null };
}

export async function apiGetOrder(companyId: string, ref: string) {
  const order = await findOrder(companyId, ref);
  return orderOut(companyId, order.id);
}

export async function apiUpdateOrder(companyId: string, ref: string, input: z.infer<typeof updateOrderSchema>, actorName: string) {
  const order = await findOrder(companyId, ref);
  const text = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);
  const shipping = { trackingCode: text(input.guia), pickupKey: text(input.clave), courier: text(input.courier), shippingAmount: input.costoEnvio };
  // Primero el envío: así el aviso del estado ya sale con la guía.
  if (Object.values(shipping).some((v) => v !== undefined)) await updateOrderShipping(companyId, order.id, shipping);
  if (input.estado) {
    await updateOrderStatus(companyId, order.id, input.estado as OrderStatus, { note: input.nota ?? null, changedBy: actorName.slice(0, 60), notify: input.avisar === true });
  }
  return orderOut(companyId, order.id);
}

// ---------------------------------------------------------------------------
// Atención humana
// ---------------------------------------------------------------------------
export const handoffSchema = z.object({
  cliente: clienteRefSchema,
  /** true = pasa a una persona (el agente IA deja de responder); false = devuelve el chat al agente. */
  activar: z.boolean(),
  motivo: z.string().trim().max(200).optional(),
});

export async function apiHandoff(companyId: string, input: z.infer<typeof handoffSchema>) {
  const { customer, convo } = await resolveChat(companyId, input.cliente);
  if (input.activar) {
    if (!convo.botPaused) {
      const reason = input.motivo || "Pedido por un sistema externo";
      await setHumanReason(convo.id, "API", reason);
      await setBotPaused(companyId, convo.id, true, { reason });
    }
    return { atencionHumana: true, cambio: !convo.botPaused, cliente: clienteOut(customer) };
  }
  if (convo.botPaused) await setBotPaused(companyId, convo.id, false);
  return { atencionHumana: false, cambio: convo.botPaused, cliente: clienteOut(customer) };
}

// ---------------------------------------------------------------------------
// CRM y etiquetas
// ---------------------------------------------------------------------------
const names = z.array(z.string().trim().min(1).max(80)).max(20).optional();
export const crmSchema = z
  .object({
    cliente: clienteRefSchema,
    agregarEtiquetas: names,
    quitarEtiquetas: names,
    /** Nombre o id del tablero y de la columna a la que se mueve (los dos juntos). */
    crm: z.string().trim().max(80).optional(),
    columna: z.string().trim().max(80).optional(),
  })
  .refine((v) => Boolean(v.agregarEtiquetas?.length || v.quitarEtiquetas?.length || (v.crm && v.columna)), "Indica etiquetas y/o crm + columna")
  .refine((v) => Boolean(v.crm) === Boolean(v.columna), "crm y columna van juntos");

export async function apiCrm(companyId: string, input: z.infer<typeof crmSchema>) {
  const customer = await resolveCustomer(companyId, input.cliente);
  const add = input.agregarEtiquetas ?? [];
  const remove = input.quitarEtiquetas ?? [];
  const tags = add.length || remove.length ? await prisma.customerTag.findMany({ where: { companyId }, select: { id: true, name: true } }) : [];
  const idOf = (n: string) => tags.find((t) => t.id === n || t.name.toLowerCase() === n.toLowerCase())?.id;
  const missing = [...add, ...remove].filter((n) => !idOf(n));
  if (missing.length) throw new AppError(`No existen estas etiquetas en el negocio: ${missing.join(", ")}. La API no crea etiquetas.`, 422);

  let crmId: string | null = null;
  let columnId: string | null = null;
  if (input.crm && input.columna) {
    const boards = await prisma.crm.findMany({ where: { companyId }, select: { id: true, name: true, columns: { select: { id: true, name: true } } } });
    const board = boards.find((b) => b.id === input.crm || b.name.toLowerCase() === input.crm!.toLowerCase());
    if (!board) throw new AppError(`No existe el tablero «${input.crm}»`, 422);
    const col = board.columns.find((c) => c.id === input.columna || c.name.toLowerCase() === input.columna!.toLowerCase());
    if (!col) throw new AppError(`El tablero «${board.name}» no tiene la columna «${input.columna}»`, 422);
    crmId = board.id;
    columnId = col.id;
  }
  await applyCrmAndTagActions(companyId, customer.id, {
    tagIds: add.length ? add.map((n) => idOf(n)!) : null,
    removeTagIds: remove.length ? remove.map((n) => idOf(n)!) : null,
    crmId,
    crmColumnId: columnId,
  });
  return { cliente: clienteOut(customer), etiquetasAgregadas: add, etiquetasQuitadas: remove, movidoA: crmId ? { crm: input.crm, columna: input.columna } : null };
}

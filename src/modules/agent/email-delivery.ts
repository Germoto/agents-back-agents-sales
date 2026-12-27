/**
 * Entrega del producto digital POR CORREO, a pedido del cliente.
 *
 * Reglas (deterministas, el modelo no decide ninguna):
 *  - Solo con un PaymentReceipt APROBADO del mismo cliente/empresa.
 *  - Solo productos DIGITALES en modo STATIC con emailEnabled.
 *  - Correo validado en código; se guarda en Customer.email.
 *  - Límites: 3 envíos por comprobante en 24 h; mismo correo+productos en 10 min = ya enviado.
 *  - Adjuntos: archivos con sendByEmail, leídos por storagePath (nunca por URL) y
 *    acotados a la carpeta de la empresa; si superan el tope, van como links.
 *  - Remitente: dirección de la plataforma (MAIL_FROM) con el nombre del negocio.
 * El registro queda en receipt.metadata.emailDeliveries (auditoría y límites).
 */

import { findChatApprovedReceiptId } from "./chat-receipt";
import { renderSingleBrace, type FlatVars } from "../../lib/http-template";
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { mailerEnabled, sendMail } from "../../lib/mailer";
import { normalizeEmail, maskEmail } from "../../lib/email";
import { resolveOwnUpload, readUpload, storagePathFromUrl } from "../../lib/uploads";
import { signDownloadToken } from "../../lib/jwt";
import { normalizeFollowups } from "../../lib/product";
import { applySpintax } from "./reminder-templates";
import { digitalDeliveryEmail, type DeliveryEmailSection } from "./delivery.emails";
import { notifyOwner } from "./conversation.service";
import { actionVarPrefix, renderOptionalFollowups, stripActionParts } from "./delivery-optional";
import { isStickerType } from "../stickers/sticker-url";

const MAX_ATTACHMENTS_BYTES = 15 * 1024 * 1024;
const MAX_SENDS_PER_RECEIPT_24H = 3;
const DEDUPE_WINDOW_MS = 10 * 60 * 1000;

export type EmailDeliveryErrorCode =
  | "INVALID_EMAIL"
  | "NO_RECEIPT"
  | "NOT_APPROVED"
  | "NO_ELIGIBLE"
  | "MAIL_DISABLED"
  | "LIMIT"
  | "ALREADY_SENT"
  | "SEND_FAILED";

export class EmailDeliveryError extends Error {
  constructor(public code: EmailDeliveryErrorCode, message: string, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}

export interface EmailDeliveryRecord {
  email: string;
  productIds: string[];
  at: string;
  trigger: "agent" | "panel" | "web";
  attachments: number;
  byLinks: boolean;
  /** Mensajes adicionales incluidos en el correo. */
  followups?: number;
}

export interface SendDigitalDeliveryEmailInput {
  companyId: string;
  customerId: string;
  /** Comprobante concreto; si se omite, se usa el último APROBADO del cliente. */
  receiptId?: string | null;
  /** Chat que lo pide: sin `receiptId`, solo cuenta un pago aprobado de ESE chat. */
  conversationId?: string | null;
  /** Estado en memoria de ese chat (puede traer un pago recién aprobado aún sin guardar). */
  chatState?: { approvedReceiptIds?: string[] } | null;
  email: string;
  trigger: "agent" | "panel" | "web";
}

export interface SendDigitalDeliveryEmailResult {
  email: string;
  receiptId: string;
  products: string[];
  skippedProducts: string[];
  attachments: number;
  byLinks: boolean;
}

function readRecords(metadata: Prisma.JsonValue | null): EmailDeliveryRecord[] {
  const m = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? (metadata as Record<string, unknown>) : {};
  return Array.isArray(m.emailDeliveries) ? (m.emailDeliveries as EmailDeliveryRecord[]) : [];
}

/** Productos elegibles para entrega por correo dentro de un comprobante (o del último aprobado). */
export async function findEmailDeliverableReceipt(companyId: string, customerId: string, receiptId?: string | null, chat?: { conversationId: string; state?: { approvedReceiptIds?: string[] } | null } | null) {
  // Pedido desde un chat: solo vale un pago aprobado de ese chat (las líneas no se cruzan).
  const chatReceiptId = !receiptId && chat ? await findChatApprovedReceiptId(companyId, customerId, chat.conversationId, chat.state) : null;
  if (!receiptId && chat && !chatReceiptId) throw new EmailDeliveryError("NO_RECEIPT", "No hay un pago aprobado en este chat.");
  const id = receiptId ?? chatReceiptId;
  const receipt = id
    ? await prisma.paymentReceipt.findFirst({ where: { id, companyId } })
    : await prisma.paymentReceipt.findFirst({
        where: { companyId, customerId, status: "APROBADO" },
        // Los pagos antiguos no tienen fecha de validación: sin «nulls last» quedaban primero.
        orderBy: [{ validatedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
      });
  if (!receipt) throw new EmailDeliveryError("NO_RECEIPT", "No hay un pago aprobado para este cliente.");
  if (receipt.status !== "APROBADO") throw new EmailDeliveryError("NOT_APPROVED", "El pago aún no está aprobado.");
  if (receipt.customerId && receipt.customerId !== customerId) {
    throw new EmailDeliveryError("NO_RECEIPT", "El comprobante no pertenece a este cliente.");
  }
  const ids = receipt.productIds?.length ? receipt.productIds : receipt.productId ? [receipt.productId] : [];
  const products = ids.length
    ? await prisma.product.findMany({
        where: { id: { in: ids }, companyId },
        include: { digitalDelivery: true, files: { orderBy: { sortOrder: "asc" } } },
      })
    : [];
  const candidates = products.filter(
    (p) =>
      p.productType === "DIGITAL" &&
      p.digitalDelivery &&
      (p.digitalDelivery.assignmentMode === "STATIC" || p.digitalDelivery.assignmentMode === "HTTP_ACTION") &&
      p.digitalDelivery.emailEnabled &&
      (p.digitalDelivery.emailBody?.trim() || p.digitalDelivery.instructions?.trim()),
  );
  // HTTP_ACTION: el correo solo puede ir si la API ya generó el acceso para ESTE comprobante
  // (las variables {api.…} salen de esa ejecución); si no, se entrega a mano.
  const httpVarsByProduct: Record<string, FlatVars> = {};
  const eligible: typeof candidates = [];
  for (const p of candidates) {
    if (p.digitalDelivery!.assignmentMode !== "HTTP_ACTION") {
      eligible.push(p);
      continue;
    }
    const run = await prisma.httpActionRun.findFirst({
      where: { companyId, receiptId: receipt.id, productId: p.id, status: "OK" },
      orderBy: { createdAt: "desc" },
      select: { response: true },
    });
    const vars = (run?.response as { vars?: FlatVars } | null)?.vars;
    if (vars && Object.keys(vars).length) {
      httpVarsByProduct[p.id] = vars;
      eligible.push(p);
    } else if (p.digitalDelivery!.httpActionOptional) {
      // La acción era solo un extra: el correo sale sin los párrafos que dependían de ella
      // (si el cuerpo entero dependía de la acción no hay nada que enviar).
      const prefix = await actionVarPrefix(companyId, p.digitalDelivery!.httpActionId);
      const body = (p.digitalDelivery!.emailBody?.trim() || p.digitalDelivery!.instructions || "").trim();
      if (stripActionParts(body, prefix).text.trim()) eligible.push(p);
    }
  }
  const skipped = products.filter((p) => !eligible.includes(p)).map((p) => p.name);
  return { receipt, eligible, skipped, httpVarsByProduct };
}

/**
 * Cumple el correo PENDIENTE del estado (state.pendingDeliveryEmail) tras una
 * aprobación fuera del turno del modelo (recheck en 2º plano, webhook de
 * Mercado Pago). Best-effort: nunca lanza. Si envía, limpia el pendiente y
 * marca lastEmailDeliveryAt; si falla, deja el pendiente (el agente lo
 * reintenta cuando el cliente vuelva a escribir) y devuelve el código.
 */
export async function fulfillPendingDeliveryEmail(opts: {
  companyId: string;
  customerId: string;
  /** Chat del correo pendiente: el acceso que sale es el del pago de ese chat. */
  conversationId?: string | null;
  state: { pendingDeliveryEmail?: string | null; lastEmailDeliveryAt?: string | null; lastEmailDeliveredTo?: string | null; approvedReceiptIds?: string[]; [key: string]: unknown };
}): Promise<{ sent: true; email: string; products: string[] } | { sent: false; email: string | null; code: string | null }> {
  const email = normalizeEmail(opts.state.pendingDeliveryEmail);
  if (!email) return { sent: false, email: null, code: null };
  try {
    const r = await sendDigitalDeliveryEmail({ companyId: opts.companyId, customerId: opts.customerId, email, trigger: "agent", conversationId: opts.conversationId ?? null, chatState: opts.state });
    opts.state.pendingDeliveryEmail = null;
    opts.state.lastEmailDeliveryAt = new Date().toISOString();
    opts.state.lastEmailDeliveredTo = r.email;
    return { sent: true, email: r.email, products: r.products };
  } catch (err) {
    const code = err instanceof EmailDeliveryError ? err.code : "SEND_FAILED";
    // Ya enviado / sin producto elegible: no tiene sentido mantener el pendiente.
    if (code === "ALREADY_SENT" || code === "NO_ELIGIBLE" || code === "INVALID_EMAIL" || code === "LIMIT") {
      opts.state.pendingDeliveryEmail = null;
    }
    console.warn(`[email-delivery] correo pendiente no enviado (${code}) customer=${opts.customerId}`);
    return { sent: false, email, code };
  }
}

export async function sendDigitalDeliveryEmail(input: SendDigitalDeliveryEmailInput): Promise<SendDigitalDeliveryEmailResult> {
  const email = normalizeEmail(input.email);
  if (!email) throw new EmailDeliveryError("INVALID_EMAIL", "El correo no tiene un formato válido.");
  if (!mailerEnabled()) throw new EmailDeliveryError("MAIL_DISABLED", "El envío de correos no está disponible.");

  const { receipt, eligible, skipped, httpVarsByProduct } = await findEmailDeliverableReceipt(
    input.companyId,
    input.customerId,
    input.receiptId,
    input.conversationId ? { conversationId: input.conversationId, state: input.chatState } : null,
  );
  if (!eligible.length) {
    throw new EmailDeliveryError("NO_ELIGIBLE", "Ninguno de los productos pagados tiene entrega por correo habilitada.", {
      skippedProducts: skipped,
    });
  }

  // Límites por comprobante (memoria en metadata: no depende del historial del chat).
  const records = readRecords(receipt.metadata);
  const now = Date.now();
  const productIds = eligible.map((p) => p.id).sort();
  const recent24h = records.filter((r) => now - Date.parse(r.at) < 24 * 60 * 60 * 1000);
  const dup = records.find(
    (r) => r.email === email && now - Date.parse(r.at) < DEDUPE_WINDOW_MS && [...r.productIds].sort().join(",") === productIds.join(","),
  );
  if (dup) throw new EmailDeliveryError("ALREADY_SENT", "Ese acceso ya se envió a ese correo hace un momento.", { at: dup.at });
  if (recent24h.length >= MAX_SENDS_PER_RECEIPT_24H) {
    throw new EmailDeliveryError("LIMIT", "Se alcanzó el máximo de envíos por correo para esta compra (3 en 24 h).");
  }

  const [company, customer] = await Promise.all([
    prisma.company.findUnique({ where: { id: input.companyId }, select: { name: true } }),
    prisma.customer.findFirst({ where: { id: input.customerId, companyId: input.companyId }, select: { name: true } }),
  ]);
  const companyName = company?.name ?? "Tu negocio";

  // Adjuntos: multimedia de los mensajes adicionales + archivos marcados, siempre de la
  // carpeta de ESTA empresa y hasta el tope total; lo que no cabe (o es externo) va como link.
  const attachments: Array<{ filename: string; content: Buffer; contentType?: string }> = [];
  const attachedUrls = new Set<string>();
  let attachedBytes = 0;
  let byLinks = false;
  let followupCount = 0;
  const sections: DeliveryEmailSection[] = [];
  for (const p of eligible) {
    const dd = p.digitalDelivery!;
    const links: DeliveryEmailSection["links"] = [];
    const attachOrLink = async (url: string, storagePath: string | null, name: string, mimeType?: string) => {
      if (attachedUrls.has(url)) return;
      const resolved = storagePath ? await resolveOwnUpload(storagePath, { companyId: input.companyId }) : null;
      if (resolved && attachedBytes + resolved.size <= MAX_ATTACHMENTS_BYTES) {
        attachments.push({ filename: name || resolved.fileName, content: await readUpload(resolved), contentType: mimeType || undefined });
        attachedBytes += resolved.size;
        attachedUrls.add(url);
      } else {
        byLinks = true;
        links.push({ name: name || resolved?.fileName || url.split("/").pop() || "archivo", url });
      }
    };
    // Mensajes adicionales: mismo orden que en WhatsApp (texto → párrafo; media → adjunto/link).
    const extras: string[] = [];
    // Acción como extra: mismas reglas que en WhatsApp (variables resueltas o párrafo fuera).
    const optionalPrefix = dd.assignmentMode === "HTTP_ACTION" && dd.httpActionOptional ? await actionVarPrefix(input.companyId, dd.httpActionId) : null;
    const followups = optionalPrefix
      ? renderOptionalFollowups(normalizeFollowups(dd), httpVarsByProduct[p.id] ?? {}, optionalPrefix).items
      : normalizeFollowups(dd);
    for (const f of followups) {
      followupCount += 1;
      if (f.message?.trim()) extras.push(f.message.trim());
      const url = f.mediaUrl?.trim();
      // Un sticker es un adorno del chat: no se adjunta al correo.
      if (url && !isStickerType(f.mediaType)) {
        const known = p.files.find((x) => x.url === url);
        await attachOrLink(url, known?.storagePath || storagePathFromUrl(url), known?.originalName || "", known?.mimeType);
      }
    }
    for (const f of p.files.filter((x) => x.sendByEmail || x.privateDownload)) {
      if (f.privateDownload) {
        // Archivo protegido: SIEMPRE como enlace firmado (7 días), nunca adjunto.
        const signed = `${f.url}?t=${encodeURIComponent(signDownloadToken({ companyId: input.companyId, fileId: f.id, ref: `receipt:${receipt.id}` }))}`;
        links.push({ name: f.originalName || f.description || "archivo", url: signed });
        byLinks = true;
        continue;
      }
      await attachOrLink(f.url, f.storagePath || null, f.originalName, f.mimeType);
    }
    sections.push({
      productName: p.name,
      bodyText: applySpintax(
        optionalPrefix
          ? stripActionParts(renderSingleBrace((dd.emailBody?.trim() || dd.instructions).trim(), httpVarsByProduct[p.id] ?? {}), optionalPrefix).text
          : renderSingleBrace((dd.emailBody?.trim() || dd.instructions).trim(), httpVarsByProduct[p.id] ?? {}),
      ),
      extras: extras.map(applySpintax),
      links,
    });
  }

  const subject =
    eligible.length === 1
      ? eligible[0].digitalDelivery!.emailSubject?.trim() || `Tu acceso a ${eligible[0].name} — ${companyName}`
      : `Tus accesos — ${companyName}`;
  const mail = digitalDeliveryEmail({ companyName, customerName: customer?.name, sections, attachmentCount: attachments.length });

  try {
    await sendMail({ to: email, fromName: `${companyName} vía FlowApp`, subject, html: mail.html, text: mail.text, attachments });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[email-delivery] fallo SMTP company=${input.companyId} receipt=${receipt.id} to=${maskEmail(email)}: ${msg}`);
    void notifyOwner(
      input.companyId,
      `⚠️ No pude enviar el acceso por correo a ${email} (${eligible.map((p) => p.name).join(", ")}). Revisa el chat del cliente: la entrega por WhatsApp sigue disponible.`,
      { conversationId: input.conversationId ?? null },
    ).catch(() => undefined);
    throw new EmailDeliveryError("SEND_FAILED", "No se pudo enviar el correo en este momento.");
  }

  // Registro: correo del cliente + auditoría en el comprobante.
  const record: EmailDeliveryRecord = {
    email,
    productIds,
    at: new Date(now).toISOString(),
    trigger: input.trigger,
    attachments: attachments.length,
    byLinks,
    followups: followupCount,
  };
  const baseMeta = receipt.metadata && typeof receipt.metadata === "object" && !Array.isArray(receipt.metadata) ? (receipt.metadata as Record<string, unknown>) : {};
  await Promise.all([
    prisma.paymentReceipt.update({
      where: { id: receipt.id },
      data: { metadata: { ...baseMeta, emailDeliveries: [...records, record] } as unknown as Prisma.InputJsonValue },
    }),
    prisma.customer.updateMany({ where: { id: input.customerId, companyId: input.companyId }, data: { email } }),
  ]);
  console.log(
    `[email-delivery] enviado company=${input.companyId} receipt=${receipt.id} to=${maskEmail(email)} products=${eligible.length} followups=${followupCount} attachments=${attachments.length} byLinks=${byLinks} trigger=${input.trigger}`,
  );

  return {
    email,
    receiptId: receipt.id,
    products: eligible.map((p) => p.name),
    skippedProducts: skipped,
    attachments: attachments.length,
    byLinks,
  };
}

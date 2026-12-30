/**
 * Ejecuta la secuencia de acciones de una campaña para UN destinatario.
 *
 * Reutiliza la infraestructura de envío del agente:
 *  - loadWhatsappSender + flushOutbox/deliver (envío secuencial con media, firma,
 *    registro en ConversationMessage).
 *  - muteCustomerToHuman (modo humano), applyCrmAndTagActions (etiquetar/mover CRM),
 *    notifyOwner (aviso al dueño).
 *
 * Para acciones que requieren un Customer/Conversation (enviar, etiquetar, mover,
 * handoff) se hace upsert con loadOrCreateConversation. Los números importados que
 * aún no eran Customer se materializan aquí, en el momento del envío.
 *
 * Negocio con varias líneas de WhatsApp: el envío sale por la línea del chat del
 * contacto y NUNCA se crea un chat para enviar. Sin chat, el contacto se omite.
 */

import { prisma } from "../../lib/prisma";
import { loadWhatsappSender, mediaKindFor, sendMedia, sendText, type WhatsappSender } from "../agent/outbound";
import { applyFirma } from "../agent/firma";
import { companyHasLines, getLine } from "../whatsapp-lines/lines.core";
import { isDisconnectedError } from "../whatsapp-lines/line-state";
import { findChatOnLine, loadRecipientChat, resolveAudienceLines, SKIP_NO_CHAT, skipLineOff } from "./campaign-lines";
import type { ConversationState } from "../agent/conversation.service";
import { applySpintax } from "../agent/reminder-templates";
import { flushOutbox, sleep, type DeliveryIds } from "../agent/delivery";
import type { OutboxMessage } from "../agent/agent-tools";
import { muteCustomerToHuman } from "../agent/agent-tools";
import { loadOrCreateConversation, notifyOwner, saveState, recordMessage } from "../agent/conversation.service";
import { chatLinkLine } from "../../lib/panel-url";
import { applyCrmAndTagActions } from "../crm/crm.service";
import { metaWa, META_WINDOW_REASON } from "../../lib/meta-wa-client";
import { isWithin24hWindow, substituteTemplateParams } from "../agent/session-window";
import { NO_RETRY_SOURCES } from "../agent/delivery-policy";
import {
  parseActions,
  type CampaignAction,
  type CampaignMessageItem,
  type CampaignMetaTemplate,
} from "./campaigns.types";

export interface RunnerRecipient {
  id?: string;
  customerId?: string | null;
  phone: string;
  name?: string | null;
  /** Con varias líneas: chat y línea guardados al lanzar la campaña. */
  conversationId?: string | null;
  lineId?: string | null;
}

/** El contacto no se envía (sin chat, línea apagada…): el motor lo marca «Omitido». */
export class CampaignSkipError extends Error {}

/** La línea del contacto está desconectada: el contacto vuelve a esperar, no falla. */
export class CampaignLineDownError extends Error {
  constructor(public readonly lineId: string | null, message: string) {
    super(message);
  }
}

export interface RunnerCampaign {
  id: string;
  name: string;
  actions: unknown;
  /** Producto en foco de la campaña; se siembra en Conversation.state. */
  contextProductId?: string | null;
  /** Etiquetas a aplicar a cada destinatario alcanzado. */
  contextTagIds?: string[];
  /** Etiquetas a QUITAR a cada destinatario alcanzado. */
  contextRemoveTagIds?: string[];
  /** Plantilla de Meta para destinatarios fuera de la ventana de 24h (opcional). */
  metaTemplate?: CampaignMetaTemplate | null;
}

/** Reemplaza placeholders simples del mensaje ({nombre}) con datos del destinatario. */
function substituteVars(text: string, recipient: RunnerRecipient): string {
  // Spintax {a|b|c} → variación por destinatario (anti-ban), antes de {nombre}.
  text = applySpintax(text);
  const name = (recipient.name ?? "").trim();
  return text.replace(/\{nombre\}/gi, name);
}

/** Mapea un mensaje de campaña al OutboxMessage que entiende flushOutbox. */
function toOutbox(msg: CampaignMessageItem, recipient: RunnerRecipient): OutboxMessage {
  if (msg.type === "text") {
    return { kind: "text", text: substituteVars(msg.text ?? "", recipient) };
  }
  return {
    kind: "media",
    mediaUrl: msg.mediaUrl,
    mediaKind: mediaKindFor(msg.type),
    caption: msg.text ? substituteVars(msg.text, recipient) : undefined,
    fileName: msg.fileName,
  };
}

function actionsNeedConversation(actions: CampaignAction[]): boolean {
  return actions.some(
    (a) => a.type === "send-message" || a.type === "handoff" || a.type === "tag" || a.type === "crm-move",
  );
}

/** Únicos de un array de ids, ignorando vacíos. */
function uniqueIds(ids: string[]): string[] {
  return Array.from(new Set(ids.filter(Boolean)));
}

/**
 * Ejecuta todas las acciones de la campaña contra el destinatario. Lanza si no hay
 * cuenta de WhatsApp activa o si falla un envío crítico (el driver lo marca FAILED).
 * Cuando `persist` es true, va actualizando CampaignRecipient.actionIndex (reanudación).
 */
/**
 * Prueba sin chat en la línea elegida: salen solo los mensajes (con la firma), sin
 * registrarlos en ningún chat, porque en campañas nunca se crea uno.
 */
async function sendUnrecorded(sender: WhatsappSender, to: string, outbox: OutboxMessage[], companyId: string): Promise<{ sent: number; failed: number; lastError?: string }> {
  let sent = 0;
  let failed = 0;
  let lastError: string | undefined;
  for (let i = 0; i < outbox.length; i++) {
    const msg = outbox[i];
    try {
      if (msg.kind === "media" && msg.mediaUrl) {
        const caption = await applyFirma(companyId, msg.caption);
        await sendMedia(sender, to, msg.mediaKind ?? "image", msg.mediaUrl, caption ?? undefined, msg.fileName);
      } else if (msg.text) {
        await sendText(sender, to, (await applyFirma(companyId, msg.text)) ?? msg.text);
      }
      sent++;
    } catch (err) {
      failed++;
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (i < outbox.length - 1) await sleep(900);
  }
  return { sent, failed, lastError };
}

export async function runRecipientActions(
  companyId: string,
  campaign: RunnerCampaign,
  recipient: RunnerRecipient,
  opts: { persist: boolean; /** Prueba: sale por esta línea (null = principal) y no exige chat. */ testLineId?: string | null } = { persist: true },
): Promise<void> {
  const actions = parseActions(campaign.actions);
  if (!actions.length) return;

  const to = recipient.phone.replace(/\D/g, "");
  if (!to) throw new Error("Teléfono inválido");

  // Negocio con varias líneas: el chat EXISTENTE del contacto decide la línea. Aquí nunca
  // se crea un chat; esta guarda es aparte del filtro que se hace al lanzar la campaña.
  const hasLines = await companyHasLines(companyId);
  const isTest = opts.testLineId !== undefined;
  let lineId: string | null = null;
  let lineChat: { id: string; customerId: string; lineId: string | null; state: unknown } | null = null;
  if (hasLines) {
    if (isTest) {
      lineId = opts.testLineId ?? null;
      lineChat = await findChatOnLine(companyId, recipient.phone, lineId);
    } else {
      if (recipient.conversationId) {
        lineChat = await loadRecipientChat(companyId, recipient.conversationId);
        // El chat ya no existe o cambió de línea desde que se lanzó la campaña.
        if (lineChat && (lineChat.lineId ?? null) !== (recipient.lineId ?? null)) lineChat = null;
      } else {
        // Destinatario anterior al registro por línea: se busca su chat, sin crear nada.
        const [found] = (await resolveAudienceLines(companyId, [recipient.phone])) ?? [];
        if (found?.skip && found.skip !== SKIP_NO_CHAT) throw new CampaignSkipError(found.skip);
        lineChat = found?.conversationId ? await loadRecipientChat(companyId, found.conversationId) : null;
      }
      if (!lineChat) throw new CampaignSkipError(SKIP_NO_CHAT);
      lineId = lineChat.lineId ?? null;
    }
  }

  const sender = await loadWhatsappSender(companyId, hasLines && lineId ? { lineId } : undefined);
  if (!sender) {
    if (hasLines && lineId) throw new CampaignSkipError(skipLineOff((await getLine(companyId, lineId))?.label));
    throw new Error("No hay una cuenta de WhatsApp activa para enviar");
  }

  const contextTagIds = uniqueIds(campaign.contextTagIds ?? []);
  const contextRemoveTagIds = uniqueIds(campaign.contextRemoveTagIds ?? []);
  const hasContext =
    Boolean(campaign.contextProductId) || contextTagIds.length > 0 || contextRemoveTagIds.length > 0;

  let customerId = recipient.customerId ?? null;
  let conversationId: string | null = null;

  if (hasLines ? Boolean(lineChat) : actionsNeedConversation(actions) || hasContext) {
    const convo = lineChat
      ? { customerId: lineChat.customerId, conversationId: lineChat.id, state: (lineChat.state as ConversationState) ?? {} }
      : await loadOrCreateConversation(companyId, recipient.phone, null);
    customerId = convo.customerId;
    conversationId = convo.conversationId;

    // Sembrar el CONTEXTO de la campaña ANTES de enviar los mensajes:
    //  - Producto en foco: se guarda en Conversation.state (selectedProductId) para
    //    que el agente sepa de qué producto hablar cuando el cliente responda. NO se
    //    marca presentado (presentedProductIds), así el bot puede enviar la ficha si
    //    el cliente pide más info.
    //  - Etiquetas: se aplican al Customer alcanzado (segmentación).
    if (campaign.contextProductId) {
      await saveState(conversationId, { ...convo.state, selectedProductId: campaign.contextProductId }).catch(
        () => undefined,
      );
    }
    if ((contextTagIds.length || contextRemoveTagIds.length) && customerId) {
      await applyCrmAndTagActions(companyId, customerId, {
        tagIds: contextTagIds,
        removeTagIds: contextRemoveTagIds,
      }).catch(() => undefined);
    }
  }

  // Ventana de 24h de Meta: los mensajes libres de la campaña solo pueden ir a
  // destinatarios que escribieron hace <24h. Fuera de ventana: plantilla de la
  // campaña (si está configurada, UNA vez por destinatario) o FAILED con razón.
  let outsideMetaWindow = false;
  if (sender.provider === "META" && actions.some((a) => a.type === "send-message")) {
    outsideMetaWindow = customerId ? !(await isWithin24hWindow(companyId, customerId)) : true;
  }
  let templateSent = false;

  for (let i = 0; i < actions.length; i++) {
    const action = actions[i];

    if (action.type === "send-message") {
      if (sender.provider === "META" && outsideMetaWindow) {
        const tpl = campaign.metaTemplate;
        if (!tpl) throw new Error(META_WINDOW_REASON);
        if (!templateSent) {
          const params = substituteTemplateParams(tpl.params, { nombre: recipient.name });
          const tplSent = await metaWa.sendTemplate(sender, to, tpl.name, tpl.language, params);
          templateSent = true;
          if (conversationId) {
            await recordMessage({
              companyId,
              customerId: customerId!,
              conversationId,
              role: "ASSISTANT",
              message: `📋 Plantilla de Meta "${tpl.name}" enviada (destinatario fuera de la ventana de 24h).`,
              // Con el id de Meta, el webhook de estados le pone las aspas.
              gatewayId: tplSent.wamid,
              deliveryStatus: tplSent.wamid ? "pending" : null,
              rawPayload: { source: NO_RETRY_SOURCES.metaTemplate },
            }).catch(() => undefined);
          }
        }
        // Los demás mensajes libres de la campaña se omiten: Meta los rechazaría.
      } else {
        const outbox = action.messages.map((m) => toOutbox(m, recipient));
        const ids: DeliveryIds = {
          companyId,
          customerId: customerId!,
          conversationId: conversationId!,
        };
        // Sin chat (solo pasa en la prueba de un negocio con líneas): mensajes sin registrar.
        const result = conversationId && customerId ? await flushOutbox(sender, to, outbox, ids) : await sendUnrecorded(sender, to, outbox, companyId);
        // Línea desconectada y no salió nada: el contacto espera, no cuenta como fallo.
        if (hasLines && result.failed > 0 && result.sent === 0 && isDisconnectedError(result.lastError)) {
          const label = lineId ? (await getLine(companyId, lineId))?.label ?? "quitada" : "Principal";
          throw new CampaignLineDownError(lineId, `La línea ${label} está desconectada`);
        }
        // A diferencia del agente (donde el error se traga para no romper el
        // turno), en campañas un rechazo del gateway debe marcar el FAILED.
        if (result.failed > 0) {
          throw new Error(
            result.sent === 0
              ? "El gateway rechazó el envío del mensaje"
              : `El gateway rechazó ${result.failed} de ${result.sent + result.failed} mensajes`,
          );
        }
      }
    } else if (action.type === "wait") {
      await sleep(Math.max(0, action.seconds) * 1000);
    } else if (action.type === "tag") {
      if (action.addTagIds?.length && customerId) {
        await applyCrmAndTagActions(companyId, customerId, { tagIds: action.addTagIds });
      }
      if (action.removeTagIds?.length && customerId) {
        await prisma.customerTagLink
          .deleteMany({ where: { customerId, tagId: { in: action.removeTagIds } } })
          .catch(() => undefined);
      }
    } else if (action.type === "crm-move") {
      if (customerId) {
        await applyCrmAndTagActions(companyId, customerId, {
          crmId: action.crmId,
          crmColumnId: action.columnId,
        });
      }
    } else if (action.type === "handoff") {
      if (conversationId) {
        await muteCustomerToHuman(companyId, conversationId, recipient.phone);
      }
      if (action.notifyOwner) {
        await notifyOwner(
          companyId,
          `📣 Campaña "${campaign.name}": ${recipient.phone} pasó a atención humana.` + chatLinkLine(conversationId),
        );
      }
    }

    if (opts.persist && recipient.id) {
      await prisma.campaignRecipient
        .update({ where: { id: recipient.id }, data: { actionIndex: i + 1 } })
        .catch(() => undefined);
    }
  }
}

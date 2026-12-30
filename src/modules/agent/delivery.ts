/**
 * Entrega de mensajes salientes (texto/multimedia) con registro en la
 * conversación. Compartido por el turno del agente IA y el motor de flujos
 * (extraído de agent.service.ts para evitar ciclos de imports).
 */

import { recordMessage, notifyOwner } from "./conversation.service";
import { sendText, sendMedia, sendPoll, sendTyping, supportsPolls, type WhatsappSender } from "./outbound";
import { applyFirma } from "./firma";
import { applySpintax } from "./reminder-templates";
import { decodeEntities } from "../../lib/html-entities";
import type { OutboxMessage } from "./agent-tools";
import { stickerSafeKind } from "../stickers/sticker-url";
import { VOICE_SOURCE } from "../voice/voice-limits";

/**
 * Pausa entre envíos para preservar el ORDEN en WhatsApp (sin esto, mensajes y
 * adjuntos enviados muy rápido pueden reordenarse o limitarse por rate).
 */
export const OUTBOX_GAP_MS = 900;

/**
 * Gap efectivo entre mensajes consecutivos del bot según la config de la
 * empresa: si activó la pausa (Empresa → Ritmo de mensajes) se usan sus
 * segundos; si no, el ritmo estándar OUTBOX_GAP_MS.
 */
export function gapMsFor(business: { messageGapEnabled?: boolean; messageGapSeconds?: number } | null | undefined): number {
  if (business?.messageGapEnabled && business.messageGapSeconds && business.messageGapSeconds > 0) {
    return business.messageGapSeconds * 1000;
  }
  return OUTBOX_GAP_MS;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface DeliveryIds {
  companyId: string;
  customerId: string;
  conversationId: string;
}

/** Texto legible de una encuesta para el historial/panel: «📊 pregunta» + opciones con ▢. */
export function pollRecordText(question: string, options: string[]): string {
  return [`📊 ${question}`, ...options.map((o) => `▢ ${o}`)].join("\n");
}

/** Texto que acompaña el link de respaldo de un adjunto de Drive que no llegó. */
export function fallbackLinkText(link: string): string {
  return `Por si el archivo no se abre, aquí lo tienes: ${link}`;
}

/** Envía un texto normal y lo registra (ruta compartida por texto y fallback de encuesta). */
async function deliverText(sender: WhatsappSender, to: string, raw: string, ids: DeliveryIds): Promise<void> {
  const spun = decodeEntities(applySpintax(raw));
  const text = (await applyFirma(ids.companyId, spun)) ?? spun;
  const r = await sendText(sender, to, text);
  await recordMessage({
    companyId: ids.companyId,
    customerId: ids.customerId,
    conversationId: ids.conversationId,
    role: "ASSISTANT",
    message: text,
    gatewayId: r.gatewayId,
    deliveryStatus: r.gatewayId ? "pending" : null,
  });
}

/**
 * Envía un mensaje y lo registra en la conversación. Devuelve true si el
 * gateway lo aceptó; false si falló (el error se traga aquí para no romper el
 * turno del agente/flujo — las campañas sí usan el retorno para marcar FAILED).
 */
export async function deliver(
  sender: WhatsappSender,
  to: string,
  msg: OutboxMessage,
  ids: DeliveryIds,
  /** Opcional: aquí queda el motivo del último fallo (las campañas lo leen para reconocer una línea desconectada). */
  report?: { lastError?: string },
): Promise<boolean> {
  try {
    // Un sticker no lleva texto pegado: sale el sticker y después el texto, como dos
    // mensajes (así quedan también en el panel).
    if (msg.kind === "media" && msg.mediaUrl && msg.caption?.trim() && stickerSafeKind(msg.mediaKind ?? "image", msg.mediaUrl) === "sticker") {
      const stickerOk = await deliver(sender, to, { ...msg, caption: undefined }, ids);
      const textOk = await deliver(sender, to, { kind: "text", text: msg.caption }, ids);
      return stickerOk && textOk;
    }
    if (msg.kind === "media" && msg.mediaUrl && msg.voice) {
      // Nota de voz del agente: viaja sin texto (un audio no admite firma ni caption) y
      // en el panel queda el texto dicho, que también es lo que el agente ve en su historial.
      // «Grabando audio…» justo antes de que llegue (WhatsApp lo apaga al recibir el mensaje).
      await sendTyping(sender, to, "recording").catch(() => undefined);
      const r = await sendMedia(sender, to, "audio", msg.mediaUrl, undefined, undefined, { ptt: true, seconds: msg.voice.seconds });
      await recordMessage({
        companyId: ids.companyId,
        customerId: ids.customerId,
        conversationId: ids.conversationId,
        role: "ASSISTANT",
        message: msg.voice.transcript,
        mediaUrl: msg.mediaUrl,
        mediaType: "audio",
        gatewayId: r.gatewayId,
        deliveryStatus: r.gatewayId ? "pending" : null,
        rawPayload: { source: VOICE_SOURCE, seconds: msg.voice.seconds },
      });
    } else if (msg.kind === "media" && msg.mediaUrl) {
      // Spintax {a|b|c} resuelto al enviar (cada cliente recibe una variante);
      // la firma se aplica solo cuando el media trae caption con texto.
      const caption = await applyFirma(ids.companyId, msg.caption ? decodeEntities(applySpintax(msg.caption)) : msg.caption);
      // Un «sticker» solo sale como sticker si viene de la galería; si no, como imagen.
      const kind = stickerSafeKind(msg.mediaKind ?? "image", msg.mediaUrl);
      const r = await sendMedia(sender, to, kind, msg.mediaUrl, caption ?? undefined, msg.fileName);
      await recordMessage({
        companyId: ids.companyId,
        customerId: ids.customerId,
        conversationId: ids.conversationId,
        role: "ASSISTANT",
        message: caption ?? null,
        mediaUrl: msg.mediaUrl,
        mediaType: kind,
        fileName: msg.mediaKind === "document" ? (msg.fileName ?? null) : null,
        gatewayId: r.gatewayId,
        deliveryStatus: r.gatewayId ? "pending" : null,
        // Adjunto de Drive: el worker de entrega manda este link si el adjunto no llega.
        ...(msg.fallbackLink ? { rawPayload: { source: "drive", fallbackLink: msg.fallbackLink } } : {}),
      });
    } else if (msg.kind === "poll" && msg.pollQuestion && (msg.pollOptions?.length ?? 0) >= 2) {
      // Encuesta nativa (solo flujos). Sin firma: la pregunta tiene tope de 255
      // caracteres y es lo que WhatsApp muestra como título de la botonera.
      const question = decodeEntities(applySpintax(msg.pollQuestion));
      const options = (msg.pollOptions ?? []).map((o) => decodeEntities(applySpintax(o)));
      const fallback = msg.pollFallbackText || [question, "", ...options.map((o, i) => `${i + 1}. ${o}`)].join("\n");
      if (!supportsPolls(sender)) {
        // Meta / chat web: el mismo bloque se envía como menú numerado.
        await deliverText(sender, to, fallback, ids);
        return true;
      }
      try {
        const r = await sendPoll(sender, to, { question, options, selectable: msg.pollSelectable ?? 1 });
        await recordMessage({
          companyId: ids.companyId,
          customerId: ids.customerId,
          conversationId: ids.conversationId,
          role: "ASSISTANT",
          message: pollRecordText(question, options),
          gatewayId: r.gatewayId,
          deliveryStatus: r.gatewayId ? "pending" : null,
          rawPayload: { source: "poll", question, options, selectable: msg.pollSelectable ?? 1 },
        });
      } catch (err) {
        // El gateway rechazó la encuesta: el flujo no se queda mudo, va el menú numerado.
        console.warn("[flow] encuesta rechazada por el gateway, se envía como texto:", err instanceof Error ? err.message : err);
        await deliverText(sender, to, fallback, ids);
      }
    } else if (msg.text) {
      await deliverText(sender, to, msg.text, ids);
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error("[agent] error enviando WhatsApp:", reason);
    if (report) report.lastError = reason;
    // Con Meta, el fallo de media es síncrono (subida/tamaño rechazados): avisar
    // al dueño con el motivo claro (antes esto lo hacía el webhook de status).
    // Para SMS Tools se mantiene el comportamiento de solo loguear.
    if (sender.provider === "META" && msg.kind === "media") {
      await notifyOwner(
        ids.companyId,
        `⚠️ No se pudo enviar un archivo al cliente por WhatsApp (Meta).\nMotivo: ${reason}`,
        { conversationId: ids.conversationId },
      ).catch(() => undefined);
    }
    // Nota de voz rechazada en el acto: lo que se iba a decir sale como texto.
    if (msg.kind === "media" && msg.voice?.transcript) {
      try {
        await deliverText(sender, to, msg.voice.transcript, ids);
        return true;
      } catch (e) {
        console.error("[agent] tampoco se pudo enviar el texto de la nota de voz:", e instanceof Error ? e.message : e);
      }
    }
    // Adjunto de Drive rechazado en el acto: el cliente recibe el link en su lugar.
    if (msg.kind === "media" && msg.fallbackLink) {
      try {
        await deliverText(sender, to, fallbackLinkText(msg.fallbackLink), ids);
        return true;
      } catch (e) {
        console.error("[agent] tampoco se pudo enviar el link de respaldo:", e instanceof Error ? e.message : e);
      }
    }
    return false;
  }
  return true;
}

export async function flushOutbox(
  sender: WhatsappSender,
  to: string,
  outbox: OutboxMessage[],
  ids: DeliveryIds,
  gapMs: number = OUTBOX_GAP_MS,
): Promise<{ sent: number; failed: number; lastError?: string }> {
  let sent = 0;
  let failed = 0;
  const report: { lastError?: string } = {};
  for (let i = 0; i < outbox.length; i++) {
    const ok = await deliver(sender, to, outbox[i], ids, report);
    if (ok) sent++;
    else failed++;
    if (i < outbox.length - 1) await sleep(gapMs);
  }
  return { sent, failed, ...(report.lastError ? { lastError: report.lastError } : {}) };
}

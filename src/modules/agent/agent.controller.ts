import { Request, Response } from "express";
import { asyncHandler } from "../../lib/async-handler";
import {
  isGroupWebhook,
  parseGroupEventWebhook,
  parseGroupMessageWebhook,
  parseInboundWebhook,
  parseStatusWebhook,
  parseTypingWebhook,
  parseCallWebhook,
  webhookType,
} from "../../lib/smstools-client";
import { handleCallEvent, handleInbound, handleTypingEvent } from "./agent.service";
import {
  applyGroupDeliveryStatus,
  handleGroupEvent,
  handleGroupMessage,
} from "../whatsapp-groups/whatsapp-group-chat.service";
import { applyDeliveryStatus } from "./conversation.service";

/**
 * Webhook inbound de WhatsApp (SMS Tools). Responde 200 de inmediato y procesa
 * el turno del agente en background: SMS Tools reintenta si la respuesta tarda,
 * y el procesamiento (OpenAI + envíos) puede tomar varios segundos.
 */
export const inboundController = asyncHandler(async (req: Request, res: Response) => {
  // Evento efímero "escribiendo/grabando" (type: "whatsapp_typing"): se reenvía
  // al panel por socket y NO se persiste ni corre el agente.
  const typing = parseTypingWebhook(req.body);
  if (typing) {
    res.json({ success: true });
    void handleTypingEvent(typing).catch((err) => {
      console.warn("[agent] handleTypingEvent error:", err instanceof Error ? err.message : err);
    });
    return;
  }

  // Evento de ESTADO de entrega (type: "whatsapp_status"): actualiza los checks
  // del mensaje (correlación por messageId del envío o wamid) y no corre el agente.
  const status = parseStatusWebhook(req.body);
  if (status) {
    res.json({ success: true });
    const keys = [status.messageId, status.wamid];
    void applyDeliveryStatus(keys, status.status)
      // No es de un chat 1 a 1: puede ser de un mensaje enviado a un grupo.
      .then((applied) => (applied ? applied : applyGroupDeliveryStatus(keys, status.status)))
      .catch((err) => {
        console.warn("[agent] applyDeliveryStatus error:", err instanceof Error ? err.message : err);
      });
    return;
  }

  // Chat de grupos: mensaje o evento de un grupo vigilado. Va a sus propias tablas;
  // nunca crea clientes ni corre el agente.
  const groupMessage = parseGroupMessageWebhook(req.body);
  if (groupMessage) {
    res.json({ success: true });
    void handleGroupMessage(groupMessage).catch((err) => {
      console.warn("[agent] handleGroupMessage error:", err instanceof Error ? err.message : err);
    });
    return;
  }
  const groupEvent = parseGroupEventWebhook(req.body);
  if (groupEvent) {
    res.json({ success: true });
    void handleGroupEvent(groupEvent).catch((err) => {
      console.warn("[agent] handleGroupEvent error:", err instanceof Error ? err.message : err);
    });
    return;
  }

  // Resultado de una llamada (type: "whatsapp_call"): se anota en el aviso de la llamada.
  // No es un mensaje: nunca crea clientes ni entra al flujo de mensajes.
  const call = parseCallWebhook(req.body);
  if (call) {
    res.json({ success: true });
    void handleCallEvent(call).catch((err) => {
      console.warn("[agent] handleCallEvent error:", err instanceof Error ? err.message : err);
    });
    return;
  }

  // BARRERA: lo que venga de un grupo (o un evento que no es un mensaje, como un
  // estado sin `status`) nunca entra al flujo 1 a 1: crearía un cliente falso,
  // gastaría un lead y el bot respondería.
  const type = webhookType(req.body);
  if (isGroupWebhook(req.body) || type === "whatsapp_status" || type === "whatsapp_typing" || type === "whatsapp_call") {
    res.json({ success: true });
    return;
  }

  const inbound = parseInboundWebhook(req.body);

  res.json({ success: true });

  // Fire-and-forget: no bloquear la respuesta del webhook
  void handleInbound(inbound).catch((err) => {
    console.error("[agent] handleInbound error:", err instanceof Error ? err.message : err);
  });
});

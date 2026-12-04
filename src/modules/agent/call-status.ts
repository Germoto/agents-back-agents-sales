/**
 * Llamadas de WhatsApp (SMS Tools). Todo puro.
 *
 * Una llamada llega en dos avisos: al sonar, un mensaje «📞 Te estoy llamando» con wamid
 * «CALL_<id>»; al terminar, un evento `whatsapp_call` con el mismo id y el resultado.
 * El resultado se guarda en `ConversationMessage.callStatus` del primer aviso.
 */
import type { CallResult } from "../../lib/smstools-client";

export type CallStatus = "ringing" | CallResult;

/** Estado con el que nace el aviso: si el negocio rechaza, la llamada ya está rechazada. */
export function initialCallStatus(rejectCalls: boolean): CallStatus {
  return rejectCalls ? "rejected" : "ringing";
}

/**
 * ¿El aviso de llamada dispara el turno del agente? Solo si el negocio rechaza las
 * llamadas (nadie va a contestar). Si no las rechaza, se espera el resultado: el dueño
 * puede estar atendiendo en su celular.
 */
export function callNoticeStartsTurn(rejectCalls: boolean): boolean {
  return rejectCalls;
}

/**
 * ¿El resultado dispara el turno? Solo cuando la llamada quedó esperando (`ringing`) y
 * nadie la atendió. Contestada = el agente no escribe. Si el aviso ya disparó el turno
 * (negocio que rechaza), el resultado no lo repite.
 */
export function callResultStartsTurn(previous: string | null | undefined, result: CallResult): boolean {
  return previous === "ringing" && (result === "missed" || result === "declined");
}

/** Cómo lee el agente una llamada en el historial (en lugar de «📞 Te estoy llamando»). */
export function callHistoryText(status: string | null | undefined): string | null {
  if (!status) return null;
  if (status === "answered") return "[el cliente llamó por WhatsApp y una persona del negocio atendió la llamada]";
  if (status === "ringing") return "[el cliente está llamando por WhatsApp]";
  return "[el cliente intentó llamar por WhatsApp; la llamada no fue atendida]";
}

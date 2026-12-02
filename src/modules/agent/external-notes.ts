/**
 * Notas internas que deja un sistema externo en el chat (acción «nota_conversacion» de
 * los avisos entrantes). No se le envían al cliente; el agente las recibe en su prompt
 * para saber qué cambió afuera si el cliente pregunta después.
 */
import { prisma } from "../../lib/prisma";

/** Marca de esas notas en `ConversationMessage.rawPayload.source`. */
export const EXTERNAL_NOTE_SOURCE = "aviso_externo";

const MAX_NOTES = 5;
const MAX_AGE_DAYS = 30;

export function formatExternalNotes(rows: { message: string | null; createdAt: Date }[], timezone: string | null): { when: string; text: string }[] {
  const fmt = new Intl.DateTimeFormat("es-PE", { timeZone: timezone || "America/Lima", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  return rows
    .map((r) => ({ when: fmt.format(r.createdAt), text: (r.message ?? "").replace(/^🔔\s*/, "").replace(/\s+/g, " ").trim().slice(0, 500) }))
    .filter((n) => n.text);
}

/** Últimas notas externas de la conversación (la más reciente primero). Null si no hay. */
export async function loadExternalNotes(conversationId: string, timezone: string | null): Promise<{ when: string; text: string }[] | null> {
  const rows = await prisma.conversationMessage.findMany({
    where: { conversationId, role: "SYSTEM", createdAt: { gte: new Date(Date.now() - MAX_AGE_DAYS * 86_400_000) }, rawPayload: { path: ["source"], equals: EXTERNAL_NOTE_SOURCE } },
    orderBy: { createdAt: "desc" },
    take: MAX_NOTES,
    select: { message: true, createdAt: true },
  });
  const notes = formatExternalNotes(rows, timezone);
  return notes.length ? notes : null;
}

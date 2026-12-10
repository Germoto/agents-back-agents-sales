/**
 * Canal de un chat de WhatsApp cuando el negocio tiene varias líneas.
 *
 * El chat se identifica por negocio + cliente + canal. La línea principal conserva el
 * canal de siempre ("whatsapp") y una línea adicional usa "whatsapp:<id de la línea>",
 * así el mismo cliente puede tener un chat por línea sin cambiar la clave de los chats.
 *
 * Un negocio sin líneas adicionales solo tiene chats "whatsapp": todas estas funciones
 * dan para él exactamente lo que daba comparar contra "whatsapp".
 */

/** Canal de la línea principal (y único canal de WhatsApp de un negocio sin líneas extra). */
export const WA_CHANNEL = "whatsapp";
const LINE_PREFIX = `${WA_CHANNEL}:`;

/** Canal del chat para una línea. Sin línea (principal) = "whatsapp". Puro. */
export function lineChannel(lineId: string | null | undefined): string {
  return lineId ? `${LINE_PREFIX}${lineId}` : WA_CHANNEL;
}

/** ¿El canal es de WhatsApp (línea principal o adicional)? Puro. */
export function isWhatsappChannel(channel: string | null | undefined): boolean {
  return channel === WA_CHANNEL || (typeof channel === "string" && channel.startsWith(LINE_PREFIX));
}

/** Línea adicional de un canal, o null si es la principal u otro canal. Puro. */
export function lineIdOfChannel(channel: string | null | undefined): string | null {
  return typeof channel === "string" && channel.startsWith(LINE_PREFIX) ? channel.slice(LINE_PREFIX.length) || null : null;
}

/**
 * Canal tal como se muestra hacia afuera (webhooks, variables, API): un chat de una
 * línea adicional sigue siendo "whatsapp"; el identificador interno no sale. Puro.
 */
export function publicChannel(channel: string | null | undefined): string {
  return isWhatsappChannel(channel) ? WA_CHANNEL : (channel ?? "").trim() || WA_CHANNEL;
}

/**
 * Filtro de Prisma para «chats de WhatsApp de cualquier línea». Reemplaza a
 * `channel: "whatsapp"` en las consultas que deben ver todas las líneas.
 */
export function waChannelWhere(): { startsWith: string } {
  return { startsWith: WA_CHANNEL };
}

/**
 * Filtro de Prisma para «chats de WhatsApp de cualquier línea o chat web». Reemplaza a
 * `channel: { in: ["whatsapp", "web"] }`. Va dentro de un AND/where como `OR`.
 */
export function waOrWebChannelWhere(): Array<{ channel: string | { startsWith: string } }> {
  return [{ channel: waChannelWhere() }, { channel: "web" }];
}

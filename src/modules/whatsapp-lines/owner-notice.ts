/**
 * Avisos al dueño por WhatsApp. Punto único: decide por qué línea sale el aviso y a qué
 * número llega.
 *
 * - Cada línea avisa desde su propio número: el aviso de un chat sale por la línea de ese
 *   chat. Si esa línea no puede enviar, sale por otra que sí esté conectada.
 * - Llega al número de avisos del negocio, salvo que la línea tenga uno propio.
 * - Negocio con un solo número: sale por la principal, igual que siempre.
 */

import { prisma } from "../../lib/prisma";
import { loadWhatsappSender, sendMedia, sendText } from "../agent/outbound";
import { companyHasLines, digitsOf, lineCanSend, listLines, type LineRow } from "./lines.core";
import { lineSendState, loadMainHealth } from "./line-state";

/** Una línea adicional vista como camino de salida. */
export type OwnerRouteLine = { id: string; canSend: boolean };

/**
 * Orden de los caminos para un aviso al dueño (null = la principal): primero la línea
 * del chat, luego la principal, luego las demás líneas; solo las que pueden enviar y sin
 * repetir. `chatLineId` null = chat de la principal o aviso sin chat. Puro.
 */
export function ownerRoutes(chatLineId: string | null, lines: OwnerRouteLine[], mainOk: boolean): Array<string | null> {
  const out: Array<string | null> = [];
  const add = (id: string | null) => {
    if (!out.includes(id)) out.push(id);
  };
  const chatLine = chatLineId ? lines.find((l) => l.id === chatLineId) : null;
  if (chatLine?.canSend) add(chatLine.id);
  if (mainOk) add(null);
  for (const l of lines) if (l.canSend) add(l.id);
  return out;
}

/**
 * Número al que llega el aviso: el propio de la línea del chat, si no el de avisos del
 * negocio, si no el del administrador. Devuelve solo dígitos ("" si no hay ninguno). Puro.
 */
export function ownerPhoneFor(lineNotifyPhone: string | null | undefined, generalPhone: string | null | undefined, adminPhone?: string | null): string {
  return digitsOf(lineNotifyPhone) || digitsOf(generalPhone) || digitsOf(adminPhone);
}

export type OwnerNoticeOpts = {
  /** Chat del que trata el aviso: sale por la línea de ese chat. */
  conversationId?: string | null;
  /** Línea de la que trata el aviso, cuando no hay chat (un grupo, la tienda). */
  lineId?: string | null;
  /** Número de respaldo si el negocio no configuró el de avisos (el del administrador). */
  adminPhone?: string | null;
  /** Adjunto que acompaña al aviso (el comprobante del cliente). Sale tras el texto. */
  media?: { kind: "image" | "document" | "video" | "audio"; url: string; caption?: string };
  /** Enviar a este número en vez del de avisos (responderle al dueño que escribió). */
  to?: string | null;
};

type Resolved = { to: string; routes: Array<string | null> };

async function resolve(companyId: string, opts: OwnerNoticeOpts): Promise<Resolved> {
  const pay = await prisma.paymentConfig.findUnique({ where: { companyId }, select: { notificationPhone: true } }).catch(() => null);
  // Un solo número: el camino de siempre, sin consultas extra.
  if (!(await companyHasLines(companyId))) {
    return { to: digitsOf(opts.to) || ownerPhoneFor(null, pay?.notificationPhone, opts.adminPhone), routes: [null] };
  }
  let chatLineId = opts.lineId ?? null;
  if (!chatLineId && opts.conversationId) {
    const convo = await prisma.conversation.findUnique({ where: { id: opts.conversationId }, select: { companyId: true, lineId: true } }).catch(() => null);
    chatLineId = convo && convo.companyId === companyId ? convo.lineId : null;
  }
  const lines: LineRow[] = await listLines(companyId);
  const chatLine = chatLineId ? (lines.find((l) => l.id === chatLineId) ?? null) : null;
  const mainOk = lineSendState(null, null, await loadMainHealth(companyId)) === "ok";
  return {
    to: digitsOf(opts.to) || ownerPhoneFor(chatLine?.notifyPhone, pay?.notificationPhone, opts.adminPhone),
    routes: ownerRoutes(
      chatLine?.id ?? null,
      lines.map((l) => ({ id: l.id, canSend: lineCanSend(l) && l.connected })),
      mainOk,
    ),
  };
}

/**
 * Manda un aviso al dueño. Prueba cada camino hasta que uno envíe. Nunca lanza.
 * Devuelve true si salió.
 */
export async function sendOwnerNotice(companyId: string, text: string, opts: OwnerNoticeOpts = {}): Promise<boolean> {
  try {
    const { to, routes } = await resolve(companyId, opts);
    if (!to) return false;
    for (const lineId of routes) {
      try {
        const sender = await loadWhatsappSender(companyId, lineId ? { lineId } : undefined);
        if (!sender) continue;
        if (text) await sendText(sender, to, text);
        if (opts.media) {
          const media = sendMedia(sender, to, opts.media.kind, opts.media.url, opts.media.caption);
          // Con texto, el aviso ya salió: si el adjunto falla no se repite por otra línea.
          if (text) await media.catch(() => undefined);
          else await media;
        }
        return true;
      } catch {
        /* se intenta por la siguiente línea */
      }
    }
    console.warn(`[avisos] aviso al dueño sin camino (company=${companyId}, caminos=${routes.length})`);
    return false;
  } catch (err) {
    console.warn("[avisos] aviso al dueño falló:", err instanceof Error ? err.message : err);
    return false;
  }
}

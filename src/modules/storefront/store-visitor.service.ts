/**
 * Visitante de la tienda web: de dónde llegó cada persona (anuncio, clic de Meta, utm).
 *
 * La tienda manda la visita al abrir cualquier página con su cookie propia (`fa_vid`).
 * Cuando el visitante escribe su WhatsApp o correo en el checkout se liga a su ficha, y
 * desde ahí la venta hereda la atribución aunque el pago llegue por otro camino (Yape
 * aparte, chat, aprobación manual).
 *
 * `fbclid`, `fbc` y `fbp` nunca salen del backend ni se escriben en logs.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { resolveAdDescriptions, adInfoFor } from "../ad-catalog/ad-catalog.service";
import type { StoreWebClient } from "../meta-capi/meta-sales.service";

/** Ventana de atribución de Meta: la venta hereda solo de visitas así de recientes. */
export const WEB_ATTRIBUTION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Cuánto se conserva un visitante (lo mismo que dura su cookie). */
export const VISITOR_RETENTION_DAYS = 90;

const VISITOR_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;

export type StoreVisitInput = {
  visitorId: string;
  fbclid?: string | null;
  fbc?: string | null;
  fbp?: string | null;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  utmContent?: string | null;
  utmTerm?: string | null;
  referrer?: string | null;
  landingUrl?: string | null;
};

type Touch = {
  fbclid: string | null;
  fbc: string | null;
  fbp: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  utmTerm: string | null;
  adId: string | null;
  referrer: string | null;
  landingUrl: string | null;
};

/** Atribución web de un cliente, lista para reportar una venta. */
export type WebAttribution = {
  visitorId: string;
  adId: string | null;
  adTitle: string | null;
  client: StoreWebClient;
  at: Date;
};

const clean = (v: unknown, max: number): string | null => {
  const s = typeof v === "string" ? v.trim() : "";
  return s ? s.slice(0, max) : null;
};

/** ¿Es un valor válido de la cookie del visitante? Puro. */
export function isVisitorKey(v: unknown): v is string {
  return typeof v === "string" && VISITOR_KEY_RE.test(v);
}

/** Cookie `_fbc` armada desde el `fbclid` de la URL cuando el píxel no la dejó. Puro. */
export function buildFbc(fbclid: string | null | undefined, now: Date = new Date()): string | null {
  const id = clean(fbclid, 500);
  return id ? `fb.1.${now.getTime()}.${id}` : null;
}

/** Tipo de dispositivo por el user-agent. Puro. */
export function deviceOf(ua: string | null | undefined): "mobile" | "tablet" | "desktop" | null {
  const s = String(ua ?? "");
  if (!s) return null;
  if (/ipad|tablet|(android(?!.*mobile))/i.test(s)) return "tablet";
  if (/mobi|iphone|ipod|android/i.test(s)) return "mobile";
  return "desktop";
}

/** Datos de una visita ya limpios, con el `fbc` armado si hace falta. Puro. */
export function touchOf(input: StoreVisitInput, now: Date = new Date()): Touch {
  const fbclid = clean(input.fbclid, 500);
  const utmContent = clean(input.utmContent, 200);
  return {
    fbclid,
    fbc: clean(input.fbc, 600) ?? buildFbc(fbclid, now),
    fbp: clean(input.fbp, 120),
    utmSource: clean(input.utmSource, 120),
    utmMedium: clean(input.utmMedium, 120),
    utmCampaign: clean(input.utmCampaign, 200),
    utmContent,
    utmTerm: clean(input.utmTerm, 200),
    adId: utmContent,
    referrer: clean(input.referrer, 500),
    landingUrl: clean(input.landingUrl, 1000),
  };
}

/** ¿La visita trae un origen nuevo (otro clic u otro anuncio)? Puro. */
export function isNewOrigin(prev: { fbclid: string | null; adId: string | null }, next: Touch): boolean {
  if (next.fbclid && next.fbclid !== prev.fbclid) return true;
  if (next.adId && next.adId !== prev.adId) return true;
  return false;
}

/**
 * Registra (o refresca) la visita. La primera visita fija el origen; si vuelve desde
 * otro anuncio, ese queda como «último toque». Nunca lanza.
 */
export async function recordStoreVisit(
  companyId: string,
  input: StoreVisitInput,
  client: { ip?: string | null; ua?: string | null } = {},
): Promise<void> {
  if (!isVisitorKey(input.visitorId)) return;
  const now = new Date();
  const touch = touchOf(input, now);
  try {
    const existing = await prisma.storeVisitor.findUnique({
      where: { companyId_visitorKey: { companyId, visitorKey: input.visitorId } },
      select: { id: true, fbclid: true, adId: true, fbc: true, fbp: true, utmSource: true },
    });
    if (!existing) {
      await prisma.storeVisitor.create({
        data: {
          companyId,
          visitorKey: input.visitorId,
          ...touch,
          device: deviceOf(client.ua),
          ip: clean(client.ip, 80),
          userAgent: clean(client.ua, 300),
        },
      });
      return;
    }
    const hasOrigin = !!(existing.fbclid || existing.adId || existing.utmSource);
    await prisma.storeVisitor.update({
      where: { id: existing.id },
      data: {
        lastSeenAt: now,
        ...(client.ip ? { ip: clean(client.ip, 80) } : {}),
        ...(client.ua ? { userAgent: clean(client.ua, 300), device: deviceOf(client.ua) } : {}),
        // Las cookies del píxel pueden aparecer después de la primera página.
        ...(!existing.fbp && touch.fbp ? { fbp: touch.fbp } : {}),
        ...(!existing.fbc && touch.fbc && !hasOrigin ? { fbc: touch.fbc } : {}),
        // Primera visita sin origen (entró directo) y ahora sí trae uno: se fija.
        ...(!hasOrigin && (touch.fbclid || touch.adId || touch.utmSource)
          ? { fbclid: touch.fbclid, fbc: touch.fbc, utmSource: touch.utmSource, utmMedium: touch.utmMedium, utmCampaign: touch.utmCampaign, utmContent: touch.utmContent, utmTerm: touch.utmTerm, adId: touch.adId, referrer: touch.referrer, landingUrl: touch.landingUrl }
          : {}),
        ...(hasOrigin && isNewOrigin(existing, touch)
          ? { lastTouch: { at: now.toISOString(), ...touch } as Prisma.InputJsonValue }
          : {}),
      },
    });
  } catch (err) {
    // Dos pestañas a la vez pueden chocar al crear: la otra ya lo registró.
    if ((err as { code?: string })?.code === "P2002") return;
    console.warn("[storefront] no se registró la visita:", err instanceof Error ? err.message : err);
  }
}

type VisitorRow = {
  id: string;
  fbc: string | null;
  fbp: string | null;
  adId: string | null;
  utmCampaign: string | null;
  landingUrl: string | null;
  ip: string | null;
  userAgent: string | null;
  lastTouch: Prisma.JsonValue | null;
  lastSeenAt: Date;
};

const VISITOR_SELECT = { id: true, fbc: true, fbp: true, adId: true, utmCampaign: true, landingUrl: true, ip: true, userAgent: true, lastTouch: true, lastSeenAt: true } as const;

/** Origen vigente del visitante: su último toque si lo hay; si no, el primero. Puro. */
export function currentOrigin(v: VisitorRow): { fbc: string | null; adId: string | null; utmCampaign: string | null; landingUrl: string | null } {
  const lt = v.lastTouch && typeof v.lastTouch === "object" && !Array.isArray(v.lastTouch) ? (v.lastTouch as Record<string, unknown>) : null;
  const str = (x: unknown) => (typeof x === "string" && x ? x : null);
  if (lt) {
    return {
      fbc: str(lt.fbc) ?? v.fbc,
      adId: str(lt.adId) ?? v.adId,
      utmCampaign: str(lt.utmCampaign) ?? v.utmCampaign,
      landingUrl: str(lt.landingUrl) ?? v.landingUrl,
    };
  }
  return { fbc: v.fbc, adId: v.adId, utmCampaign: v.utmCampaign, landingUrl: v.landingUrl };
}

/** Datos web del pedido completados con lo que sabe el visitante. Puro. */
export function mergeWebClient(client: StoreWebClient | null | undefined, v: VisitorRow | null): StoreWebClient & { visitorId?: string; adId?: string | null } {
  const c = client ?? {};
  if (!v) return c;
  const o = currentOrigin(v);
  return {
    ...c,
    fbp: c.fbp || v.fbp || null,
    fbc: c.fbc || o.fbc || null,
    ip: c.ip || v.ip || null,
    ua: c.ua || v.userAgent || null,
    url: c.url || o.landingUrl || null,
    visitorId: v.id,
    adId: o.adId,
  };
}

/**
 * Une el visitante con su cliente (al escribir su WhatsApp o correo en el checkout) y
 * devuelve los datos web del pedido ya completados. Si la ficha no tiene anuncio de
 * origen, toma el de la visita (no cuenta como clic de WhatsApp ni dispara flujos).
 * Nunca lanza: sin visitante devuelve `client` tal cual.
 */
export async function linkVisitorToCustomer(
  companyId: string,
  visitorKey: string | null | undefined,
  customerId: string,
  client?: StoreWebClient | null,
): Promise<StoreWebClient | null> {
  if (!isVisitorKey(visitorKey)) return client ?? null;
  try {
    const found = await prisma.storeVisitor.findUnique({
      where: { companyId_visitorKey: { companyId, visitorKey } },
      select: { ...VISITOR_SELECT, customerId: true },
    });
    if (!found) return client ?? null;
    const patch: Prisma.StoreVisitorUpdateInput = { lastSeenAt: new Date() };
    if (found.customerId !== customerId) Object.assign(patch, { customerId, linkedAt: new Date() });
    // Las cookies del píxel llegan con el checkout: se guardan si faltaban.
    if (!found.fbp && client?.fbp) patch.fbp = client.fbp.slice(0, 120);
    if (!found.fbc && client?.fbc) patch.fbc = client.fbc.slice(0, 600);
    const v = await prisma.storeVisitor.update({ where: { id: found.id }, data: patch, select: VISITOR_SELECT });
    const origin = currentOrigin(v);
    if (origin.adId) await stampCustomerOrigin(companyId, customerId, origin.adId, origin.utmCampaign);
    // Lo que hizo antes de identificarse pasa a su ficha (recorrido en la tienda).
    await prisma.storeEvent.updateMany({ where: { companyId, visitorId: v.id, customerId: null }, data: { customerId } }).catch(() => undefined);
    return mergeWebClient(client, v);
  } catch (err) {
    console.warn("[storefront] no se ligó el visitante al cliente:", err instanceof Error ? err.message : err);
    return client ?? null;
  }
}

/** Anuncio de origen en la ficha, solo si está vacío (el primer origen gana). */
async function stampCustomerOrigin(companyId: string, customerId: string, adId: string, campaign: string | null): Promise<void> {
  const title = await adTitleFor(companyId, adId, campaign);
  await prisma.customer
    .updateMany({ where: { id: customerId, companyId, adSourceId: null }, data: { adSourceId: adId, adTitle: title } })
    .catch(() => undefined);
}

/** Nombre del anuncio: el del catálogo de anuncios; si no está, la campaña del utm. */
export async function adTitleFor(companyId: string, adId: string, campaign: string | null): Promise<string | null> {
  const map = await resolveAdDescriptions(companyId).catch(() => new Map<string, string>());
  return adInfoFor(map, adId, campaign)?.description ?? campaign ?? null;
}

/**
 * Atribución web vigente de un cliente al momento de una venta: su visita más reciente
 * a la tienda dentro de la ventana de Meta (7 días). null si no hay o ya venció.
 */
export async function webAttributionFor(companyId: string, customerId: string, saleAt: Date = new Date()): Promise<WebAttribution | null> {
  const v = await prisma.storeVisitor.findFirst({
    where: {
      companyId,
      customerId,
      lastSeenAt: { gte: new Date(saleAt.getTime() - WEB_ATTRIBUTION_WINDOW_MS), lte: new Date(saleAt.getTime() + 2 * 60 * 1000) },
    },
    orderBy: { lastSeenAt: "desc" },
    select: VISITOR_SELECT,
  });
  if (!v) return null;
  const origin = currentOrigin(v);
  // Sin clic de Meta ni anuncio no hay nada que atribuir.
  if (!origin.fbc && !v.fbp && !origin.adId) return null;
  return {
    visitorId: v.id,
    adId: origin.adId,
    adTitle: origin.adId ? await adTitleFor(companyId, origin.adId, origin.utmCampaign) : null,
    client: mergeWebClient(null, v),
    at: v.lastSeenAt,
  };
}

/** Borra visitantes sin cliente que ya pasaron su retención. Devuelve cuántos. */
export async function purgeOldStoreVisitors(): Promise<number> {
  const cutoff = new Date(Date.now() - VISITOR_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const r = await prisma.storeVisitor.deleteMany({ where: { customerId: null, lastSeenAt: { lt: cutoff } } });
  return r.count;
}

/**
 * El cliente pagó por fuera de la tienda (Yape aparte, chat, aprobación manual) lo que
 * dejó a medias en el checkout: su pedido web pendiente por ese mismo monto queda
 * «Pagado por chat». La venta y la entrega son las del comprobante; aquí no se entrega
 * nada. Los avisos de carrito y los correos se cancelan solos al ver el pedido cerrado.
 */
export async function closePendingWebOrders(companyId: string, customerId: string, paid: number): Promise<number> {
  if (!(paid > 0)) return 0;
  const since = new Date(Date.now() - WEB_ATTRIBUTION_WINDOW_MS);
  const pending = await prisma.storeOrder.findMany({
    where: { companyId, customerId, status: "PENDIENTE", receiptId: null, createdAt: { gte: since } },
    select: { id: true, amount: true, metadata: true },
  });
  let closed = 0;
  for (const o of pending) {
    if (Math.abs(Number(o.amount) - paid) > 0.01) continue;
    const r = await prisma.storeOrder.updateMany({
      where: { id: o.id, status: "PENDIENTE" },
      data: { status: "PAGADO_CHAT", metadata: { ...((o.metadata as object) ?? {}), closedBy: "pago-aparte", closedAt: new Date().toISOString() } as Prisma.InputJsonValue },
    });
    closed += r.count;
  }
  return closed;
}

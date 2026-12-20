/**
 * Links de compra directa de la tienda web.
 * Un link abre la landing del producto con el descuento a la vista y aplicado en el pago, para
 * que el cliente compre en un clic sin buscar el producto ni escribir cupones.
 *  - PERSONAL: para un cliente (por WhatsApp). Un solo uso, con su celular ya puesto.
 *  - GENERAL: para compartir (grupo, anuncios, redes). Nunca lleva datos de nadie.
 * Vencido o agotado abre igual, con el precio normal. El descuento del link no se suma
 * con cupones. Las ventas guardan el link y su origen (StoreOrder.linkId).
 */
import crypto from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { storeUrl } from "./storefront-url";
import { publicStoreUrlIfLive } from "./storefront-public-url";

export const LINK_KINDS = ["PERSONAL", "GENERAL"] as const;
export type LinkKind = (typeof LINK_KINDS)[number];
export const LINK_DISCOUNT_TYPES = ["NONE", "PERCENT", "FIXED", "PRICE"] as const;
export type LinkDiscountType = (typeof LINK_DISCOUNT_TYPES)[number];

/** Orígenes de un link (de dónde sale la venta). */
export const LINK_ORIGINS = ["oferta_post_venta", "recordatorio", "asesor", "carrito_abandonado", "grupo", "anuncio", "redes", "otro"] as const;
export type LinkOrigin = (typeof LINK_ORIGINS)[number];
export const LINK_ORIGIN_LABEL: Record<string, string> = {
  oferta_post_venta: "Oferta tras la venta",
  recordatorio: "Recordatorio",
  asesor: "Asesor",
  carrito_abandonado: "Carrito abandonado",
  grupo: "Grupo de WhatsApp",
  anuncio: "Anuncio",
  redes: "Redes",
  otro: "Otro",
};
export const normalizeOrigin = (v: unknown): LinkOrigin =>
  (LINK_ORIGINS as readonly string[]).includes(String(v ?? "")) ? (String(v) as LinkOrigin) : "otro";

/** Vigencia por defecto de un link personal. */
export const DEFAULT_PERSONAL_HOURS = 48;

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Precio final de un producto con el descuento de un link. Nunca sube el precio ni lo
 * deja en cero o negativo (ahí el link no descuenta). Puro.
 */
export function linkPrice(listPrice: number, type: string, value: number | null | undefined): { final: number; discount: number } {
  const v = Number(value);
  if (!(listPrice > 0) || !Number.isFinite(v) || v <= 0) return { final: listPrice, discount: 0 };
  let final = listPrice;
  if (type === "PERCENT") final = listPrice * (1 - Math.min(v, 100) / 100);
  else if (type === "FIXED") final = listPrice - v;
  else if (type === "PRICE") final = v;
  final = round2(final);
  if (!(final > 0) || final >= listPrice) return { final: listPrice, discount: 0 };
  return { final, discount: round2(listPrice - final) };
}

export type LinkState = "ok" | "inactive" | "expired" | "used";

/** ¿El descuento del link sigue vigente? (El link abre igual en cualquier estado.) Puro. */
export function linkState(
  link: { active: boolean; expiresAt: Date | null; maxUses: number | null; uses: number },
  now: Date = new Date(),
): LinkState {
  if (!link.active) return "inactive";
  if (link.expiresAt && link.expiresAt.getTime() <= now.getTime()) return "expired";
  if (link.maxUses !== null && link.uses >= link.maxUses) return "used";
  return "ok";
}

/** Correo enmascarado para mostrarlo en un link que puede reenviarse: j••••@gmail.com. Puro. */
export function maskEmail(email: string | null | undefined): string | null {
  const e = (email ?? "").trim();
  const at = e.indexOf("@");
  if (at < 1) return null;
  return `${e[0]}${"•".repeat(Math.min(5, Math.max(2, at - 1)))}${e.slice(at)}`;
}
export const isMaskedEmail = (v: string | null | undefined) => !!v && v.includes("•");

/** ¿Es un número de WhatsApp real (no el id de un número oculto ni un cliente solo web)? Puro. */
export function realPhoneDigits(phone: string | null | undefined): string | null {
  const raw = (phone ?? "").trim();
  if (!raw || raw.startsWith("web:")) return null;
  const digits = raw.replace(/\D/g, "");
  return digits.length >= 9 && digits.length <= 13 ? digits : null;
}

const TOKEN_ALPHABET = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** Código corto de la URL (sin caracteres que se confunden al leerlo). */
export function makeLinkToken(len = 8): string {
  const bytes = crypto.randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) out += TOKEN_ALPHABET[bytes[i] % TOKEN_ALPHABET.length];
  return out;
}

export const linkUrl = (slug: string, token: string) => `${storeUrl(slug)}/l/${token}`;

type LinkRow = Prisma.StoreLinkGetPayload<object>;

export type CreateLinkInput = {
  kind: LinkKind;
  productId: string;
  discountType?: string | null;
  discountValue?: number | null;
  /** Fecha exacta de vencimiento; gana sobre `hours`. */
  expiresAt?: Date | null;
  /** Horas de vigencia desde ahora. */
  hours?: number | null;
  maxUses?: number | null;
  customerId?: string | null;
  origin?: string | null;
  templateCode?: string | null;
  label?: string | null;
  createdBy?: string | null;
  metadata?: Record<string, unknown> | null;
};

function cleanDiscount(type: unknown, value: unknown): { discountType: LinkDiscountType; discountValue: Prisma.Decimal | null } {
  const t = (LINK_DISCOUNT_TYPES as readonly string[]).includes(String(type ?? "")) ? (String(type) as LinkDiscountType) : "NONE";
  const v = Number(value);
  if (t === "NONE" || !Number.isFinite(v) || v <= 0) return { discountType: "NONE", discountValue: null };
  if (t === "PERCENT" && v >= 100) throw new AppError("El descuento debe ser menor a 100 %", 400);
  return { discountType: t, discountValue: new Prisma.Decimal(v.toFixed(2)) };
}

export async function createStoreLink(companyId: string, input: CreateLinkInput): Promise<LinkRow> {
  const kind: LinkKind = input.kind === "GENERAL" ? "GENERAL" : "PERSONAL";
  const product = await prisma.product.findFirst({ where: { id: input.productId, companyId }, select: { id: true } });
  if (!product) throw new AppError("Producto no encontrado", 404);
  if (kind === "PERSONAL") {
    if (!input.customerId) throw new AppError("Un link personal necesita un cliente", 400);
    const c = await prisma.customer.findFirst({ where: { id: input.customerId, companyId }, select: { id: true } });
    if (!c) throw new AppError("Cliente no encontrado", 404);
  }
  const hours = Number(input.hours);
  const expiresAt =
    input.expiresAt ?? (Number.isFinite(hours) && hours > 0 ? new Date(Date.now() + hours * 3600_000) : null);
  const maxUses = kind === "PERSONAL" ? 1 : Number.isInteger(input.maxUses) && (input.maxUses as number) > 0 ? (input.maxUses as number) : null;
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.storeLink.create({
        data: {
          companyId,
          token: makeLinkToken(),
          kind,
          productId: product.id,
          ...cleanDiscount(input.discountType, input.discountValue),
          expiresAt,
          maxUses,
          // Un link general NUNCA guarda datos de una persona.
          customerId: kind === "PERSONAL" ? input.customerId : null,
          origin: normalizeOrigin(input.origin),
          templateCode: input.templateCode ?? null,
          label: input.label?.trim() || null,
          createdBy: input.createdBy ?? null,
          metadata: (input.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
        },
      });
    } catch (err) {
      // Choque de token (único): se reintenta con otro.
      if (attempt < 3 && err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") continue;
      throw err;
    }
  }
}

/**
 * Link PERSONAL para un cliente, listo para ir en un mensaje. Reutiliza el que ya tenga
 * vigente y sin usar para el mismo producto, origen y descuento (no se llena la lista con
 * un link por cada recordatorio). Devuelve null si la tienda no está publicada.
 */
export async function issuePersonalLink(
  companyId: string,
  input: Omit<CreateLinkInput, "kind"> & { customerId: string },
): Promise<{ link: LinkRow; url: string } | null> {
  const base = await publicStoreUrlIfLive(companyId).catch(() => null);
  if (!base) return null;
  const { discountType, discountValue } = cleanDiscount(input.discountType, input.discountValue);
  const origin = normalizeOrigin(input.origin);
  const now = new Date();
  const existing = await prisma.storeLink.findFirst({
    where: {
      companyId,
      kind: "PERSONAL",
      customerId: input.customerId,
      productId: input.productId,
      origin,
      discountType,
      discountValue,
      active: true,
      uses: 0,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date(now.getTime() + 3600_000) } }],
    },
    orderBy: { createdAt: "desc" },
  });
  const link =
    existing ??
    (await createStoreLink(companyId, {
      ...input,
      kind: "PERSONAL",
      origin,
      hours: input.expiresAt ? null : (input.hours ?? DEFAULT_PERSONAL_HOURS),
      createdBy: input.createdBy ?? "sistema",
    }));
  return { link, url: `${base.replace(/\/$/, "")}/l/${link.token}` };
}

/** Descuento que un link aporta al checkout (null = el link no descuenta: precio normal). */
export type LinkDiscount = { linkId: string; kind: string; origin: string; productId: string; type: string; value: number };

/** Busca el link de un checkout. Devuelve el link (para atribuir la venta) y su descuento si sigue vigente. */
export async function resolveCheckoutLink(
  companyId: string,
  token: string | null | undefined,
): Promise<{ link: LinkRow; discount: LinkDiscount | null } | null> {
  const t = (token ?? "").trim();
  if (!t) return null;
  const link = await prisma.storeLink.findFirst({ where: { companyId, token: t } });
  if (!link) return null;
  const ok = linkState(link) === "ok" && link.discountType !== "NONE" && link.discountValue !== null;
  return {
    link,
    discount: ok
      ? { linkId: link.id, kind: link.kind, origin: link.origin, productId: link.productId, type: link.discountType, value: Number(link.discountValue) }
      : null,
  };
}

/** Cuenta un uso del link al pagarse el pedido (una vez por pedido). */
export async function consumeStoreLink(order: { id: string; linkId: string | null; metadata: unknown }): Promise<void> {
  if (!order.linkId) return;
  const md = (order.metadata ?? {}) as Record<string, unknown>;
  if (md.linkCounted) return;
  await prisma.storeLink.update({ where: { id: order.linkId }, data: { uses: { increment: 1 } } }).catch(() => undefined);
  await prisma.storeOrder.update({ where: { id: order.id }, data: { metadata: { ...md, linkCounted: true } as Prisma.InputJsonValue } }).catch(() => undefined);
}

/** El cliente pagó por el chat lo que le ofrecía su link personal: el link queda usado. */
export async function consumePersonalLinksPaidByChat(companyId: string, customerId: string, productIds: string[]): Promise<void> {
  if (!productIds.length) return;
  await prisma.storeLink
    .updateMany({
      where: { companyId, kind: "PERSONAL", customerId, productId: { in: productIds }, active: true, uses: 0 },
      data: { uses: 1, metadata: { paidBy: "chat" } },
    })
    .catch(() => undefined);
}

function serializeLink(l: LinkRow, slug: string, names: Map<string, string>, customers: Map<string, { name: string | null; phone: string }>) {
  const c = l.customerId ? customers.get(l.customerId) : null;
  return {
    id: l.id,
    url: linkUrl(slug, l.token),
    kind: l.kind,
    productId: l.productId,
    productName: names.get(l.productId) ?? "Producto eliminado",
    discountType: l.discountType,
    discountValue: l.discountValue === null ? null : Number(l.discountValue),
    expiresAt: l.expiresAt,
    maxUses: l.maxUses,
    uses: l.uses,
    opens: l.opens,
    state: linkState(l),
    origin: l.origin,
    originLabel: LINK_ORIGIN_LABEL[l.origin] ?? l.origin,
    templateCode: l.templateCode,
    label: l.label,
    createdBy: l.createdBy,
    customer: c ? { id: l.customerId, name: c.name, phone: c.phone } : null,
    createdAt: l.createdAt,
  };
}

async function slugOf(companyId: string): Promise<string> {
  const c = await prisma.company.findUnique({ where: { id: companyId }, select: { slug: true } });
  return c?.slug ?? "";
}

export async function listStoreLinks(companyId: string, opts: { kind?: string | null; origin?: string | null; take?: number; skip?: number } = {}) {
  const where: Prisma.StoreLinkWhereInput = {
    companyId,
    ...(opts.kind === "PERSONAL" || opts.kind === "GENERAL" ? { kind: opts.kind } : {}),
    ...(opts.origin ? { origin: normalizeOrigin(opts.origin) } : {}),
  };
  const take = Math.min(Math.max(opts.take ?? 50, 1), 100);
  const [rows, total, slug] = await Promise.all([
    prisma.storeLink.findMany({ where, orderBy: { createdAt: "desc" }, take, skip: Math.max(opts.skip ?? 0, 0) }),
    prisma.storeLink.count({ where }),
    slugOf(companyId),
  ]);
  const [products, customers] = await Promise.all([
    prisma.product.findMany({ where: { companyId, id: { in: [...new Set(rows.map((r) => r.productId))] } }, select: { id: true, name: true } }),
    prisma.customer.findMany({
      where: { companyId, id: { in: [...new Set(rows.map((r) => r.customerId).filter((v): v is string => !!v))] } },
      select: { id: true, name: true, phone: true },
    }),
  ]);
  const names = new Map(products.map((p) => [p.id, p.name]));
  const cmap = new Map(customers.map((c) => [c.id, { name: c.name, phone: c.phone }]));
  return { total, items: rows.map((r) => serializeLink(r, slug, names, cmap)) };
}

export async function createStoreLinkForPanel(companyId: string, input: CreateLinkInput) {
  const link = await createStoreLink(companyId, input);
  const { items } = await listStoreLinks(companyId, { take: 100 });
  const found = items.find((i) => i.id === link.id);
  if (found) return found;
  return serializeLink(link, await slugOf(companyId), new Map(), new Map());
}

export async function setStoreLinkActive(companyId: string, id: string, active: boolean) {
  const r = await prisma.storeLink.updateMany({ where: { id, companyId }, data: { active } });
  if (!r.count) throw new AppError("Link no encontrado", 404);
  return { ok: true, active };
}

// ---------------------------------------------------------------------------
// Plantillas: {link_oferta:CODIGO}
// ---------------------------------------------------------------------------

export const normalizeTemplateCode = (v: unknown) =>
  String(v ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9_-]+/g, "").slice(0, 30);

export type LinkTemplateInput = { code: string; productId: string; discountType?: string | null; discountValue?: number | null; hours?: number | null; origin?: string | null; active?: boolean };

function serializeTemplate(t: Prisma.StoreLinkTemplateGetPayload<object>, names: Map<string, string>) {
  return {
    id: t.id,
    code: t.code,
    variable: `{link_oferta:${t.code}}`,
    productId: t.productId,
    productName: names.get(t.productId) ?? "Producto eliminado",
    discountType: t.discountType,
    discountValue: t.discountValue === null ? null : Number(t.discountValue),
    hours: t.hours,
    origin: t.origin,
    originLabel: LINK_ORIGIN_LABEL[t.origin] ?? t.origin,
    active: t.active,
  };
}

export async function listLinkTemplates(companyId: string) {
  const rows = await prisma.storeLinkTemplate.findMany({ where: { companyId }, orderBy: { createdAt: "desc" } });
  const products = await prisma.product.findMany({ where: { companyId, id: { in: [...new Set(rows.map((r) => r.productId))] } }, select: { id: true, name: true } });
  const names = new Map(products.map((p) => [p.id, p.name]));
  return rows.map((r) => serializeTemplate(r, names));
}

export async function saveLinkTemplate(companyId: string, input: LinkTemplateInput, id?: string | null) {
  const code = normalizeTemplateCode(input.code);
  if (!code) throw new AppError("Escribe un código para la plantilla (letras y números, sin espacios)", 400);
  const product = await prisma.product.findFirst({ where: { id: input.productId, companyId }, select: { id: true, name: true } });
  if (!product) throw new AppError("Producto no encontrado", 404);
  const hours = Number(input.hours);
  const data = {
    code,
    productId: product.id,
    ...cleanDiscount(input.discountType, input.discountValue),
    hours: Number.isFinite(hours) && hours > 0 ? Math.min(Math.round(hours), 24 * 90) : DEFAULT_PERSONAL_HOURS,
    origin: normalizeOrigin(input.origin ?? "oferta_post_venta"),
    active: input.active !== false,
  };
  try {
    const row = id
      ? await prisma.storeLinkTemplate.update({ where: { id, companyId }, data })
      : await prisma.storeLinkTemplate.create({ data: { companyId, ...data } });
    return serializeTemplate(row, new Map([[product.id, product.name]]));
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new AppError(`Ya existe una plantilla con el código «${code}»`, 409);
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") throw new AppError("Plantilla no encontrada", 404);
    throw err;
  }
}

export async function deleteLinkTemplate(companyId: string, id: string) {
  const r = await prisma.storeLinkTemplate.deleteMany({ where: { id, companyId } });
  if (!r.count) throw new AppError("Plantilla no encontrada", 404);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Variable {link_oferta} en mensajes
// ---------------------------------------------------------------------------

const LINK_VAR_RE = /\{link_oferta(?::([a-zA-Z0-9_-]{1,30}))?\}/g;
export const hasLinkVar = (text: string | null | undefined) => !!text && /\{link_oferta(?::[a-zA-Z0-9_-]{1,30})?\}/.test(text);

/** Códigos de plantilla usados en un texto ("" = la variable sin código). Puro. */
export function linkVarCodes(text: string | null | undefined): string[] {
  const out = new Set<string>();
  for (const m of (text ?? "").matchAll(LINK_VAR_RE)) out.add((m[1] ?? "").toLowerCase());
  return [...out];
}

/** Reemplaza cada variable por su URL; una variable sin URL se quita junto con su línea si queda sola. Puro. */
export function replaceLinkVars(text: string, urls: Record<string, string | null | undefined>): string {
  const lines = text.split("\n").map((line) => {
    let missing = false;
    const replaced = line.replace(LINK_VAR_RE, (_m, code: string | undefined) => {
      const url = urls[(code ?? "").toLowerCase()];
      if (!url) missing = true;
      return url ?? "";
    });
    // La línea era solo la variable (o quedó vacía): se quita para no dejar un hueco.
    return missing && !replaced.trim() ? null : replaced.replace(/[ \t]{2,}/g, " ").trimEnd();
  });
  return lines.filter((l): l is string => l !== null).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Oferta de contexto para `{link_oferta}` sin código (cross-sell, recordatorio, carrito web). */
export type LinkOffer = {
  productId: string;
  discountType?: string | null;
  discountValue?: number | null;
  hours?: number | null;
  origin: string;
  metadata?: Record<string, unknown> | null;
};

export type IssuedLink = { code: string; url: string; linkId: string; productId: string; discountType: string; discountValue: number | null; expiresAt: Date | null };

/**
 * Resuelve las variables de link de un mensaje para UN cliente: crea (o reutiliza) su
 * link personal por cada variable y devuelve el texto listo. Sin cliente real, sin tienda
 * publicada o con una plantilla que no existe, la variable se quita (el mensaje sale igual).
 */
export async function renderLinkVars(
  text: string | null | undefined,
  ctx: { companyId: string; customerId?: string | null; offer?: LinkOffer | null },
): Promise<{ text: string; issued: IssuedLink[] }> {
  const raw = text ?? "";
  const codes = linkVarCodes(raw);
  if (!codes.length) return { text: raw, issued: [] };
  const urls: Record<string, string | null> = {};
  const issued: IssuedLink[] = [];
  const templates = codes.some(Boolean)
    ? await prisma.storeLinkTemplate.findMany({ where: { companyId: ctx.companyId, active: true, code: { in: codes.filter(Boolean) } } })
    : [];
  for (const code of codes) {
    urls[code] = null;
    if (!ctx.customerId) continue;
    const tpl = code ? templates.find((t) => t.code === code) : null;
    const offer: LinkOffer | null = code
      ? tpl
        ? { productId: tpl.productId, discountType: tpl.discountType, discountValue: tpl.discountValue === null ? null : Number(tpl.discountValue), hours: tpl.hours, origin: tpl.origin }
        : null
      : (ctx.offer ?? null);
    if (!offer) continue;
    try {
      const r = await issuePersonalLink(ctx.companyId, {
        customerId: ctx.customerId,
        productId: offer.productId,
        discountType: offer.discountType,
        discountValue: offer.discountValue,
        hours: offer.hours,
        origin: offer.origin,
        templateCode: code || null,
        metadata: offer.metadata ?? null,
      });
      if (!r) continue;
      urls[code] = r.url;
      issued.push({
        code,
        url: r.url,
        linkId: r.link.id,
        productId: r.link.productId,
        discountType: r.link.discountType,
        discountValue: r.link.discountValue === null ? null : Number(r.link.discountValue),
        expiresAt: r.link.expiresAt,
      });
    } catch (err) {
      console.warn("[store-links] no se pudo emitir el link de un mensaje:", err instanceof Error ? err.message : err);
    }
  }
  return { text: replaceLinkVars(raw, urls), issued };
}

// ---------------------------------------------------------------------------
// Métricas
// ---------------------------------------------------------------------------

/**
 * Resultados por origen y tipo en un rango: links generados y abiertos, pagos iniciados
 * (pedidos creados con el link), compras y monto vendido.
 */
export async function storeLinkMetrics(companyId: string, from: Date, to: Date) {
  const [links, orders, opens] = await Promise.all([
    prisma.storeLink.findMany({ where: { companyId, createdAt: { gte: from, lt: to } }, select: { id: true, kind: true, origin: true } }),
    prisma.storeOrder.findMany({
      where: { companyId, linkId: { not: null }, createdAt: { gte: from, lt: to } },
      select: { linkId: true, status: true, amount: true, metadata: true },
    }),
    prisma.storeEvent.findMany({ where: { companyId, type: "LINK_OPEN", linkId: { not: null }, createdAt: { gte: from, lt: to } }, select: { linkId: true } }),
  ]);
  const linkIds = new Set<string>([...orders.map((o) => o.linkId as string), ...opens.map((e) => e.linkId as string)]);
  const known = new Map(links.map((l) => [l.id, l]));
  const missing = [...linkIds].filter((id) => !known.has(id));
  if (missing.length) {
    const more = await prisma.storeLink.findMany({ where: { companyId, id: { in: missing } }, select: { id: true, kind: true, origin: true } });
    for (const l of more) known.set(l.id, l);
  }
  type Row = { origin: string; originLabel: string; kind: string; generated: number; opened: number; started: number; purchases: number; revenue: number };
  const rows = new Map<string, Row>();
  const rowOf = (linkId: string): Row | null => {
    const l = known.get(linkId);
    if (!l) return null;
    const key = `${l.origin}|${l.kind}`;
    let r = rows.get(key);
    if (!r) {
      r = { origin: l.origin, originLabel: LINK_ORIGIN_LABEL[l.origin] ?? l.origin, kind: l.kind, generated: 0, opened: 0, started: 0, purchases: 0, revenue: 0 };
      rows.set(key, r);
    }
    return r;
  };
  for (const l of links) rowOf(l.id)!.generated++;
  for (const e of opens) {
    const r = rowOf(e.linkId as string);
    if (r) r.opened++;
  }
  for (const o of orders) {
    const r = rowOf(o.linkId as string);
    if (!r) continue;
    // Un borrador (solo dejó el celular) todavía no es un pago iniciado.
    if (!(o.metadata as { draft?: boolean } | null)?.draft) r.started++;
    if (o.status === "PAGADO" || o.status === "ENTREGADO" || o.status === "CONFIRMADO") {
      r.purchases++;
      r.revenue = round2(r.revenue + Number(o.amount));
    }
  }
  const list = [...rows.values()].sort((a, b) => b.revenue - a.revenue || b.generated - a.generated);
  const sum = (k: "generated" | "opened" | "started" | "purchases" | "revenue") => round2(list.reduce((acc, r) => acc + r[k], 0));
  return { totals: { generated: sum("generated"), opened: sum("opened"), started: sum("started"), purchases: sum("purchases"), revenue: sum("revenue") }, rows: list };
}

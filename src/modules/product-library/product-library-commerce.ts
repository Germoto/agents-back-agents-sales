/**
 * Capa comercial de la biblioteca de productos.
 *
 * Cada producto es gratis o de pago (precio en soles). Un negocio lo desbloquea UNA vez
 * (`LibraryEntitlement`) y después lo agrega a su catálogo las veces que quiera. Vías:
 * compra con créditos de su billetera, cupón de un solo uso, incluido en su plan, o
 * regalo del superadmin.
 */
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { invalidateEntitlements } from "../billing/entitlements";
import { LIBRARY_VERTICAL, accessKind, currentPrice, deliveryMode, type AccessKind, type DeliveryMode } from "./product-library.core";

type Tx = Prisma.TransactionClient;

const priceField = z.coerce.number().min(0).max(100000).transform((n) => Math.round(n * 100) / 100);

export const commerceSchema = z
  .object({
    access: z.enum(["FREE", "PAID"]),
    pricePen: priceField.nullable().optional(),
    offerPricePen: priceField.nullable().optional(),
    offerEndsAt: z.coerce.date().nullable().optional(),
    includedPlanIds: z.array(z.string().uuid()).max(50).default([]),
    showInLanding: z.boolean().optional(),
    // Lo que paga una cuenta en prueba para recibir la entrega completa de un producto gratuito.
    trialPricePen: priceField.nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.access === "PAID" && !(v.pricePen && v.pricePen > 0)) ctx.addIssue({ code: "custom", path: ["pricePen"], message: "Pon el precio en soles" });
    if (v.offerPricePen && v.pricePen && v.offerPricePen >= v.pricePen) ctx.addIssue({ code: "custom", path: ["offerPricePen"], message: "La oferta debe ser menor al precio" });
  });

export async function setLibraryCommerce(id: string, input: z.infer<typeof commerceSchema>) {
  const current = await prisma.libraryProduct.findUnique({ where: { id }, select: { id: true } });
  if (!current) throw new AppError("Ese producto ya no está en la biblioteca", 404);
  const paid = input.access === "PAID";
  const plans = paid && input.includedPlanIds.length ? (await prisma.platformPlan.findMany({ where: { id: { in: input.includedPlanIds } }, select: { id: true } })).map((p) => p.id) : [];
  await prisma.libraryProduct.update({
    where: { id },
    data: {
      access: input.access,
      pricePen: paid ? input.pricePen ?? null : null,
      offerPricePen: paid && input.offerPricePen ? input.offerPricePen : null,
      offerEndsAt: paid && input.offerPricePen ? input.offerEndsAt ?? null : null,
      includedPlanIds: plans,
      ...(input.showInLanding !== undefined ? { showInLanding: input.showInLanding } : {}),
      // Solo aplica a los gratuitos: los de pago ya se cobran con su precio.
      ...(input.trialPricePen !== undefined || paid ? { trialPricePen: !paid && input.trialPricePen ? input.trialPricePen : null } : {}),
    },
  });
  return { success: true };
}

/** Planes activos, para elegir en «Incluido en planes». */
export async function listPlansForLibrary() {
  return prisma.platformPlan.findMany({ where: { isActive: true, isCustom: false }, select: { id: true, name: true }, orderBy: { sortOrder: "asc" } });
}

const VIA_LABEL: Record<string, string> = { CREDITS: "Compra", VOUCHER: "Cupón", PLAN: "Incluido en su plan", GRANT: "Regalo" };

/** Quién tiene desbloqueado el producto, cuándo y por qué vía. */
export async function listLibraryEntitlements(libraryId: string) {
  const rows = await prisma.libraryEntitlement.findMany({ where: { libraryProductId: libraryId }, orderBy: { createdAt: "desc" }, include: { company: { select: { name: true } } } });
  return rows.map((r) => ({ id: r.id, companyId: r.companyId, negocio: r.company.name, via: r.via, viaLabel: VIA_LABEL[r.via] ?? r.via, pagado: Number(r.pricePaidPen), fecha: r.createdAt }));
}

/** Regalo del superadmin: desbloquea el producto para un negocio (no lo agrega a su catálogo). */
export async function grantLibraryProduct(libraryId: string, companyId: string) {
  const [lib, company] = await Promise.all([
    prisma.libraryProduct.findUnique({ where: { id: libraryId }, select: { id: true, name: true } }),
    prisma.company.findUnique({ where: { id: companyId }, select: { vertical: true } }),
  ]);
  if (!lib) throw new AppError("Ese producto ya no está en la biblioteca", 404);
  if (!company) throw new AppError("Negocio no encontrado", 404);
  if (company.vertical !== LIBRARY_VERTICAL) throw new AppError("La biblioteca es solo para negocios de infoproductos", 422);
  const existing = await prisma.libraryEntitlement.findUnique({ where: { companyId_libraryProductId: { companyId, libraryProductId: libraryId } } });
  if (existing) throw new AppError("Ese negocio ya lo tiene desbloqueado", 409);
  await prisma.libraryEntitlement.create({ data: { companyId, libraryProductId: libraryId, productName: lib.name, via: "GRANT" } });
  return { success: true };
}

/** Ventas por producto para la lista de la consola: cuántos lo desbloquearon y cuánto ingresó. */
export async function salesByLibraryProduct(ids: string[]): Promise<Map<string, { desbloqueos: number; ingresosPen: number }>> {
  const out = new Map<string, { desbloqueos: number; ingresosPen: number }>();
  if (!ids.length) return out;
  const rows = await prisma.libraryEntitlement.groupBy({ by: ["libraryProductId"], where: { libraryProductId: { in: ids } }, _count: { _all: true }, _sum: { pricePaidPen: true } });
  for (const r of rows) if (r.libraryProductId) out.set(r.libraryProductId, { desbloqueos: r._count._all, ingresosPen: Number(r._sum.pricePaidPen ?? 0) });
  return out;
}

// ---------------------------------------------------------------------------
// Negocio
// ---------------------------------------------------------------------------

export interface CompanyCommerceContext {
  /** Plan vigente del negocio (null si no tiene o está vencido). */
  planId: string | null;
  balancePen: number;
  owned: Set<string>;
  /** Tiene (o tuvo) un plan real: todo menos la prueba gratis. Los clientes sin suscripción también. */
  paidPlan: boolean;
}

export async function commerceContext(companyId: string): Promise<CompanyCommerceContext> {
  const [sub, wallet, ents] = await Promise.all([
    prisma.companySubscription.findUnique({ where: { companyId }, select: { planId: true, expiresAt: true, canceledAt: true, source: true } }),
    prisma.companyWallet.findUnique({ where: { companyId }, select: { balancePen: true } }),
    prisma.libraryEntitlement.findMany({ where: { companyId, libraryProductId: { not: null } }, select: { libraryProductId: true } }),
  ]);
  const planLive = Boolean(sub && !sub.canceledAt && sub.expiresAt.getTime() > Date.now());
  return { planId: planLive ? sub!.planId : null, balancePen: wallet ? Number(wallet.balancePen) : 0, owned: new Set(ents.map((e) => e.libraryProductId!)), paidPlan: !sub || sub.source !== "TRIAL" };
}

type CommerceLib = { id: string; name: string; access: string; pricePen: unknown; offerPricePen: unknown; offerEndsAt: Date | null; includedPlanIds: string[]; trialPricePen?: unknown };

const trialPriceOf = (lib: CommerceLib): number => {
  const n = Number(lib.trialPricePen);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
};

export interface AccessView {
  tipo: AccessKind;
  /** Precio vigente en soles (0 si es gratis). */
  precio: number;
  /** Precio normal cuando hay oferta. */
  precioRegular: number | null;
  ofertaHasta: Date | null;
  /** Cómo llegaría hoy: completo, o sin la entrega (cuenta en prueba). */
  entrega: DeliveryMode;
  /** Lo que cuesta recibirlo completo estando en prueba (null = solo con plan). */
  precioCompletar: number | null;
}

export function accessView(lib: CommerceLib, ctx: CompanyCommerceContext): AccessView {
  const p = currentPrice(lib);
  const tipo = accessKind(lib, { owned: ctx.owned.has(lib.id), planId: ctx.planId });
  const entrega = deliveryMode(tipo, ctx.paidPlan);
  return { tipo, precio: p.price, precioRegular: p.regular, ofertaHasta: p.offerEndsAt, entrega, precioCompletar: entrega === "sin_entrega" && trialPriceOf(lib) > 0 ? trialPriceOf(lib) : null };
}

async function createEntitlement(tx: Tx, data: { companyId: string; libraryProductId: string; productName: string; via: string; pricePaidPen?: number; voucherId?: string }) {
  await tx.libraryEntitlement.create({ data });
}

/**
 * Deja el producto desbloqueado para el negocio antes de agregarlo. Si ya lo tiene, es
 * gratis o viene con su plan, no cobra. Si es de pago: canjea el cupón o descuenta créditos.
 * `expectedPrice` (opcional) protege de cobrar un precio distinto al que el dueño aceptó.
 * `completo`: una cuenta en prueba pide la entrega completa de un producto gratuito, que
 * se paga con el precio de prueba (créditos) o con un cupón del producto.
 * Devuelve además `entrega`: si lo que llega es completo o sin la entrega.
 */
export async function ensureUnlocked(companyId: string, userId: string, lib: CommerceLib, opts: { cupon?: string | null; expectedPrice?: number | null; completo?: boolean } = {}): Promise<{ via: AccessKind | "cupon"; cobradoPen: number; saldoPen: number | null; entrega: DeliveryMode }> {
  const ctx = await commerceContext(companyId);
  const view = accessView(lib, ctx);
  const code = (opts.cupon ?? "").trim().toUpperCase();
  const payFull = view.entrega === "sin_entrega" && (opts.completo === true || Boolean(code));
  if (!payFull && (view.tipo === "gratis" || view.tipo === "comprado")) return { via: view.tipo, cobradoPen: 0, saldoPen: null, entrega: view.entrega };

  if (view.tipo === "incluido") {
    // Queda desbloqueado aunque después cambie de plan.
    await prisma.libraryEntitlement.create({ data: { companyId, libraryProductId: lib.id, productName: lib.name, via: "PLAN" } }).catch(() => undefined);
    return { via: "incluido", cobradoPen: 0, saldoPen: null, entrega: "completa" };
  }
  if (payFull && !code && !view.precioCompletar) {
    throw new AppError("La entrega completa de este producto llega al activar tu plan.", 409, { code: "PLAN_REQUIRED" });
  }

  if (code) {
    await prisma.$transaction(async (tx) => {
      // Mismo mensaje para «no existe», «ya usado» y «es de otro producto»: no revelar códigos.
      const claimed = await tx.voucher.updateMany({
        where: { code, redeemedAt: null, type: "LIBRARY", libraryProductId: lib.id },
        data: { redeemedAt: new Date(), redeemedByCompanyId: companyId, redeemedByUserId: /^[0-9a-f-]{36}$/i.test(userId) ? userId : null },
      });
      if (claimed.count === 0) throw new AppError("Ese cupón no es válido para este producto o ya fue usado", 409, { code: "VOUCHER_INVALID" });
      const voucher = await tx.voucher.findUnique({ where: { code }, select: { id: true } });
      await createEntitlement(tx, { companyId, libraryProductId: lib.id, productName: lib.name, via: "VOUCHER", voucherId: voucher?.id });
    });
    return { via: "cupon", cobradoPen: 0, saldoPen: null, entrega: "completa" };
  }

  const price = payFull ? view.precioCompletar ?? 0 : view.precio;
  if (opts.expectedPrice != null && Math.abs(opts.expectedPrice - price) > 0.001) {
    throw new AppError(`El precio de «${lib.name}» es S/ ${price.toFixed(2)}. Confírmalo para comprarlo.`, 409, { code: "PRICE_CHANGED", precioPen: price });
  }
  try {
    const saldo = await prisma.$transaction(async (tx) => {
      // Primero el desbloqueo: si ya existía (doble clic), falla aquí y no se cobra nada.
      await createEntitlement(tx, { companyId, libraryProductId: lib.id, productName: lib.name, via: "CREDITS", pricePaidPen: price });
      const res = await tx.companyWallet.updateMany({ where: { companyId, balancePen: { gte: price } }, data: { balancePen: { decrement: price } } });
      if (res.count === 0) {
        const falta = Math.round((price - ctx.balancePen) * 100) / 100;
        throw new AppError(`Te faltan S/ ${Math.max(falta, 0.01).toFixed(2)} de créditos para comprarlo.`, 402, { code: "INSUFFICIENT_CREDITS", precioPen: price, saldoPen: ctx.balancePen, faltaPen: Math.max(falta, 0.01) });
      }
      const wallet = await tx.companyWallet.findUnique({ where: { companyId } });
      await tx.creditTransaction.create({
        data: { companyId, type: "LIBRARY_PURCHASE", amountPen: new Prisma.Decimal(-price), balanceAfterPen: wallet?.balancePen ?? new Prisma.Decimal(0), note: `Biblioteca: ${lib.name}`.slice(0, 180) },
      });
      return wallet ? Number(wallet.balancePen) : 0;
    });
    return { via: "pago", cobradoPen: price, saldoPen: saldo, entrega: "completa" };
  } catch (err) {
    // Ya estaba desbloqueado (otra pestaña o doble clic): no se cobró de nuevo.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return { via: "comprado", cobradoPen: 0, saldoPen: null, entrega: "completa" };
    throw err;
  } finally {
    invalidateEntitlements(companyId);
  }
}

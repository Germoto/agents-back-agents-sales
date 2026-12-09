import { Prisma, type BusinessVertical, type PlanModule, type VoucherType } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { generateVoucherCode } from "../../lib/codes";
import { addMonthsUtc } from "./billing.service";
import {
  activeBonusLeads,
  dayInTz,
  deriveBillingState,
  endOfDayUtc,
  invalidateEntitlements,
  nextMonthStartUtc,
} from "./entitlements";

// ============================================================
// Administración de la monetización SaaS (consola superadmin):
// CRUD de paquetes, suscripciones de tenants, lotes de vales y créditos.
// ============================================================

// ---------------------------------------------------------------
// Paquetes (PlatformPlan)
// ---------------------------------------------------------------

export type PlanInput = {
  name: string;
  description?: string | null;
  priceUsd: number;
  pricePen: number;
  priceUsdYearly?: number | null;
  pricePenYearly?: number | null;
  monthlyLeadLimit?: number | null;
  extraLeadPricePen?: number | null;
  verticals: BusinessVertical[];
  modules: PlanModule[];
  perks?: string[];
  isPublic: boolean;
  isHighlighted: boolean;
  sortOrder: number;
  isActive: boolean;
};

function mapPlan(plan: Prisma.PlatformPlanGetPayload<{ include: { _count: { select: { subscriptions: true; vouchers: true } } } }>) {
  return {
    id: plan.id,
    name: plan.name,
    description: plan.description,
    priceUsd: Number(plan.priceUsd),
    pricePen: Number(plan.pricePen),
    priceUsdYearly: plan.priceUsdYearly === null ? null : Number(plan.priceUsdYearly),
    pricePenYearly: plan.pricePenYearly === null ? null : Number(plan.pricePenYearly),
    monthlyLeadLimit: plan.monthlyLeadLimit,
    extraLeadPricePen: plan.extraLeadPricePen === null ? null : Number(plan.extraLeadPricePen),
    verticals: plan.verticals,
    modules: plan.modules,
    perks: plan.perks,
    isPublic: plan.isPublic,
    isHighlighted: plan.isHighlighted,
    sortOrder: plan.sortOrder,
    isActive: plan.isActive,
    subscriptionCount: plan._count.subscriptions,
    voucherCount: plan._count.vouchers,
    createdAt: plan.createdAt,
  };
}

const PLAN_INCLUDE = { _count: { select: { subscriptions: true, vouchers: true } } } as const;

export async function listPlans() {
  const plans = await prisma.platformPlan.findMany({
    // Los snapshots personalizados (uno por cliente) no son paquetes del
    // catálogo: se gestionan desde la suscripción del cliente.
    where: { isCustom: false },
    include: PLAN_INCLUDE,
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });
  return plans.map(mapPlan);
}

export async function createPlan(input: PlanInput) {
  const plan = await prisma.platformPlan.create({
    data: { ...input },
    include: PLAN_INCLUDE,
  });
  return mapPlan(plan);
}

export async function updatePlan(id: string, input: PlanInput) {
  const existing = await prisma.platformPlan.findUnique({ where: { id } });
  if (!existing) throw new AppError("Paquete no encontrado", 404);
  const plan = await prisma.platformPlan.update({
    where: { id },
    data: { ...input },
    include: PLAN_INCLUDE,
  });
  // El plan define módulos/límites de sus suscriptores: refrescar sus cachés.
  const subs = await prisma.companySubscription.findMany({ where: { planId: id }, select: { companyId: true } });
  for (const s of subs) invalidateEntitlements(s.companyId);
  return mapPlan(plan);
}

export async function deletePlan(id: string) {
  const counts = await prisma.platformPlan.findUnique({ where: { id }, include: PLAN_INCLUDE });
  if (!counts) throw new AppError("Paquete no encontrado", 404);
  if (counts._count.subscriptions > 0 || counts._count.vouchers > 0) {
    throw new AppError(
      "El paquete tiene suscripciones o vales asociados. Desactívalo en lugar de eliminarlo.",
      409,
      { code: "PLAN_IN_USE" },
    );
  }
  await prisma.platformPlan.delete({ where: { id } });
}

// ---------------------------------------------------------------
// Suscripciones de tenants (CompanySubscription)
// ---------------------------------------------------------------

const SUB_INCLUDE = {
  plan: true,
  company: {
    select: {
      id: true,
      name: true,
      slug: true,
      timezone: true,
      users: {
        where: { role: "ADMIN" as const, isActive: true },
        select: { name: true, phone: true },
        take: 1,
      },
    },
  },
} as const;

type SubRow = Prisma.CompanySubscriptionGetPayload<{ include: typeof SUB_INCLUDE }>;

function mapSubscription(sub: SubRow, balancePen: number) {
  const { status, graceEndsAt } = deriveBillingState(sub, balancePen);
  return {
    id: sub.id,
    companyId: sub.companyId,
    companyName: sub.company.name,
    companySlug: sub.company.slug,
    adminName: sub.company.users[0]?.name ?? null,
    adminPhone: sub.company.users[0]?.phone ?? null,
    planId: sub.planId,
    planName: sub.plan.name,
    priceUsd: Number(sub.plan.priceUsd),
    pricePen: Number(sub.plan.pricePen),
    // Plan personalizado (snapshot del cliente): el front muestra el badge y
    // permite editar módulos/precio con estos campos prefilled.
    planIsCustom: sub.plan.isCustom,
    planModules: sub.plan.modules,
    planVerticals: sub.plan.verticals,
    planMonthlyLeadLimit: sub.plan.monthlyLeadLimit,
    planExtraLeadPricePen:
      sub.plan.extraLeadPricePen === null ? null : Number(sub.plan.extraLeadPricePen),
    // Leads de regalo vigentes este mes (0 si no hay o ya vencieron).
    bonusLeads: activeBonusLeads(sub),
    bonusLeadsUntil: sub.bonusLeadsUntil,
    startsAt: sub.startsAt,
    expiresAt: sub.expiresAt,
    // Día de vencimiento en la zona horaria del negocio (para el campo «Vence el»).
    expiresOn: dayInTz(sub.expiresAt, sub.company.timezone || "America/Lima"),
    graceEndsAt,
    months: sub.months,
    source: sub.source,
    canceledAt: sub.canceledAt,
    status,
    balancePen,
  };
}

async function walletBalances(companyIds: string[]): Promise<Map<string, number>> {
  if (companyIds.length === 0) return new Map();
  const wallets = await prisma.companyWallet.findMany({ where: { companyId: { in: companyIds } } });
  return new Map(wallets.map((w) => [w.companyId, Number(w.balancePen)]));
}

export async function listSubscriptions() {
  const subs = await prisma.companySubscription.findMany({
    include: SUB_INCLUDE,
    orderBy: { expiresAt: "asc" },
  });
  const balances = await walletBalances(subs.map((s) => s.companyId));
  return subs.map((s) => mapSubscription(s, balances.get(s.companyId) ?? 0));
}

/** Asigna (o reasigna) un paquete a una empresa: periodo nuevo desde hoy. */
export async function assignSubscription(companyId: string, planId: string, months: number) {
  const [company, plan] = await Promise.all([
    prisma.company.findUnique({ where: { id: companyId }, select: { id: true } }),
    prisma.platformPlan.findUnique({ where: { id: planId } }),
  ]);
  if (!company) throw new AppError("Empresa no encontrada", 404);
  if (!plan || !plan.isActive) throw new AppError("Paquete no encontrado o inactivo", 404);

  const now = new Date();
  const expiresAt = addMonthsUtc(now, months);
  const sub = await prisma.companySubscription.upsert({
    where: { companyId },
    create: { companyId, planId, startsAt: now, expiresAt, months, source: "SUPERADMIN" },
    update: { planId, startsAt: now, expiresAt, months, source: "SUPERADMIN", canceledAt: null },
    include: SUB_INCLUDE,
  });
  invalidateEntitlements(companyId);
  // Biblioteca: lo importado en prueba sin la entrega se completa al nacer un plan pagado.
  void import("../product-library/product-library.service").then((m) => m.completePendingDeliveries(companyId)).catch(() => undefined);
  const balances = await walletBalances([companyId]);
  return mapSubscription(sub, balances.get(companyId) ?? 0);
}

// ---------------------------------------------------------------
// Plan PERSONALIZADO: snapshot de PlatformPlan por cliente (precio negociado,
// módulos a medida). Oculto del landing (isPublic=false) y de los listados
// (isCustom=true); entitlements/Mi plan/renovaciones funcionan sin cambios
// porque todo lee sub.plan.* vivo.
// ---------------------------------------------------------------

export type CustomPlanInput = {
  companyId: string;
  months: number;
  pricePen: number;
  priceUsd?: number;
  modules: PlanModule[];
  verticals?: BusinessVertical[];
  monthlyLeadLimit?: number | null;
  extraLeadPricePen?: number | null;
  name?: string | null;
};

const ALL_ADMIN_MODULES: PlanModule[] = [
  "CAMPAIGNS",
  "CRM",
  "FLOWS",
  "QUICK_REPLIES",
  "FUNNEL",
  "META_PROVIDER",
  "WEBCHAT",
  "MERCADOPAGO",
  "REPORTS",
  "WEBHOOKS",
  "STOREFRONT",
];

const ALL_PLAN_VERTICALS: BusinessVertical[] = [
  "INFOPRODUCT",
  "PHYSICAL_GOODS",
  "RESTAURANT",
  "STREAMER",
  "SERVICE",
  "REAL_ESTATE",
  "OTHER",
];

function customPlanData(input: CustomPlanInput, companyName: string) {
  return {
    name: input.name?.trim() || `Personalizado — ${companyName}`,
    description: "Plan a medida (precio y funcionalidades acordados directamente).",
    priceUsd: input.priceUsd ?? 0,
    pricePen: input.pricePen,
    monthlyLeadLimit: input.monthlyLeadLimit ?? null,
    extraLeadPricePen: input.extraLeadPricePen ?? null,
    verticals: input.verticals?.length ? input.verticals : ALL_PLAN_VERTICALS,
    modules: input.modules,
    isPublic: false,
    isHighlighted: false,
    isCustom: true,
    sortOrder: 9999,
    isActive: true,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Trial del plan Personalizado: snapshot "Prueba gratuita" (acceso completo,
 * precio 0) con vencimiento a N días calendario y source TRIAL (sin gracia
 * extra: el corte es exacto). El admin puede extenderlo o cambiarle el plan
 * desde Suscripciones → Extender.
 */
export async function assignTrialSubscription(companyId: string, days = 7) {
  const company = await prisma.company.findUnique({
    where: { id: companyId },
    select: { id: true, name: true },
  });
  if (!company) throw new AppError("Empresa no encontrada", 404);

  const existing = await prisma.companySubscription.findUnique({
    where: { companyId },
    include: { plan: { select: { id: true, isCustom: true } } },
  });

  const planData = {
    name: "Prueba gratuita (acceso completo)",
    description:
      "Acceso completo de prueba por " +
      days +
      " días. Contrata tu plan antes del vencimiento para no perder acceso.",
    priceUsd: 0,
    pricePen: 0,
    monthlyLeadLimit: null,
    extraLeadPricePen: null,
    verticals: ALL_PLAN_VERTICALS,
    modules: ALL_ADMIN_MODULES,
    isPublic: false,
    isHighlighted: false,
    isCustom: true,
    sortOrder: 9999,
    isActive: true,
  };

  const plan =
    existing?.plan.isCustom && existing.plan.id
      ? await prisma.platformPlan.update({ where: { id: existing.plan.id }, data: planData })
      : await prisma.platformPlan.create({ data: planData });

  const now = new Date();
  const sub = await prisma.companySubscription.upsert({
    where: { companyId },
    update: {
      planId: plan.id,
      startsAt: now,
      expiresAt: new Date(now.getTime() + days * DAY_MS),
      months: 0,
      source: "TRIAL",
      canceledAt: null,
    },
    create: {
      companyId,
      planId: plan.id,
      startsAt: now,
      expiresAt: new Date(now.getTime() + days * DAY_MS),
      months: 0,
      source: "TRIAL",
    },
    include: SUB_INCLUDE,
  });
  invalidateEntitlements(companyId);
  return sub;
}

/**
 * Asigna (o renegocia) un plan personalizado: crea el snapshot del cliente si no
 * existe, o actualiza el que ya tiene, y (re)inicia la suscripción desde hoy.
 */
export async function assignCustomSubscription(input: CustomPlanInput) {
  const company = await prisma.company.findUnique({
    where: { id: input.companyId },
    select: { id: true, name: true },
  });
  if (!company) throw new AppError("Empresa no encontrada", 404);

  const currentSub = await prisma.companySubscription.findUnique({
    where: { companyId: input.companyId },
    include: { plan: { select: { id: true, isCustom: true } } },
  });

  const data = customPlanData(input, company.name);
  let planId: string;
  if (currentSub?.plan.isCustom) {
    // Renegociación: reutilizar la fila snapshot del cliente.
    await prisma.platformPlan.update({ where: { id: currentSub.plan.id }, data });
    planId = currentSub.plan.id;
  } else {
    const created = await prisma.platformPlan.create({ data, select: { id: true } });
    planId = created.id;
  }
  return assignSubscription(input.companyId, planId, input.months);
}

/** Edita el snapshot personalizado de un cliente (precio/módulos) SIN tocar fechas. */
export async function updateCustomSubscriptionPlan(
  companyId: string,
  input: Omit<CustomPlanInput, "companyId" | "months">,
) {
  const sub = await prisma.companySubscription.findUnique({
    where: { companyId },
    include: SUB_INCLUDE,
  });
  if (!sub) throw new AppError("Suscripción no encontrada", 404);
  if (!sub.plan.isCustom) {
    throw new AppError("La suscripción de esta empresa no usa un plan personalizado", 409);
  }
  await prisma.platformPlan.update({
    where: { id: sub.planId },
    data: customPlanData({ ...input, companyId, months: sub.months }, sub.company.name),
  });
  invalidateEntitlements(companyId);
  // Biblioteca: lo importado en prueba sin la entrega se completa al nacer un plan pagado.
  void import("../product-library/product-library.service").then((m) => m.completePendingDeliveries(companyId)).catch(() => undefined);
  const fresh = await prisma.companySubscription.findUnique({
    where: { companyId },
    include: SUB_INCLUDE,
  });
  const balances = await walletBalances([companyId]);
  return mapSubscription(fresh!, balances.get(companyId) ?? 0);
}

export async function extendSubscription(
  id: string,
  opts: { months?: number; days?: number; planId?: string },
) {
  const current = await prisma.companySubscription.findUnique({
    where: { id },
    include: { plan: { select: { id: true, isCustom: true } } },
  });
  if (!current) throw new AppError("Suscripción no encontrada", 404);

  const months = Math.max(0, Math.floor(opts.months ?? 0));
  const days = Math.max(0, Math.floor(opts.days ?? 0));
  const planId = opts.planId && opts.planId !== current.planId ? opts.planId : undefined;
  if (!months && !days && !planId) {
    throw new AppError("Indica meses, días o un plan nuevo", 400);
  }

  // Cambio de plan SIN reiniciar el periodo (a diferencia de asignar).
  if (planId) {
    const plan = await prisma.platformPlan.findFirst({ where: { id: planId, isActive: true } });
    if (!plan) throw new AppError("Plan no encontrado o inactivo", 404);
  }

  const now = new Date();
  const base = current.expiresAt > now ? current.expiresAt : now;
  let expiresAt = base;
  if (months > 0) expiresAt = addMonthsUtc(expiresAt, months);
  if (days > 0) expiresAt = new Date(expiresAt.getTime() + days * DAY_MS);

  const sub = await prisma.companySubscription.update({
    where: { id },
    data: {
      expiresAt,
      canceledAt: null,
      ...(planId
        ? {
            planId,
            // Deja de ser trial al pasar a un plan del catálogo.
            ...(current.source === "TRIAL" ? { source: "SUPERADMIN" } : {}),
          }
        : {}),
    },
    include: SUB_INCLUDE,
  });
  // Snapshot personalizado huérfano tras cambiar a un plan del catálogo.
  if (planId && current.plan.isCustom) {
    await prisma.platformPlan.delete({ where: { id: current.plan.id } }).catch(() => undefined);
  }
  invalidateEntitlements(sub.companyId);
  const balances = await walletBalances([sub.companyId]);
  return mapSubscription(sub, balances.get(sub.companyId) ?? 0);
}

export type AdjustSubscriptionInput = {
  /** Día exacto de vencimiento (YYYY-MM-DD, zona horaria del negocio). */
  expiresOn?: string;
  /** Total de leads de regalo del mes en curso (0 = quitar). */
  bonusLeads?: number;
  plan?: {
    pricePen: number;
    priceUsd?: number;
    modules: PlanModule[];
    monthlyLeadLimit?: number | null;
    extraLeadPricePen?: number | null;
  };
};

/**
 * Ajuste flexible (todo es negociable): fecha exacta de vencimiento, leads de
 * regalo del mes y condiciones del plan, sin reiniciar el periodo. Un plan del
 * catálogo solo se convierte en copia personal si de verdad cambió algo.
 */
export async function adjustSubscription(id: string, input: AdjustSubscriptionInput) {
  const current = await prisma.companySubscription.findUnique({
    where: { id },
    include: { plan: true, company: { select: { timezone: true } } },
  });
  if (!current) throw new AppError("Suscripción no encontrada", 404);
  const timeZone = current.company.timezone || "America/Lima";

  const subData: Prisma.CompanySubscriptionUncheckedUpdateInput = {};

  // Fecha: solo si el día cambió (guardar sin tocarla no mueve la hora).
  if (input.expiresOn && input.expiresOn !== dayInTz(current.expiresAt, timeZone)) {
    subData.expiresAt = endOfDayUtc(input.expiresOn, timeZone);
  }

  // Leads de regalo: total del mes; vale hasta el inicio del mes siguiente.
  if (input.bonusLeads !== undefined && input.bonusLeads !== activeBonusLeads(current)) {
    subData.bonusLeads = input.bonusLeads;
    subData.bonusLeadsUntil = input.bonusLeads > 0 ? nextMonthStartUtc(timeZone) : null;
  }

  // Condiciones del plan: solo si difieren de las actuales.
  let planPatch: {
    pricePen: number;
    priceUsd: number;
    modules: PlanModule[];
    monthlyLeadLimit: number | null;
    extraLeadPricePen: number | null;
  } | null = null;
  if (input.plan) {
    const p = input.plan;
    const next = {
      pricePen: p.pricePen,
      priceUsd: p.priceUsd ?? 0,
      modules: p.modules,
      monthlyLeadLimit: p.monthlyLeadLimit ?? null,
      extraLeadPricePen: p.extraLeadPricePen ?? null,
    };
    const cur = current.plan;
    const sameModules =
      cur.modules.length === next.modules.length && next.modules.every((m) => cur.modules.includes(m));
    const changed =
      !sameModules ||
      Number(cur.pricePen) !== next.pricePen ||
      Number(cur.priceUsd) !== next.priceUsd ||
      cur.monthlyLeadLimit !== next.monthlyLeadLimit ||
      (cur.extraLeadPricePen === null ? null : Number(cur.extraLeadPricePen)) !== next.extraLeadPricePen;
    if (changed) planPatch = next;
  }

  await prisma.$transaction(async (tx) => {
    if (planPatch) {
      if (current.plan.isCustom) {
        // Conserva nombre, descripción, rubros y beneficios del snapshot.
        await tx.platformPlan.update({ where: { id: current.planId }, data: planPatch });
      } else {
        // Copia personal del plan del catálogo: el catálogo no se toca.
        const copy = await tx.platformPlan.create({
          data: {
            name: current.plan.name,
            description: current.plan.description,
            verticals: current.plan.verticals,
            perks: current.plan.perks,
            ...planPatch,
            isPublic: false,
            isHighlighted: false,
            isCustom: true,
            sortOrder: 9999,
            isActive: true,
          },
          select: { id: true },
        });
        subData.planId = copy.id;
      }
    }
    if (Object.keys(subData).length > 0) {
      await tx.companySubscription.update({ where: { id }, data: subData });
    }
  });

  invalidateEntitlements(current.companyId);
  const fresh = await prisma.companySubscription.findUnique({ where: { id }, include: SUB_INCLUDE });
  const balances = await walletBalances([current.companyId]);
  return mapSubscription(fresh!, balances.get(current.companyId) ?? 0);
}

export async function cancelSubscription(id: string) {
  const current = await prisma.companySubscription.findUnique({ where: { id } });
  if (!current) throw new AppError("Suscripción no encontrada", 404);
  const sub = await prisma.companySubscription.update({
    where: { id },
    data: { canceledAt: new Date() },
    include: SUB_INCLUDE,
  });
  invalidateEntitlements(sub.companyId);
  const balances = await walletBalances([sub.companyId]);
  return mapSubscription(sub, balances.get(sub.companyId) ?? 0);
}

/** Elimina la suscripción: la empresa vuelve a LEGACY (acceso libre sin límites). */
export async function deleteSubscription(id: string) {
  const current = await prisma.companySubscription.findUnique({
    where: { id },
    include: { plan: { select: { id: true, isCustom: true } } },
  });
  if (!current) throw new AppError("Suscripción no encontrada", 404);
  await prisma.companySubscription.delete({ where: { id } });
  // Snapshot personalizado huérfano: limpiarlo (best-effort; si tiene vales u
  // otras referencias, el delete falla y se conserva).
  if (current.plan.isCustom) {
    await prisma.platformPlan.delete({ where: { id: current.plan.id } }).catch(() => undefined);
  }
  invalidateEntitlements(current.companyId);
}

// ---------------------------------------------------------------
// Vales (Voucher) — generación por lote
// ---------------------------------------------------------------

export type VoucherBatchInput = {
  name: string;
  count: number;
  type: VoucherType;
  planId?: string;
  months?: number;
  creditAmountPen?: number;
  libraryProductId?: string;
};

const VOUCHER_INCLUDE = {
  plan: { select: { name: true } },
  redeemedByCompany: { select: { name: true, slug: true } },
} as const;

function mapVoucher(v: Prisma.VoucherGetPayload<{ include: typeof VOUCHER_INCLUDE }>, libraryNames?: Map<string, string>) {
  return {
    libraryProductId: v.libraryProductId,
    libraryProductName: v.libraryProductId ? libraryNames?.get(v.libraryProductId) ?? "Producto eliminado" : null,
    id: v.id,
    code: v.code,
    name: v.name,
    type: v.type,
    planId: v.planId,
    planName: v.plan?.name ?? null,
    months: v.months,
    creditAmountPen: v.creditAmountPen === null ? null : Number(v.creditAmountPen),
    redeemedAt: v.redeemedAt,
    redeemedByCompany: v.redeemedByCompany
      ? { name: v.redeemedByCompany.name, slug: v.redeemedByCompany.slug }
      : null,
    createdAt: v.createdAt,
  };
}

/** Nombres de los productos de la biblioteca de una lista de vales (el vale no tiene FK). */
async function libraryNamesOf(vouchers: { libraryProductId: string | null }[]): Promise<Map<string, string>> {
  const ids = [...new Set(vouchers.flatMap((v) => (v.libraryProductId ? [v.libraryProductId] : [])))];
  if (!ids.length) return new Map();
  return new Map((await prisma.libraryProduct.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((l) => [l.id, l.name]));
}

export async function listVouchers(status?: "available" | "redeemed") {
  const vouchers = await prisma.voucher.findMany({
    where:
      status === "available"
        ? { redeemedAt: null }
        : status === "redeemed"
          ? { redeemedAt: { not: null } }
          : undefined,
    include: VOUCHER_INCLUDE,
    orderBy: { createdAt: "desc" },
    take: 500,
  });
  const libraryNames = await libraryNamesOf(vouchers);
  return vouchers.map((v) => mapVoucher(v, libraryNames));
}

export async function createVoucherBatch(input: VoucherBatchInput) {
  if (input.type === "PLAN") {
    if (!input.planId || !input.months) {
      throw new AppError("Un vale de paquete requiere paquete y meses", 422);
    }
    const plan = await prisma.platformPlan.findUnique({ where: { id: input.planId } });
    if (!plan) throw new AppError("Paquete no encontrado", 404);
  } else if (input.type === "LIBRARY") {
    if (!input.libraryProductId) throw new AppError("Un cupón de producto requiere el producto de la biblioteca", 422);
    const lib = await prisma.libraryProduct.findUnique({ where: { id: input.libraryProductId }, select: { id: true } });
    if (!lib) throw new AppError("Ese producto ya no está en la biblioteca", 404);
  } else if (!input.creditAmountPen || input.creditAmountPen <= 0) {
    throw new AppError("Un vale de créditos requiere un monto en S/ mayor a 0", 422);
  }

  const baseData = {
    type: input.type,
    planId: input.type === "PLAN" ? input.planId! : null,
    months: input.type === "PLAN" ? input.months! : null,
    creditAmountPen: input.type === "CREDIT" ? input.creditAmountPen! : null,
    libraryProductId: input.type === "LIBRARY" ? input.libraryProductId! : null,
  };

  // Inserta fila por fila con reintento ante colisión de código (P2002).
  // Con alfabeto de 31^8 por prefijo la colisión es teórica, pero el unique
  // de la BD es la única fuente de verdad.
  const ids = await prisma.$transaction(async (tx) => {
    const createdIds: string[] = [];
    for (let i = 0; i < input.count; i++) {
      let inserted = false;
      for (let attempt = 0; attempt < 5 && !inserted; attempt++) {
        try {
          const row = await tx.voucher.create({
            data: {
              ...baseData,
              code: generateVoucherCode(input.name),
              name: input.count > 1 ? `${input.name} #${i + 1}` : input.name,
            },
          });
          createdIds.push(row.id);
          inserted = true;
        } catch (err) {
          const isCodeCollision =
            err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
          if (!isCodeCollision) throw err;
        }
      }
      if (!inserted) {
        throw new AppError("No se pudieron generar todos los códigos, intenta de nuevo", 500);
      }
    }
    return createdIds;
  });

  const vouchers = await prisma.voucher.findMany({
    where: { id: { in: ids } },
    include: VOUCHER_INCLUDE,
    orderBy: { name: "asc" },
  });
  const libraryNames = await libraryNamesOf(vouchers);
  return vouchers.map((v) => mapVoucher(v, libraryNames));
}

export async function deleteVoucher(id: string) {
  const voucher = await prisma.voucher.findUnique({ where: { id } });
  if (!voucher) throw new AppError("Vale no encontrado", 404);
  if (voucher.redeemedAt) {
    throw new AppError("No se puede eliminar un vale ya canjeado", 409, { code: "VOUCHER_REDEEMED" });
  }
  await prisma.voucher.delete({ where: { id } });
}

// ---------------------------------------------------------------
// Créditos — recarga/ajuste manual del superadmin
// ---------------------------------------------------------------

export async function adjustCredits(companyId: string, amountPen: number, note?: string) {
  const company = await prisma.company.findUnique({ where: { id: companyId }, select: { id: true } });
  if (!company) throw new AppError("Empresa no encontrada", 404);
  if (amountPen === 0) throw new AppError("El monto no puede ser 0", 422);

  const result = await prisma.$transaction(async (tx) => {
    let balanceAfter: Prisma.Decimal;
    if (amountPen > 0) {
      const wallet = await tx.companyWallet.upsert({
        where: { companyId },
        create: { companyId, balancePen: amountPen },
        update: { balancePen: { increment: amountPen } },
      });
      balanceAfter = wallet.balancePen;
    } else {
      // Ajuste negativo: nunca dejar el saldo por debajo de 0.
      const res = await tx.companyWallet.updateMany({
        where: { companyId, balancePen: { gte: Math.abs(amountPen) } },
        data: { balancePen: { decrement: Math.abs(amountPen) } },
      });
      if (res.count === 0) {
        throw new AppError("Saldo insuficiente para aplicar el ajuste negativo", 409, {
          code: "INSUFFICIENT_BALANCE",
        });
      }
      const wallet = await tx.companyWallet.findUnique({ where: { companyId } });
      balanceAfter = wallet?.balancePen ?? new Prisma.Decimal(0);
    }
    await tx.creditTransaction.create({
      data: {
        companyId,
        type: "ADMIN_ADJUST",
        amountPen,
        balanceAfterPen: balanceAfter,
        note: note ?? null,
      },
    });
    return Number(balanceAfter);
  });

  invalidateEntitlements(companyId);
  return { companyId, balancePen: result };
}

export async function listCompanyCreditTransactions(companyId: string, limit = 100) {
  const rows = await prisma.creditTransaction.findMany({
    where: { companyId },
    orderBy: { createdAt: "desc" },
    take: limit,
  });
  return rows.map((tx) => ({
    id: tx.id,
    type: tx.type,
    amountPen: Number(tx.amountPen),
    balanceAfterPen: Number(tx.balanceAfterPen),
    note: tx.note,
    customerPhone: tx.customerPhone,
    createdAt: tx.createdAt,
  }));
}

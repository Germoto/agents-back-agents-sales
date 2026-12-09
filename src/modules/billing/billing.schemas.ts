import { z } from "zod";
import { businessVerticalSchema } from "../business/business.schemas";

export const planModuleSchema = z.enum([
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
]);

const round2 = (n: number) => Math.round(n * 100) / 100;

// Dinero >= 0 (acepta string del form) redondeado a 2 decimales.
const moneySchema = z.coerce.number().min(0).transform(round2);

// Dinero opcional que permite null/"" (campos "sin límite" / "sin precio").
const nullableNumber = (inner: z.ZodType<number>) =>
  z.preprocess((v) => (v === null || v === undefined || v === "" ? null : Number(v)), inner.nullable());

// ---------------- Tenant ----------------

export const redeemVoucherSchema = z.object({
  code: z.string().trim().min(4).max(64),
});

// ---------------- Paquetes ----------------

export const planInputSchema = z.object({
  name: z.string().trim().min(2).max(60),
  description: z
    .string()
    .trim()
    .max(1000)
    .nullish()
    .transform((v) => (v ? v : null)),
  priceUsd: moneySchema.default(0),
  pricePen: moneySchema.default(0),
  // Precio anual con descuento; null = el plan no ofrece modalidad anual.
  priceUsdYearly: nullableNumber(z.number().min(0.01).transform(round2)).default(null),
  pricePenYearly: nullableNumber(z.number().min(0.01).transform(round2)).default(null),
  monthlyLeadLimit: nullableNumber(z.number().int().min(1)).default(null),
  extraLeadPricePen: nullableNumber(z.number().min(0.01).transform(round2)).default(null),
  verticals: z.array(businessVerticalSchema).min(1, "Elige al menos un rubro").default(["INFOPRODUCT"]),
  modules: z.array(planModuleSchema).default([]),
  // Atributos comerciales ("Soporte prioritario"…): texto libre, cortos.
  perks: z.array(z.string().trim().min(2).max(60)).max(12).default([]),
  isPublic: z.boolean().default(false),
  isHighlighted: z.boolean().default(false),
  sortOrder: z.coerce.number().int().min(0).max(999).default(0),
  isActive: z.boolean().default(true),
});

// ---------------- Suscripciones ----------------

export const assignSubscriptionSchema = z.object({
  companyId: z.string().uuid(),
  planId: z.string().uuid(),
  months: z.coerce.number().int().min(1).max(36).default(1),
});

export const extendSubscriptionSchema = z
  .object({
    months: z.coerce.number().int().min(0).max(36).optional(),
    days: z.coerce.number().int().min(0).max(365).optional(),
    planId: z.string().uuid().optional(),
  })
  .refine((d) => (d.months ?? 0) > 0 || (d.days ?? 0) > 0 || !!d.planId, {
    message: "Indica meses, días o un plan nuevo",
  });

// Plan PERSONALIZADO (snapshot por cliente): precio negociado + módulos a medida.
export const customSubscriptionSchema = z.object({
  companyId: z.string().uuid(),
  months: z.coerce.number().int().min(1).max(36).default(1),
  pricePen: z.coerce.number().min(0.01).transform(round2),
  priceUsd: moneySchema.default(0),
  modules: z.array(planModuleSchema).default([]),
  verticals: z.array(businessVerticalSchema).optional(),
  monthlyLeadLimit: nullableNumber(z.number().int().min(1)).default(null),
  extraLeadPricePen: nullableNumber(z.number().min(0.01).transform(round2)).default(null),
  name: z.string().trim().min(2).max(80).nullish().transform((v) => (v ? v : null)),
});

export const updateCustomSubscriptionSchema = customSubscriptionSchema.omit({
  companyId: true,
  months: true,
});

// Ajuste flexible de la suscripción (superadmin): fecha exacta de vencimiento,
// leads de regalo del mes y condiciones del plan. Todo opcional.
export const adjustSubscriptionSchema = z
  .object({
    expiresOn: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Fecha inválida")
      .refine((v) => !Number.isNaN(new Date(`${v}T00:00:00Z`).getTime()), "Fecha inválida")
      .optional(),
    bonusLeads: z.coerce.number().int().min(0).max(1_000_000).optional(),
    plan: z
      .object({
        pricePen: moneySchema,
        priceUsd: moneySchema.default(0),
        modules: z.array(planModuleSchema).default([]),
        monthlyLeadLimit: nullableNumber(z.number().int().min(1)).default(null),
        extraLeadPricePen: nullableNumber(z.number().min(0.01).transform(round2)).default(null),
      })
      .optional(),
  })
  .refine((d) => d.expiresOn !== undefined || d.bonusLeads !== undefined || d.plan !== undefined, {
    message: "No hay nada que ajustar",
  });

// ---------------- Vales ----------------

export const voucherBatchSchema = z
  .object({
    name: z.string().trim().min(2).max(40),
    count: z.coerce.number().int().min(1).max(500).default(1),
    type: z.enum(["PLAN", "CREDIT", "LIBRARY"]).default("PLAN"),
    // type=LIBRARY: el producto de la biblioteca que desbloquea el cupón.
    libraryProductId: z.string().uuid().optional(),
    planId: z.string().uuid().optional(),
    months: z.coerce.number().int().min(1).max(36).optional(),
    creditAmountPen: z.coerce.number().min(0.01).transform(round2).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.type === "PLAN") {
      if (!val.planId) ctx.addIssue({ code: "custom", path: ["planId"], message: "Elige el paquete del vale" });
      if (!val.months) ctx.addIssue({ code: "custom", path: ["months"], message: "Indica los meses del vale" });
    } else if (val.type === "LIBRARY") {
      if (!val.libraryProductId) ctx.addIssue({ code: "custom", path: ["libraryProductId"], message: "Elige el producto de la biblioteca" });
    } else if (!val.creditAmountPen) {
      ctx.addIssue({ code: "custom", path: ["creditAmountPen"], message: "Indica el monto en S/ del vale" });
    }
  });

export const vouchersQuerySchema = z.object({
  status: z.enum(["available", "redeemed"]).optional(),
});

// ---------------- Créditos ----------------

export const adjustCreditsSchema = z.object({
  companyId: z.string().uuid(),
  amountPen: z.coerce
    .number()
    .transform(round2)
    .refine((v) => v !== 0, "El monto no puede ser 0"),
  note: z.string().trim().max(200).optional(),
});

// ---------------- Params ----------------

export const billingIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export const billingCompanyIdParamsSchema = z.object({
  companyId: z.string().uuid(),
});

// Checkout de plataforma con Mercado Pago (el tenant paga su plan o créditos)
export const mpCheckoutSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("PLAN"),
    planId: z.string().uuid(),
    cycle: z.enum(["monthly", "yearly"]),
  }),
  z.object({
    kind: z.literal("CREDITS"),
    amountPen: z.coerce.number().min(10, "Mínimo S/ 10").max(5000, "Máximo S/ 5000").transform(round2),
    // Recarga hecha desde la biblioteca de productos: el pago vuelve a ese producto.
    libraryProductId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  }),
]);

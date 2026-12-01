import { BusinessVertical, Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { storeSlugProblem } from "../../lib/slug";
import { getEnabledVerticals } from "../platform-config/platform-config.service";
import { getEntitlements } from "../billing/entitlements";
import { invalidateFirmaCache } from "../agent/firma";

export async function getBusinessProfile(companyId: string) {
  const company = await prisma.company.findUnique({
    where: { id: companyId },
    include: { _count: { select: { products: true } } },
  });

  if (!company) {
    throw new AppError("Empresa no encontrada", 404);
  }

  const { _count, ...rest } = company;
  // Rubros que el cliente puede elegir = habilitados globalmente ∪ su rubro actual
  // (para que su selección actual nunca desaparezca del selector aunque luego se
  // deshabilite globalmente).
  const enabled = await getEnabledVerticals();
  const enabledVerticals = enabled.includes(rest.vertical)
    ? enabled
    : [...enabled, rest.vertical];
  // Pedidos creados por Acciones HTTP (reservas, etc.): con la opción configurada, o con
  // algún pedido de ese tipo ya creado, «Pedidos» se muestra en cualquier rubro.
  const [orderActions, externalOrder] = await Promise.all([
    prisma.httpAction.findMany({ where: { companyId }, select: { createOrder: true } }),
    prisma.order.findFirst({ where: { companyId, externalActionId: { not: null } }, select: { id: true } }),
  ]);
  return { ...rest, productCount: _count.products, enabledVerticals, externalOrders: orderActions.some((x) => x.createOrder && typeof x.createOrder === "object") || Boolean(externalOrder) };
}

export interface DeliveryConfigInput {
  cost?: string | null;
  time?: string | null;
  areas?: string[];
  pickupAvailable?: boolean;
  requiresAddress?: boolean;
}

export async function updateBusinessProfile(companyId: string, data: {
  name: string;
  slug: string;
  adminPhone: string;
  vertical: BusinessVertical;
  timezone: string;
  currency?: "PEN" | "USD";
  botMode?: "AI" | "FLOW" | "HYBRID";
  isActive: boolean;
  deliveryConfig?: DeliveryConfigInput | null;
  businessHours?: Array<{ day: number; from: string; to: string }> | null;
  meetingUrl?: string | null;
  firmaEnabled?: boolean;
  firmaText?: string | null;
  messageGapEnabled?: boolean;
  messageGapSeconds?: number;
}) {
  const existing = await prisma.company.findUnique({
    where: { id: companyId },
    select: { vertical: true, slug: true, _count: { select: { products: true } } },
  });
  if (!existing) {
    throw new AppError("Empresa no encontrada", 404);
  }
  // El slug es el subdominio de la tienda web: se valida SOLO cuando cambia
  // (los existentes siguen funcionando aunque no cumplan el formato).
  if (data.slug !== existing.slug) {
    const problem = storeSlugProblem(data.slug);
    if (problem) throw new AppError(`Identificador no válido: ${problem}`, 400);
  }

  // Lock de rubro: no se puede cambiar el rubro si ya hay productos (toda la
  // config de producto parte del rubro; cambiarlo dejaría datos inconsistentes).
  if (data.vertical !== existing.vertical && existing._count.products > 0) {
    throw new AppError(
      "No puedes cambiar de rubro mientras tengas productos creados. Elimina tus productos primero.",
      409,
      { code: "VERTICAL_LOCKED" },
    );
  }

  // Solo se puede cambiar a un rubro habilitado por el superadmin (no aplica si no
  // cambia el rubro, para no bloquear ediciones de empresas con rubro ya deshabilitado).
  if (data.vertical !== existing.vertical) {
    const enabled = await getEnabledVerticals();
    if (!enabled.includes(data.vertical)) {
      throw new AppError(
        "Ese rubro no está disponible. Elige uno de los rubros habilitados.",
        409,
        { code: "VERTICAL_NOT_ENABLED" },
      );
    }
    // Además del habilitado global, el rubro debe estar incluido en el paquete
    // del tenant (las empresas legacy/sin paquete pasan).
    const ent = await getEntitlements(companyId);
    if (!ent.legacy && !ent.verticals.includes(data.vertical)) {
      throw new AppError(
        "Tu plan no incluye ese rubro. Mejora tu paquete para activarlo.",
        409,
        { code: "VERTICAL_NOT_IN_PLAN" },
      );
    }
  }

  const { deliveryConfig, businessHours, ...rest } = data;

  const updated = await prisma.company.update({
    where: { id: companyId },
    data: {
      ...rest,
      // Config de entrega: igual que el horario, solo se toca si vino en el
      // payload (la pestaña Agenda no envía este bloque y no debe borrarlo).
      ...(deliveryConfig !== undefined
        ? {
            deliveryConfig:
              deliveryConfig === null ? Prisma.JsonNull : (deliveryConfig as Prisma.InputJsonValue),
          }
        : {}),
      // Horario de atención de la agenda: solo se toca si vino en el payload
      // (las otras pestañas de Empresa no deben borrarlo).
      ...(businessHours !== undefined
        ? {
            businessHours:
              businessHours === null ? Prisma.JsonNull : (businessHours as unknown as Prisma.InputJsonValue),
          }
        : {}),
    },
    include: { _count: { select: { products: true } } },
  });
  // La firma se cachea en el módulo de entrega: invalidar tras guardar.
  invalidateFirmaCache(companyId);
  // Cambio de rubro sin productos: las plantillas del rubro (prompt, CRM,
  // respuestas rápidas) se reemplazan por las del nuevo si no fueron tocadas.
  if (data.vertical !== existing.vertical) {
    try {
      const { applyVerticalPresets } = await import("../onboarding/onboarding.service");
      await applyVerticalPresets(companyId, data.vertical);
    } catch (err) {
      console.warn("[business] plantillas por rubro fallaron:", err instanceof Error ? err.message : err);
    }
  }
  const { _count, ...company } = updated;
  return { ...company, productCount: _count.products };
}

import { prisma } from "../../lib/prisma";
import { DEFAULT_AWAY_MESSAGE, awayModeActive } from "../agent/payment-methods";
import { AppError } from "../../lib/app-error";
import { encryptCredential, decryptCredential } from "../../lib/credentials-crypto";
import { mpGetMe } from "../../lib/mercadopago-client";
import { getEntitlements } from "../billing/entitlements";
import {
  DEFAULT_ADVANCE_CHARGE_MESSAGE,
  DEFAULT_RECEIPT_REVIEW_MESSAGE,
  DEFAULT_CHARGE_MESSAGE,
  DEFAULT_MP_LINK_MESSAGE,
  DEFAULT_MP_LINK_MESSAGE_WITH_FEE,
} from "../agent/payment-methods";

/** Mercado Pago es un módulo de paquete: las empresas legacy pasan. */
async function assertMpAllowedByPlan(companyId: string) {
  const ent = await getEntitlements(companyId);
  if (!ent.legacy && !ent.modules.includes("MERCADOPAGO")) {
    throw new AppError("Tu paquete no incluye Mercado Pago. Mejora tu plan para activarlo.", 403, {
      code: "MODULE_NOT_AVAILABLE",
    });
  }
}

type PaymentMode = "BEFORE_DELIVERY" | "CASH_ON_DELIVERY" | "MANUAL" | "CUSTOMER_CHOICE";

function maskToken(token: string): string {
  if (token.length <= 10) return "•••";
  return `${token.slice(0, 8)}…${token.slice(-4)}`;
}

/** Config de Mercado Pago para el panel (el token nunca viaja en claro). */
function mapMpConfig(config: {
  mpEnabled: boolean;
  mpAccessToken: string | null;
  mpPublicKey?: string | null;
  mpFeeMode: string;
  mpFeePercent: unknown;
  mpFeeFixed: unknown;
  mpFeeIgv: boolean;
  mpChatEnabled: boolean;
  mpStoreEnabled: boolean;
  mpChatMode: string;
  mpChatLinkMessage: string | null;
  mpChatLinkExpiryDays: number | null;
} | null) {
  if (!config) {
    return {
      enabled: false,
      connected: false,
      feeMode: "TENANT",
      feePercent: 3.99,
      feeFixed: 1,
      feeIgv: true,
      chatEnabled: true,
      storeEnabled: true,
      chatMode: "ALWAYS",
      chatLinkMessage: null,
      chatLinkExpiryDays: null,
      defaultChatLinkMessage: DEFAULT_MP_LINK_MESSAGE,
      defaultChatLinkMessageWithFee: DEFAULT_MP_LINK_MESSAGE_WITH_FEE,
    };
  }
  const plain = config.mpAccessToken ? decryptCredential(config.mpAccessToken) : "";
  return {
    enabled: config.mpEnabled,
    connected: Boolean(plain),
    maskedToken: plain ? maskToken(plain) : undefined,
    // Clave pública (no es secreta): la usa «Yape con aprobación» de la tienda web.
    publicKey: config.mpPublicKey ?? "",
    feeMode: config.mpFeeMode,
    feePercent: Number(config.mpFeePercent),
    feeFixed: Number(config.mpFeeFixed),
    feeIgv: config.mpFeeIgv,
    chatEnabled: config.mpChatEnabled,
    storeEnabled: config.mpStoreEnabled,
    chatMode: config.mpChatMode === "ON_REQUEST" ? "ON_REQUEST" : "ALWAYS",
    // Mensaje del link enviado aparte (null = el de fábrica, que viaja como referencia) y vigencia en días.
    chatLinkMessage: config.mpChatLinkMessage,
    chatLinkExpiryDays: config.mpChatLinkExpiryDays,
    defaultChatLinkMessage: DEFAULT_MP_LINK_MESSAGE,
    defaultChatLinkMessageWithFee: DEFAULT_MP_LINK_MESSAGE_WITH_FEE,
  };
}

function mapPaymentConfig(config: {
  id: string;
  companyId: string;
  enabled: boolean;
  paymentMode: PaymentMode;
  notificationPhone: string | null;
  createdAt: Date;
  updatedAt: Date;
  methods: Array<{
    id: string;
    method: string;
    number: string;
    holder: string;
    sortOrder: number;
  }>;
} | null) {
  if (!config) {
    return null;
  }

  return {
    ...config,
    methods: config.methods
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((item) => ({
        id: item.id,
        method: item.method,
        number: item.number,
        holder: item.holder,
        sortOrder: item.sortOrder,
      })),
    notification: {
      whatsappPhone: config.notificationPhone,
    },
    // Textos de fábrica del mensaje de cobro, escritos con variables (referencia para el panel).
    defaultChargeMessage: DEFAULT_CHARGE_MESSAGE,
    defaultAdvanceChargeMessage: DEFAULT_ADVANCE_CHARGE_MESSAGE,
    defaultReceiptReviewMessage: DEFAULT_RECEIPT_REVIEW_MESSAGE,
    // Modo ausente: texto de fábrica y si está activo ahora (interruptor + hora de regreso).
    defaultAwayMessage: DEFAULT_AWAY_MESSAGE,
    awayActive: awayModeActive(config as { awayMode?: boolean | null; awayUntil?: Date | null }),
  };
}

/**
 * Modo ausente (Pagos): interruptor, mensaje para el cliente que paga y hora de regreso.
 * Va aparte del guardado general de Pagos para poder encenderlo sin reenviar todo.
 * Al apagarlo se intenta conciliar de una vez lo que quedó en espera.
 */
export async function updateAwayMode(
  companyId: string,
  data: { awayMode?: boolean; awayMessage?: string | null; awayUntil?: string | Date | null },
) {
  const existing = await prisma.paymentConfig.findUnique({ where: { companyId }, select: { id: true, awayMode: true } });
  if (!existing) throw new AppError("Primero configura tus medios de pago.", 400);
  let until: Date | null | undefined;
  if (data.awayUntil !== undefined) {
    until = data.awayUntil ? new Date(data.awayUntil) : null;
    if (until && Number.isNaN(until.getTime())) throw new AppError("La hora de regreso no es válida.", 400);
  }
  const turningOn = data.awayMode === true && !existing.awayMode;
  if (until && (data.awayMode ?? existing.awayMode) && until.getTime() <= Date.now()) {
    throw new AppError("La hora de regreso ya pasó: elige una hora futura o déjala vacía.", 400);
  }
  const updated = await prisma.paymentConfig.update({
    where: { companyId },
    data: {
      ...(data.awayMode !== undefined ? { awayMode: data.awayMode } : {}),
      ...(data.awayMessage !== undefined ? { awayMessage: data.awayMessage?.trim() || null } : {}),
      ...(until !== undefined ? { awayUntil: until } : {}),
    },
    select: { awayMode: true, awayMessage: true, awayUntil: true },
  });
  if (turningOn) console.log(`[modo ausente] ENCENDIDO company=${companyId} hasta=${updated.awayUntil?.toISOString() ?? "sin fecha"}`);
  if (data.awayMode === false && existing.awayMode) {
    console.log(`[modo ausente] APAGADO company=${companyId}`);
    void import("../agent/away-payments").then((m) => m.settleAwayPayments(companyId)).catch(() => undefined);
  }
  const { countAwayWaiting } = await import("../agent/away-payments");
  return { ...updated, awayActive: awayModeActive(updated), defaultAwayMessage: DEFAULT_AWAY_MESSAGE, awayWaiting: await countAwayWaiting(companyId).catch(() => 0) };
}

export async function getPaymentConfig(companyId: string) {
  const config = await prisma.paymentConfig.findUnique({
    where: { companyId },
    include: {
      methods: {
        orderBy: { sortOrder: "asc" },
      },
    },
  });

  const mapped = mapPaymentConfig(config);
  if (!mapped) return { mp: mapMpConfig(null) };
  // Pagos del modo ausente que siguen en espera (solo se consulta si el modo se usó).
  const awayWaiting = config?.awayMode || config?.awayUntil
    ? await import("../agent/away-payments").then((m) => m.countAwayWaiting(companyId)).catch(() => 0)
    : 0;
  return { ...mapped, awayWaiting, mp: mapMpConfig(config) };
}

/**
 * Config de Mercado Pago: token (cifrado; se valida contra la API al guardarlo)
 * + quién asume la comisión y sus parámetros. accessToken vacío = no cambiar;
 * null = desconectar.
 */
export async function updateMercadoPagoConfig(
  companyId: string,
  data: {
    accessToken?: string | null;
    enabled: boolean;
    feeMode: "TENANT" | "CUSTOMER";
    feePercent: number;
    feeFixed: number;
    feeIgv: boolean;
    chatEnabled?: boolean;
    storeEnabled?: boolean;
    chatMode?: "ALWAYS" | "ON_REQUEST";
    chatLinkMessage?: string | null;
    chatLinkExpiryDays?: number | null;
    publicKey?: string | null;
  },
) {
  // Conectar o activar MP exige el módulo del paquete; desconectar siempre se permite.
  if (data.enabled || (data.accessToken && data.accessToken.trim())) {
    await assertMpAllowedByPlan(companyId);
  }
  let account: { nickname: string; email?: string } | null = null;
  const update: Record<string, unknown> = {
    mpEnabled: data.enabled,
    mpFeeMode: data.feeMode,
    mpFeePercent: data.feePercent,
    mpFeeFixed: data.feeFixed,
    mpFeeIgv: data.feeIgv,
    ...(data.chatEnabled !== undefined ? { mpChatEnabled: data.chatEnabled } : {}),
    ...(data.storeEnabled !== undefined ? { mpStoreEnabled: data.storeEnabled } : {}),
    ...(data.publicKey !== undefined ? { mpPublicKey: data.publicKey?.trim() || null } : {}),
    ...(data.chatMode !== undefined ? { mpChatMode: data.chatMode } : {}),
    ...(data.chatLinkMessage !== undefined ? { mpChatLinkMessage: data.chatLinkMessage?.trim() || null } : {}),
    ...(data.chatLinkExpiryDays !== undefined ? { mpChatLinkExpiryDays: data.chatLinkExpiryDays } : {}),
  };

  if (data.accessToken === null) {
    update.mpAccessToken = null;
    update.mpEnabled = false;
  } else if (data.accessToken && data.accessToken.trim()) {
    const token = data.accessToken.trim();
    try {
      const me = await mpGetMe(token);
      account = { nickname: me.nickname, email: me.email };
    } catch (err) {
      throw new AppError(
        `El Access Token no es válido: ${err instanceof Error ? err.message : "error de Mercado Pago"}`,
        400,
      );
    }
    update.mpAccessToken = encryptCredential(token);
  }

  const config = await prisma.paymentConfig.upsert({
    where: { companyId },
    update,
    // Si el tenant aún no configuró pagos, se crea el registro con defaults.
    create: {
      companyId,
      enabled: true,
      paymentMode: "BEFORE_DELIVERY",
      ...update,
    },
  });

  return { mp: mapMpConfig(config), account };
}

/** Probar conexión con el token guardado. */
export async function testMercadoPagoConnection(companyId: string) {
  const config = await prisma.paymentConfig.findUnique({ where: { companyId } });
  const plain = config?.mpAccessToken ? decryptCredential(config.mpAccessToken) : "";
  if (!plain) throw new AppError("No hay un Access Token de Mercado Pago guardado", 400);
  try {
    const me = await mpGetMe(plain);
    return { ok: true, account: { nickname: me.nickname, email: me.email } };
  } catch (err) {
    throw new AppError(
      `No se pudo conectar con Mercado Pago: ${err instanceof Error ? err.message : "error"}`,
      400,
    );
  }
}

export async function upsertPaymentConfig(companyId: string, data: {
  enabled: boolean;
  notificationPhone: string;
  methods: Array<{
    method: string;
    number: string;
    holder: string;
    sortOrder: number;
  }>;
  paymentMode: PaymentMode;
  /** Mensaje de cobro propio: undefined = no cambia; null o vacío = el de fábrica. */
  chargeMessage?: string | null;
  advanceChargeMessage?: string | null;
  /** Validación de comprobantes: undefined = no cambia. */
  receiptReviewMode?: "AUTO" | "OWNER";
  receiptReviewMessage?: string | null;
  /** Minutos sin validar antes del evento «comprobante.sin_validar»: undefined = no cambia. */
  unvalidatedAlertMinutes?: number;
}) {
  // Solo se tocan si vienen en la petición (un panel viejo en caché no los borra).
  const chargeTexts = {
    ...(data.receiptReviewMode !== undefined ? { receiptReviewMode: data.receiptReviewMode } : {}),
    ...(data.unvalidatedAlertMinutes !== undefined ? { unvalidatedAlertMinutes: data.unvalidatedAlertMinutes } : {}),
    ...(data.receiptReviewMessage !== undefined
      ? { receiptReviewMessage: data.receiptReviewMessage?.trim() || null }
      : {}),
    ...(data.chargeMessage !== undefined ? { chargeMessage: data.chargeMessage?.trim() || null } : {}),
    ...(data.advanceChargeMessage !== undefined
      ? { advanceChargeMessage: data.advanceChargeMessage?.trim() || null }
      : {}),
  };
  const config = await prisma.$transaction(async (tx) => {
    const paymentConfig = await tx.paymentConfig.upsert({
      where: { companyId },
      update: {
        enabled: data.enabled,
        paymentMode: data.paymentMode,
        notificationPhone: data.notificationPhone,
        ...chargeTexts,
      },
      create: {
        enabled: data.enabled,
        paymentMode: data.paymentMode,
        notificationPhone: data.notificationPhone,
        ...chargeTexts,
        company: {
          connect: { id: companyId },
        },
      },
    });

    await tx.paymentMethod.deleteMany({
      where: { paymentConfigId: paymentConfig.id },
    });

    await tx.paymentMethod.createMany({
      data: data.methods.map((item, index) => ({
        paymentConfigId: paymentConfig.id,
        method: item.method,
        number: item.number,
        holder: item.holder,
        sortOrder: item.sortOrder ?? index,
      })),
    });

    return tx.paymentConfig.findUniqueOrThrow({
      where: { id: paymentConfig.id },
      include: {
        methods: {
          orderBy: { sortOrder: "asc" },
        },
      },
    });
  });

  return mapPaymentConfig(config);
}

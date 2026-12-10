import bcrypt from "bcrypt";
import { BusinessVertical, Prisma, UserRole } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { signAccessToken } from "../../lib/jwt";
import { smsToolsAdmin, DEFAULT_API_KEY_PERMISSIONS } from "../../lib/smstools-admin-client";
import { encryptCredential } from "../../lib/credentials-crypto";
import { env } from "../../config/env";
import { addMonthsUtc } from "../billing/billing.service";
import { deriveBillingState } from "../billing/entitlements";
import { findUserByIdentifier } from "../auth/auth.service";
import { normalizeUsername, normalizePhoneDigits } from "../../lib/identifier";
import { getTrialAiMessageCap, getTrialAiProvision } from "../platform-config/platform-config.service";
import { invalidateLines } from "../whatsapp-lines/lines.core";

function defaultRules() {
  return [
    "Responde en español.",
    "No inventes stock ni promociones.",
    "Pide datos de entrega solo cuando el cliente confirme compra.",
  ];
}

// Include compartido de los listados/detalle de clientes: usuarios admin,
// conteo de productos y (nuevo) suscripción SaaS + saldo de créditos.
const CLIENT_INCLUDE = {
  users: {
    where: { role: { in: ["ADMIN", "SUPERADMIN"] as UserRole[] } },
    orderBy: { createdAt: "asc" as const },
  },
  _count: { select: { products: true } },
  platformSubscription: { include: { plan: true } },
  wallet: true,
  agentConfig: { select: { aiKeySource: true, platformAiUsed: true, platformAiCap: true } },
} satisfies Prisma.CompanyInclude;

type ClientRow = Prisma.CompanyGetPayload<{ include: typeof CLIENT_INCLUDE }>;

function mapClient(company: ClientRow, globalAiCap: number | null = null, trialAiAvailable = false) {
  const adminUser =
    company.users.find((user) => user.role === "ADMIN") ??
    company.users.find((user) => user.role === "SUPERADMIN") ??
    company.users[0] ??
    null;

  const balancePen = company.wallet ? Number(company.wallet.balancePen) : 0;
  const sub = company.platformSubscription;

  return {
    id: company.id,
    name: company.name,
    slug: company.slug,
    adminPhone: company.adminPhone,
    timezone: company.timezone,
    extraWhatsappLines: company.extraWhatsappLines,
    isActive: company.isActive,
    createdAt: company.createdAt,
    updatedAt: company.updatedAt,
    adminUser: adminUser
      ? {
          id: adminUser.id,
          name: adminUser.name,
          phone: adminUser.phone,
          email: adminUser.email,
          username: adminUser.username,
          role: adminUser.role,
          isActive: adminUser.isActive,
          createdAt: adminUser.createdAt,
        }
      : null,
    productCount: company._count?.products ?? 0,
    // null = sin paquete (LEGACY, acceso libre)
    subscription: sub
      ? {
          planId: sub.planId,
          planName: sub.plan.name,
          expiresAt: sub.expiresAt,
          status: deriveBillingState(sub, balancePen).status,
        }
      : null,
    balancePen,
    // IA de prueba de la plataforma: source PLATFORM = usa la key de FlowApp (con tope);
    // OWN = key propia (o ninguna). available = el superadmin tiene la IA de prueba encendida
    // y puede asignarla desde Clientes → Editar.
    platformAi: {
      source: company.agentConfig?.aiKeySource === "PLATFORM" ? ("PLATFORM" as const) : ("OWN" as const),
      used: company.agentConfig?.aiKeySource === "PLATFORM" ? company.agentConfig.platformAiUsed : 0,
      cap: company.agentConfig?.platformAiCap ?? globalAiCap,
      override: company.agentConfig?.aiKeySource === "PLATFORM" ? company.agentConfig.platformAiCap : null,
      available: trialAiAvailable,
    },
  };
}

export async function loginSuperadmin(identifier: string, password: string) {
  const user = await findUserByIdentifier(identifier);

  if (!user || !user.isActive || user.role !== "SUPERADMIN") {
    throw new AppError("Credenciales invalidas", 401);
  }

  const validPassword = await bcrypt.compare(password, user.passwordHash);
  if (!validPassword) {
    throw new AppError("Credenciales invalidas", 401);
  }

  const accessToken = signAccessToken({
    sub: user.id,
    companyId: user.companyId,
    role: user.role,
  });

  return {
    accessToken,
    user: {
      id: user.id,
      name: user.name,
      phone: user.phone,
      companyId: user.companyId,
      role: user.role,
    },
  };
}

export async function getAuthenticatedSuperadmin(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      phone: true,
      companyId: true,
      role: true,
      isActive: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  if (!user || user.role !== "SUPERADMIN") {
    throw new AppError("Usuario no autorizado", 403);
  }

  return user;
}

export async function listClients() {
  const [companies, globalAiCap, trialAi] = await Promise.all([
    prisma.company.findMany({
      include: CLIENT_INCLUDE,
      orderBy: [{ createdAt: "desc" }],
    }),
    getTrialAiMessageCap().catch(() => null),
    getTrialAiProvision().catch(() => null),
  ]);

  return companies.map((c) => mapClient(c, globalAiCap, Boolean(trialAi)));
}

export interface ProvisionClientInput {
  companyName: string;
  slug: string;
  adminName: string;
  /** Email para la cuenta interna de SMS Tools (no se persiste ahí). */
  adminEmail: string;
  adminPhone: string;
  /** Hash bcrypt ya calculado (permite conservar la contraseña de un pre-registro). */
  passwordHash: string;
  /** Password en claro SOLO para la cuenta del proveedor SMS Tools (descartable). */
  smsToolsPassword: string;
  timezone: string;
  isActive: boolean;
  whatsappProvider?: "SMSTOOLS" | "META";
  planId?: string;
  planMonths?: number;
  /** Días de prueba gratis (plan Personalizado sin planId). 0/ausente = LEGACY. */
  trialDays?: number;
  /** Activación automática: prueba gratis AUNQUE haya planId (el plan queda sugerido en Mi plan, se paga después). */
  forceTrial?: boolean;
  /** Si SMS Tools falla, crear la cuenta igual con el canal pendiente (lo completa el worker). */
  smsToolsLazy?: boolean;
  /** IA de prueba de la plataforma: key ya cifrada; la cuenta nace con aiKeySource = PLATFORM. */
  aiKey?: { provider: string; model: string; apiKeyEncrypted: string };
  vertical?: BusinessVertical;
  /** Username único de login (lowercase) — opcional. */
  username?: string | null;
  /** Email de contacto persistido en User — opcional. */
  email?: string | null;
  metaAccessToken?: string;
  metaPhoneNumberId?: string;
  metaWabaId?: string;
}

/**
 * Aprovisiona un cliente completo: cuenta SMS Tools (si aplica), Company,
 * User ADMIN, configs base y suscripción. Compartido por el alta manual
 * (createClient) y la conversión de pre-registros.
 */
export async function provisionClient(payload: ProvisionClientInput) {
  const existingCompany = await prisma.company.findUnique({
    where: { slug: payload.slug },
    select: { id: true },
  });

  if (existingCompany) {
    throw new AppError("Ya existe un cliente con ese slug", 409);
  }

  // Validar el paquete ANTES de aprovisionar SMS Tools (fail-fast).
  const plan = payload.planId
    ? await prisma.platformPlan.findUnique({ where: { id: payload.planId } })
    : null;
  if (payload.planId && (!plan || !plan.isActive)) {
    throw new AppError("Paquete no encontrado o inactivo", 404);
  }

  const existingUser = await prisma.user.findUnique({
    where: { phone: payload.adminPhone },
    select: { id: true },
  });

  if (existingUser) {
    throw new AppError("Ya existe un usuario con ese celular", 409);
  }

  const username = payload.username ? normalizeUsername(payload.username) : null;
  if (username) {
    const usernameClash = await prisma.user.findUnique({ where: { username }, select: { id: true } });
    if (usernameClash) {
      throw new AppError("Ese usuario ya está en uso", 409);
    }
  }

  const passwordHash = payload.passwordHash;

  const provider = payload.whatsappProvider ?? "SMSTOOLS";

  // 1) Provision the SMS TOOLS account + API key BEFORE we touch the DB
  //    so we can fail fast without leaving orphan records.
  //    Con proveedor META no hay nada que aprovisionar en SMS Tools.
  let smsToolsUserId: number | null = null;
  let smsToolsSecret: string | null = null;
  let provisionPending = false;
  if (provider === "SMSTOOLS") {
  try {
    const createdUser = await smsToolsAdmin.createUser({
      name: payload.adminName,
      email: payload.adminEmail,
      password: payload.smsToolsPassword,
      timezone: payload.timezone,
    });
    const parsedSmsToolsUserId = Number(createdUser?.id);
    smsToolsUserId = Number.isInteger(parsedSmsToolsUserId) && parsedSmsToolsUserId > 0 ? parsedSmsToolsUserId : null;
    if (!smsToolsUserId) {
      throw new AppError("SMS TOOLS no devolvió un id de usuario válido.", 502);
    }

    const apiKey = await smsToolsAdmin.createApiKey(
      smsToolsUserId,
      `Tenant ${payload.slug}`,
      DEFAULT_API_KEY_PERMISSIONS,
    );
    smsToolsSecret = apiKey?.secret ?? null;
    if (!smsToolsSecret) {
      throw new AppError("SMS TOOLS no devolvió el secret de la API key.", 502);
    }
  } catch (error) {
    // Best-effort rollback: if the user was created but the api key failed,
    // remove the user so we don't leave an unusable account behind.
    if (smsToolsUserId) {
      try {
        await smsToolsAdmin.deleteUser(smsToolsUserId);
      } catch {
        /* ignore secondary error */
      }
    }
    if (payload.smsToolsLazy) {
      // Alta automática: la cuenta nace igual; el worker de aprovisionamiento
      // reintenta crear el usuario/API key de SMS Tools cada minuto.
      console.warn(
        `[provision] SMS Tools no respondió para ${payload.slug}; canal pendiente:`,
        error instanceof Error ? error.message : error,
      );
      smsToolsUserId = null;
      smsToolsSecret = null;
      provisionPending = true;
    } else {
      if (error instanceof AppError) throw error;
      throw new AppError(
        error instanceof Error
          ? `No se pudo aprovisionar la cuenta de SMS TOOLS: ${error.message}`
          : "No se pudo aprovisionar la cuenta de SMS TOOLS.",
        502,
      );
    }
  }
  }

  let company;
  try {
    company = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const createdCompany = await tx.company.create({
      data: {
        name: payload.companyName,
        slug: payload.slug,
        adminPhone: payload.adminPhone,
        timezone: payload.timezone,
        isActive: payload.isActive,
        ...(payload.vertical ? { vertical: payload.vertical } : {}),
      },
    });

    await tx.user.create({
      data: {
        companyId: createdCompany.id,
        name: payload.adminName,
        phone: payload.adminPhone,
        username,
        email: payload.email ?? null,
        passwordHash,
        role: "ADMIN",
        isActive: payload.isActive,
      },
    });

    await tx.agentConfig.create({
      data: {
        companyId: createdCompany.id,
        // IA de prueba de la plataforma (alta automática) o sin key hasta que el cliente ponga la suya.
        ...(payload.aiKey
          ? { aiProvider: payload.aiKey.provider, openaiModel: payload.aiKey.model, openaiApiKey: payload.aiKey.apiKeyEncrypted, aiKeySource: "PLATFORM" }
          : { openaiModel: "gpt-4.1-mini", openaiApiKey: "" }),
        temperature: "0.25",
        basePrompt: "Eres un agente vendedor por WhatsApp. Responde claro, breve y enfocado en cerrar la venta con honestidad.",
        salesStyle: "consultivo",
        rules: defaultRules(),
      },
    });

    await tx.paymentConfig.create({
      data: {
        companyId: createdCompany.id,
        enabled: true,
        paymentMode: "MANUAL",
        notificationPhone: payload.adminPhone,
      },
    });

    // Con forceTrial el plan elegido NO se concede: la cuenta arranca en prueba
    // y el plan queda sugerido en Mi plan hasta que lo pague.
    if (plan && !payload.forceTrial) {
      const now = new Date();
      const months = payload.planMonths ?? 1;
      await tx.companySubscription.create({
        data: {
          companyId: createdCompany.id,
          planId: plan.id,
          startsAt: now,
          expiresAt: addMonthsUtc(now, months),
          months,
          source: "SUPERADMIN",
        },
      });
    }

    if (provider === "META") {
      await tx.whatsappConfig.create({
        data: {
          companyId: createdCompany.id,
          provider: "META",
          // Columnas legacy de SMS Tools (NOT NULL): inertes para META.
          apiUrl: env.SMSTOOLS_API_URL,
          secret: "",
          metaAccessToken: payload.metaAccessToken ? encryptCredential(payload.metaAccessToken) : null,
          metaPhoneNumberId: payload.metaPhoneNumberId?.trim() || null,
          metaWabaId: payload.metaWabaId?.trim() || null,
          isActive: payload.isActive,
        },
      });
    } else {
      await tx.whatsappConfig.create({
        data: {
          companyId: createdCompany.id,
          apiUrl: env.SMSTOOLS_API_URL,
          secret: smsToolsSecret ?? "",
          smsToolsUserId: smsToolsUserId,
          provisionPending,
          isActive: payload.isActive,
        },
      });
    }

    return tx.company.findUniqueOrThrow({
      where: { id: createdCompany.id },
      include: CLIENT_INCLUDE,
    });
    });
  } catch (error) {
    // Local DB write failed; roll back the SMS TOOLS user we just created.
    if (smsToolsUserId) {
      try {
        await smsToolsAdmin.deleteUser(smsToolsUserId);
      } catch {
        /* ignore secondary error */
      }
    }
    throw error;
  }

  // Plan Personalizado elegido en el registro: trial de acceso completo por N
  // días (fuera de la transacción: upsertea el snapshot "Prueba gratuita").
  // Plantillas por rubro (prompt, CRM, respuestas rápidas, recordatorios): best-effort.
  try {
    const { applyVerticalPresets } = await import("../onboarding/onboarding.service");
    await applyVerticalPresets(company.id, payload.vertical ?? company.vertical);
  } catch (err) {
    console.warn("[provision] plantillas por rubro fallaron:", err instanceof Error ? err.message : err);
  }

  if ((!plan || payload.forceTrial) && (payload.trialDays ?? 0) > 0) {
    const { assignTrialSubscription } = await import("../billing/billing-admin.service");
    await assignTrialSubscription(company.id, payload.trialDays);
    const fresh = await prisma.company.findUnique({ where: { id: company.id }, include: CLIENT_INCLUDE });
    if (fresh) return mapClient(fresh);
  }

  return mapClient(company);
}

/** Alta manual desde la consola (flujo original): hashea la password del form. */
export async function createClient(payload: {
  companyName: string;
  slug: string;
  adminName: string;
  adminEmail: string;
  adminPhone: string;
  password: string;
  timezone: string;
  isActive: boolean;
  whatsappProvider?: "SMSTOOLS" | "META";
  planId?: string;
  planMonths?: number;
  metaAccessToken?: string;
  metaPhoneNumberId?: string;
  metaWabaId?: string;
}) {
  const passwordHash = await bcrypt.hash(payload.password, 10);
  return provisionClient({
    ...payload,
    passwordHash,
    smsToolsPassword: payload.password,
    email: payload.adminEmail,
  });
}

export async function updateClientStatus(companyId: string, isActive: boolean) {
  const company = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const existing = await tx.company.findUnique({
      where: { id: companyId },
      select: { id: true },
    });

    if (!existing) {
      throw new AppError("Cliente no encontrado", 404);
    }

    await tx.company.update({
      where: { id: companyId },
      data: { isActive },
    });

    await tx.user.updateMany({
      where: {
        companyId,
        role: "ADMIN",
      },
      data: { isActive },
    });

    return tx.company.findUniqueOrThrow({
      where: { id: companyId },
      include: CLIENT_INCLUDE,
    });
  });

  return mapClient(company);
}

export interface UpdateClientInput {
  companyName?: string;
  adminName?: string;
  adminEmail?: string | null;
  username?: string | null;
  adminPhone?: string;
  newPassword?: string;
  timezone?: string;
  /** Líneas adicionales de WhatsApp permitidas (0 = función apagada para el cliente). */
  extraWhatsappLines?: number;
  /** Tope de IA de prueba propio del cliente (null = usar el global). */
  platformAiCap?: number | null;
  /** Reinicia el contador de respuestas de la IA de prueba. */
  resetPlatformAi?: boolean;
  /** PLATFORM = asignar la IA de prueba de FlowApp a esta cuenta; OWN = volver a key propia (queda sin key). */
  aiKeySource?: "OWN" | "PLATFORM";
}

/**
 * Edición de datos del cliente por el superadmin. Si cambia el número:
 * User.phone y Company.adminPhone se actualizan siempre; el notificationPhone
 * de pagos solo si coincidía con el número anterior (no pisa personalizaciones).
 * El cliente deberá re-vincular su WhatsApp con el nuevo número.
 */
export async function updateClient(companyId: string, input: UpdateClientInput) {
  const company = await prisma.company.findUnique({
    where: { id: companyId },
    include: CLIENT_INCLUDE,
  });
  if (!company) throw new AppError("Cliente no encontrado", 404);

  const adminUser =
    company.users.find((u) => u.role === "ADMIN") ?? company.users[0] ?? null;
  if (!adminUser) throw new AppError("El cliente no tiene un usuario administrador", 409);

  const oldPhone = adminUser.phone;
  const phoneChanged = Boolean(input.adminPhone && input.adminPhone !== oldPhone);

  // Unicidad de celular y usuario (excluyendo al propio admin).
  if (phoneChanged) {
    const clash = await prisma.user.findUnique({ where: { phone: input.adminPhone! } });
    if (clash && clash.id !== adminUser.id) {
      throw new AppError("Ya existe un usuario con ese celular", 409);
    }
  }
  if (input.username) {
    const uname = normalizeUsername(input.username);
    const clash = await prisma.user.findUnique({ where: { username: uname } });
    if (clash && clash.id !== adminUser.id) {
      throw new AppError("Ese usuario ya está en uso", 409);
    }
  }

  const passwordHash = input.newPassword ? await bcrypt.hash(input.newPassword, 10) : undefined;

  const updated = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.user.update({
      where: { id: adminUser.id },
      data: {
        ...(input.adminName !== undefined ? { name: input.adminName } : {}),
        ...(input.adminEmail !== undefined ? { email: input.adminEmail } : {}),
        ...(input.username !== undefined
          ? { username: input.username ? normalizeUsername(input.username) : null }
          : {}),
        ...(input.adminPhone !== undefined ? { phone: input.adminPhone } : {}),
        ...(passwordHash ? { passwordHash } : {}),
      },
    });

    await tx.company.update({
      where: { id: companyId },
      data: {
        ...(input.companyName !== undefined ? { name: input.companyName } : {}),
        ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
        ...(input.extraWhatsappLines !== undefined ? { extraWhatsappLines: input.extraWhatsappLines } : {}),
        ...(phoneChanged ? { adminPhone: input.adminPhone } : {}),
      },
    });

    // Seguir el número en la notificación de pagos solo si apuntaba al anterior.
    if (phoneChanged) {
      await tx.paymentConfig.updateMany({
        where: { companyId, notificationPhone: oldPhone },
        data: { notificationPhone: input.adminPhone! },
      });
    }

    return tx.company.findUniqueOrThrow({ where: { id: companyId }, include: CLIENT_INCLUDE });
  });

  // IA de prueba: asignarla a una cuenta existente (nació con key propia) o quitarla.
  if (input.aiKeySource === "PLATFORM" && company.agentConfig?.aiKeySource !== "PLATFORM") {
    const trialAi = await getTrialAiProvision();
    if (!trialAi) throw new AppError("Enciende la IA de prueba (Pre-registros) antes de asignarla", 409);
    const data = { aiProvider: trialAi.provider, openaiModel: trialAi.model, openaiApiKey: trialAi.apiKeyEncrypted, aiKeySource: "PLATFORM", platformAiUsed: 0 };
    await prisma.agentConfig.upsert({
      where: { companyId },
      update: data,
      create: {
        companyId,
        ...data,
        temperature: "0.25",
        basePrompt: "Eres un agente vendedor por WhatsApp. Responde claro, breve y enfocado en cerrar la venta con honestidad.",
        salesStyle: "consultivo",
        rules: defaultRules(),
      },
    });
  } else if (input.aiKeySource === "OWN" && company.agentConfig?.aiKeySource === "PLATFORM") {
    // La key de FlowApp no se le deja al cliente: queda sin key hasta que ponga la suya.
    await prisma.agentConfig.updateMany({ where: { companyId }, data: { aiKeySource: "OWN", openaiApiKey: null } });
  }

  // Cambió el cupo de líneas de WhatsApp: que rija de inmediato, sin esperar a la memoria.
  if (input.extraWhatsappLines !== undefined) invalidateLines(companyId);

  // IA de prueba: tope propio del cliente y/o reinicio del contador.
  if (input.platformAiCap !== undefined || input.resetPlatformAi) {
    await prisma.agentConfig.updateMany({
      where: { companyId },
      data: {
        ...(input.platformAiCap !== undefined ? { platformAiCap: input.platformAiCap } : {}),
        ...(input.resetPlatformAi ? { platformAiUsed: 0 } : {}),
      },
    });
  }
  const [globalAiCap, trialAvailable, fresh] = await Promise.all([
    getTrialAiMessageCap().catch(() => null),
    getTrialAiProvision().then(Boolean).catch(() => false),
    prisma.company.findUniqueOrThrow({ where: { id: companyId }, include: CLIENT_INCLUDE }),
  ]);
  void updated;

  return { ...mapClient(fresh, globalAiCap, trialAvailable), phoneChanged };
}

export async function deleteClient(companyId: string) {
  console.log("[deleteClient] start", { companyId });

  const existing = await prisma.company.findUnique({
    where: { id: companyId },
    select: { id: true, name: true },
  });

  if (!existing) {
    console.warn("[deleteClient] company not found", { companyId });
    throw new AppError("Cliente no encontrado", 404);
  }

  console.log("[deleteClient] company found", { name: existing.name });

  const whatsappConfig = await prisma.whatsappConfig.findUnique({
    where: { companyId },
    select: { smsToolsUserId: true },
  });

  console.log("[deleteClient] whatsappConfig", { smsToolsUserId: whatsappConfig?.smsToolsUserId ?? null });

  if (whatsappConfig?.smsToolsUserId) {
    try {
      console.log("[deleteClient] deleting SMS Tools user", { smsToolsUserId: whatsappConfig.smsToolsUserId });
      const result = await smsToolsAdmin.deleteUser(whatsappConfig.smsToolsUserId);
      console.log("[deleteClient] SMS Tools delete result", result);
    } catch (err) {
      console.warn("[deleteClient] SMS Tools delete failed (ignored)", err instanceof Error ? err.message : err);
    }
  } else {
    console.log("[deleteClient] no SMS Tools user to delete");
  }

  console.log("[deleteClient] deleting company from DB", { companyId });
  await prisma.company.delete({ where: { id: companyId } });
  console.log("[deleteClient] done");
}

export async function impersonateClientAdmin(superadminId: string, companyId: string) {
  const company = await prisma.company.findUnique({
    where: { id: companyId },
    select: { id: true, name: true, slug: true, isActive: true },
  });

  if (!company) {
    throw new AppError("Cliente no encontrado", 404);
  }

  const adminUser = await prisma.user.findFirst({
    where: {
      companyId,
      role: "ADMIN",
      isActive: true,
    },
    orderBy: { createdAt: "asc" },
  });

  if (!adminUser) {
    throw new AppError("Esta empresa no tiene un admin activo para impersonar", 404);
  }

  const accessToken = signAccessToken(
    {
      sub: adminUser.id,
      companyId: adminUser.companyId,
      role: adminUser.role,
      impersonatedBy: superadminId,
    },
    { expiresIn: "1h" },
  );

  return {
    accessToken,
    user: {
      id: adminUser.id,
      name: adminUser.name,
      phone: adminUser.phone,
      companyId: adminUser.companyId,
      role: adminUser.role,
    },
    company: {
      id: company.id,
      name: company.name,
      slug: company.slug,
    },
  };
}

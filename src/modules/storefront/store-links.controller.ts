// Links de compra y recuperación de carrito por WhatsApp: rutas del panel y públicas.
import type { Request, Response } from "express";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { loadOrCreateConversation } from "../agent/conversation.service";
import { zonedDayBoundary } from "../dashboard/dashboard.service";
import {
  createStoreLinkForPanel,
  deleteLinkTemplate,
  listLinkTemplates,
  listStoreLinks,
  saveLinkTemplate,
  setStoreLinkActive,
  storeLinkMetrics,
  LINK_ORIGINS,
  LINK_ORIGIN_LABEL,
  realPhoneDigits,
} from "./store-links.service";
import { DEFAULT_WHATSAPP_RECOVERY, sanitizeWhatsappRecovery, webCartRecoveryMetrics } from "./store-recovery.service";
import { getPublicStoreLink, saveCheckoutDraft } from "./storefront.service";

const PAGE = 50;

/** Rango pedido (días del negocio) o los últimos N días. */
export async function rangeOf(companyId: string, q: { from?: string; to?: string; days?: number | string }): Promise<{ from: Date; to: Date }> {
  const company = await prisma.company.findUnique({ where: { id: companyId }, select: { timezone: true } });
  const tz = company?.timezone ?? "America/Lima";
  const days = Math.min(365, Math.max(1, Math.round(Number(q.days) || 7)));
  const from = q.from ? zonedDayBoundary(q.from, tz, false) : new Date(Date.now() - days * 86_400_000);
  const to = q.to ? zonedDayBoundary(q.to, tz, true) : new Date();
  return { from, to };
}

export async function listStoreLinksController(req: Request, res: Response) {
  const q = req.query as { kind?: string; origin?: string; page?: string };
  const page = Math.max(1, Number(q.page) || 1);
  const r = await listStoreLinks(req.user!.companyId, { kind: q.kind ?? null, origin: q.origin ?? null, take: PAGE, skip: (page - 1) * PAGE });
  return res.json({ ...r, page, pageSize: PAGE, origins: LINK_ORIGINS.map((id) => ({ id, label: LINK_ORIGIN_LABEL[id] })) });
}

export async function createStoreLinkController(req: Request, res: Response) {
  const b = req.body as { expiresAt?: string | null; kind?: string; customerId?: string | null; customerPhone?: string | null };
  // Link personal por celular: se usa el cliente de ese número (se crea si aún no existe).
  if (b.kind === "PERSONAL" && !b.customerId) {
    const digits = realPhoneDigits(b.customerPhone);
    if (!digits) throw new AppError("Escribe el celular del cliente con código de país", 400);
    const convo = await loadOrCreateConversation(req.user!.companyId, `+${digits}`, null);
    b.customerId = convo.customerId;
  }
  const user = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }).catch(() => null);
  return res.status(201).json(
    await createStoreLinkForPanel(req.user!.companyId, {
      ...req.body,
      expiresAt: b.expiresAt ? new Date(b.expiresAt) : null,
      createdBy: `panel:${user?.name ?? "usuario"}`,
    }),
  );
}

export async function updateStoreLinkController(req: Request, res: Response) {
  return res.json(await setStoreLinkActive(req.user!.companyId, String(req.params.id), req.body.active === true));
}

export async function storeLinkMetricsController(req: Request, res: Response) {
  const { from, to } = await rangeOf(req.user!.companyId, req.query as { from?: string; to?: string; days?: string });
  return res.json(await storeLinkMetrics(req.user!.companyId, from, to));
}

export async function listLinkTemplatesController(req: Request, res: Response) {
  return res.json(await listLinkTemplates(req.user!.companyId));
}
export async function createLinkTemplateController(req: Request, res: Response) {
  return res.status(201).json(await saveLinkTemplate(req.user!.companyId, req.body));
}
export async function updateLinkTemplateController(req: Request, res: Response) {
  return res.json(await saveLinkTemplate(req.user!.companyId, req.body, String(req.params.id)));
}
export async function deleteLinkTemplateController(req: Request, res: Response) {
  return res.json(await deleteLinkTemplate(req.user!.companyId, String(req.params.id)));
}

export async function getWhatsappRecoveryController(req: Request, res: Response) {
  const companyId = req.user!.companyId;
  const [cfg, range] = await Promise.all([
    prisma.storefrontConfig.findUnique({ where: { companyId }, select: { whatsappRecovery: true } }),
    rangeOf(companyId, req.query as { from?: string; to?: string; days?: string }),
  ]);
  return res.json({
    config: sanitizeWhatsappRecovery(cfg?.whatsappRecovery),
    defaults: DEFAULT_WHATSAPP_RECOVERY,
    variables: ["{nombre}", "{producto}", "{precio}", "{link_oferta}"],
    metrics: await webCartRecoveryMetrics(companyId, range.from, range.to),
  });
}

/** Guarda la configuración (edición parcial: lo que no llega se conserva). */
export async function saveWhatsappRecovery(companyId: string, patch: Record<string, unknown>) {
  const cur = await prisma.storefrontConfig.findUnique({ where: { companyId }, select: { whatsappRecovery: true } });
  const base = sanitizeWhatsappRecovery(cur?.whatsappRecovery);
  const second = (patch.second && typeof patch.second === "object" ? patch.second : {}) as Record<string, unknown>;
  const next = sanitizeWhatsappRecovery({ ...base, ...patch, second: { ...base.second, ...second } });
  await prisma.storefrontConfig.upsert({
    where: { companyId },
    update: { whatsappRecovery: next },
    create: { companyId, whatsappRecovery: next },
  });
  return next;
}

export async function updateWhatsappRecoveryController(req: Request, res: Response) {
  return res.json({ config: await saveWhatsappRecovery(req.user!.companyId, req.body) });
}

// --- Públicas ---

export async function publicStoreLinkController(req: Request, res: Response) {
  const sid = typeof req.query.s === "string" ? req.query.s : null;
  return res.json(await getPublicStoreLink(String(req.params.slug), String(req.params.token), sid));
}

export async function storeDraftController(req: Request, res: Response) {
  const b = req.body as { pageUrl?: string | null; sessionId?: string | null; fbp?: string | null; fbc?: string | null };
  const client = {
    ip: req.ip ?? null,
    ua: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"].slice(0, 300) : null,
    fbp: b.fbp ?? null,
    fbc: b.fbc ?? null,
    url: b.pageUrl ?? null,
    sessionId: b.sessionId ?? null,
  };
  return res.status(201).json(await saveCheckoutDraft(String(req.params.slug), req.body, client));
}

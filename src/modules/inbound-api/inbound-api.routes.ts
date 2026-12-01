/**
 * API entrante de FlowApp (v1): la usa un sistema externo del negocio con su clave.
 *
 *   Authorization: Bearer fa_…        (o cabecera X-Api-Key)
 *
 *   GET    /api/v1/ping
 *   POST   /api/v1/mensajes
 *   POST   /api/v1/recordatorios
 *   DELETE /api/v1/recordatorios/:id
 *   GET    /api/v1/pedidos/:ref
 *   PATCH  /api/v1/pedidos/:ref
 *   POST   /api/v1/chats/atencion-humana
 *   POST   /api/v1/clientes/crm
 *
 * Sin JWT: la clave resuelve el negocio. Respuestas { ok, datos } o { ok:false, error }.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { ZodError, type ZodTypeAny } from "zod";
import { AppError } from "../../lib/app-error";
import { prisma } from "../../lib/prisma";
import { runAsActor } from "../../lib/actor-context";
import { makeRateLimiter } from "../../middlewares/rate-limit.middleware";
import { getEntitlements } from "../billing/entitlements";
import { resolveInboundKey } from "./inbound-keys.service";
import {
  apiCancelReminder,
  apiCrm,
  apiGetOrder,
  apiHandoff,
  apiScheduleReminder,
  apiSendMessage,
  apiUpdateOrder,
  crmSchema,
  handoffSchema,
  scheduleReminderSchema,
  sendMessageSchema,
  updateOrderSchema,
} from "./inbound-api.service";

/** Prefijo del autor de todo lo que hace la API entrante (historial y anti-bucles). */
export const INBOUND_ACTOR_PREFIX = "API · ";

type InboundReq = Request & { inbound?: { companyId: string; keyId: string; keyName: string } };

const router = Router();

// Tope por IP antes de mirar la clave: frena el ruido de quien prueba claves al azar.
router.use(makeRateLimiter({ windowMs: 60_000, max: 240, message: "Demasiadas peticiones; espera un momento." }));

function keyFrom(req: Request): string {
  const auth = String(req.headers.authorization ?? "");
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim();
  return String(req.headers["x-api-key"] ?? "").trim();
}

router.use(async (req: InboundReq, _res: Response, next: NextFunction) => {
  try {
    const hit = await resolveInboundKey(keyFrom(req));
    if (!hit) return next(new AppError("Clave de API no válida o revocada", 401, { code: "INVALID_API_KEY" }));
    // Suscripción vencida: se puede consultar, no escribir (mismo criterio que el panel).
    if (req.method !== "GET") {
      const ent = await getEntitlements(hit.companyId);
      if (!ent.legacy && ent.blocked) return next(new AppError("La suscripción del negocio venció", 403, { code: "SUBSCRIPTION_EXPIRED" }));
    }
    req.inbound = { companyId: hit.companyId, keyId: hit.id, keyName: hit.name };
    // Todo lo que pase desde aquí queda firmado como «API · <nombre de la clave>».
    return runAsActor(`${INBOUND_ACTOR_PREFIX}${hit.name}`, next);
  } catch (err) {
    return next(err);
  }
});

// Tope por clave: 60 llamadas por minuto.
router.use(
  makeRateLimiter({
    windowMs: 60_000,
    max: 60,
    message: "Límite de 60 llamadas por minuto alcanzado para esta clave.",
    keyGenerator: (req) => `inbound:${(req as InboundReq).inbound?.keyId ?? "anon"}`,
  }),
);

type Handler = (ctx: { companyId: string; keyName: string }, req: Request) => Promise<unknown>;

/** Valida el cuerpo, ejecuta y responde con el formato de la API. */
function route(schema: ZodTypeAny | null, handler: Handler) {
  return async (req: InboundReq, res: Response) => {
    try {
      if (schema) req.body = schema.parse(req.body ?? {});
      const datos = await handler({ companyId: req.inbound!.companyId, keyName: req.inbound!.keyName }, req);
      res.json({ ok: true, datos });
    } catch (err) {
      if (err instanceof ZodError) {
        res.status(422).json({ ok: false, error: err.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; "), codigo: "DATOS_NO_VALIDOS" });
        return;
      }
      if (err instanceof AppError) {
        const details = err.details as { retryAfterSec?: number } | undefined;
        if (details?.retryAfterSec) res.setHeader("Retry-After", String(details.retryAfterSec));
        res.status(err.statusCode).json({ ok: false, error: err.message, ...(err.code ? { codigo: err.code } : {}) });
        return;
      }
      console.error("[api entrante]", err instanceof Error ? err.message : err);
      res.status(500).json({ ok: false, error: "Error interno" });
    }
  };
}

router.get(
  "/ping",
  route(null, async ({ companyId, keyName }) => {
    const company = await prisma.company.findUnique({ where: { id: companyId }, select: { name: true, timezone: true } });
    return { negocio: company?.name ?? null, negocioId: companyId, zonaHoraria: company?.timezone ?? null, clave: keyName };
  }),
);
router.post("/mensajes", route(sendMessageSchema, ({ companyId }, req) => apiSendMessage(companyId, req.body)));
router.post("/recordatorios", route(scheduleReminderSchema, ({ companyId }, req) => apiScheduleReminder(companyId, req.body)));
router.delete("/recordatorios/:id", route(null, ({ companyId }, req) => apiCancelReminder(companyId, String(req.params.id))));
router.get("/pedidos/:ref", route(null, ({ companyId }, req) => apiGetOrder(companyId, String(req.params.ref))));
router.patch("/pedidos/:ref", route(updateOrderSchema, ({ companyId, keyName }, req) => apiUpdateOrder(companyId, String(req.params.ref), req.body, `api:${keyName}`)));
router.post("/chats/atencion-humana", route(handoffSchema, ({ companyId }, req) => apiHandoff(companyId, req.body)));
router.post("/clientes/crm", route(crmSchema, ({ companyId }, req) => apiCrm(companyId, req.body)));

// Errores del middleware de la clave (y rutas inexistentes) con el mismo formato.
router.use((_req: Request, res: Response) => {
  res.status(404).json({ ok: false, error: "Ruta no encontrada en la API de FlowApp" });
});
router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({ ok: false, error: err.message, ...(err.code ? { codigo: err.code } : {}) });
    return;
  }
  console.error("[api entrante]", err instanceof Error ? err.message : err);
  res.status(500).json({ ok: false, error: "Error interno" });
});

export default router;

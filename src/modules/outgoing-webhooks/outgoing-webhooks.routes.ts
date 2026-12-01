import { Router, Request, Response } from "express";
import { z } from "zod";
import { asyncHandler } from "../../lib/async-handler";
import { validate } from "../../middlewares/validate";
import { requireAuth } from "../../middlewares/auth.middleware";
import { requireRole } from "../../middlewares/role.middleware";
import { runAsActor } from "../../lib/actor-context";
import {
  WEBHOOK_EVENTS,
  createWebhook,
  deleteWebhook,
  listWebhookEvents,
  listWebhooks,
  resendWebhookEvent,
  rotateWebhookSecret,
  updateWebhook,
} from "./outgoing-webhooks.service";

const idParams = z.object({ id: z.string().uuid() });
const eventsField = z.array(z.enum(WEBHOOK_EVENTS)).min(1, "Elige al menos un evento").max(WEBHOOK_EVENTS.length);
export const webhookCreateSchema = z.object({
  name: z.string().trim().min(2, "Ingresa un nombre").max(80),
  events: eventsField,
  url: z.string().trim().max(1000).optional().nullable(),
  actionId: z.string().uuid().optional().nullable(),
  active: z.boolean().optional(),
});
export const webhookUpdateSchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  events: eventsField.optional(),
  url: z.string().trim().max(1000).optional().nullable(),
  actionId: z.string().uuid().optional().nullable(),
  active: z.boolean().optional(),
});
const eventsQuery = z.object({
  webhookId: z.string().uuid().optional(),
  event: z.enum(WEBHOOK_EVENTS).optional(),
  status: z.enum(["PENDING", "SENT", "FAILED"]).optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});

const router = Router();

router.use(requireAuth, requireRole("ADMIN", "SUPERADMIN"));
router.use((req, _res, next) => runAsActor(`Panel · ${req.user?.name?.trim() || "usuario"}`, next));

router.get(
  "/",
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await listWebhooks(req.user!.companyId), events: WEBHOOK_EVENTS });
  }),
);
// El secreto de la firma viaja SOLO en esta respuesta (y en la de regenerar).
router.post(
  "/",
  validate({ body: webhookCreateSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json({ success: true, data: await createWebhook(req.user!.companyId, req.body) });
  }),
);
router.get(
  "/deliveries",
  validate({ query: eventsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as unknown as { webhookId?: string; event?: string; status?: string; page: number; limit: number };
    const { items, hasMore } = await listWebhookEvents(req.user!.companyId, q);
    res.json({ success: true, data: items, hasMore });
  }),
);
router.post(
  "/deliveries/:id/resend",
  validate({ params: idParams }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await resendWebhookEvent(req.user!.companyId, String(req.params.id)) });
  }),
);
router.patch(
  "/:id",
  validate({ params: idParams, body: webhookUpdateSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await updateWebhook(req.user!.companyId, String(req.params.id), req.body) });
  }),
);
router.post(
  "/:id/rotate-secret",
  validate({ params: idParams }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await rotateWebhookSecret(req.user!.companyId, String(req.params.id)) });
  }),
);
router.delete(
  "/:id",
  validate({ params: idParams }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await deleteWebhook(req.user!.companyId, String(req.params.id)) });
  }),
);

export default router;

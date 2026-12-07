/**
 * Panel: URL de avisos entrantes por conexión (Integraciones → Acciones HTTP → Avisos).
 * El secreto generado por FlowApp viaja SOLO en la respuesta de crearlo o regenerarlo.
 */
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncHandler } from "../../lib/async-handler";
import { validate } from "../../middlewares/validate";
import { requireAuth } from "../../middlewares/auth.middleware";
import { requireRole } from "../../middlewares/role.middleware";
import { runAsActor } from "../../lib/actor-context";
import { SIGN_MODES, signOptionsSchema } from "./inbound-hook-signature";
import { ignoreOriginSchema } from "./inbound-hook-mapping";
import {
  createHook,
  deleteHook,
  listHookEvents,
  listHooks,
  previewHook,
  regenerateHookUrl,
  reprocessHookEvent,
  rotateHookSecret,
  setHookExternalSecret,
  updateHook,
} from "./inbound-hooks.service";

const router = Router();
router.use(requireAuth, requireRole("ADMIN", "SUPERADMIN"));
router.use((req, _res, next) => runAsActor(`Panel · ${req.user?.name?.trim() || "usuario"}`, next));

const cid = (req: Request) => req.user!.companyId;
const conn = (req: Request) => String(req.params.connectionId);
const noStore = (res: Response) => res.setHeader("Cache-Control", "no-store");

router.get("/", asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await listHooks(cid(req)) });
}));

router.get("/events", asyncHandler(async (req: Request, res: Response) => {
  const q = req.query as Record<string, string | undefined>;
  const date = (v?: string) => (v && !isNaN(new Date(v).getTime()) ? new Date(v) : undefined);
  res.json({
    success: true,
    data: await listHookEvents(cid(req), { connectionId: q.connectionId || undefined, event: q.event || undefined, status: q.status || undefined, from: date(q.from), to: date(q.to), page: Number(q.page) || 1, limit: Number(q.limit) || 30 }),
  });
}));

router.post("/events/:id/reprocess", asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await reprocessHookEvent(cid(req), String(req.params.id)) });
}));

router.post(
  "/:connectionId",
  validate({ body: z.object({ externalSecret: z.boolean().optional() }) }),
  asyncHandler(async (req: Request, res: Response) => {
    noStore(res);
    res.status(201).json({ success: true, data: await createHook(cid(req), conn(req), { externalSecret: req.body.externalSecret === true }) });
  }),
);

router.patch(
  "/:connectionId",
  validate({
    body: z.object({
      active: z.boolean().optional(),
      signMode: z.enum(SIGN_MODES).optional(),
      signHeader: z.string().trim().max(60).optional(),
      eventField: z.string().trim().max(80).optional(),
      idField: z.string().trim().max(80).optional(),
      idHeader: z.string().trim().max(60).nullable().optional(),
      eventHeader: z.string().trim().max(60).nullable().optional(),
      signOptions: signOptionsSchema.partial().nullable().optional(),
      ignoreOrigin: ignoreOriginSchema.nullable().optional(),
      rules: z.array(z.unknown()).max(40).optional(),
    }),
  }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await updateHook(cid(req), conn(req), req.body, { allowNoSignature: true }) });
  }),
);

router.post("/:connectionId/regenerate-url", asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await regenerateHookUrl(cid(req), conn(req)) });
}));

router.post("/:connectionId/rotate-secret", asyncHandler(async (req: Request, res: Response) => {
  noStore(res);
  res.json({ success: true, data: await rotateHookSecret(cid(req), conn(req)) });
}));

router.put(
  "/:connectionId/external-secret",
  validate({ body: z.object({ secret: z.string().trim().min(8, "Mínimo 8 caracteres").max(500) }) }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await setHookExternalSecret(cid(req), conn(req), req.body.secret) });
  }),
);

router.post(
  "/:connectionId/preview",
  validate({ body: z.object({ sample: z.record(z.string(), z.unknown()), event: z.string().trim().max(120).optional() }) }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await previewHook(cid(req), conn(req), req.body.sample, req.body.event) });
  }),
);

router.delete("/:connectionId", asyncHandler(async (req: Request, res: Response) => {
  await deleteHook(cid(req), conn(req));
  res.json({ success: true });
}));

export default router;

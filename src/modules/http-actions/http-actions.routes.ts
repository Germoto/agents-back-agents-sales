import { z } from "zod";
import { Router, Request, Response } from "express";
import { asyncHandler } from "../../lib/async-handler";
import { validate } from "../../middlewares/validate";
import { requireAuth } from "../../middlewares/auth.middleware";
import { requireRole } from "../../middlewares/role.middleware";
import { runAsActor } from "../../lib/actor-context";
import { listRevisions, type RevisionEntity } from "./integration-revisions.service";
import { getAlertConfig, setAlertConfig } from "./http-alerts.service";
import { exportIntegration, importIntegration } from "./integration-manifest.service";
import {
  createActionSchema,
  createConnectionSchema,
  idParamsSchema,
  listRunsQuerySchema,
  alertConfigSchema,
  exportSchema,
  importSchema,
  listRevisionsQuerySchema,
  testInlineSchema,
  testVarsSchema,
  updateActionSchema,
  updateConnectionSchema,
} from "./http-actions.schemas";
import {
  createAction,
  createConnection,
  deleteAction,
  deleteConnection,
  rotateConnectionSignSecret,
  getAction,
  listActions,
  listConnections,
  listRuns,
  releaseRun,
  restoreRevision,
  type ListRunsOptions,
  testAction,
  testInline,
  updateAction,
  updateConnection,
} from "./http-actions.service";

import { installFromCatalog, listCatalog, uninstallFromCatalog } from "../integration-catalog/integration-catalog.service";
import { testIntegration } from "./integration-test.service";

const router = Router();

router.use(requireAuth, requireRole("ADMIN", "SUPERADMIN"));
// Quién hace el cambio (para el historial de versiones).
router.use((req, _res, next) => runAsActor(`Panel · ${req.user?.name?.trim() || "usuario"}`, next));

// --- Conexiones ---
router.get(
  "/connections",
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await listConnections(req.user!.companyId) });
  }),
);
router.post(
  "/connections",
  validate({ body: createConnectionSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json({ success: true, data: await createConnection(req.user!.companyId, req.body) });
  }),
);
router.patch(
  "/connections/:id",
  validate({ params: idParamsSchema, body: updateConnectionSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await updateConnection(req.user!.companyId, String(req.params.id), req.body) });
  }),
);
// Secreto de firma nuevo: viaja SOLO en esta respuesta (el anterior deja de valer).
router.post(
  "/connections/:id/sign-secret",
  validate({ params: idParamsSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ success: true, data: await rotateConnectionSignSecret(req.user!.companyId, String(req.params.id)) });
  }),
);
router.delete(
  "/connections/:id",
  validate({ params: idParamsSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await deleteConnection(req.user!.companyId, String(req.params.id)) });
  }),
);

// --- Catálogo de integraciones (lo publica el superadmin) ---
const applyBody = z.object({ apply: z.boolean().optional() });
const slugParams = z.object({ slug: z.string().trim().min(2).max(60) });
router.get(
  "/catalog",
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await listCatalog(req.user!.companyId) });
  }),
);
// Sin `apply` devuelve la vista previa; con `apply:true` instala o actualiza.
router.post(
  "/catalog/:slug/install",
  validate({ params: slugParams, body: applyBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await installFromCatalog(req.user!.companyId, String(req.params.slug), { apply: req.body.apply === true }) });
  }),
);
router.post(
  "/catalog/:slug/uninstall",
  validate({ params: slugParams, body: applyBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await uninstallFromCatalog(req.user!.companyId, String(req.params.slug), { apply: req.body.apply === true }) });
  }),
);
// Prueba todas las acciones de una conexión (entorno de prueba si lo tiene).
router.post(
  "/connections/:id/test-all",
  validate({ params: idParamsSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await testIntegration(req.user!.companyId, String(req.params.id)) });
  }),
);

// --- Acciones ---
router.get(
  "/actions",
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await listActions(req.user!.companyId) });
  }),
);
router.post(
  "/actions",
  validate({ body: createActionSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json({ success: true, data: await createAction(req.user!.companyId, req.body) });
  }),
);
// Probar una petición sin guardarla (editor de flujos / editor de acciones).
router.post(
  "/actions/test-inline",
  validate({ body: testInlineSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await testInline(req.user!.companyId, req.body.request, req.body.vars ?? {}) });
  }),
);
router.get(
  "/actions/:id",
  validate({ params: idParamsSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await getAction(req.user!.companyId, String(req.params.id)) });
  }),
);
router.patch(
  "/actions/:id",
  validate({ params: idParamsSchema, body: updateActionSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await updateAction(req.user!.companyId, String(req.params.id), req.body) });
  }),
);
router.delete(
  "/actions/:id",
  validate({ params: idParamsSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await deleteAction(req.user!.companyId, String(req.params.id)) });
  }),
);
router.post(
  "/actions/:id/test",
  validate({ params: idParamsSchema, body: testVarsSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await testAction(req.user!.companyId, String(req.params.id), req.body.vars ?? {}) });
  }),
);

// --- Historial ---
router.get(
  "/runs",
  validate({ query: listRunsQuerySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as unknown as ListRunsOptions;
    const { items, hasMore } = await listRuns(req.user!.companyId, q);
    res.json({ success: true, data: items, hasMore });
  }),
);

// Permitir de nuevo una acción "una vez por cliente" (quita la llave de idempotencia de esa ejecución).
router.post(
  "/runs/:id/release",
  validate({ params: idParamsSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await releaseRun(req.user!.companyId, String(req.params.id)) });
  }),
);

// --- Copia de integraciones (manifiesto sin credenciales) ---
router.post(
  "/export",
  validate({ body: exportSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await exportIntegration(req.user!.companyId, req.body) });
  }),
);
router.post(
  "/import",
  validate({ body: importSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await importIntegration(req.user!.companyId, req.body.manifest, { apply: req.body.apply === true }) });
  }),
);

// --- Alertas al dueño por fallos ---
router.get(
  "/alerts",
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await getAlertConfig(req.user!.companyId) });
  }),
);
router.put(
  "/alerts",
  validate({ body: alertConfigSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await setAlertConfig(req.user!.companyId, req.body) });
  }),
);

// --- Historial de cambios (versiones) ---
router.get(
  "/revisions",
  validate({ query: listRevisionsQuerySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as unknown as { entityType?: RevisionEntity; entityId?: string; limit?: number };
    res.json({ success: true, data: await listRevisions(req.user!.companyId, q) });
  }),
);
router.post(
  "/revisions/:id/restore",
  validate({ params: idParamsSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await restoreRevision(req.user!.companyId, String(req.params.id)) });
  }),
);

export default router;

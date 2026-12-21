import type { Request, Response } from "express";
import { getAiUsage } from "./ai-usage.service";
import {
  createClient,
  deleteClient,
  getAuthenticatedSuperadmin,
  impersonateClientAdmin,
  listClients,
  loginSuperadmin,
  updateClient,
  updateClientStatus,
} from "./admin-console.service";
import {
  LANDING_SCENES,
  VERTICALS,
  getEnabledVerticals,
  getLandingScene,
  setEnabledVerticals,
  setLandingScene,
  getPlatformMpBillingAdmin,
  setPlatformMpBilling,
  getNotifyConfig,
  updateNotifyConfig,
  getLandingConfig,
  LANDING_ACCENTS,
  setLandingAccent,
  getRegistrationSettingsAdmin,
  setRegistrationSettings,
} from "../platform-config/platform-config.service";
import {
  ensureSalesAgentTenant,
  getSalesAgentAdmin,
  updateSalesAgentAdmin,
} from "./sales-agent.service";

export async function superadminLoginController(req: Request, res: Response) {
  const result = await loginSuperadmin(req.body.identifier ?? req.body.phone, req.body.password);
  return res.json(result);
}

export async function superadminMeController(req: Request, res: Response) {
  const user = await getAuthenticatedSuperadmin(req.user!.id);
  return res.json(user);
}

export async function listClientsController(_req: Request, res: Response) {
  const clients = await listClients();
  return res.json(clients);
}

export async function createClientController(req: Request, res: Response) {
  const client = await createClient(req.body);
  return res.status(201).json(client);
}

export async function updateClientController(req: Request, res: Response) {
  const companyId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const client = await updateClient(companyId, req.body);
  return res.json(client);
}

export async function updateClientStatusController(req: Request, res: Response) {
  const companyId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const client = await updateClientStatus(companyId, req.body.isActive);
  return res.json(client);
}

export async function deleteClientController(req: Request, res: Response) {
  const companyId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  console.log("[deleteClientController] DELETE /clients/:id", { companyId });
  try {
    await deleteClient(companyId);
    return res.status(204).send();
  } catch (err) {
    console.error("[deleteClientController] error", err);
    throw err;
  }
}

export async function impersonateClientController(req: Request, res: Response) {
  const companyId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const superadminId = req.user!.id;
  const result = await impersonateClientAdmin(superadminId, companyId);
  return res.json(result);
}

export async function getVerticalsController(_req: Request, res: Response) {
  const enabled = await getEnabledVerticals();
  return res.json({ all: VERTICALS, enabled });
}

export async function updateVerticalsController(req: Request, res: Response) {
  const enabled = await setEnabledVerticals(req.body.enabledVerticals);
  return res.json({ all: VERTICALS, enabled });
}

export async function getNotifyConfigController(_req: Request, res: Response) {
  return res.json(await getNotifyConfig());
}

export async function updateNotifyConfigController(req: Request, res: Response) {
  return res.json(await updateNotifyConfig(req.body ?? {}));
}

export async function getLandingSceneController(_req: Request, res: Response) {
  const { scene, accent } = await getLandingConfig();
  return res.json({ all: LANDING_SCENES, scene, accents: LANDING_ACCENTS, accent });
}

export async function updateLandingSceneController(req: Request, res: Response) {
  if (typeof req.body.scene === "string") await setLandingScene(req.body.scene);
  if (typeof req.body.accent === "string") await setLandingAccent(req.body.accent);
  const { scene, accent } = await getLandingConfig();
  return res.json({ all: LANDING_SCENES, scene, accents: LANDING_ACCENTS, accent });
}

// ---------------------------------------------------------------------------
// Agente de ventas de la plataforma (chat del landing que capta tenants)
// ---------------------------------------------------------------------------

export async function getSalesAgentController(req: Request, res: Response) {
  const result = await getSalesAgentAdmin({ id: req.user!.id, phone: req.user!.phone });
  return res.json(result);
}

export async function updateSalesAgentController(req: Request, res: Response) {
  const result = await updateSalesAgentAdmin({ id: req.user!.id, phone: req.user!.phone }, req.body);
  return res.json(result);
}

export async function impersonateSalesAgentController(req: Request, res: Response) {
  const companyId = await ensureSalesAgentTenant({ id: req.user!.id, phone: req.user!.phone });
  const result = await impersonateClientAdmin(req.user!.id, companyId);
  return res.json(result);
}

// ---------------------------------------------------------------------------
// Cobros de la plataforma con Mercado Pago (tenants pagan plan/créditos solos)
// ---------------------------------------------------------------------------

export async function getAiUsageController(req: Request, res: Response) {
  const q = req.query as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  res.json(await getAiUsage({ from: str(q.from), to: str(q.to), companyId: str(q.companyId) }));
}

export async function getPlatformMpController(_req: Request, res: Response) {
  return res.json(await getPlatformMpBillingAdmin());
}

export async function updatePlatformMpController(req: Request, res: Response) {
  return res.json(await setPlatformMpBilling(req.body));
}

// ---------------------------------------------------------------------------
// Registro en un solo paso (activación automática) + IA de prueba
// ---------------------------------------------------------------------------

export async function getRegistrationSettingsController(_req: Request, res: Response) {
  return res.json(await getRegistrationSettingsAdmin());
}

export async function updateRegistrationSettingsController(req: Request, res: Response) {
  return res.json(await setRegistrationSettings(req.body ?? {}));
}

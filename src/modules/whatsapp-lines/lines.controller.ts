import { Request, Response } from "express";
import { createLine, lineHealthForPanel, linkLine, listLinesForPanel, removeLine, setLineSettings, updateLine } from "./lines.service";

export async function listLinesController(req: Request, res: Response) {
  return res.json(await listLinesForPanel(req.user!.companyId));
}

export async function lineSettingsController(req: Request, res: Response) {
  const data: { sharePurchases?: boolean; reconnectMaxPerHour?: number } = {};
  if (typeof req.body.sharePurchases === "boolean") data.sharePurchases = req.body.sharePurchases;
  if (typeof req.body.reconnectMaxPerHour === "number") data.reconnectMaxPerHour = req.body.reconnectMaxPerHour;
  return res.json(await setLineSettings(req.user!.companyId, data));
}

export async function lineHealthController(req: Request, res: Response) {
  return res.json(await lineHealthForPanel(req.user!.companyId));
}

export async function createLineController(req: Request, res: Response) {
  return res.status(201).json(await createLine(req.user!.companyId, req.body.label));
}

export async function linkLineController(req: Request, res: Response) {
  return res.json(await linkLine(req.user!.companyId, String(req.params.id), req.body.unique));
}

export async function updateLineController(req: Request, res: Response) {
  await updateLine(req.user!.companyId, String(req.params.id), req.body);
  return res.json({ ok: true });
}

export async function removeLineController(req: Request, res: Response) {
  return res.json(await removeLine(req.user!.companyId, String(req.params.id)));
}

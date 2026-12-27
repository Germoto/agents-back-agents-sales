import { Request, Response } from "express";
import { createLine, linkLine, listLinesForPanel, removeLine, setLineSettings, updateLine } from "./lines.service";

export async function listLinesController(req: Request, res: Response) {
  return res.json(await listLinesForPanel(req.user!.companyId));
}

export async function lineSettingsController(req: Request, res: Response) {
  return res.json(await setLineSettings(req.user!.companyId, { sharePurchases: req.body.sharePurchases === true }));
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

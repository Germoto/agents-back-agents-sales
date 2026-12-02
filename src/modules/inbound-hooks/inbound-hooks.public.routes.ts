/**
 * Recepción de avisos entrantes: el sistema externo llama a UNA dirección.
 *
 *   POST /api/v1/avisos/<token>      (JSON, con la firma en la cabecera configurada)
 *
 * Sin JWT ni clave: el token de la dirección resuelve la conexión y la firma la valida.
 * Responde al instante (202) y procesa en segundo plano.
 */
import { Router, type Request, type Response } from "express";
import { makeRateLimiter } from "../../middlewares/rate-limit.middleware";
import { processHookEvent, receiveHook } from "./inbound-hooks.service";

const router = Router();

// Tope por IP: frena a quien prueba direcciones al azar.
const byIp = makeRateLimiter({ windowMs: 60_000, max: 240, message: "Demasiadas peticiones; espera un momento." });
// Tope por dirección: 120 avisos por minuto.
const byUrl = makeRateLimiter({
  windowMs: 60_000,
  max: 120,
  message: "Límite de 120 avisos por minuto alcanzado para esta dirección.",
  keyGenerator: (req) => `aviso:${String(req.params.token ?? "").slice(0, 80)}`,
});

router.post("/:token", byIp, byUrl, async (req: Request, res: Response) => {
  try {
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    const r = await receiveHook(String(req.params.token), rawBody, req.body, (name) => {
      const v = req.headers[name.toLowerCase()];
      return Array.isArray(v) ? v[0] : v;
    });
    res.status(r.status).json(r.body);
    if (r.processId) void processHookEvent(r.processId);
  } catch (err) {
    console.error("[avisos entrantes]", err instanceof Error ? err.message : err);
    res.status(500).json({ ok: false, error: "Error interno" });
  }
});

export default router;

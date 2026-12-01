/**
 * Páginas públicas de los enlaces seguros de un solo uso (sin login: el token ES el permiso).
 *
 *   GET  /api/public/secure-link/:token          → qué se va a hacer y a qué servidor irá
 *   POST /api/public/secure-link/:token/secret   → escribe la credencial de una conexión
 *   POST /api/public/secure-link/:token/reveal   → muestra una vez un secreto
 */
import { Router, type Request, type Response } from "express";
import { asyncHandler } from "../../lib/async-handler";
import { makeRateLimiter } from "../../middlewares/rate-limit.middleware";
import { describeSecureLink, revealSecureLinkSecret, submitSecureLinkSecret } from "./secure-links.service";

const router = Router();
// Tope por IP: un token es imposible de adivinar, esto solo frena el ruido.
router.use(makeRateLimiter({ windowMs: 15 * 60_000, max: 40, message: "Demasiados intentos; espera unos minutos." }));

router.get(
  "/:token",
  asyncHandler(async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ success: true, data: await describeSecureLink(String(req.params.token ?? "")) });
  }),
);
router.post(
  "/:token/secret",
  asyncHandler(async (req: Request, res: Response) => {
    const secret = typeof req.body?.secret === "string" ? req.body.secret : "";
    res.json({ success: true, data: await submitSecureLinkSecret(String(req.params.token ?? ""), secret) });
  }),
);
router.post(
  "/:token/reveal",
  asyncHandler(async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ success: true, data: await revealSecureLinkSecret(String(req.params.token ?? "")) });
  }),
);

export default router;

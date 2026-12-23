/**
 * Worker del evento «comprobante.sin_validar». Cada 60 s busca comprobantes que cumplieron
 * su espera sin validarse y los avisa una sola vez. In-process, como el de la tienda.
 * Sin webhooks suscritos al evento no hace nada.
 */

import cron from "node-cron";
import { processUnvalidatedReceipts } from "./receipt-unvalidated";

let running = false;

export function startUnvalidatedReceiptsWorker() {
  cron.schedule("* * * * *", async () => {
    if (running) return;
    running = true;
    try {
      const n = await processUnvalidatedReceipts();
      if (n) console.log(`[sin-validar] avisados ${n}`);
    } catch (err) {
      console.error("[sin-validar] worker error:", err instanceof Error ? err.message : err);
    } finally {
      running = false;
    }
  });
  console.log("[sin-validar] worker de comprobantes sin validar iniciado (cada 60 s)");
}

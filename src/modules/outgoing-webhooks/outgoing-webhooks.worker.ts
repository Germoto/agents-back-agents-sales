/**
 * Worker de webhooks salientes: cada minuto reintenta los envíos pendientes o fallidos
 * cuyo momento ya llegó (1 min, 5 min, 30 min y 2 h después del fallo).
 */

import cron from "node-cron";
import { retryDueWebhookEvents } from "./outgoing-webhooks.service";

let started = false;
let running = false;

export function startOutgoingWebhooksWorker(): void {
  if (started) return;
  started = true;
  cron.schedule("* * * * *", () => {
    if (running) return;
    running = true;
    void retryDueWebhookEvents()
      .catch((err) => console.error("[webhooks salientes] tick error:", err instanceof Error ? err.message : err))
      .finally(() => {
        running = false;
      });
  });
}

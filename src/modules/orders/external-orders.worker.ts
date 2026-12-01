/**
 * Worker de pedidos externos: cada minuto cancela los pedidos creados por una Acción
 * HTTP que vencieron sin pago (p. ej. una reserva que no se pagó a tiempo).
 */

import cron from "node-cron";
import { expireExternalOrders } from "./external-order.service";

let started = false;
let running = false;

export function startExternalOrdersWorker(): void {
  if (started) return;
  started = true;
  cron.schedule("* * * * *", () => {
    if (running) return;
    running = true;
    void expireExternalOrders()
      .catch((err) => console.error("[pedidos externos] tick error:", err instanceof Error ? err.message : err))
      .finally(() => {
        running = false;
      });
  });
}

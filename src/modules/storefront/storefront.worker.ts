/**
 * Worker de la tienda web. Cada 60 s reintenta el matching de los pedidos
 * Yape/Plin EN_REVISION (el comprobante del origen — ValidPay — puede llegar
 * después de que el comprador suba su captura) y, agotados los intentos, avisa
 * al dueño para que lo apruebe desde el panel. In-process, como el scheduler.
 */

import { purgeOldStoreVisitors } from "./store-visitor.service";
import { sendJourneyToMeta } from "./store-journey.service";
import cron from "node-cron";
import { purgeOldStoreEvents, recheckStoreOrdersInReview } from "./storefront.service";
import { processStoreEmails } from "./storefront-email.service";
import { reconcileCampaigns } from "./storefront-campaigns.service";

let running = false;
let lastPurgeDay = "";

export function startStorefrontWorker() {
  cron.schedule("* * * * *", async () => {
    if (running) return;
    running = true;
    try {
      await recheckStoreOrdersInReview();
      // Correos de la tienda vencidos (recordatorios, bienvenida, campañas).
      await reconcileCampaigns();
      const mails = await processStoreEmails();
      if (mails) console.log(`[store-email] enviados ${mails}`);
      if (mails) await reconcileCampaigns();
      // Recorrido de la tienda a Meta (solo negocios que lo encendieron).
      await sendJourneyToMeta();
      // Purga diaria de eventos de analítica (> 180 días).
      const day = new Date().toISOString().slice(0, 10);
      if (day !== lastPurgeDay) {
        lastPurgeDay = day;
        const n = await purgeOldStoreEvents();
        if (n) console.log(`[storefront] purgados ${n} eventos antiguos`);
        // Visitantes sin cliente que ya pasaron los 90 días de su cookie.
        const v = await purgeOldStoreVisitors();
        if (v) console.log(`[storefront] purgados ${v} visitantes antiguos`);
      }
    } catch (err) {
      console.error("[storefront] worker error:", err instanceof Error ? err.message : err);
    } finally {
      running = false;
    }
  });
  console.log("[storefront] worker de pedidos en revisión iniciado (cada 60 s)");
}

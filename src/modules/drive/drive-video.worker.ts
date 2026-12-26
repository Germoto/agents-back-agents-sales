/**
 * Limpieza de los videos de Drive preparados para el chat: una vez al día borra los que
 * nadie pidió en 90 días. Sin videos preparados no hace nada.
 */

import cron from "node-cron";
import { purgeOldDriveVideos } from "./drive-video";

export function startDriveVideoWorker() {
  cron.schedule("17 4 * * *", async () => {
    try {
      const n = await purgeOldDriveVideos();
      if (n) console.log(`[drive-video] borrados ${n} videos que nadie pidió en 90 días`);
    } catch (err) {
      console.error("[drive-video] limpieza falló:", err instanceof Error ? err.message : err);
    }
  });
}

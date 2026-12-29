/**
 * Medidor del propio proceso. Node atiende todo en un solo hilo: si una tarea lo ocupa
 * en bloque (un JSON enorme, un cálculo largo), TODAS las respuestas del panel esperan.
 * Cada minuto, si hubo un bloqueo que pase el umbral, deja una línea en el log con el
 * peor caso, para poder cruzarla con lo que corría en ese momento. No registra datos
 * de clientes ni cambia el comportamiento de nada.
 */
import { monitorEventLoopDelay } from "perf_hooks";

/** Bloqueo a partir del cual vale la pena dejar la línea. */
export const LOOP_LAG_WARN_MS = 200;
const WINDOW_MS = 60_000;

/** Línea del log para una ventana, o null si no hubo nada que avisar. Puro. */
export function loopLagLine(maxMs: number, p99Ms: number, meanMs: number): string | null {
  if (!Number.isFinite(maxMs) || maxMs < LOOP_LAG_WARN_MS) return null;
  const r = (n: number) => (Number.isFinite(n) ? Math.round(n) : 0);
  return `[proceso] bloqueo en el último minuto: máximo ${r(maxMs)} ms, p99 ${r(p99Ms)} ms, media ${r(meanMs)} ms`;
}

let started = false;

export function startLoopMonitor(): void {
  if (started) return;
  started = true;
  const h = monitorEventLoopDelay({ resolution: 20 });
  h.enable();
  const timer = setInterval(() => {
    // El histograma mide en nanosegundos.
    const line = loopLagLine(h.max / 1e6, h.percentile(99) / 1e6, h.mean / 1e6);
    if (line) console.warn(line);
    h.reset();
  }, WINDOW_MS);
  timer.unref();
}

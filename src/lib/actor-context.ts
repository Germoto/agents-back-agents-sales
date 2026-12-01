/**
 * Quién está haciendo un cambio de configuración en esta petición: el panel (con el
 * nombre del usuario), el Copiloto o el conector MCP. Viaja por AsyncLocalStorage para
 * no cambiar la firma de cada servicio; lo lee el historial de cambios.
 */
import { AsyncLocalStorage } from "async_hooks";

const store = new AsyncLocalStorage<{ actor: string }>();

/** Ejecuta `fn` dejando registrado quién hace los cambios. */
export function runAsActor<T>(actor: string, fn: () => T): T {
  return store.run({ actor: actor.slice(0, 80) }, fn);
}

/** Autor del cambio en curso («Sistema» si nadie se identificó). */
export function currentActor(): string {
  return store.getStore()?.actor ?? "Sistema";
}

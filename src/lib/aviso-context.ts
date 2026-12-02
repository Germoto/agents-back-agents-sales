/**
 * Contexto de un aviso entrante en curso: de qué conexión (sistema externo) vino el
 * cambio. Lo leen los webhooks salientes para no avisarle de vuelta al mismo sistema.
 * Viaja por AsyncLocalStorage; fuera de un aviso no hay contexto y nada cambia.
 */
import { AsyncLocalStorage } from "async_hooks";

export interface AvisoContext {
  connectionId: string;
  /** Dominios del sistema externo (URL base, de prueba y dominios permitidos). */
  hosts: string[];
}

const store = new AsyncLocalStorage<AvisoContext>();

export function runInAviso<T>(ctx: AvisoContext, fn: () => T): T {
  return store.run(ctx, fn);
}

export function currentAviso(): AvisoContext | null {
  return store.getStore() ?? null;
}

const hostOf = (u: string | null | undefined): string | null => {
  try {
    return u ? new URL(u).host.toLowerCase() : null;
  } catch {
    return null;
  }
};

/** Dominios de una conexión, en minúsculas y sin repetir. */
export function connectionHosts(conn: { baseUrl?: string | null; testBaseUrl?: string | null; allowedHosts?: unknown }): string[] {
  const extra = Array.isArray(conn.allowedHosts) ? conn.allowedHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean) : [];
  return [...new Set([hostOf(conn.baseUrl), hostOf(conn.testBaseUrl), ...extra].filter((h): h is string => Boolean(h)))];
}

/**
 * ¿Este webhook saliente va al mismo sistema que mandó el aviso? Sí si ejecuta una
 * acción de esa conexión o si su URL apunta a uno de sus dominios.
 */
export function hookGoesToSameSystem(hook: { url: string | null; actionId: string | null }, ctx: AvisoContext, actionIdsOfConnection: Set<string>): boolean {
  if (hook.actionId) return actionIdsOfConnection.has(hook.actionId);
  const host = hostOf(hook.url);
  return Boolean(host && ctx.hosts.includes(host));
}

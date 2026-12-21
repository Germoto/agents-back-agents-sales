/**
 * Registro del consumo de IA: una fila por llamada al proveedor, con los tokens
 * que este informa en `usage`. Es solo anotación: nunca espera, nunca lanza y no
 * cambia la petición ni la respuesta. Si la escritura falla, el turno sigue igual.
 */

import { prisma } from "./prisma";

/** Para qué fue la llamada (columna `purpose`). */
export type AiUsagePurpose =
  | "agente"
  | "cierre"
  | "revision"
  | "comprobante"
  | "sticker"
  | "recordatorio"
  | "flujo"
  | "producto"
  | "oferta_asesor"
  | "voz";

/** Quién hizo la llamada. Sin esto no se anota nada. */
export interface AiUsageTrack {
  companyId: string;
  conversationId?: string | null;
  purpose: AiUsagePurpose;
}

/** `usage` tal como llega: formato OpenAI (prompt/completion) o nativo de Anthropic (input/output). */
export type RawAiUsage = {
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  input_tokens?: unknown;
  output_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  prompt_tokens_details?: { cached_tokens?: unknown } | null;
} | null | undefined;

export interface AiUsageTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

function int(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), 2_000_000_000) : 0;
}

/** Normaliza `usage`; null si no trae ningún token (el proveedor no informó). */
export function parseAiUsage(raw: RawAiUsage): AiUsageTokens | null {
  if (!raw || typeof raw !== "object") return null;
  const tokens: AiUsageTokens = {
    inputTokens: int(raw.prompt_tokens ?? raw.input_tokens),
    outputTokens: int(raw.completion_tokens ?? raw.output_tokens),
    cacheReadTokens: int(raw.cache_read_input_tokens ?? raw.prompt_tokens_details?.cached_tokens),
    cacheWriteTokens: int(raw.cache_creation_input_tokens),
  };
  return tokens.inputTokens || tokens.outputTokens || tokens.cacheReadTokens || tokens.cacheWriteTokens ? tokens : null;
}

/** Proveedor según la base URL (la misma regla que usa el cliente de IA). */
export function aiProviderOfBaseUrl(baseUrl: string | null | undefined): string {
  const url = (baseUrl ?? "").toLowerCase();
  if (!url || url.includes("api.openai.com")) return "OPENAI";
  if (url.includes("api.anthropic.com")) return "ANTHROPIC";
  if (url.includes("googleapis.com")) return "GOOGLE";
  return "OTRO";
}

/** Anota una llamada. No se espera: devuelve al instante y traga cualquier error. */
export function recordAiUsage(
  track: AiUsageTrack | null | undefined,
  call: { baseUrl?: string | null; model: string },
  raw: RawAiUsage,
): void {
  try {
    if (!track?.companyId) return;
    const tokens = parseAiUsage(raw);
    if (!tokens) return;
    void prisma.aiUsage
      .create({
        data: {
          companyId: track.companyId,
          conversationId: track.conversationId ?? null,
          purpose: track.purpose,
          provider: aiProviderOfBaseUrl(call.baseUrl),
          model: String(call.model ?? "").slice(0, 120),
          ...tokens,
        },
      })
      .catch((err: unknown) => console.warn("[ai-usage] no se pudo anotar el consumo:", err instanceof Error ? err.message : err));
  } catch (err) {
    console.warn("[ai-usage] no se pudo anotar el consumo:", err instanceof Error ? err.message : err);
  }
}

const RETENTION_DAYS = 90;

/** Borra lo anterior a 90 días (lo llama el scheduler una vez al día). */
export async function purgeOldAiUsage(now: Date = new Date()): Promise<number> {
  const before = new Date(now.getTime() - RETENTION_DAYS * 86_400_000);
  const { count } = await prisma.aiUsage.deleteMany({ where: { createdAt: { lt: before } } });
  return count;
}

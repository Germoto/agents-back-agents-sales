/**
 * Conexión directa con Anthropic (`/v1/messages`) para la caché del texto fijo.
 *
 * La capa compatible con OpenAI que usa `lib/openai.ts` no admite caché. Aquí se
 * traduce LA MISMA petición al formato propio de Anthropic, marcando los bloques
 * fijos del texto de sistema, y la respuesta vuelve con la forma que ya espera el
 * agente. Si algo falla, quien llama repite por el camino de siempre.
 *
 * Reglas de la traducción (las mismas que aplica la capa compatible):
 * - Todos los mensajes de sistema, estén donde estén, se unen con un salto de línea
 *   y van en el `system` de arriba.
 * - Los resultados de herramientas van como bloques `tool_result` del turno del usuario.
 */

import { chatBodyParams } from "./ai-providers";
import type { ChatCompletionResult, ChatMessage, ToolCall, ToolDefinition } from "./openai";

/** Versión de la API de Anthropic con la que se probó esta traducción. */
const ANTHROPIC_VERSION = "2026-10-21";
/** Duración de la caché: una hora (los ratos sin tráfico de un negocio suelen pasar de 5 minutos). */
const CACHE_CONTROL = { type: "ephemeral", ttl: "1h" } as const;

type ForcedTool = { type: "function"; function: { name: string } };

type NativeBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string };

type NativeMessage = { role: "user" | "assistant"; content: NativeBlock[] };

type NativeSystemBlock = { type: "text"; text: string; cache_control?: typeof CACHE_CONTROL };

export interface NativeRequestInput {
  model: string;
  baseUrl?: string;
  temperature: number;
  maxTokens: number;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  toolChoice: "auto" | ForcedTool;
  /** Bloques del texto de sistema; unidos tal cual son el primer mensaje de sistema. */
  systemBlocks: string[];
}

/** Solo el proveedor y el modelo con los que se verificó esta conexión. */
export function nativeCacheEligible(baseUrl: string | null | undefined, model: string | null | undefined): boolean {
  return !!baseUrl && baseUrl.includes("api.anthropic.com") && /^claude-haiku-5-5(\D|$)/.test((model ?? "").trim().toLowerCase());
}

function textOf(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  // El agente solo envía texto por aquí; con imágenes se usa el camino de siempre.
  if (content.some((part) => part.type !== "text")) throw new Error("contenido con imágenes: no se traduce");
  return content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function parseArgs(raw: string | undefined): unknown {
  if (!raw || !raw.trim()) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("argumentos de herramienta que no son un objeto");
  return parsed;
}

/** Cuerpo de `/v1/messages` equivalente a la petición chat/completions. Lanza si algo no se puede traducir con certeza. */
export function toNativeRequest(input: NativeRequestInput): Record<string, unknown> {
  const [first, ...rest] = input.messages;
  const blocks = input.systemBlocks.filter((b) => b.length > 0);
  if (!first || first.role !== "system" || typeof first.content !== "string") throw new Error("falta el texto de sistema inicial");
  if (!blocks.length || blocks.join("") !== first.content) throw new Error("los bloques no coinciden con el texto de sistema");

  const laterSystem: string[] = [];
  const messages: NativeMessage[] = [];
  const push = (role: NativeMessage["role"], block: NativeBlock) => {
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(block);
    else messages.push({ role, content: [block] });
  };
  for (const m of rest) {
    if (m.role === "system") {
      laterSystem.push(textOf(m.content));
      continue;
    }
    if (m.role === "tool") {
      if (!m.tool_call_id) throw new Error("resultado de herramienta sin id");
      push("user", { type: "tool_result", tool_use_id: m.tool_call_id, content: textOf(m.content) });
      continue;
    }
    const text = textOf(m.content);
    if (m.role === "assistant") {
      if (text.trim()) push("assistant", { type: "text", text });
      for (const call of m.tool_calls ?? []) {
        push("assistant", { type: "tool_use", id: call.id, name: call.function.name, input: parseArgs(call.function.arguments) });
      }
      continue;
    }
    if (text.trim()) push("user", { type: "text", text });
  }
  if (!messages.length) throw new Error("sin mensajes");

  // Las dos primeras partes (reglas del negocio; catálogo y pagos) quedan en caché.
  // La última cambia en cada llamada y recibe además los mensajes de sistema posteriores.
  const system: NativeSystemBlock[] = blocks.map((text, i) =>
    i < blocks.length - 1 ? { type: "text", text, cache_control: CACHE_CONTROL } : { type: "text", text },
  );
  if (laterSystem.length) system[system.length - 1].text += `\n${laterSystem.join("\n")}`;

  const params = chatBodyParams(input.baseUrl, input.model, { temperature: input.temperature, maxTokens: input.maxTokens });
  const tools = (input.tools ?? []).map((t) => ({
    name: t.function.name,
    description: t.function.description,
    input_schema: t.function.parameters,
  }));
  return {
    model: input.model,
    max_tokens: params.max_tokens,
    ...(params.thinking ? { thinking: params.thinking } : {}),
    system,
    messages,
    ...(tools.length
      ? {
          tools,
          tool_choice: input.toolChoice === "auto" ? { type: "auto" } : { type: "tool", name: input.toolChoice.function.name },
        }
      : {}),
  };
}

const STOP_REASONS: Record<string, string> = {
  end_turn: "stop",
  stop_sequence: "stop",
  tool_use: "tool_calls",
  max_tokens: "length",
  refusal: "content_filter",
};

/** Respuesta de `/v1/messages` con la forma que devuelve `chatCompletion`. Lanza si no es una respuesta de mensaje. */
export function fromNativeResponse(data: unknown): ChatCompletionResult {
  const d = data as { type?: string; content?: unknown; stop_reason?: unknown } | null;
  if (!d || d.type !== "message" || !Array.isArray(d.content)) throw new Error("respuesta sin contenido");
  let text = "";
  const toolCalls: ToolCall[] = [];
  for (const block of d.content as Array<Record<string, unknown>>) {
    if (block?.type === "text" && typeof block.text === "string") text += block.text;
    else if (block?.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
      toolCalls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } });
    }
  }
  const stop = typeof d.stop_reason === "string" ? d.stop_reason : undefined;
  return { content: text || null, toolCalls, finishReason: stop ? (STOP_REASONS[stop] ?? stop) : undefined };
}

// --- Freno: tras varios fallos seguidos se deja de intentar un rato (evita pagar dos esperas por llamada).
const BREAKER_FAILS = 3;
const BREAKER_PAUSE_MS = 10 * 60_000;
const breaker = { fails: 0, pausedUntil: 0 };

export function nativeAvailable(now: number = Date.now()): boolean {
  return now >= breaker.pausedUntil;
}

export function noteNativeResult(ok: boolean, now: number = Date.now()): void {
  if (ok) {
    breaker.fails = 0;
    return;
  }
  breaker.fails += 1;
  if (breaker.fails >= BREAKER_FAILS) {
    breaker.fails = 0;
    breaker.pausedUntil = now + BREAKER_PAUSE_MS;
    console.warn(`[ai-cache] ${BREAKER_FAILS} fallos seguidos de la conexión directa: en pausa ${BREAKER_PAUSE_MS / 60_000} min (se usa la conexión de siempre)`);
  }
}

/** Solo para pruebas. */
export function resetNativeBreaker(): void {
  breaker.fails = 0;
  breaker.pausedUntil = 0;
}

/**
 * Envía la petición por la conexión directa. Devuelve el resultado y el `usage` crudo
 * (con los tokens de caché). Lanza ante cualquier error: quien llama decide el respaldo.
 */
export async function nativeChatCompletion(
  input: NativeRequestInput & { apiKey: string },
): Promise<{ result: ChatCompletionResult; usage: unknown }> {
  const body = toNativeRequest(input);
  const base = (input.baseUrl ?? "https://api.anthropic.com/v1").replace(/\/+$/, "");
  const response = await fetch(`${base}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": input.apiKey, "anthropic-version": ANTHROPIC_VERSION },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    let detail = "";
    try {
      detail = String(((await response.json()) as { error?: { message?: string } })?.error?.message ?? "");
    } catch {
      // ignore
    }
    throw new Error(`HTTP ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`);
  }
  const data = (await response.json()) as { usage?: unknown };
  return { result: fromNativeResponse(data), usage: data?.usage };
}

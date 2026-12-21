import type { AiUsageTrack } from "../../lib/ai-usage";
import { Request, Response } from "express";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { chatBodyParams, parseJsonLoose, resolveAiSettings } from "../../lib/ai-providers";
import { postChatCompletions } from "../../lib/openai";

export const aiSuggestBodySchema = z.object({
  field: z.enum([
    "shortDescription",
    "fullDescription",
    "benefits",
    "includes",
    "bonuses",
    "faqs",
    "objections",
    "aliases",
    "deliveryInstructions",
    "attributes",
    "variantOptions",
  ]),
  context: z.object({
    name: z.string().trim().min(1, "El nombre del producto es obligatorio para sugerir"),
    productType: z.enum(["DIGITAL", "PHYSICAL"]).default("DIGITAL"),
    price: z.string().optional().nullable(),
    regularPrice: z.string().optional().nullable(),
    shortDescription: z.string().optional().nullable(),
    fullDescription: z.string().optional().nullable(),
    /** Nombre de la variante (ej. "Talla", "Color") — para field=variantOptions. */
    variantName: z.string().optional().nullable(),
    existing: z.array(z.string()).optional().default([]),
    existingQa: z
      .array(z.object({ question: z.string(), answer: z.string().optional().nullable() }))
      .optional()
      .default([]),
  }),
});

type AiSuggestBody = z.infer<typeof aiSuggestBodySchema>;

const FIELD_INSTRUCTIONS: Record<AiSuggestBody["field"], string> = {
  shortDescription:
    "Genera UNA sola frase de catálogo, máximo 140 caracteres, en español neutro, clara y atractiva. Puedes incluir 1 emoji al inicio si le da personalidad. Devuelve solo el texto, sin comillas.",
  fullDescription:
    "Genera una descripción completa del producto en español neutro, en 2-4 párrafos cortos separados por saltos de línea. Habla del valor, a quién va dirigido y qué obtiene. Puedes usar emojis con moderación (máx. 3 en todo el texto) para calidez visual.",
  benefits:
    "Genera 5 beneficios concretos del producto, en español neutro, frases cortas (máx. 90 caracteres). Cada beneficio puede comenzar con un emoji relevante (✅ 🚀 💡 💰 🎯 ⚡ etc.) para hacerlo más visual y cálido.",
  includes:
    "Genera 5 elementos que incluye el producto al comprarlo, en español neutro, frases cortas (máx. 90 caracteres). Cada elemento puede comenzar con un emoji (📦 🎁 📄 🎥 💬 etc.).",
  bonuses:
    "Genera 4 bonos o extras atractivos que complementen el producto, en español neutro, frases cortas (máx. 90 caracteres). Cada bono puede comenzar con un emoji que refuerce la idea (🎁 🔥 ⭐ 🏆 etc.).",
  faqs:
    "Genera 5 preguntas frecuentes con sus respuestas. Cada elemento debe tener 'question' (pregunta natural que haría un cliente real por WhatsApp, puedes agregar emoji al inicio) y 'answer' (respuesta clara y cálida, 1-3 frases, con algún emoji si aporta). En español neutro.",
  objections:
    "Genera 5 objeciones típicas con su respuesta persuasiva. Cada elemento debe tener 'question' (la objeción en primera persona, ej. '😰 No tengo tiempo') y 'answer' (respuesta empática y positiva que avanza la venta, puede incluir 1-2 emojis). En español neutro.",
  aliases:
    "Genera 6 alias o variaciones de búsqueda para este producto: sinónimos, errores comunes de tipeo, formas coloquiales. NO se muestran al cliente, sirven para que un bot reconozca al producto. Palabras o frases cortas en minúsculas, SIN emojis.",
  deliveryInstructions:
    "Genera un mensaje de entrega cálido y claro que el bot enviará al cliente después de que el pago sea aprobado. Debe: 1) felicitar la compra brevemente, 2) indicar cómo acceder al contenido/producto, 3) qué hacer si tiene dudas. Usa emojis para hacerlo amigable (✅ 🎉 📦 💬 etc.). Máximo 5-7 líneas. Devuelve solo el texto del mensaje.",
  attributes:
    "Genera una ficha técnica del producto como líneas 'clave: valor' (una por línea), en español neutro, SIN emojis. Usa entre 4 y 8 atributos RELEVANTES para este tipo de producto (ej. para ropa: Material, Composición, Cuidados; para electrodoméstico: Potencia, Voltaje, Garantía, Dimensiones; para alimento/bebida: Contenido, Presentación, Vencimiento). No inventes valores muy específicos que no puedas conocer: usa marcadores razonables o descripciones genéricas cuando corresponda. Devuelve solo las líneas 'clave: valor'.",
  variantOptions:
    "Genera las opciones típicas para la variante indicada de este producto (ej. Talla → S, M, L, XL; Color → Negro, Blanco, Azul; Capacidad → 500ml, 1L). Devuelve entre 2 y 8 opciones cortas, en español, SIN emojis, coherentes con el producto.",
};

const LIST_FIELDS = new Set<AiSuggestBody["field"]>(["benefits", "includes", "bonuses", "aliases", "variantOptions"]);
const QA_FIELDS = new Set<AiSuggestBody["field"]>(["faqs", "objections"]);
const TEXT_FIELDS = new Set<AiSuggestBody["field"]>([
  "shortDescription",
  "fullDescription",
  "deliveryInstructions",
  "attributes",
]);

function buildSchemaForField(field: AiSuggestBody["field"]) {
  if (TEXT_FIELDS.has(field)) {
    return {
      type: "object",
      additionalProperties: false,
      required: ["suggestion"],
      properties: { suggestion: { type: "string" } },
    };
  }
  if (LIST_FIELDS.has(field)) {
    return {
      type: "object",
      additionalProperties: false,
      required: ["suggestions"],
      properties: {
        suggestions: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 10,
        },
      },
    };
  }
  // QA
  return {
    type: "object",
    additionalProperties: false,
    required: ["suggestions"],
    properties: {
      suggestions: {
        type: "array",
        minItems: 1,
        maxItems: 10,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["question", "answer"],
          properties: {
            question: { type: "string" },
            answer: { type: "string" },
          },
        },
      },
    },
  };
}

function buildUserPrompt(body: AiSuggestBody) {
  const { field, context } = body;
  const lines: string[] = [];
  lines.push(`Producto: ${context.name}`);
  lines.push(`Tipo: ${context.productType === "DIGITAL" ? "Digital (curso, descarga, acceso online)" : "Físico (con envío)"}`);
  if (context.price?.trim()) lines.push(`Precio: ${context.price}`);
  if (context.regularPrice?.trim()) lines.push(`Precio regular (antes): ${context.regularPrice}`);
  if (context.shortDescription?.trim()) lines.push(`Descripción corta actual: ${context.shortDescription}`);
  if (context.fullDescription?.trim()) lines.push(`Descripción completa actual: ${context.fullDescription}`);
  if (field === "variantOptions") {
    lines.push(`Variante para la que generas opciones: ${context.variantName?.trim() || "(sin nombre — infiere una variante razonable, ej. Talla o Color)"}`);
  }

  if (LIST_FIELDS.has(field) && context.existing && context.existing.length > 0) {
    lines.push("");
    lines.push("ELEMENTOS QUE YA EXISTEN EN EL FORMULARIO (PROHIBIDO repetirlos ni siquiera como sinónimo, variación, plural/singular, mayúsculas/minúsculas o reordenando palabras):");
    context.existing.forEach((item) => lines.push(`- ${item}`));
    lines.push("Tu salida debe ser totalmente DISTINTA y COMPLEMENTARIA a la lista anterior. Si no puedes generar suficientes nuevos sin repetir, devuelve menos elementos.");
  }

  if (QA_FIELDS.has(field) && context.existingQa && context.existingQa.length > 0) {
    lines.push("");
    lines.push("PREGUNTAS/OBJECIONES QUE YA EXISTEN (PROHIBIDO repetirlas, ni siquiera reformulando):");
    context.existingQa.forEach((qa) => lines.push(`- ${qa.question}`));
    lines.push("Genera preguntas/objeciones distintas que aporten ángulos NUEVOS.");
  }

  lines.push("");
  lines.push("Tarea:");
  lines.push(FIELD_INSTRUCTIONS[field]);

  return lines.join("\n");
}

type OpenAIResponse = {
  choices?: Array<{ message?: { content?: string } }>;
  error?: { message?: string };
};

async function callOpenAI(opts: {
  apiKey: string;
  model: string;
  baseUrl?: string;
  /** false = el proveedor no soporta response_format: se pide "solo JSON" por prompt. */
  jsonSchema?: boolean;
  systemPrompt: string;
  userPrompt: string;
  schema: object;
  schemaName: string;
  track?: AiUsageTrack;
}): Promise<unknown> {
  const useJsonSchema = opts.jsonSchema !== false;
  const response = await postChatCompletions(opts.baseUrl, opts.apiKey, {
      model: opts.model,
      // Según el modelo (Claude 5.x sin temperature y con margen para el
      // pensamiento); OpenAI/Gemini: { temperature: 0.7, max_tokens: 800 }.
      ...chatBodyParams(opts.baseUrl, opts.model, { temperature: 0.7, maxTokens: 800 }),
      messages: [
        {
          role: "system",
          content: useJsonSchema
            ? opts.systemPrompt
            : `${opts.systemPrompt}\nDevuelve ÚNICAMENTE un JSON válido que cumpla exactamente este esquema (sin markdown ni texto extra): ${JSON.stringify(opts.schema)}`,
        },
        { role: "user", content: opts.userPrompt },
      ],
      ...(useJsonSchema
        ? {
            response_format: {
              type: "json_schema",
              json_schema: {
                name: opts.schemaName,
                strict: true,
                schema: opts.schema,
              },
            },
          }
        : {}),
  }, opts.track);

  if (!response.ok) {
    let detail = "";
    try {
      const data = (await response.json()) as OpenAIResponse;
      detail = data?.error?.message ?? "";
    } catch {
      // ignore
    }
    throw new AppError(
      `Error al consultar el proveedor de IA (${response.status})${detail ? `: ${detail}` : ""}`,
      response.status === 401 ? 401 : 502,
    );
  }

  const data = (await response.json()) as OpenAIResponse;
  const content = data.choices?.[0]?.message?.content;
  if (!content) {
    throw new AppError("Respuesta vacía del proveedor de IA", 502);
  }
  const parsed = parseJsonLoose(content);
  if (parsed === null) {
    throw new AppError("La respuesta del proveedor de IA no es JSON válido", 502);
  }
  return parsed;
}

export async function aiSuggestProductFieldController(req: Request, res: Response) {
  const body = req.body as AiSuggestBody;
  const companyId = req.user!.companyId;

  const agentConfig = await prisma.agentConfig.findUnique({ where: { companyId } });
  if (!agentConfig?.openaiApiKey) {
    throw new AppError(
      "Falta la API key de IA. Configúrala en Configuración del Agente para usar sugerencias con IA.",
      422,
    );
  }

  const ai = resolveAiSettings(agentConfig);
  const systemPrompt =
    "Eres un copywriter experto en e-commerce y ventas conversacionales por WhatsApp. " +
    "Generas contenido para fichas de producto que serán usadas por un bot vendedor. " +
    "Respondes SIEMPRE en español neutro. Usa emojis cuando el campo lo indique, con moderación y buen gusto. Sin disclaimers, sin saludos, sin comentarios fuera del JSON. " +
    "Sé concreto, cálido y orientado a beneficios. Devuelve únicamente el JSON solicitado.";

  const userPrompt = buildUserPrompt(body);
  const schema = buildSchemaForField(body.field);

  const parsed = (await callOpenAI({
    apiKey: ai.apiKey,
    model: ai.model,
    baseUrl: ai.baseUrl,
    jsonSchema: ai.caps.jsonSchema,
    track: { companyId, purpose: "producto" },
    systemPrompt,
    userPrompt,
    schema,
    schemaName: `product_${body.field}_suggestion`,
  })) as Record<string, unknown>;

  if (TEXT_FIELDS.has(body.field)) {
    const suggestion = typeof parsed.suggestion === "string" ? parsed.suggestion.trim() : "";
    return res.json({ field: body.field, suggestion });
  }

  if (LIST_FIELDS.has(body.field)) {
    const rawList = Array.isArray(parsed.suggestions)
      ? (parsed.suggestions as unknown[]).filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
    const existingSet = new Set(
      (body.context.existing ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean),
    );
    const seen = new Set<string>();
    const list: string[] = [];
    for (const raw of rawList) {
      const value = raw.trim();
      const key = value.toLowerCase();
      if (!value || existingSet.has(key) || seen.has(key)) continue;
      seen.add(key);
      list.push(value);
    }
    return res.json({ field: body.field, suggestions: list });
  }

  // QA
  const rawQa = Array.isArray(parsed.suggestions)
    ? (parsed.suggestions as unknown[]).filter(
        (x): x is { question: string; answer: string } =>
          typeof x === "object" &&
          x !== null &&
          typeof (x as { question?: unknown }).question === "string" &&
          typeof (x as { answer?: unknown }).answer === "string",
      )
    : [];
  const existingQaSet = new Set(
    (body.context.existingQa ?? [])
      .map((q) => q.question.trim().toLowerCase())
      .filter(Boolean),
  );
  const seenQa = new Set<string>();
  const qaList: { question: string; answer: string }[] = [];
  for (const item of rawQa) {
    const q = item.question.trim();
    const key = q.toLowerCase();
    if (!q || existingQaSet.has(key) || seenQa.has(key)) continue;
    seenQa.add(key);
    qaList.push({ question: q, answer: item.answer.trim() });
  }
  return res.json({ field: body.field, suggestions: qaList });
}

import { z } from "zod";
import { agentParamsSchema } from "./http-action-params";
import { errorMapSchema, responseSelectSchema, saveVarsSchema } from "./http-action-response";
import { createOrderSchema } from "../orders/external-order.service";

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export const HTTP_AUTH_TYPES = ["NONE", "BEARER", "HEADER", "QUERY", "BASIC", "OAUTH2"] as const;
export const HTTP_BODY_TYPES = ["NONE", "JSON", "FORM", "RAW"] as const;

export const kvListSchema = z
  .array(
    z.object({
      key: z.string().trim().min(1, "Nombre requerido").max(100),
      value: z.string().max(4000).default(""),
    }),
  )
  .max(20, "Máximo 20 entradas");

export const responseVarSchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_]{0,30}$/, "Usa minúsculas, números y _ (ej. api, demo)");

const headersMapSchema = z.record(z.string().trim().min(1).max(100), z.string().max(4000)).refine((m) => Object.keys(m).length <= 20, {
  message: "Máximo 20 cabeceras",
});

/** Dirección del entorno de prueba (vacío o null = no hay). */
const testBaseUrlSchema = z
  .string()
  .trim()
  .max(500)
  .refine((v) => v === "" || /^https:\/\/[^\s]+$/i.test(v), "La URL de prueba debe empezar con https://")
  .optional()
  .nullable();

/** URL del token de OAuth2 (vacío o null = no usa). */
const oauthTokenUrlSchema = z
  .string()
  .trim()
  .max(500)
  .refine((v) => v === "" || /^https:\/\/[^\s]+$/i.test(v), "La URL del token debe empezar con https://")
  .optional()
  .nullable();

/** Dominios extra a los que la conexión puede mandar su credencial (sin https:// ni ruta). */
const allowedHostsSchema = z.array(z.string().trim().min(3).max(120)).max(10).optional();

/** Alcance de una acción para el agente (null = siempre disponible). */
const scopeSchema = z
  .object({
    productIds: z.array(z.string().uuid()).max(50).optional().default([]),
    adSourceIds: z.array(z.string().trim().min(1).max(80)).max(50).optional().default([]),
  })
  .optional()
  .nullable();

/** Límite de llamadas (null = sin límite). */
const limitSchema = (max: number) => z.coerce.number().int().min(1).max(max).optional().nullable();

/** Instrucciones de la integración para el agente (por conexión). */
const agentInstructionsSchema = z.string().trim().max(1500, "Máximo 1500 caracteres").optional().nullable();

export const createConnectionSchema = z.object({
  name: z.string().trim().min(2, "Ingresa un nombre").max(80),
  baseUrl: z
    .string()
    .trim()
    .max(500)
    .refine((v) => v === "" || /^https:\/\/[^\s]+$/i.test(v), "La URL base debe empezar con https://"),
  authType: z.enum(HTTP_AUTH_TYPES).default("NONE"),
  authName: z.string().trim().max(100).optional().nullable(),
  /** Secreto en claro: se cifra al guardar. */
  authSecret: z.string().max(4000).optional().nullable(),
  headers: headersMapSchema.optional().default({}),
  timeoutMs: z.coerce.number().int().min(1000).max(30000).optional().default(15000),
  agentInstructions: agentInstructionsSchema,
  testBaseUrl: testBaseUrlSchema,
  /** Credencial de prueba en claro: se cifra al guardar ("" = no cambiar, null = borrar). */
  testAuthSecret: z.string().max(4000).optional().nullable(),
  useTest: z.boolean().optional(),
  allowedHosts: allowedHostsSchema,
  /** OAuth2 (client credentials): URL donde se pide el token y permisos (scope). El client id va en authName y el client secret en authSecret. */
  oauthTokenUrl: oauthTokenUrlSchema,
  oauthScope: z.string().trim().max(300).optional().nullable(),
  /** Firmar cada petición con X-FlowApp-Signature (el secreto lo genera FlowApp). */
  signRequests: z.boolean().optional(),
});
export type CreateConnectionDto = z.infer<typeof createConnectionSchema>;

/** Edición PARCIAL: todo opcional y SIN defaults (con `.partial()` Zod sí aplicaba los defaults y pisaba campos). */
export const updateConnectionSchema = z.object({
  name: z.string().trim().min(2, "Ingresa un nombre").max(80).optional(),
  baseUrl: z
    .string()
    .trim()
    .max(500)
    .refine((v) => v === "" || /^https:\/\/[^\s]+$/i.test(v), "La URL base debe empezar con https://")
    .optional(),
  authType: z.enum(HTTP_AUTH_TYPES).optional(),
  authName: z.string().trim().max(100).optional().nullable(),
  authSecret: z.string().max(4000).optional().nullable(),
  headers: headersMapSchema.optional(),
  timeoutMs: z.coerce.number().int().min(1000).max(30000).optional(),
  agentInstructions: agentInstructionsSchema,
  testBaseUrl: testBaseUrlSchema,
  testAuthSecret: z.string().max(4000).optional().nullable(),
  useTest: z.boolean().optional(),
  allowedHosts: allowedHostsSchema,
  /** OAuth2 (client credentials): URL donde se pide el token y permisos (scope). El client id va en authName y el client secret en authSecret. */
  oauthTokenUrl: oauthTokenUrlSchema,
  oauthScope: z.string().trim().max(300).optional().nullable(),
  /** Firmar cada petición con X-FlowApp-Signature (el secreto lo genera FlowApp). */
  signRequests: z.boolean().optional(),
});
export type UpdateConnectionDto = z.infer<typeof updateConnectionSchema>;

// Parámetros del agente (tipos, restricciones y `source`): ver http-action-params.ts.
export { agentParamsSchema };

/** Nombre de la cabecera de idempotencia (vacío o null = «Idempotency-Key»). */
const idempotencyHeaderSchema = z
  .string()
  .trim()
  .max(60)
  .regex(/^[A-Za-z0-9-]*$/, "Solo letras, números y guiones (ej. Idempotency-Key)")
  .refine((v) => !["authorization", "x-api-key", "api-key", "content-type", "host"].includes(v.toLowerCase()), "Ese nombre de cabecera está reservado")
  .optional()
  .nullable();

/** Ruta del texto listo para el cliente (vacío o null = no hay). */
const replyFieldSchema = z
  .string()
  .trim()
  .max(120)
  .regex(/^[\w.[\]*-]*$/, "Ruta no válida (ej. mensaje o reserva.mensaje)")
  .optional()
  .nullable();

/** Petición "inline" (igual que una acción, sin nombre): la usa el bloque de flujo y el test sin guardar. */
export const httpRequestSchema = z.object({
  connectionId: z.string().uuid().optional().nullable(),
  method: z.enum(HTTP_METHODS).default("POST"),
  url: z.string().trim().min(1, "Ingresa la URL").max(2000),
  query: kvListSchema.optional().default([]),
  headers: kvListSchema.optional().default([]),
  bodyType: z.enum(HTTP_BODY_TYPES).default("JSON"),
  body: z.string().max(16_000).optional().nullable(),
  responseVar: responseVarSchema.optional().default("api"),
  retries: z.coerce.number().int().min(0).max(2).optional().default(1),
});
export type HttpRequestDto = z.infer<typeof httpRequestSchema>;

export const createActionSchema = httpRequestSchema.extend({
  name: z.string().trim().min(2, "Ingresa un nombre").max(80),
  description: z.string().trim().max(500).optional().nullable(),
  agentEnabled: z.boolean().optional().default(false),
  agentDescription: z.string().trim().max(600).optional().nullable(),
  agentParams: agentParamsSchema.optional().default([]),
  oncePerCustomer: z.boolean().optional().default(false),
  agentResultHint: z.string().trim().max(400).optional().nullable(),
  idempotencyAuto: z.boolean().optional().default(false),
  idempotencyHeader: idempotencyHeaderSchema,
  responseSelect: responseSelectSchema.optional().default([]),
  responseMaxItems: z.coerce.number().int().min(1).max(50).optional().nullable(),
  replyField: replyFieldSchema,
  errorMap: errorMapSchema.optional().default([]),
  saveVars: saveVarsSchema.optional().default([]),
  requireConfirmation: z.boolean().optional().default(false),
  maxPerMinute: limitSchema(600),
  maxPerCustomerDay: limitSchema(500),
  createOrder: createOrderSchema.optional(),
  scope: scopeSchema,
});
export type CreateActionDto = z.infer<typeof createActionSchema>;

/** Edición PARCIAL: todo opcional y SIN defaults (ver updateConnectionSchema). */
export const updateActionSchema = z.object({
  connectionId: z.string().uuid().optional().nullable(),
  method: z.enum(HTTP_METHODS).optional(),
  url: z.string().trim().min(1, "Ingresa la URL").max(2000).optional(),
  query: kvListSchema.optional(),
  headers: kvListSchema.optional(),
  bodyType: z.enum(HTTP_BODY_TYPES).optional(),
  body: z.string().max(16_000).optional().nullable(),
  responseVar: responseVarSchema.optional(),
  retries: z.coerce.number().int().min(0).max(2).optional(),
  name: z.string().trim().min(2, "Ingresa un nombre").max(80).optional(),
  description: z.string().trim().max(500).optional().nullable(),
  agentEnabled: z.boolean().optional(),
  agentDescription: z.string().trim().max(600).optional().nullable(),
  agentParams: agentParamsSchema.optional(),
  oncePerCustomer: z.boolean().optional(),
  agentResultHint: z.string().trim().max(400).optional().nullable(),
  idempotencyAuto: z.boolean().optional(),
  idempotencyHeader: idempotencyHeaderSchema,
  responseSelect: responseSelectSchema.optional(),
  responseMaxItems: z.coerce.number().int().min(1).max(50).optional().nullable(),
  replyField: replyFieldSchema,
  errorMap: errorMapSchema.optional(),
  saveVars: saveVarsSchema.optional(),
  requireConfirmation: z.boolean().optional(),
  maxPerMinute: limitSchema(600),
  maxPerCustomerDay: limitSchema(500),
  createOrder: createOrderSchema.optional(),
  scope: scopeSchema,
});
export type UpdateActionDto = z.infer<typeof updateActionSchema>;

export const idParamsSchema = z.object({ id: z.string().uuid() });

export const listRevisionsQuerySchema = z.object({
  entityType: z.enum(["HTTP_ACTION", "HTTP_CONNECTION"]).optional(),
  entityId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(60).optional(),
});

export const testVarsSchema = z.object({
  vars: z.record(z.string(), z.string().max(4000)).optional().default({}),
});

export const testInlineSchema = z.object({
  request: httpRequestSchema,
  vars: z.record(z.string(), z.string().max(4000)).optional().default({}),
});

export const exportSchema = z.object({
  connectionId: z.string().uuid().optional().nullable(),
  actionIds: z.array(z.string().uuid()).max(60).optional().nullable(),
});

export const importSchema = z.object({
  /** Manifiesto como objeto o como texto JSON. */
  manifest: z.union([z.string().max(400_000), z.record(z.string(), z.unknown())]),
  apply: z.boolean().optional().default(false),
});

export const alertConfigSchema = z.object({
  enabled: z.boolean().optional(),
  failThreshold: z.coerce.number().int().min(1).max(20).optional(),
  extraPhone: z.string().trim().max(20).optional().nullable(),
});

export const listRunsQuerySchema = z.object({
  actionId: z.string().uuid().optional(),
  customerId: z.string().uuid().optional(),
  /** Teléfono (o parte) del cliente. */
  phone: z.string().trim().max(20).optional(),
  status: z.enum(["OK", "ERROR", "TIMEOUT", "BLOCKED", "FALLIDAS"]).optional(),
  source: z.enum(["TEST", "FLOW", "DELIVERY", "AGENT", "EVENT", "COPILOT"]).optional(),
  from: z.string().trim().max(40).optional(),
  to: z.string().trim().max(40).optional(),
  environment: z.enum(["prod", "test"]).optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});

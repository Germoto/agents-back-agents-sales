import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL es obligatoria"),
  JWT_SECRET: z.string().min(1, "JWT_SECRET es obligatorio"),
  JWT_EXPIRES_IN: z.string().default("7d"),
  BOT_CONFIG_API_KEY: z.string().optional(),
  // Si se define, POST /api/agent/inbound exige el header x-api-key con este valor.
  AGENT_INBOUND_API_KEY: z.string().optional(),
  // Historial (turnos) que el agente envia a OpenAI por mensaje.
  AGENT_HISTORY_LIMIT: z.coerce.number().int().positive().default(16),
  // Ventana de debounce (ms): tras un inbound se espera este lapso para juntar la
  // ráfaga de mensajes del cliente y responder UNA sola vez. El temporizador se
  // reinicia con cada mensaje nuevo; el turno corre tras `sendAt = ultimo + ventana`.
  AGENT_DEBOUNCE_MS: z.coerce.number().int().nonnegative().default(8000),
  // Ritmo anti-ráfaga de recordatorios (defaults por empresa; cada tenant puede
  // ajustarlo en Recordatorios → Horario): separación al azar entre envíos
  // consecutivos de la misma empresa y tope de recordatorios visibles por hora.
  REMINDER_PACING_MIN_SEC: z.coerce.number().int().min(5).default(25),
  REMINDER_PACING_MAX_SEC: z.coerce.number().int().min(5).default(70),
  REMINDER_MAX_PER_HOUR: z.coerce.number().int().min(5).default(60),
  // Un paso de seguimiento con más de N h de atraso vence si ya hay uno más nuevo pendiente;
  // el último paso de la secuencia vence recién con REMINDER_MAX_LATE_LAST_HOURS.
  REMINDER_MAX_LATE_HOURS: z.coerce.number().min(1).default(12),
  REMINDER_MAX_LATE_LAST_HOURS: z.coerce.number().min(1).default(48),
  UPLOAD_DIR: z.string().default("uploads"),
  PUBLIC_BASE_URL: z.string().default("http://localhost:3000"),
  // API key de Google (Drive API v3 habilitada) para que el agente busque dentro de las
  // carpetas PÚBLICAS de Drive que viven en la entrega de los productos. Vacía = tools
  // buscar_en_drive / enviar_archivo_drive ocultas. No requiere OAuth ni verificación.
  GOOGLE_DRIVE_API_KEY: z.string().optional().default(""),
  // Cuenta de servicio de Google (el .json completo en base64) para descargar de Drive de
  // forma identificada: la descarga anónima con la API key tiene un tope por IP. Vacía =
  // se descarga con la API key, como siempre. No hace falta compartirle ninguna carpeta.
  GOOGLE_SERVICE_ACCOUNT_B64: z.string().optional().default(""),
  // Índice en memoria de Drive: tope de entradas por producto y horas entre reconstrucciones.
  DRIVE_INDEX_MAX_FILES: z.coerce.number().int().positive().default(30000),
  DRIVE_INDEX_REFRESH_HOURS: z.coerce.number().positive().default(12),
  // Catálogo de agencias de courier (rubro comercial): lista pública que usa la web de
  // Shalom, copiada a nuestra BD. Vacía = no se sincroniza. Horas entre actualizaciones.
  SHALOM_AGENCIES_URL: z.string().optional().default("https://newwebservices.shalomcontrol.com/api/v1/web/agencias/listar"),
  COURIER_SYNC_HOURS: z.coerce.number().positive().default(24),
  // Modelo de generación de imágenes del copiloto (override sin tocar código).
  IMAGE_GEN_MODEL: z.string().default("gpt-image-2"),
  // Prioridad de la MULTIMEDIA en SMS Tools: "1" = síncrona (el gateway emite el
  // mensaje antes de responder → orden garantizado en secuencias, igual que el
  // texto); "2" = cola del gateway (comportamiento viejo, kill-switch).
  SMSTOOLS_MEDIA_PRIORITY: z.enum(["1", "2"]).default("1"),
  MAX_UPLOAD_MB: z.coerce.number().int().positive().default(50),
  // Tope para documentos (pdf, zip, xlsx, …) que viajan como `document` por WhatsApp.
  // SMS Tools y Meta admiten hasta 100 MB. Imagen/video/audio siguen con MAX_UPLOAD_MB.
  MAX_DOCUMENT_MB: z.coerce.number().int().positive().default(100),
  // Límite propio para recursos de capacitación del superadmin (PDF/videos).
  MAX_TRAINING_UPLOAD_MB: z.coerce.number().int().positive().default(500),
  // Límite del ZIP de importación de productos (manifest + multimedia).
  MAX_IMPORT_MB: z.coerce.number().int().positive().default(500),
  SMSTOOLS_ADMIN_URL: z.string().default("https://smstools.pro/admin"),
  SMSTOOLS_ADMIN_TOKEN: z.string().optional().default(""),
  SMSTOOLS_API_URL: z.string().default("https://smstools.pro/api/send/whatsapp"),
  // --- Meta WhatsApp Cloud API (app única de la plataforma) ---
  META_GRAPH_VERSION: z.string().default("v21.0"),
  // App secret de la app Meta: firma X-Hub-Signature-256 del webhook entrante.
  META_APP_SECRET: z.string().optional().default(""),
  // Verify token que se pega en el dashboard de Meta al suscribir el webhook.
  META_WEBHOOK_VERIFY_TOKEN: z.string().optional().default(""),
  // Clave para cifrar credenciales sensibles (metaAccessToken) en reposo con
  // AES-256-GCM. Si falta, se guardan en texto plano (igual que el secret de
  // SMS Tools hoy). Cambiarla invalida los tokens ya cifrados.
  CREDENTIALS_ENC_KEY: z.string().optional().default(""),
  // --- Monetización SaaS (paquetes / suscripciones / créditos) ---
  // Días de gracia tras vencer la suscripción antes de bloquear al tenant.
  BILLING_GRACE_DAYS: z.coerce.number().int().nonnegative().default(7),
  // Kill-switch del enforcement de billing: "0" => todas las empresas operan
  // como LEGACY (sin límites ni bloqueos) sin importar su suscripción.
  BILLING_ENFORCEMENT: z.string().default("1"),
  // --- Correo saliente de toda la plataforma (un solo transporte: lib/mailer.ts) ---
  // Sin SMTP_HOST el canal email queda deshabilitado (los reportes por WhatsApp
  // siguen funcionando). Sirve cualquier SMTP con usuario y contraseña.
  SMTP_HOST: z.string().optional().default(""),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  // "1" = TLS implícito; "0" = STARTTLS (587). El puerto 465 usa TLS implícito siempre.
  SMTP_SECURE: z.string().default("0"),
  SMTP_USER: z.string().optional().default(""),
  // Email de avisos al dueño de la plataforma (fallback de PlatformConfig.alertEmail).
  PLATFORM_ALERT_EMAIL: z.string().optional(),
  SMTP_PASS: z.string().optional().default(""),
  // Remitente, ej. 'FlowApp <no-reply@tudominio.com>'. Solo aporta el NOMBRE visible:
  // la dirección es siempre SMTP_USER (un From distinto rompe DMARC). Default: SMTP_USER.
  SMTP_FROM: z.string().optional().default(""),
  // Nombre anterior de SMTP_FROM; se sigue leyendo si SMTP_FROM está vacío.
  MAIL_FROM: z.string().optional().default(""),
  // A dónde van las respuestas (opcional). Nunca se cambia el From para esto.
  SMTP_REPLY_TO: z.string().optional().default(""),
  // Copia en «Enviados» del buzón por IMAP tras cada envío ("1" la enciende). Usa el
  // usuario y la clave del SMTP. IMAP_HOST vacío = SMTP_HOST. IMAP_SENT_FOLDER vacío =
  // se detecta la carpeta que el servidor marca como enviados.
  MAIL_SAVE_SENT: z.string().default("0"),
  IMAP_HOST: z.string().optional().default(""),
  IMAP_PORT: z.coerce.number().int().positive().default(993),
  IMAP_SECURE: z.string().default("1"),
  IMAP_SENT_FOLDER: z.string().optional().default(""),
  // URL pública del panel (para botones en correos, ej. "Iniciar sesión").
  // Vacío = los correos van sin botón.
  FRONTEND_URL: z.string().optional().default(""),
  // Correos de la tienda web: tope diario por negocio y ritmo del worker (protege el SMTP compartido).
  STORE_EMAIL_DAILY_CAP: z.coerce.number().int().positive().default(500),
  STORE_EMAIL_PER_MINUTE: z.coerce.number().int().positive().default(30),
  // Tienda web pública por tenant: dominio base de los subdominios (<slug>.<STORE_DOMAIN>).
  // Vacío = sin subdominios; la tienda vive en FRONTEND_URL/tienda/<slug> (desarrollo).
  STORE_DOMAIN: z.string().optional().default(""),
});

export const env = envSchema.parse(process.env);

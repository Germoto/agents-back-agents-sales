import type { BuiltinTemplate } from "./index";

/** Hotmart (Webhook 2.0): FlowApp se entera de compras, reembolsos y cancelaciones. */
export const hotmart: BuiltinTemplate = {
  slug: "hotmart",
  name: "Hotmart",
  category: "Infoproductos",
  description:
    "Recibe los avisos de Hotmart (beta): compra aprobada, compra completada, reembolso, contracargo y cancelación. FlowApp deja una nota en el chat del comprador para que el agente y tu equipo sepan qué pasó. Puedes cambiar cada evento para etiquetar al cliente o escribirle.",
  setupGuide: [
    "En FlowApp abre la conexión «Hotmart», ve a la pestaña Avisos y crea su URL de avisos. Copia la dirección.",
    "En Hotmart entra a Herramientas → Webhook (API y notificaciones), crea una configuración con la versión 2.0.0, pega la dirección y marca los eventos de compra.",
    "En esa misma pantalla de Hotmart copia tu «hottok» (el código de verificación).",
    "En FlowApp usa el enlace seguro de la URL de avisos para pegar el hottok como secreto. No lo envíes por el chat.",
    "Enciende la URL de avisos y manda una prueba desde Hotmart. Revisa que aparezca en el registro de avisos.",
    "Si quieres que FlowApp le escriba al comprador o lo etiquete, edita el mapeo del evento «PURCHASE_APPROVED».",
  ].join("\n"),
  manifest: {
    formato: "flowapp-integracion",
    version: 1,
    nombre: "Hotmart",
    conexiones: [
      {
        name: "Hotmart",
        baseUrl: "",
        authType: "NONE",
        headers: {},
        timeoutMs: 15000,
        avisos: {
          campoEvento: "event",
          campoId: "id",
          firma: { modo: "TOKEN", cabecera: "X-HOTMART-HOTTOK" },
          secretoExterno: true,
          reglas: [
            {
              evento: "PURCHASE_APPROVED",
              acciones: [{ tipo: "nota_conversacion", cliente: { telefono: "{{aviso.data.buyer.checkout_phone}}" }, texto: "Hotmart aprobó la compra de «{{aviso.data.product.name}}» (transacción {{aviso.data.purchase.transaction}}, correo {{aviso.data.buyer.email}})." }],
            },
            {
              evento: "PURCHASE_COMPLETE",
              acciones: [{ tipo: "nota_conversacion", cliente: { telefono: "{{aviso.data.buyer.checkout_phone}}" }, texto: "Hotmart marcó como completada la compra de «{{aviso.data.product.name}}» (transacción {{aviso.data.purchase.transaction}})." }],
            },
            {
              evento: "PURCHASE_REFUNDED",
              acciones: [{ tipo: "nota_conversacion", cliente: { telefono: "{{aviso.data.buyer.checkout_phone}}" }, texto: "Hotmart reembolsó la compra de «{{aviso.data.product.name}}» (transacción {{aviso.data.purchase.transaction}})." }],
            },
            {
              evento: "PURCHASE_CHARGEBACK",
              acciones: [{ tipo: "nota_conversacion", cliente: { telefono: "{{aviso.data.buyer.checkout_phone}}" }, texto: "Hotmart registró un contracargo en la compra de «{{aviso.data.product.name}}» (transacción {{aviso.data.purchase.transaction}})." }],
            },
            {
              evento: "PURCHASE_CANCELED",
              acciones: [{ tipo: "nota_conversacion", cliente: { telefono: "{{aviso.data.buyer.checkout_phone}}" }, texto: "Hotmart canceló la compra de «{{aviso.data.product.name}}» (transacción {{aviso.data.purchase.transaction}})." }],
            },
          ],
        },
      },
    ],
    acciones: [],
    webhooks: [],
  },
};

import type { BuiltinTemplate } from "./index";

/**
 * Make, Zapier o n8n: FlowApp manda cada venta, cambio de pedido y cliente nuevo a la
 * automatización del negocio, y desde ahí llega a Google Sheets y a cualquier otra app.
 */
export const automatizaciones: BuiltinTemplate = {
  slug: "make-zapier-n8n",
  name: "Make / Zapier / n8n",
  category: "Automatización",
  description:
    "Envía a tu automatización de Make, Zapier o n8n cada venta aprobada, cada cambio de estado de un pedido y cada cliente nuevo. Desde ahí lo llevas a Google Sheets, a tu correo, a tu CRM o a miles de apps, sin programar.",
  setupGuide: [
    "En Make, Zapier o n8n crea una automatización que empiece con un webhook («Custom webhook» en Make, «Webhooks by Zapier → Catch Hook» en Zapier, nodo «Webhook» en n8n) y copia la dirección que te da.",
    "En FlowApp abre la conexión «Mi automatización» y pega esa dirección completa como URL.",
    "Prueba la acción «Enviar a mi automatización»: en tu herramienta debe aparecer un dato de ejemplo.",
    "En tu herramienta agrega el siguiente paso, por ejemplo «Google Sheets → Agregar fila», y elige qué datos van a cada columna.",
    "En FlowApp enciende el webhook «Avisar a mi automatización». Desde ese momento se envía cada venta aprobada, cada cambio de pedido y cada cliente nuevo.",
  ].join("\n"),
  manifest: {
    formato: "flowapp-integracion",
    version: 1,
    nombre: "Make / Zapier / n8n",
    conexiones: [{ name: "Mi automatización", baseUrl: "", authType: "NONE", headers: {}, timeoutMs: 15000 }],
    acciones: [
      {
        conexion: "Mi automatización",
        name: "Enviar a mi automatización",
        description: "Manda los datos del evento (cliente, pedido y pago) al webhook de Make, Zapier o n8n.",
        method: "POST",
        url: "/",
        bodyType: "JSON",
        body: JSON.stringify(
          {
            evento: "{{evento}}",
            fecha: "{{fecha}}",
            negocio: "{{empresa}}",
            cliente: { nombre: "{{cliente.nombre}}", telefono: "{{cliente.telefonoE164}}", correo: "{{cliente.correo}}" },
            pedido: { codigo: "{{pedido.codigo}}", estado: "{{pedido.estado}}", total: "{{pedido.total}}", pagado: "{{pedido.pagado}}", saldo: "{{pedido.saldo}}" },
            pago: { monto: "{{comprobante.monto}}", moneda: "{{comprobante.moneda}}", operacion: "{{comprobante.operacion}}" },
          },
          null,
          2,
        ),
        responseVar: "auto",
        retries: 1,
      },
    ],
    webhooks: [{ name: "Avisar a mi automatización", eventos: ["comprobante.aprobado", "pago.mercadopago_aprobado", "pedido.estado_cambiado", "cliente.nuevo"], accion: "Enviar a mi automatización" }],
  },
};

import type { BuiltinTemplate } from "./index";

/** WooCommerce (API REST v3): consulta productos y pedidos, crea pedidos y recibe avisos de la tienda. */
export const woocommerce: BuiltinTemplate = {
  slug: "woocommerce",
  name: "WooCommerce",
  category: "Tienda online",
  description:
    "Conecta tu tienda WooCommerce (beta). El agente busca productos con precio y stock, consulta el estado de un pedido y puede crear pedidos. La tienda le avisa a FlowApp cuando un pedido se crea o cambia de estado.",
  setupGuide: [
    "En tu WordPress entra a WooCommerce → Ajustes → Avanzado → API REST y crea una clave con permiso de Lectura/Escritura. Te da una clave (ck_…) y un secreto (cs_…).",
    "En FlowApp abre la conexión «WooCommerce» y escribe la dirección de tu tienda terminada en /wp-json/wc/v3 (ejemplo: https://mitienda.com/wp-json/wc/v3).",
    "En la misma conexión pon la clave (ck_…) como usuario y el secreto (cs_…) como credencial.",
    "Prueba la acción «Buscar producto en la tienda» con el nombre de un producto tuyo.",
    "Cuando funcione, dale acceso al agente a las acciones que quieras que use.",
    "Opcional, para recibir avisos: en la pestaña Avisos crea la URL de avisos de esta conexión y copia la dirección y el secreto. En WooCommerce → Ajustes → Avanzado → Webhooks crea uno con el tema «Pedido actualizado», pega la dirección y el secreto, y luego enciende la URL en FlowApp.",
  ].join("\n"),
  manifest: {
    formato: "flowapp-integracion",
    version: 1,
    nombre: "WooCommerce",
    conexiones: [
      {
        name: "WooCommerce",
        baseUrl: "",
        authType: "BASIC",
        headers: {},
        timeoutMs: 20000,
        agentInstructions:
          "Tienda WooCommerce del negocio. Usa «Buscar producto en la tienda» para dar precio y stock reales; no inventes disponibilidad. Para crear un pedido usa el id del producto tal como lo devolvió la búsqueda. Los precios vienen en la moneda de la tienda.",
        avisos: {
          campoEvento: "status",
          campoId: "id",
          cabeceraEvento: "X-WC-Webhook-Topic",
          cabeceraId: "X-WC-Webhook-Delivery-ID",
          firma: { modo: "HMAC_BASE64", cabecera: "X-WC-Webhook-Signature" },
          secretoExterno: false,
          reglas: [
            {
              evento: "order.created",
              acciones: [{ tipo: "nota_conversacion", cliente: { telefono: "{{aviso.billing.phone}}" }, texto: "La tienda registró el pedido #{{aviso.number}} por {{aviso.total}} {{aviso.currency}} (estado: {{aviso.status}})." }],
            },
            {
              evento: "order.updated",
              acciones: [{ tipo: "nota_conversacion", cliente: { telefono: "{{aviso.billing.phone}}" }, texto: "El pedido #{{aviso.number}} de la tienda ahora está en estado: {{aviso.status}}." }],
            },
          ],
        },
      },
    ],
    acciones: [
      {
        conexion: "WooCommerce",
        name: "Buscar producto en la tienda",
        description: "Busca productos publicados por nombre y devuelve precio y stock.",
        method: "GET",
        url: "/products",
        query: [
          { key: "search", value: "{{busqueda}}" },
          { key: "status", value: "publish" },
          { key: "per_page", value: "5" },
        ],
        bodyType: "NONE",
        responseVar: "woo",
        retries: 1,
        agentDescription: "Busca productos en la tienda online por nombre. Devuelve id, nombre, precio, stock y enlace. Úsala antes de dar un precio o confirmar disponibilidad.",
        agentParams: [{ name: "busqueda", description: "Nombre o palabra clave del producto que pide el cliente", required: true, type: "string", min: 2, max: 80 }],
        responseSelect: ["[*].id", "[*].name", "[*].price", "[*].regular_price", "[*].stock_status", "[*].stock_quantity", "[*].permalink"],
        responseMaxItems: 5,
        agentResultHint: "stock_status: instock = disponible, outofstock = agotado, onbackorder = bajo pedido. Si la lista viene vacía, no hay productos con ese nombre.",
      },
      {
        conexion: "WooCommerce",
        name: "Consultar pedido de la tienda",
        description: "Trae el estado y el detalle de un pedido por su número.",
        method: "GET",
        url: "/orders/{{numero_pedido}}",
        bodyType: "NONE",
        responseVar: "woo",
        retries: 1,
        agentDescription: "Consulta un pedido de la tienda online por su número. Devuelve estado, total, fecha y productos.",
        agentParams: [{ name: "numero_pedido", description: "Número del pedido que da el cliente (solo dígitos)", required: true, type: "integer", min: 1 }],
        responseSelect: ["number", "status", "total", "currency", "date_created", "payment_method_title", "billing.first_name", "line_items[*].name", "line_items[*].quantity"],
        agentResultHint: "Estados: pending = pendiente de pago, processing = en preparación, on-hold = en espera, completed = completado, cancelled = cancelado, refunded = reembolsado, failed = fallido.",
        errorMap: [{ status: 404, conducta: "explicar_motivo" }],
      },
      {
        conexion: "WooCommerce",
        name: "Crear pedido en la tienda",
        description: "Crea un pedido pendiente de pago con un producto y los datos del cliente.",
        method: "POST",
        url: "/orders",
        bodyType: "JSON",
        body: JSON.stringify(
          {
            status: "pending",
            set_paid: false,
            customer_note: "Pedido tomado por WhatsApp",
            billing: { first_name: "{{nombre}}", phone: "{{telefonoE164}}" },
            line_items: [{ product_id: "{{producto_id_tienda}}", quantity: "{{cantidad}}" }],
          },
          null,
          2,
        ),
        responseVar: "woo",
        retries: 0,
        requireConfirmation: true,
        agentDescription: "Crea un pedido en la tienda online (queda pendiente de pago). Antes busca el producto y confirma con el cliente producto y cantidad.",
        agentParams: [
          { name: "producto_id_tienda", description: "Id del producto en la tienda", required: true, type: "integer", source: { accion: "Buscar producto en la tienda", campo: "[*].id" } },
          { name: "cantidad", description: "Cantidad de unidades", required: true, type: "integer", min: 1, max: 50, default: "1" },
        ],
        responseSelect: ["id", "number", "status", "total", "currency"],
        agentResultHint: "Dile al cliente el número de pedido (number) y el total.",
      },
    ],
    webhooks: [],
  },
};

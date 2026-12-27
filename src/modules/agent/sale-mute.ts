/**
 * ¿El bot vuelve a atender a un número de la lista de atención humana?
 *
 * Tras una venta el cliente entra a la lista y el bot no le responde. Sin plazo, eso
 * dura para siempre y en todas las líneas (pasó en prod: un comprador de hace dos
 * semanas escribió por otro anuncio y nadie le respondió). Con el plazo configurado
 * por el negocio, pasado ese tiempo desde su última compra el bot lo atiende otra vez.
 * Solo se evalúa cuando llega un mensaje. Puro: sin base de datos ni reglas por negocio.
 */

export type SaleMuteDecision = "silent" | "release";

type When = string | Date | null | undefined;

const ms = (v: When): number => {
  if (!v) return NaN;
  const t = v instanceof Date ? v.getTime() : new Date(v).getTime();
  return Number.isFinite(t) ? t : NaN;
};

export function saleMuteDecision(input: {
  /** Plazo del negocio en horas. null/0 = nunca (como siempre). */
  hours: number | null | undefined;
  /** Fechas conocidas de la pausa o de la compra (entregas, comprobantes aprobados). */
  purchaseDates: When[];
  /** Hay una compra registrada aunque no se sepa la fecha (ventas antiguas). */
  hasPurchase: boolean;
  /** Último mensaje de un asesor en este chat. */
  lastAdvisorAt?: When;
  /** El chat está tomado por un asesor o derivado (HUMAN[...]): no se reactiva solo. */
  humanTag?: boolean;
  now?: Date;
}): SaleMuteDecision {
  const hours = typeof input.hours === "number" && Number.isFinite(input.hours) ? input.hours : 0;
  if (hours <= 0) return "silent";
  if (input.humanTag) return "silent";
  const dates = input.purchaseDates.map(ms).filter((t) => Number.isFinite(t));
  // Sin compra registrada: número puesto a mano por el negocio. Nunca se libera solo.
  if (!dates.length && !input.hasPurchase) return "silent";
  // Compra registrada sin fecha: es anterior al registro de fechas, se toma como antigua.
  let since = dates.length ? Math.max(...dates) : 0;
  const advisor = ms(input.lastAdvisorAt);
  if (Number.isFinite(advisor)) since = Math.max(since, advisor);
  const now = (input.now ?? new Date()).getTime();
  return now - since >= hours * 3_600_000 ? "release" : "silent";
}

/** Plazos que ofrece el panel (horas). */
export const SALE_MUTE_HOURS = [12, 24, 48, 168] as const;

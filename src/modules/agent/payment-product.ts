/**
 * Qué producto se está pagando cuando llega un pago por el chat.
 *
 * Tras una entrega el negocio puede ofrecer otro producto (oferta posventa). Ese
 * producto queda aparte del «producto en foco» del chat, así que un pago de la oferta
 * se registraba con el producto ya entregado (pasó en prod: el comprobante del
 * complemento quedaba con el pack y al aprobarlo se reenviaba el pack).
 * Puro: sin base de datos ni reglas por negocio.
 */

export type PaymentProductPick = {
  productIds: string[];
  /** true = el pago corresponde a la oferta posventa pendiente. */
  viaOffer: boolean;
  /** true = el monto leído en la captura coincide con el precio de la oferta. */
  amountMatched: boolean;
};

const sameAmount = (a: number | null | undefined, b: number | null | undefined): boolean =>
  typeof a === "number" && typeof b === "number" && Number.isFinite(a) && Number.isFinite(b) && a > 0 && Math.abs(a - b) <= 0.01;

export function pickPaymentProducts(input: {
  cartProductIds: string[];
  selectedProductId?: string | null;
  /** Producto ofrecido tras la última entrega (oferta posventa). */
  offeredProductId?: string | null;
  purchasedProductIds?: string[] | null;
  /** Monto leído en la captura, si se pudo leer. */
  readAmount?: number | null;
  selectedPrice?: number | null;
  offerPrice?: number | null;
}): PaymentProductPick {
  if (input.cartProductIds.length) {
    return { productIds: [...new Set(input.cartProductIds)], viaOffer: false, amountMatched: false };
  }
  const selected = input.selectedProductId || null;
  const base: PaymentProductPick = { productIds: selected ? [selected] : [], viaOffer: false, amountMatched: false };
  const offer = input.offeredProductId || null;
  const purchased = Array.isArray(input.purchasedProductIds) ? input.purchasedProductIds : [];
  // Sin oferta pendiente (o ya la compró): todo sigue como siempre.
  if (!offer || offer === selected || purchased.includes(offer)) return base;

  const read = typeof input.readAmount === "number" && Number.isFinite(input.readAmount) && input.readAmount > 0 ? input.readAmount : null;
  const isOfferAmount = sameAmount(read, input.offerPrice);
  const isSelectedAmount = sameAmount(read, input.selectedPrice);
  const viaOffer: PaymentProductPick = { productIds: [offer], viaOffer: true, amountMatched: isOfferAmount };
  // El monto dice que es la oferta y no el producto en foco.
  if (isOfferAmount && !isSelectedAmount) return viaOffer;
  // El producto en foco ya lo compró: lo que paga ahora es lo que se le ofreció después.
  const selectedDone = !selected || purchased.includes(selected);
  if (selectedDone && (isOfferAmount || read === null)) return viaOffer;
  return base;
}

/**
 * Comprobante por aprobar cuyo monto es el de la oferta posventa del chat y no el del
 * producto con el que quedó guardado: se sugiere el producto ofrecido. Puro.
 */
export function receiptProductHint(input: {
  amount: number | null | undefined;
  currentProductId?: string | null;
  offeredProductId?: string | null;
  purchasedProductIds?: string[] | null;
  /** Precios válidos de cada producto (normal y de oferta vigente). */
  pricesOf: (productId: string) => number[];
}): string | null {
  const offer = input.offeredProductId || null;
  const purchased = Array.isArray(input.purchasedProductIds) ? input.purchasedProductIds : [];
  if (!offer || offer === input.currentProductId || purchased.includes(offer)) return null;
  const matches = (id: string | null | undefined) => !!id && input.pricesOf(id).some((p) => sameAmount(input.amount, p));
  return matches(offer) && !matches(input.currentProductId) ? offer : null;
}

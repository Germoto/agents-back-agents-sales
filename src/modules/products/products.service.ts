import { cleanClipSeconds } from "../drive/drive-video";
import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import fs from "fs/promises";
import path from "path";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { isPrivateStoragePath, moveProductFile, privateDownloadUrl } from "../../lib/uploads";
import { mapAdminProduct, productRelations, type ProductGroupConfig } from "../../lib/product";
import { cleanProductGroupConfig } from "../whatsapp-groups/whatsapp-groups.service";
import { env } from "../../config/env";

type ProductPayload = {
  slug: string;
  active: boolean;
  showInCatalog?: boolean;
  pauseHumanAfterSale?: boolean;
  productType?: "DIGITAL" | "PHYSICAL";
  name: string;
  price: string;
  regularPrice?: string | null;
  offerPrice?: string | null;
  offerStartsAt?: Date | null;
  offerEndsAt?: Date | null;
  stock?: number | null;
  durationMin?: number | null;
  slotCapacity?: number | null;
  bookingLeadMinutes?: number | null;
  bookingHorizonDays?: number | null;
  shortDescription: string;
  fullDescription?: string;
  presentationMessage?: string | null;
  presentationMessageMediaUrl?: string;
  presentationMessageMediaType?: string;
  presentationFollowups?: { message?: string; mediaUrl?: string; mediaType?: string }[];
  presentationClosesTurn?: boolean;
  deliveryMethod?: string | null;
  support?: string | null;
  attributes?: Record<string, string> | null;
  category?: string | null;
  verticalData?: Record<string, unknown> | null;
  reminderConfig?: Record<string, unknown> | null;
  whatsappGroupConfig?: ProductGroupConfig | null;
  sortOrder?: number;
  aliases: string[];
  benefits: Array<{ value: string; sortOrder: number }>;
  includes: Array<{ value: string; sortOrder: number }>;
  bonuses: Array<{ value: string; sortOrder: number }>;
  faqs: Array<{ id?: string; question: string; answer: string; sortOrder: number }>;
  objections: Array<{ question: string; answer: string; sortOrder: number }>;
  files: Array<{
    id?: string;
    type: "IMAGE" | "PDF" | "VIDEO" | "AUDIO" | "OTHER";
    url: string;
    storagePath: string;
    originalName: string;
    extension: string;
    mimeType: string;
    size: number;
    description: string;
    sortOrder: number;
    showInPresentation?: boolean;
    sendByEmail?: boolean;
    privateDownload?: boolean;
  }>;
  digitalDelivery?: {
    link?: string;
    instructions?: string;
    assignmentMode?: "STATIC" | "POOL_AUTO" | "MANUAL" | "HTTP_ACTION";
    httpActionId?: string | null;
    httpActionOptional?: boolean;
    driveVideoAttach?: boolean;
    driveClipSeconds?: number;
    emailEnabled?: boolean;
    emailSubject?: string | null;
    emailBody?: string | null;
    storeInviteEnabled?: boolean;
    storeInviteText?: string;
    followupMessages?: { message?: string; mediaUrl?: string; mediaType?: string }[];
    followupMessage?: string;
    followupMediaUrl?: string;
    followupMediaType?: string;
    crossSellProductId?: string | null;
    crossSellPitch?: string;
    crossSellPitchMediaUrl?: string;
    crossSellPitchMediaType?: string;
    onSaleCrmId?: string | null;
    onSaleCrmColumnId?: string | null;
    onSaleTagIds?: string[];
    onSaleRemoveTagIds?: string[];
    onPresentationCrmId?: string | null;
    onPresentationCrmColumnId?: string | null;
    onPresentationTagIds?: string[];
    onPresentationRemoveTagIds?: string[];
    onPaymentCrmId?: string | null;
    onPaymentCrmColumnId?: string | null;
    onPaymentTagIds?: string[];
    onPaymentRemoveTagIds?: string[];
  } | null;
  physicalDelivery?: {
    requiresAddress: boolean;
    deliveryCost?: string | null;
    deliveryTime?: string | null;
    pickupAvailable: boolean;
    deliveryAreas: string[];
  } | null;
  variants: Array<{ name: string; options: string[]; sortOrder: number }>;
};

// El tipo (mecanismo de entrega) se deriva del rubro de la empresa; para OTHER se
// respeta lo enviado por el cliente.
async function resolveProductType(
  companyId: string,
  payloadType?: "DIGITAL" | "PHYSICAL",
): Promise<"DIGITAL" | "PHYSICAL"> {
  const company = await prisma.company.findUnique({
    where: { id: companyId },
    select: { vertical: true },
  });
  const v = company?.vertical;
  if (v === "RESTAURANT" || v === "PHYSICAL_GOODS") return "PHYSICAL";
  if (v === "INFOPRODUCT" || v === "STREAMER" || v === "SERVICE" || v === "REAL_ESTATE") return "DIGITAL";
  return payloadType ?? "DIGITAL"; // OTHER
}

async function ensureProductBelongsToCompany(companyId: string, productId: string) {
  const product = await prisma.product.findFirst({
    where: { id: productId, companyId },
  });

  if (!product) {
    throw new AppError("Producto no encontrado", 404);
  }

  return product;
}

// Limpia un array de mensajes adicionales (texto/media): trim y descarta vacíos.
// Compartido por la entrega (followupMessages) y la presentación (presentationFollowups).
function cleanFollowupList(
  items?: { message?: string; mediaUrl?: string; mediaType?: string }[],
) {
  return (items ?? [])
    .map((m) => ({
      message: (m.message ?? "").trim(),
      mediaUrl: (m.mediaUrl ?? "").trim(),
      mediaType: (m.mediaType ?? "").trim(),
    }))
    .filter((m) => m.message || m.mediaUrl);
}

async function safeUnlinkStorage(storagePath: string | null | undefined) {
  if (!storagePath) return;
  const normalized = storagePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!(normalized.startsWith("products/") || normalized.startsWith("private/products/")) || normalized.includes("..")) return;
  const absolute = path.resolve(process.cwd(), env.UPLOAD_DIR, normalized);
  try {
    await fs.unlink(absolute);
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      // eslint-disable-next-line no-console
      console.warn("[products] No se pudo eliminar archivo:", absolute, err?.message);
    }
  }
}

async function syncProductFiles(
  tx: Prisma.TransactionClient,
  productId: string,
  files: ProductPayload["files"],
) {
  const existing = await tx.productFile.findMany({ where: { productId } });
  const existingById = new Map(existing.map((f) => [f.id, f] as const));
  // Archivos a mover entre carpeta pública y privada según `privateDownload` (tras el upsert).
  const pendingMoves: { id: string; storagePath: string; toPrivate: boolean }[] = [];
  const incomingIds = new Set(files.filter((f) => f.id).map((f) => f.id as string));

  // Delete files no longer present
  const toRemove = existing.filter((f) => !incomingIds.has(f.id));
  if (toRemove.length) {
    await tx.productFile.deleteMany({
      where: { id: { in: toRemove.map((f) => f.id) } },
    });
    // physical removal happens after the transaction completes successfully (best effort)
    for (const f of toRemove) {
      await safeUnlinkStorage(f.storagePath);
    }
  }

  // Upsert each incoming
  for (const file of files) {
    const data = {
      type: file.type,
      url: file.url,
      storagePath: file.storagePath,
      originalName: file.originalName ?? "",
      extension: file.extension ?? "",
      mimeType: file.mimeType ?? "",
      size: file.size ?? 0,
      description: file.description ?? "",
      sortOrder: file.sortOrder ?? 0,
      showInPresentation: file.showInPresentation ?? true,
      sendByEmail: file.sendByEmail ?? false,
      privateDownload: file.privateDownload ?? false,
    } satisfies Prisma.ProductFileUncheckedUpdateInput;

    if (file.id && existingById.has(file.id)) {
      // El url/storagePath de un archivo ya guardado los decide el servidor (privado ↔ público),
      // nunca lo que mande el panel (puede traer un enlace firmado de vista previa).
      const prev = existingById.get(file.id)!;
      await tx.productFile.update({
        where: { id: file.id },
        data: { ...data, url: prev.url, storagePath: prev.storagePath },
      });
      pendingMoves.push({ id: file.id, storagePath: prev.storagePath, toPrivate: data.privateDownload });
    } else {
      const created = await tx.productFile.create({
        data: {
          productId,
          ...data,
        } as Prisma.ProductFileUncheckedCreateInput,
      });
      pendingMoves.push({ id: created.id, storagePath: created.storagePath, toPrivate: data.privateDownload });
    }
  }

  // Privado ↔ público: mover el archivo en disco y fijar url/storagePath canónicos.
  const moves = pendingMoves.filter((m) => m.storagePath && isPrivateStoragePath(m.storagePath) !== m.toPrivate);
  if (moves.length) {
    const product = await tx.product.findUnique({ where: { id: productId }, select: { companyId: true } });
    if (product) {
      for (const m of moves) {
        try {
          const rel = await moveProductFile(m.storagePath, product.companyId, m.toPrivate);
          if (!rel) continue;
          const base = env.PUBLIC_BASE_URL.replace(/\/$/, "");
          await tx.productFile.update({
            where: { id: m.id },
            data: { storagePath: rel, url: m.toPrivate ? privateDownloadUrl(m.id) : `${base}/uploads/${rel}` },
          });
        } catch (err) {
          console.warn(`[products] no se pudo mover archivo ${m.id}:`, err instanceof Error ? err.message : err);
        }
      }
    }
  }
}

const faqKey = (q: string) => q.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Ids de las preguntas frecuentes al guardar: cada una conserva el suyo. Vale el id que
 * llega (si es de este producto) o, si no llega (Copiloto, importaciones), el de la
 * pregunta existente con el mismo texto. Solo las preguntas nuevas estrenan id. Antes se
 * recreaban todas y la tienda «olvidaba» cuáles estaban ocultas (landing.faqHiddenIds). Puro.
 */
export function keepFaqIds<T extends { id?: string; question: string }>(
  existing: Array<{ id: string; question: string }>,
  incoming: T[],
  newId: () => string = randomUUID,
): Array<T & { id: string }> {
  const free = new Map(existing.map((f) => [f.id, f]));
  const out: Array<(T & { id: string }) | null> = incoming.map((item) => {
    if (item.id && free.has(item.id)) {
      free.delete(item.id);
      return { ...item, id: item.id };
    }
    return null;
  });
  incoming.forEach((item, i) => {
    if (out[i]) return;
    const match = [...free.values()].find((f) => faqKey(f.question) === faqKey(item.question));
    if (match) free.delete(match.id);
    out[i] = { ...item, id: match?.id ?? newId() };
  });
  return out as Array<T & { id: string }>;
}

async function writeProductGraph(tx: Prisma.TransactionClient, productId: string, payload: ProductPayload) {
  const prevFaqs = await tx.productFaq.findMany({ where: { productId }, select: { id: true, question: true } });
  await tx.productAlias.deleteMany({ where: { productId } });
  await tx.productBenefit.deleteMany({ where: { productId } });
  await tx.productInclude.deleteMany({ where: { productId } });
  await tx.productBonus.deleteMany({ where: { productId } });
  await tx.productFaq.deleteMany({ where: { productId } });
  await tx.productObjection.deleteMany({ where: { productId } });
  await tx.productVariant.deleteMany({ where: { productId } });
  // ProductFile is NOT wiped here; it uses a diff/upsert strategy below
  await syncProductFiles(tx, productId, payload.files);

  if (payload.aliases.length) {
    await tx.productAlias.createMany({
      data: payload.aliases.map((value) => ({ productId, value })),
    });
  }

  if (payload.benefits.length) {
    await tx.productBenefit.createMany({
      data: payload.benefits.map((item) => ({ productId, value: item.value, sortOrder: item.sortOrder })),
    });
  }

  if (payload.includes.length) {
    await tx.productInclude.createMany({
      data: payload.includes.map((item) => ({ productId, value: item.value, sortOrder: item.sortOrder })),
    });
  }

  if (payload.bonuses.length) {
    await tx.productBonus.createMany({
      data: payload.bonuses.map((item) => ({ productId, value: item.value, sortOrder: item.sortOrder })),
    });
  }

  if (payload.faqs.length) {
    await tx.productFaq.createMany({
      data: keepFaqIds(prevFaqs, payload.faqs).map((item) => ({ id: item.id, productId, question: item.question, answer: item.answer, sortOrder: item.sortOrder })),
    });
  }

  if (payload.objections.length) {
    await tx.productObjection.createMany({
      data: payload.objections.map((item) => ({ productId, question: item.question, answer: item.answer, sortOrder: item.sortOrder })),
    });
  }

  if (payload.variants.length) {
    await tx.productVariant.createMany({
      data: payload.variants.map((item) => ({
        productId,
        name: item.name,
        options: item.options,
        sortOrder: item.sortOrder,
      })),
    });
  }

  if (payload.files.length === 0) {
    // handled by syncProductFiles; nothing to do here
  }

  if (payload.digitalDelivery) {
    // Columnas no-nulas: default a "" si vienen vacías (borrador sin link).
    const dd = {
      link: payload.digitalDelivery.link ?? "",
      instructions: payload.digitalDelivery.instructions ?? "",
      assignmentMode: payload.digitalDelivery.assignmentMode ?? "STATIC",
      httpActionId: payload.digitalDelivery.assignmentMode === "HTTP_ACTION" ? (payload.digitalDelivery.httpActionId ?? null) : null,
      httpActionOptional: payload.digitalDelivery.assignmentMode === "HTTP_ACTION" && payload.digitalDelivery.httpActionOptional === true,
      // Videos pesados de Drive como video en el chat (apagado si no se envía).
      driveVideoAttach: payload.digitalDelivery.driveVideoAttach === true,
      driveClipSeconds: cleanClipSeconds(payload.digitalDelivery.driveClipSeconds),
      followupMessages: cleanFollowupList(payload.digitalDelivery.followupMessages),
      // Legacy single: el front ya no los envía → quedan en "".
      followupMessage: payload.digitalDelivery.followupMessage ?? "",
      followupMediaUrl: payload.digitalDelivery.followupMediaUrl ?? "",
      followupMediaType: payload.digitalDelivery.followupMediaType ?? "",
      crossSellProductId: payload.digitalDelivery.crossSellProductId ?? null,
      crossSellPitch: payload.digitalDelivery.crossSellPitch ?? "",
      crossSellPitchMediaUrl: payload.digitalDelivery.crossSellPitchMediaUrl ?? "",
      crossSellPitchMediaType: payload.digitalDelivery.crossSellPitchMediaType ?? "",
      emailEnabled: payload.digitalDelivery.emailEnabled ?? false,
      emailSubject: payload.digitalDelivery.emailSubject?.trim() || null,
      emailBody: payload.digitalDelivery.emailBody?.trim() || null,
      storeInviteEnabled: payload.digitalDelivery.storeInviteEnabled ?? false,
      storeInviteText: payload.digitalDelivery.storeInviteText?.trim() ?? "",
      onSaleCrmId: payload.digitalDelivery.onSaleCrmId ?? null,
      onSaleCrmColumnId: payload.digitalDelivery.onSaleCrmColumnId ?? null,
      onSaleTagIds: payload.digitalDelivery.onSaleTagIds ?? [],
      onSaleRemoveTagIds: payload.digitalDelivery.onSaleRemoveTagIds ?? [],
      onPresentationCrmId: payload.digitalDelivery.onPresentationCrmId ?? null,
      onPresentationCrmColumnId: payload.digitalDelivery.onPresentationCrmColumnId ?? null,
      onPresentationTagIds: payload.digitalDelivery.onPresentationTagIds ?? [],
      onPresentationRemoveTagIds: payload.digitalDelivery.onPresentationRemoveTagIds ?? [],
      onPaymentCrmId: payload.digitalDelivery.onPaymentCrmId ?? null,
      onPaymentCrmColumnId: payload.digitalDelivery.onPaymentCrmColumnId ?? null,
      onPaymentTagIds: payload.digitalDelivery.onPaymentTagIds ?? [],
      onPaymentRemoveTagIds: payload.digitalDelivery.onPaymentRemoveTagIds ?? [],
    };
    await tx.digitalDelivery.upsert({
      where: { productId },
      update: dd,
      create: { productId, ...dd },
    });
  } else {
    await tx.digitalDelivery.deleteMany({ where: { productId } });
  }

  if (payload.physicalDelivery) {
    await tx.physicalDelivery.upsert({
      where: { productId },
      update: payload.physicalDelivery,
      create: {
        productId,
        ...payload.physicalDelivery,
      },
    });
  } else {
    await tx.physicalDelivery.deleteMany({ where: { productId } });
  }
}

export async function listProducts(companyId: string) {
  const products = await prisma.product.findMany({
    where: { companyId },
    include: productRelations,
    orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }],
  });

  return products.map(mapAdminProduct);
}

export async function getProduct(companyId: string, productId: string) {
  await ensureProductBelongsToCompany(companyId, productId);

  const product = await prisma.product.findUnique({
    where: { id: productId },
    include: productRelations,
  });

  if (!product) {
    throw new AppError("Producto no encontrado", 404);
  }

  return mapAdminProduct(product);
}

export async function createProduct(companyId: string, payload: ProductPayload) {
  const groupConfig = await cleanProductGroupConfig(companyId, payload.whatsappGroupConfig);
  const productType = await resolveProductType(companyId, payload.productType);
  // Producto físico sin entrega propia (Copiloto, asistente, import): hereda la entrega
  // del negocio (Empresa → Entrega) para que el agente tenga costo/zonas desde el día 1.
  if (productType === "PHYSICAL" && !payload.physicalDelivery) {
    const company = await prisma.company.findUnique({ where: { id: companyId }, select: { vertical: true, deliveryConfig: true } });
    if (company?.vertical === "PHYSICAL_GOODS" || company?.vertical === "OTHER") {
      const d = (company.deliveryConfig ?? {}) as { cost?: string | null; time?: string | null; areas?: string[]; pickupAvailable?: boolean; requiresAddress?: boolean };
      payload = {
        ...payload,
        physicalDelivery: {
          requiresAddress: d.requiresAddress ?? true,
          deliveryCost: d.cost ?? null,
          deliveryTime: d.time ?? null,
          pickupAvailable: Boolean(d.pickupAvailable),
          deliveryAreas: Array.isArray(d.areas) ? d.areas : [],
        },
      };
    }
  }
  const product = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // El orden ya no se teclea: se auto-asigna al final (max + 1) salvo que venga explícito.
    let sortOrder = payload.sortOrder;
    if (sortOrder == null) {
      const last = await tx.product.aggregate({ where: { companyId }, _max: { sortOrder: true } });
      sortOrder = (last._max.sortOrder ?? -1) + 1;
    }
    const created = await tx.product.create({
      data: {
        companyId,
        slug: payload.slug,
        active: payload.active,
        showInCatalog: payload.showInCatalog ?? true,
        pauseHumanAfterSale: payload.pauseHumanAfterSale ?? false,
        productType,
        // trim: nombres con espacios al inicio/final rompen los matchers por nombre
        // (solo hacia adelante; los existentes no se tocan).
        name: payload.name.trim(),
        price: payload.price,
        regularPrice: payload.regularPrice ?? null,
        offerPrice: payload.offerPrice ?? null,
        offerStartsAt: payload.offerStartsAt ?? null,
        offerEndsAt: payload.offerEndsAt ?? null,
        stock: payload.stock ?? null,
        durationMin: payload.durationMin ?? null,
        slotCapacity: payload.slotCapacity ?? null,
        bookingLeadMinutes: payload.bookingLeadMinutes ?? null,
        bookingHorizonDays: payload.bookingHorizonDays ?? null,
        shortDescription: payload.shortDescription,
        fullDescription: payload.fullDescription ?? "",
        presentationMessage: payload.presentationMessage ?? null,
        presentationMessageMediaUrl: (payload.presentationMessageMediaUrl ?? "").trim(),
        presentationMessageMediaType: (payload.presentationMessageMediaType ?? "").trim(),
        presentationFollowups: cleanFollowupList(payload.presentationFollowups) as Prisma.InputJsonValue,
        // Sin el campo (panel viejo en caché) => se conserva el valor guardado / el default.
        ...(typeof payload.presentationClosesTurn === "boolean" ? { presentationClosesTurn: payload.presentationClosesTurn } : {}),
        deliveryMethod: payload.deliveryMethod ?? null,
        support: payload.support ?? null,
        attributes: payload.attributes == null ? Prisma.JsonNull : (payload.attributes as Prisma.InputJsonValue),
        category: payload.category ?? null,
        verticalData: payload.verticalData == null ? Prisma.JsonNull : (payload.verticalData as Prisma.InputJsonValue),
        reminderConfig: payload.reminderConfig == null ? Prisma.JsonNull : (payload.reminderConfig as Prisma.InputJsonValue),
        ...(groupConfig !== undefined ? { whatsappGroupConfig: groupConfig ?? Prisma.JsonNull } : {}),
        sortOrder,
      },
    });

    await writeProductGraph(tx, created.id, payload);

    return tx.product.findUniqueOrThrow({
      where: { id: created.id },
      include: productRelations,
    });
  });

  return mapAdminProduct(product);
}

export async function updateProduct(companyId: string, productId: string, payload: ProductPayload) {
  // undefined = el cliente no envió el campo (panel viejo, import): no se toca.
  const groupConfig = await cleanProductGroupConfig(companyId, payload.whatsappGroupConfig);
  await ensureProductBelongsToCompany(companyId, productId);
  const productType = await resolveProductType(companyId, payload.productType);

  const product = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.product.update({
      where: { id: productId },
      data: {
        slug: payload.slug,
        active: payload.active,
        showInCatalog: payload.showInCatalog ?? true,
        pauseHumanAfterSale: payload.pauseHumanAfterSale ?? false,
        productType,
        // trim: nombres con espacios al inicio/final rompen los matchers por nombre
        // (solo hacia adelante; los existentes no se tocan).
        name: payload.name.trim(),
        price: payload.price,
        regularPrice: payload.regularPrice ?? null,
        offerPrice: payload.offerPrice ?? null,
        offerStartsAt: payload.offerStartsAt ?? null,
        offerEndsAt: payload.offerEndsAt ?? null,
        stock: payload.stock ?? null,
        durationMin: payload.durationMin ?? null,
        slotCapacity: payload.slotCapacity ?? null,
        bookingLeadMinutes: payload.bookingLeadMinutes ?? null,
        bookingHorizonDays: payload.bookingHorizonDays ?? null,
        shortDescription: payload.shortDescription,
        fullDescription: payload.fullDescription ?? "",
        presentationMessage: payload.presentationMessage ?? null,
        presentationMessageMediaUrl: (payload.presentationMessageMediaUrl ?? "").trim(),
        presentationMessageMediaType: (payload.presentationMessageMediaType ?? "").trim(),
        presentationFollowups: cleanFollowupList(payload.presentationFollowups) as Prisma.InputJsonValue,
        // Sin el campo (panel viejo en caché) => se conserva el valor guardado / el default.
        ...(typeof payload.presentationClosesTurn === "boolean" ? { presentationClosesTurn: payload.presentationClosesTurn } : {}),
        deliveryMethod: payload.deliveryMethod ?? null,
        support: payload.support ?? null,
        attributes: payload.attributes == null ? Prisma.JsonNull : (payload.attributes as Prisma.InputJsonValue),
        category: payload.category ?? null,
        verticalData: payload.verticalData == null ? Prisma.JsonNull : (payload.verticalData as Prisma.InputJsonValue),
        reminderConfig: payload.reminderConfig == null ? Prisma.JsonNull : (payload.reminderConfig as Prisma.InputJsonValue),
        ...(groupConfig !== undefined ? { whatsappGroupConfig: groupConfig ?? Prisma.JsonNull } : {}),
        // El orden se gestiona desde la lista (drag); no se pisa al editar si no viene.
        ...(payload.sortOrder != null ? { sortOrder: payload.sortOrder } : {}),
      },
    });

    await writeProductGraph(tx, productId, payload);

    return tx.product.findUniqueOrThrow({
      where: { id: productId },
      include: productRelations,
    });
  });

  return mapAdminProduct(product);
}

export async function deleteProduct(companyId: string, productId: string) {
  await ensureProductBelongsToCompany(companyId, productId);
  await prisma.product.delete({ where: { id: productId } });
  return { success: true };
}

/** Reordena los productos: sortOrder = posición en `ids`. Valida pertenencia. */
export async function reorderProducts(companyId: string, ids: string[]) {
  if (!ids.length) return { success: true };
  const owned = await prisma.product.findMany({
    where: { id: { in: ids }, companyId },
    select: { id: true },
  });
  const ownedIds = new Set(owned.map((p) => p.id));
  const valid = ids.filter((id) => ownedIds.has(id));
  await prisma.$transaction(
    valid.map((id, index) =>
      prisma.product.update({ where: { id }, data: { sortOrder: index } }),
    ),
  );
  return { success: true };
}

export async function toggleProductActive(companyId: string, productId: string) {
  await ensureProductBelongsToCompany(companyId, productId);
  const current = await prisma.product.findUniqueOrThrow({ where: { id: productId } });
  const updated = await prisma.product.update({
    where: { id: productId },
    data: { active: !current.active },
  });
  return { id: updated.id, active: updated.active };
}

export async function toggleProductShowInCatalog(companyId: string, productId: string) {
  await ensureProductBelongsToCompany(companyId, productId);
  const current = await prisma.product.findUniqueOrThrow({ where: { id: productId } });
  const updated = await prisma.product.update({
    where: { id: productId },
    data: { showInCatalog: !current.showInCatalog },
  });
  return { id: updated.id, showInCatalog: updated.showInCatalog };
}

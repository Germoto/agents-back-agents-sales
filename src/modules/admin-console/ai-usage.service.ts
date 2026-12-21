/**
 * Consola de superadmin: consumo de IA agrupado por día, negocio, tipo de llamada
 * y modelo. Solo lectura sobre la tabla AiUsage (ver lib/ai-usage).
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { estimateAiCostUsd } from "../../lib/ai-providers";

/** Los días se cortan en la hora de Lima (la de la consola). */
const TZ = "America/Lima";
const MAX_RANGE_DAYS = 92;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface AiUsageRow {
  day: string;
  companyId: string;
  companyName: string;
  purpose: string;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Llamadas cuyo texto de entrada pasó de 100 mil tokens (tramo caro en algunos modelos). */
  over100k: number;
  /** null = no hay precio verificado para ese modelo. */
  costUsd: number | null;
}

type RawRow = {
  day: string;
  companyId: string;
  companyName: string;
  purpose: string;
  model: string;
  over: boolean;
  calls: bigint;
  inputTokens: bigint;
  outputTokens: bigint;
  cacheReadTokens: bigint;
  cacheWriteTokens: bigint;
};

function limaToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export async function getAiUsage(query: { from?: string; to?: string; companyId?: string }) {
  const to = query.to && DAY.test(query.to) ? query.to : limaToday();
  const from = query.from && DAY.test(query.from) ? query.from : addDays(to, -6);
  if (from > to) throw new AppError("El rango de fechas no es válido", 400);
  if (addDays(from, MAX_RANGE_DAYS) < to) throw new AppError(`El rango máximo es de ${MAX_RANGE_DAYS} días`, 400);
  const companyId = query.companyId && /^[0-9a-f-]{36}$/i.test(query.companyId) ? query.companyId : null;

  const raw = await prisma.$queryRaw<RawRow[]>(Prisma.sql`
    SELECT to_char(u."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${TZ}, 'YYYY-MM-DD') AS "day",
           u."companyId"::text AS "companyId",
           c."name" AS "companyName",
           u."purpose" AS "purpose",
           u."model" AS "model",
           (u."inputTokens" + u."cacheReadTokens" + u."cacheWriteTokens") > 100000 AS "over",
           COUNT(*) AS "calls",
           SUM(u."inputTokens") AS "inputTokens",
           SUM(u."outputTokens") AS "outputTokens",
           SUM(u."cacheReadTokens") AS "cacheReadTokens",
           SUM(u."cacheWriteTokens") AS "cacheWriteTokens"
    FROM "AiUsage" u
    JOIN "Company" c ON c."id" = u."companyId"
    WHERE u."createdAt" >= ((${from}::date::timestamp AT TIME ZONE ${TZ}) AT TIME ZONE 'UTC')
      AND u."createdAt" < (((${to}::date + 1)::timestamp AT TIME ZONE ${TZ}) AT TIME ZONE 'UTC')
      ${companyId ? Prisma.sql`AND u."companyId" = ${companyId}::uuid` : Prisma.empty}
    GROUP BY 1, 2, 3, 4, 5, 6
    ORDER BY 1 DESC, 3 ASC
  `);

  // El tramo (más o menos de 100 mil) cambia el precio: se cobra por separado y luego se junta.
  const merged = new Map<string, AiUsageRow>();
  for (const r of raw) {
    const tokens = {
      inputTokens: Number(r.inputTokens),
      outputTokens: Number(r.outputTokens),
      cacheReadTokens: Number(r.cacheReadTokens),
      cacheWriteTokens: Number(r.cacheWriteTokens),
    };
    const calls = Number(r.calls);
    const cost = estimateAiCostUsd(r.model, tokens, r.over);
    const key = `${r.day}|${r.companyId}|${r.purpose}|${r.model}`;
    const cur = merged.get(key);
    if (!cur) {
      merged.set(key, {
        day: r.day,
        companyId: r.companyId,
        companyName: r.companyName,
        purpose: r.purpose,
        model: r.model,
        calls,
        ...tokens,
        over100k: r.over ? calls : 0,
        costUsd: cost,
      });
      continue;
    }
    cur.calls += calls;
    cur.inputTokens += tokens.inputTokens;
    cur.outputTokens += tokens.outputTokens;
    cur.cacheReadTokens += tokens.cacheReadTokens;
    cur.cacheWriteTokens += tokens.cacheWriteTokens;
    if (r.over) cur.over100k += calls;
    cur.costUsd = cur.costUsd === null || cost === null ? null : cur.costUsd + cost;
  }

  const companies = await prisma.company.findMany({
    where: { aiUsage: { some: {} } },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });

  return { from, to, rows: [...merged.values()], companies };
}

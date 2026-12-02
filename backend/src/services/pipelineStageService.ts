import prisma from '../utils/prisma';
import { Prisma } from '@prisma/client';

export const DEFAULT_PIPELINE_STAGES = [
  { name: 'New', orderIndex: 0, color: '#3B82F6', isDefault: true },
  { name: 'Not Connected', orderIndex: 1, color: '#64748B', isDefault: false },
  { name: 'Contacted', orderIndex: 2, color: '#EAB308', isDefault: false },
  { name: 'Qualified', orderIndex: 3, color: '#F97316', isDefault: false },
  { name: 'Proposal Sent', orderIndex: 4, color: '#A855F7', isDefault: false },
  { name: 'Negotiation', orderIndex: 5, color: '#14B8A6', isDefault: false },
  { name: 'Won', orderIndex: 6, color: '#22C55E', isDefault: false },
  { name: 'Lost', orderIndex: 7, color: '#EF4444', isDefault: false },
];

/**
 * Ensures all required default pipeline stages (including "Not Connected") exist in the database
 * and maintains consistent orderIndex values without losing or resetting any existing stage IDs or leads.
 */
export async function ensurePipelineStages(tx?: Prisma.TransactionClient): Promise<void> {
  const db = tx || prisma;

  const existingStages = await db.salesPipelineStage.findMany({
    orderBy: { orderIndex: 'asc' }
  });

  const existingMap = new Map(existingStages.map(s => [s.name.toLowerCase().trim(), s]));

  for (const stageDef of DEFAULT_PIPELINE_STAGES) {
    const existing = existingMap.get(stageDef.name.toLowerCase());
    if (!existing) {
      await db.salesPipelineStage.create({
        data: {
          name: stageDef.name,
          orderIndex: stageDef.orderIndex,
          color: stageDef.color,
          isDefault: stageDef.isDefault
        }
      });
    } else if (existing.orderIndex !== stageDef.orderIndex) {
      await db.salesPipelineStage.update({
        where: { id: existing.id },
        data: { orderIndex: stageDef.orderIndex }
      });
    }
  }
}

/**
 * Resolves a valid pipeline stage ID.
 * If stageIdOrName is provided:
 *   - Checks if it's an existing stage ID or unique stage name.
 *   - If valid, returns that stage's ID.
 * If not provided or invalid:
 *   - Resolves the configured default stage (isDefault: true) or the stage named 'New',
 *     or the first stage by orderIndex.
 */
export async function resolveDefaultPipelineStageId(
  stageIdOrName?: string | null,
  tx?: Prisma.TransactionClient
): Promise<string> {
  const db = tx || prisma;

  if (stageIdOrName && typeof stageIdOrName === 'string') {
    const trimmed = stageIdOrName.trim();
    if (trimmed) {
      // 1. Check by ID
      const byId = await db.salesPipelineStage.findUnique({
        where: { id: trimmed }
      });
      if (byId) return byId.id;

      // 2. Check by name (case-insensitive search)
      let byName = await db.salesPipelineStage.findFirst({
        where: {
          name: { equals: trimmed, mode: 'insensitive' }
        }
      });
      if (byName) return byName.id;

      // If requested stage is a known default stage (such as 'Not Connected') that hasn't been seeded yet, ensure stages
      if (DEFAULT_PIPELINE_STAGES.some(s => s.name.toLowerCase() === trimmed.toLowerCase())) {
        await ensurePipelineStages(db);
        byName = await db.salesPipelineStage.findFirst({
          where: {
            name: { equals: trimmed, mode: 'insensitive' }
          }
        });
        if (byName) return byName.id;
      }
    }
  }

  // Fallback 1: Stage marked isDefault: true
  const defaultStage = await db.salesPipelineStage.findFirst({
    where: { isDefault: true }
  });
  if (defaultStage) return defaultStage.id;

  // Fallback 2: Stage named 'New'
  const newStage = await db.salesPipelineStage.findFirst({
    where: { name: { equals: 'New', mode: 'insensitive' } }
  });
  if (newStage) return newStage.id;

  // Fallback 3: First available stage by orderIndex
  const firstStage = await db.salesPipelineStage.findFirst({
    orderBy: { orderIndex: 'asc' }
  });
  if (firstStage) return firstStage.id;

  throw new Error('No SalesPipelineStage configured in database');
}

/**
 * Repairs all existing Sales Leads where pipelineStageId is NULL or invalid.
 */
export async function repairOrphanedSalesLeads(tx?: Prisma.TransactionClient): Promise<{
  repairedCount: number;
  repairedLeadIds: string[];
}> {
  const db = tx || prisma;

  const defaultStageId = await resolveDefaultPipelineStageId(null, db);
  const allStages = await db.salesPipelineStage.findMany({ select: { id: true } });
  const validStageIds = allStages.map(s => s.id);

  // Find all leads with null or invalid stage
  const allLeads = await db.salesLead.findMany({
    select: { id: true, pipelineStageId: true }
  });

  const orphanedIds = allLeads
    .filter(l => !l.pipelineStageId || !validStageIds.includes(l.pipelineStageId))
    .map(l => l.id);

  if (orphanedIds.length > 0) {
    await db.salesLead.updateMany({
      where: { id: { in: orphanedIds } },
      data: { pipelineStageId: defaultStageId }
    });
  }

  return {
    repairedCount: orphanedIds.length,
    repairedLeadIds: orphanedIds
  };
}


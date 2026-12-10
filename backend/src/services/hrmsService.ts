import { Prisma } from '@prisma/client';
import { EMPLOYMENT_ID_SEQUENCE_KEY, formatEmploymentId } from '../utils/hrmsRules';

/**
 * Allocates the next Employment ID (UTC-EMP-0001, UTC-EMP-0002, ...) inside the caller's transaction.
 *
 * The single INSERT ... ON CONFLICT DO UPDATE takes a row lock on the counter, so concurrent joins
 * are serialised and never receive the same number. The counter never goes below the highest
 * UTC-EMP-#### already present in "Employee", so IDs created by other means are not reused.
 * If the surrounding transaction rolls back, the increment rolls back with it.
 */
export async function allocateEmploymentId(tx: Prisma.TransactionClient): Promise<string> {
  const rows = await tx.$queryRaw<Array<{ lastValue: number }>>`
    INSERT INTO "HrSequence" ("key", "lastValue", "updatedAt")
    VALUES (
      ${EMPLOYMENT_ID_SEQUENCE_KEY},
      (SELECT COALESCE(MAX(CAST(SUBSTRING("employeeId" FROM '^UTC-EMP-([0-9]+)$') AS INTEGER)), 0) FROM "Employee") + 1,
      NOW()
    )
    ON CONFLICT ("key") DO UPDATE SET
      "lastValue" = GREATEST(
        "HrSequence"."lastValue",
        (SELECT COALESCE(MAX(CAST(SUBSTRING("employeeId" FROM '^UTC-EMP-([0-9]+)$') AS INTEGER)), 0) FROM "Employee")
      ) + 1,
      "updatedAt" = NOW()
    RETURNING "lastValue"
  `;
  const value = Number(rows[0]?.lastValue);
  return formatEmploymentId(value);
}

/** Preview of the next Employment ID without reserving it (the real one is allocated on save). */
export async function peekNextEmploymentId(db: Prisma.TransactionClient): Promise<string> {
  const rows = await db.$queryRaw<Array<{ next: number }>>`
    SELECT GREATEST(
      COALESCE((SELECT "lastValue" FROM "HrSequence" WHERE "key" = ${EMPLOYMENT_ID_SEQUENCE_KEY}), 0),
      (SELECT COALESCE(MAX(CAST(SUBSTRING("employeeId" FROM '^UTC-EMP-([0-9]+)$') AS INTEGER)), 0) FROM "Employee")
    ) + 1 AS "next"
  `;
  return formatEmploymentId(Number(rows[0]?.next));
}

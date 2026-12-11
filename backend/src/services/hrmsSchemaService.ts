/**
 * HRMS database schema guard.
 *
 * The HRMS onboarding module (migration 20261210_add_hrms_onboarding) needs the EmployeeOnboarding,
 * EmployeeDriveDocument, EmploymentContract and HrSequence tables. The deployment pipeline only runs
 * `prisma generate && tsc` and never applies migrations, so on an existing database those tables were never
 * created and every HRMS query failed with Prisma P2021 ("table does not exist").
 *
 * On startup this checks whether the HRMS tables exist and, only if any are missing, applies that same
 * migration file. The migration is additive and idempotent (CREATE ... IF NOT EXISTS, and
 * ALTER COLUMN "userId" DROP NOT NULL, which is a no-op when already nullable): it never drops a table and
 * never changes or deletes an existing row. It runs in one transaction, so a failure leaves nothing half-applied.
 */
import fs from 'fs';
import path from 'path';
import { Prisma } from '@prisma/client';
import prisma from '../utils/prisma';

export const HRMS_MIGRATION_NAME = '20261210_add_hrms_onboarding';
export const HRMS_REQUIRED_TABLES = ['HrSequence', 'EmployeeOnboarding', 'EmployeeDriveDocument', 'EmploymentContract'] as const;

export type HrmsSchemaState = 'UNKNOWN' | 'READY' | 'APPLIED' | 'FAILED';

let state: HrmsSchemaState = 'UNKNOWN';
let lastError: string | null = null;
let inFlight: Promise<HrmsSchemaState> | null = null;

export function getHrmsSchemaStatus(): { state: HrmsSchemaState; error: string | null } {
  return { state, error: lastError };
}

/** Locate the migration file both from src/ (tsx) and dist/ (compiled, Docker WORKDIR /app). */
export function resolveHrmsMigrationPath(): string | null {
  const candidates = [
    path.resolve(__dirname, '../../prisma/migrations', HRMS_MIGRATION_NAME, 'migration.sql'),
    path.resolve(process.cwd(), 'prisma/migrations', HRMS_MIGRATION_NAME, 'migration.sql'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

/**
 * Split the migration into single statements (the file has no procedural blocks or semicolons in literals).
 * Line comments are removed first because they may contain semicolons; CRLF is normalized so that works on
 * files checked out with Windows line endings.
 */
export function splitSqlStatements(sql: string): string[] {
  return sql
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function findMissingHrmsTables(): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ table_name: string }>>`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_name IN (${Prisma.join([...HRMS_REQUIRED_TABLES])})
  `;
  const present = new Set(rows.map((r) => r.table_name));
  return HRMS_REQUIRED_TABLES.filter((t) => !present.has(t));
}

async function run(): Promise<HrmsSchemaState> {
  try {
    const missing = await findMissingHrmsTables();
    if (missing.length === 0) {
      state = 'READY';
      lastError = null;
      return state;
    }

    const migrationPath = resolveHrmsMigrationPath();
    if (!migrationPath) {
      throw new Error(`Migration file for ${HRMS_MIGRATION_NAME} was not found in the deployment`);
    }
    const statements = splitSqlStatements(fs.readFileSync(migrationPath, 'utf8'));
    console.log(`🛠️ HRMS tables missing (${missing.join(', ')}); applying ${HRMS_MIGRATION_NAME} (${statements.length} idempotent statements)...`);

    await prisma.$transaction(async (tx) => {
      for (const statement of statements) {
        await tx.$executeRawUnsafe(statement);
      }
    }, { timeout: 60000 });

    const stillMissing = await findMissingHrmsTables();
    if (stillMissing.length) throw new Error(`Tables still missing after migration: ${stillMissing.join(', ')}`);

    state = 'APPLIED';
    lastError = null;
    console.log(`✅ HRMS schema ready (${HRMS_MIGRATION_NAME} applied).`);
    return state;
  } catch (err: any) {
    state = 'FAILED';
    lastError = err?.message ? String(err.message).slice(0, 300) : String(err);
    console.error(`❌ HRMS schema check failed: ${lastError}`);
    return state;
  }
}

/**
 * Ensure the HRMS tables exist. Concurrent callers share one run; once READY/APPLIED it is not re-run.
 * A FAILED run is retried on the next call (e.g. the database was briefly unreachable at boot).
 */
export function ensureHrmsSchema(): Promise<HrmsSchemaState> {
  if (state === 'READY' || state === 'APPLIED') return Promise.resolve(state);
  if (!inFlight) {
    inFlight = run().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

/** Prisma "table does not exist" error, i.e. the HRMS schema is not installed. */
export function isMissingTableError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2021' || error.code === 'P2022');
}

/**
 * HRMS dashboard / schema-guard integration test against a DISPOSABLE local PostgreSQL database that has the
 * schema from BEFORE the HRMS migration (the state production was in when the dashboard failed):
 *
 *   git show 966999f:backend/prisma/schema.prisma > /tmp/pre_hrms.prisma
 *   DATABASE_URL=postgresql://test@127.0.0.1:55439/hrms_prev npx prisma db push --schema /tmp/pre_hrms.prisma --skip-generate
 *   DATABASE_URL=postgresql://test@127.0.0.1:55439/hrms_prev npx tsx tests/hrmsDashboardSchema.integration.test.ts
 *
 * Refuses to run unless DATABASE_URL points at 127.0.0.1 / localhost.
 */
import assert from 'assert';

const dbUrl = process.env.DATABASE_URL || '';
if (!/^postgres(ql)?:\/\/[^@]*@(127\.0\.0\.1|localhost)(:\d+)?\//.test(dbUrl) || /neon\.tech|render\.com|amazonaws/i.test(dbUrl)) {
  console.error('Refusing to run: DATABASE_URL must point at a disposable local database (127.0.0.1 / localhost).');
  process.exit(1);
}

import express from 'express';
import type { AddressInfo } from 'net';
import prisma from '../src/utils/prisma';
import hrmsRoutes from '../src/routes/hrmsRoutes';
import { getHrmsDashboard } from '../src/controllers/hrmsController';
import { generateAccessToken } from '../src/utils/jwt.utils';
import {
  findMissingHrmsTables,
  getHrmsSchemaStatus,
  resolveHrmsMigrationPath,
  splitSqlStatements,
} from '../src/services/hrmsSchemaService';
import fs from 'fs';

const TAG = `dash${Date.now()}`;
let passed = 0;
let base = '';

async function step(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`  FAIL ${name}`);
    throw err;
  }
}

async function call(token: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api/hrms${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
}

async function makeUser(roleName: string, perms: string[]) {
  const permRecords = [];
  for (const p of perms) {
    const [mod, action] = p.split(':');
    permRecords.push(await prisma.permission.upsert({ where: { name: p }, update: {}, create: { name: p, module: mod, action } }));
  }
  const role = await prisma.role.upsert({
    where: { name: roleName },
    update: {},
    create: { name: roleName, permissions: { connect: permRecords.map((p) => ({ id: p.id })) } },
  });
  const email = `${TAG}-${roleName.replace(/\W+/g, '').toLowerCase()}@utc.test`;
  const user = await prisma.user.create({ data: { email, passwordHash: 'not-a-real-hash', roleId: role.id } });
  return { user, token: generateAccessToken({ userId: user.id, email, roleId: role.id, roleName }) };
}

function mockRes() {
  const out: { status: number; body: any } = { status: 200, body: null };
  const res: any = {
    status(code: number) { out.status = code; return this; },
    json(payload: any) { out.body = payload; return this; },
    setHeader() { return this; },
  };
  return { res, out };
}

async function run() {
  console.log('HRMS dashboard schema-guard integration test');

  const admin = await makeUser('Admin', []);
  const hrViewer = await makeUser(`${TAG} HR Viewer`, ['hr:view']);
  const salesRep = await makeUser(`${TAG} Sales Rep`, ['sales_crm:view']);

  // A pre-existing employee created before HRMS existed (Employee.userId was NOT NULL then)
  const legacy = await prisma.employee.create({
    data: { userId: admin.user.id, employeeId: `${TAG}-L1`, firstName: 'Legacy', lastName: 'Staff', joiningDate: new Date() },
  });

  await step('reproduces the original failure: HRMS tables are missing on a pre-HRMS database', async () => {
    assert.deepStrictEqual(await findMissingHrmsTables(), ['HrSequence', 'EmployeeOnboarding', 'EmployeeDriveDocument', 'EmploymentContract']);
    await assert.rejects(() => prisma.employeeOnboarding.count(), (e: any) => e?.code === 'P2021');
  });

  await step('dashboard without the guard now answers 503 HRMS_SCHEMA_MISSING (was a generic 500)', async () => {
    const { res, out } = mockRes();
    await getHrmsDashboard({} as any, res);
    assert.strictEqual(out.status, 503);
    assert.strictEqual(out.body.code, 'HRMS_SCHEMA_MISSING');
  });

  const app = express();
  app.use(express.json());
  app.use('/api/hrms', hrmsRoutes);
  const server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    await step('authorized HR user: first request installs the HRMS tables and the dashboard loads', async () => {
      const r = await call(hrViewer.token, 'GET', '/dashboard');
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(getHrmsSchemaStatus().state, 'APPLIED');
      assert.deepStrictEqual(await findMissingHrmsTables(), []);
      const t = r.body.data.totals;
      assert.strictEqual(t.totalEmployees, 1);
      assert.strictEqual(t.activeEmployees, 1);
      assert.strictEqual(t.joinedThisMonth, 1);
      assert.strictEqual(t.onboardingInProgress, 0);
      assert.strictEqual(t.withoutSystemUser, 0);
      assert.strictEqual(t.employeesWithoutContract, 1);
      assert.strictEqual(r.body.data.recentJoiners[0].id, legacy.id);
      assert.strictEqual(r.body.data.recentJoiners[0].hasSystemUser, true);
    });

    await step('existing employee rows are untouched by the migration', async () => {
      const after = await prisma.employee.findUnique({ where: { id: legacy.id } });
      assert.ok(after);
      assert.strictEqual(after!.userId, admin.user.id);
      assert.strictEqual(after!.employeeId, `${TAG}-L1`);
      assert.strictEqual(after!.updatedAt.getTime(), legacy.updatedAt.getTime());
    });

    await step('role-based access: no hr:view -> 403, Admin -> 200', async () => {
      const denied = await call(salesRep.token, 'GET', '/dashboard');
      assert.strictEqual(denied.status, 403);
      const ok = await call(admin.token, 'GET', '/dashboard');
      assert.strictEqual(ok.status, 200);
    });

    let joinedId = '';
    await step('joining a new employee is reflected in onboarding statistics', async () => {
      const join = await call(admin.token, 'POST', '/employees', {
        firstName: 'New', lastName: 'Joiner', joiningDate: new Date().toISOString().slice(0, 10), employmentType: 'FULL_TIME',
      });
      assert.ok(join.status === 201 || join.status === 200, JSON.stringify(join.body));
      joinedId = join.body.data.id;
      const r = await call(hrViewer.token, 'GET', '/dashboard');
      const t = r.body.data.totals;
      assert.strictEqual(t.totalEmployees, 2);
      assert.strictEqual(t.onboardingInProgress, 1);
      assert.strictEqual(t.withoutSystemUser, 1);
      assert.strictEqual(t.employeesWithoutContract, 2);
      const joiner = r.body.data.recentJoiners.find((e: any) => e.id === joinedId);
      assert.strictEqual(joiner.onboarding.onboardingStatus, 'IN_PROGRESS');
      assert.strictEqual(joiner.hasSystemUser, false);
    });

    await step('"Contracts Ending in 30 Days" counts all contracts, not just the 10 listed', async () => {
      const soon = new Date(Date.now() + 10 * 24 * 3600 * 1000);
      for (let v = 1; v <= 12; v++) {
        await prisma.employmentContract.create({
          data: {
            employeeId: joinedId, version: v, contractType: 'FIXED_TERM', startDate: new Date(), endDate: soon,
            driveUrl: `https://drive.google.com/file/d/1Contract${String(v).padStart(20, '0')}/view`, remarks: 'test',
          },
        });
      }
      const r = await call(hrViewer.token, 'GET', '/dashboard');
      assert.strictEqual(r.body.data.totals.contractsExpiringSoon, 12);
      assert.strictEqual(r.body.data.contractsExpiringSoon.length, 10);
      assert.strictEqual(r.body.data.totals.employeesWithoutContract, 1);
    });

    await step('migration is idempotent: re-applying it on the migrated database changes nothing', async () => {
      const before = await prisma.employee.count();
      const statements = splitSqlStatements(fs.readFileSync(resolveHrmsMigrationPath()!, 'utf8'));
      await prisma.$transaction(async (tx) => {
        for (const s of statements) await tx.$executeRawUnsafe(s);
      });
      assert.strictEqual(await prisma.employee.count(), before);
      assert.strictEqual(await prisma.employmentContract.count({ where: { employeeId: joinedId } }), 12);
    });
  } finally {
    server.close();
    await prisma.$disconnect();
  }

  console.log(`\nAll ${passed} HRMS dashboard schema-guard tests passed.`);
}

run().catch(async (err) => {
  console.error('❌ Test failed:', err);
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});

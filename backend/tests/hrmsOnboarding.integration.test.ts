/**
 * HRMS onboarding integration test: real HTTP calls against a DISPOSABLE local PostgreSQL database.
 *
 * Refuses to run unless DATABASE_URL points at 127.0.0.1 / localhost. It writes and deletes rows,
 * so never point it at a shared or production database. Example (throwaway cluster on port 55439):
 *   DATABASE_URL="postgresql://test@127.0.0.1:55439/hrms_test" npx tsx tests/hrmsOnboarding.integration.test.ts
 * The database must already have the schema (prisma db push, or the old schema + the HRMS migration).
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
import { generateAccessToken } from '../src/utils/jwt.utils';
import { getEligibleSalesExecutives } from '../src/services/leadAssignmentService';

const TAG = `itest${Date.now()}`;
const DRIVE = (n: number) => `https://drive.google.com/file/d/1TestFileId${String(n).padStart(12, '0')}/view`;
let passed = 0;
let base = '';

async function call(token: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api/hrms${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as any;
  return { status: res.status, body: json };
}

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

async function makeRole(name: string, perms: string[]) {
  const permRecords = [];
  for (const p of perms) {
    const [mod, action] = p.split(':');
    permRecords.push(await prisma.permission.upsert({ where: { name: p }, update: {}, create: { name: p, module: mod, action } }));
  }
  return prisma.role.upsert({
    where: { name },
    update: { permissions: { set: permRecords.map(p => ({ id: p.id })) } },
    create: { name, permissions: { connect: permRecords.map(p => ({ id: p.id })) } },
  });
}

async function makeUser(email: string, roleId: string, roleName: string) {
  const user = await prisma.user.create({ data: { email, passwordHash: 'not-a-real-hash', roleId } });
  return { user, token: generateAccessToken({ userId: user.id, email, roleId, roleName }) };
}

async function main() {
  const app = express();
  app.use(express.json());
  app.use('/api/hrms', hrmsRoutes);
  const server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const hrPerms = ['hr:view', 'employees:view', 'employees:create', 'employees:edit', 'employees:approve', 'employees:delete', 'user_management:create'];
  const ceoRole = await makeRole(`CEO / Super Admin`, []);
  const adminRole = await makeRole('Admin', []);
  const hrRole = await makeRole('HR Manager', hrPerms);
  const salesRole = await makeRole('Sales Executive', ['sales_crm:view']);

  const ceo = await makeUser(`${TAG}-ceo@utc.test`, ceoRole.id, ceoRole.name);
  const hr = await makeUser(`${TAG}-hr@utc.test`, hrRole.id, hrRole.name);
  const sales = await makeUser(`${TAG}-sales@utc.test`, salesRole.id, salesRole.name);
  const orphan = await prisma.user.create({ data: { email: `${TAG}-orphan@utc.test`, passwordHash: 'x', roleId: salesRole.id } });

  const dept = await prisma.department.create({ data: { name: `${TAG} Sales` } });
  const otherDept = await prisma.department.create({ data: { name: `${TAG} Ops` } });
  const desig = await prisma.designation.create({ data: { name: 'Sales Executive', departmentId: dept.id } });

  const startMax = await prisma.$queryRaw<{ m: number }[]>`
    SELECT COALESCE(MAX(CAST(SUBSTRING("employeeId" FROM '^UTC-EMP-([0-9]+)$') AS INTEGER)), 0) AS m FROM "Employee"`;
  const seqRow = await prisma.hrSequence.findUnique({ where: { key: 'EMPLOYMENT_ID' } });
  const expectedFirst = Math.max(Number(startMax[0].m), seqRow?.lastValue ?? 0) + 1;

  let employeeId = '';

  await step('RBAC: users without HR permissions are refused (403)', async () => {
    assert.strictEqual((await call(sales.token, 'GET', '/employees')).status, 403);
    assert.strictEqual((await call(sales.token, 'GET', '/dashboard')).status, 403);
    assert.strictEqual((await call(sales.token, 'POST', '/employees', { firstName: 'X', lastName: 'Y', joiningDate: '2026-12-01' })).status, 403);
    const anon = await fetch(`${base}/api/hrms/employees`);
    assert.strictEqual(anon.status, 401);
  });

  await step('next-id preview matches the next number and does not reserve it', async () => {
    const a = await call(hr.token, 'GET', '/employees/next-id');
    const b = await call(hr.token, 'GET', '/employees/next-id');
    assert.strictEqual(a.status, 200);
    assert.strictEqual(a.body.data.employmentId, `UTC-EMP-${String(expectedFirst).padStart(4, '0')}`);
    assert.strictEqual(b.body.data.employmentId, a.body.data.employmentId);
  });

  await step('joining validates department/designation consistency', async () => {
    const r = await call(hr.token, 'POST', '/employees', {
      firstName: 'Bad', lastName: 'Combo', joiningDate: '2026-12-01', departmentId: otherDept.id, designationId: desig.id,
    });
    assert.strictEqual(r.status, 400);
    assert.match(r.body.message, /does not belong/);
  });

  await step('joining creates an employee without a login and an auto Employment ID', async () => {
    const r = await call(hr.token, 'POST', '/employees', {
      firstName: 'Asha', lastName: 'Nair', joiningDate: '2026-12-01', personalEmail: `${TAG}-asha@mail.test`,
      phone: '+91 98765 43210', departmentId: dept.id, designationId: desig.id, employmentType: 'FULL_TIME',
      emergencyContactName: 'Ravi', emergencyContactPhone: '9876500000', workLocation: 'Kochi',
    });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.data.employeeId, `UTC-EMP-${String(expectedFirst).padStart(4, '0')}`);
    employeeId = r.body.data.id;
    const row = await prisma.employee.findUnique({ where: { id: employeeId }, include: { onboarding: true } });
    assert.strictEqual(row?.userId, null);
    assert.strictEqual(row?.onboarding?.onboardingStatus, 'IN_PROGRESS');
    assert.strictEqual(row?.emergencyContact, 'Ravi - 9876500000');
  });

  await step('duplicate personal email is refused (409)', async () => {
    const r = await call(hr.token, 'POST', '/employees', { firstName: 'Dup', lastName: 'Lic', joiningDate: '2026-12-01', personalEmail: `${TAG}-ASHA@mail.test` });
    assert.strictEqual(r.status, 409);
  });

  await step('20 concurrent joinings receive 20 unique, consecutive Employment IDs', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      call(hr.token, 'POST', '/employees', { firstName: `Load${i}`, lastName: TAG, joiningDate: '2026-12-02' })));
    for (const r of results) assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    const numbers = results.map(r => Number(r.body.data.employeeId.replace('UTC-EMP-', ''))).sort((a, b) => a - b);
    assert.strictEqual(new Set(numbers).size, 20);
    assert.deepStrictEqual(numbers, Array.from({ length: 20 }, (_, i) => expectedFirst + 1 + i));
  });

  await step('directory search, filters and pagination', async () => {
    const r = await call(hr.token, 'GET', `/employees?search=${TAG}&pageSize=5&page=2`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.data.total, 21); // 20 load-test joiners + Asha (her personal email contains the tag)
    assert.strictEqual(r.body.data.items.length, 5);
    const noLogin = await call(hr.token, 'GET', `/employees?search=Asha&systemUser=no`);
    assert.ok(noLogin.body.data.items.some((e: any) => e.id === employeeId));
    const byDept = await call(hr.token, 'GET', `/employees?departmentId=${dept.id}`);
    assert.strictEqual(byDept.body.data.total, 1);
  });

  let docId = '';
  await step('documents: Drive link and remarks are mandatory; bad hosts rejected', async () => {
    const noRemarks = await call(hr.token, 'POST', `/employees/${employeeId}/documents`, { documentType: 'PASSPORT', title: 'Passport', driveUrl: DRIVE(1), remarks: '' });
    assert.strictEqual(noRemarks.status, 400);
    const badHost = await call(hr.token, 'POST', `/employees/${employeeId}/documents`, { documentType: 'PASSPORT', title: 'Passport', driveUrl: 'https://dropbox.com/s/abcdefghijkl', remarks: 'Copy' });
    assert.strictEqual(badHost.status, 400);
    assert.match(badHost.body.message, /Google Drive/);
    const ok = await call(hr.token, 'POST', `/employees/${employeeId}/documents`, { documentType: 'PASSPORT', title: 'Passport', driveUrl: DRIVE(1), remarks: 'Scanned copy' });
    assert.strictEqual(ok.status, 201, JSON.stringify(ok.body));
    assert.strictEqual(ok.body.data.verificationStatus, 'PENDING');
    docId = ok.body.data.id;
  });

  await step('documents: verify, edit link resets verification, archive keeps history', async () => {
    const v = await call(hr.token, 'POST', `/documents/${docId}/verify`, { status: 'VERIFIED', remarks: 'Original seen' });
    assert.strictEqual(v.status, 200);
    assert.strictEqual(v.body.data.verificationStatus, 'VERIFIED');
    const e = await call(hr.token, 'PATCH', `/documents/${docId}`, { driveUrl: DRIVE(2), remarks: 'Replaced with clearer scan' });
    assert.strictEqual(e.status, 200);
    assert.strictEqual(e.body.data.verificationStatus, 'PENDING');
    const a = await call(hr.token, 'POST', `/documents/${docId}/archive`, { remarks: 'Superseded' });
    assert.strictEqual(a.status, 200);
    assert.strictEqual(a.body.data.isArchived, true);
    assert.ok(await prisma.employeeDriveDocument.findUnique({ where: { id: docId } }), 'archived document row is kept');
    const again = await call(hr.token, 'PATCH', `/documents/${docId}`, { title: 'x', remarks: 'try edit' });
    assert.strictEqual(again.status, 400);
  });

  await step('contracts: new version supersedes the active one; history kept; terminate', async () => {
    const c1 = await call(hr.token, 'POST', `/employees/${employeeId}/contracts`, { contractType: 'PROBATION', startDate: '2026-12-01', endDate: '2027-05-31', driveUrl: DRIVE(3), remarks: 'Probation letter' });
    assert.strictEqual(c1.status, 201, JSON.stringify(c1.body));
    assert.strictEqual(c1.body.data.version, 1);
    const bad = await call(hr.token, 'POST', `/employees/${employeeId}/contracts`, { contractType: 'PERMANENT', startDate: '2027-06-01', endDate: '2027-01-01', driveUrl: DRIVE(4), remarks: 'x y z' });
    assert.strictEqual(bad.status, 400);
    const c2 = await call(hr.token, 'POST', `/employees/${employeeId}/contracts`, { contractType: 'PERMANENT', startDate: '2027-06-01', driveUrl: DRIVE(4), remarks: 'Confirmed' });
    assert.strictEqual(c2.body.data.version, 2);
    const all = await prisma.employmentContract.findMany({ where: { employeeId }, orderBy: { version: 'asc' } });
    assert.deepStrictEqual(all.map(c => c.status), ['SUPERSEDED', 'ACTIVE']);
    const t = await call(hr.token, 'POST', `/contracts/${c2.body.data.id}/terminate`, { remarks: 'Resigned' });
    assert.strictEqual(t.body.data.status, 'TERMINATED');
    const t2 = await call(hr.token, 'POST', `/contracts/${c1.body.data.id}/terminate`, { remarks: 'Nope' });
    assert.strictEqual(t2.status, 400);
  });

  await step('system user: HR Manager cannot assign an Admin role', async () => {
    const r = await call(hr.token, 'POST', `/employees/${employeeId}/system-user`, { mode: 'CREATE', email: `${TAG}-asha@utc.test`, roleId: adminRole.id, password: 'Strong@Pass1' });
    assert.strictEqual(r.status, 403);
    assert.strictEqual(await prisma.user.count({ where: { email: `${TAG}-asha@utc.test` } }), 0);
  });

  await step('system user: weak password refused; an existing email is never duplicated', async () => {
    const weak = await call(hr.token, 'POST', `/employees/${employeeId}/system-user`, { mode: 'CREATE', email: `${TAG}-asha@utc.test`, roleId: salesRole.id, password: 'weak' });
    assert.strictEqual(weak.status, 400);
    const dup = await call(hr.token, 'POST', `/employees/${employeeId}/system-user`, { mode: 'CREATE', email: `${TAG}-ORPHAN@utc.test`, roleId: salesRole.id, password: 'Strong@Pass1' });
    assert.strictEqual(dup.status, 409);
    assert.strictEqual(dup.body.canLink, true);
    const dup2 = await call(hr.token, 'POST', `/employees/${employeeId}/system-user`, { mode: 'CREATE', email: hr.user.email, roleId: salesRole.id, password: 'Strong@Pass1' });
    assert.strictEqual(dup2.status, 409);
  });

  await step('system user: created, hashed, linked once; second attempt refused', async () => {
    const r = await call(hr.token, 'POST', `/employees/${employeeId}/system-user`, { mode: 'CREATE', email: `${TAG}-Asha@UTC.test`, roleId: salesRole.id, password: 'Strong@Pass1' });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    const user = await prisma.user.findFirst({ where: { email: `${TAG}-asha@utc.test` }, include: { employee: true, role: true } });
    assert.ok(user);
    assert.notStrictEqual(user!.passwordHash, 'Strong@Pass1');
    assert.match(user!.passwordHash, /^\$2[aby]\$/);
    assert.strictEqual(user!.employee?.id, employeeId);
    assert.strictEqual(user!.role?.name, 'Sales Executive');
    const again = await call(hr.token, 'POST', `/employees/${employeeId}/system-user`, { mode: 'CREATE', email: `${TAG}-asha2@utc.test`, roleId: salesRole.id, password: 'Strong@Pass1' });
    assert.strictEqual(again.status, 409);
    const audit = await prisma.auditLog.findFirst({ where: { module: 'HRMS', recordId: employeeId, action: 'HRMS_SYSTEM_USER_CREATED' } });
    assert.ok(audit);
    assert.ok(!JSON.stringify(audit).includes('Strong@Pass1'), 'password must never reach the audit log');
  });

  await step('system user: link an existing unlinked user (CEO may assign Admin)', async () => {
    const other = await call(hr.token, 'POST', '/employees', { firstName: 'Link', lastName: 'Target', joiningDate: '2026-12-03' });
    const r = await call(ceo.token, 'POST', `/employees/${other.body.data.id}/system-user`, { mode: 'LINK_EXISTING', email: orphan.email, roleId: adminRole.id });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    const linked = await prisma.user.findUnique({ where: { id: orphan.id }, include: { employee: true, role: true } });
    assert.strictEqual(linked?.employee?.id, other.body.data.id);
    assert.strictEqual(linked?.role?.name, 'Admin');
    const reuse = await call(ceo.token, 'POST', `/employees/${employeeId}/system-user`, { mode: 'LINK_EXISTING', email: orphan.email, roleId: salesRole.id });
    assert.strictEqual(reuse.status, 409);
  });

  await step('profile: HR sees full profile; the employee sees their own; others are refused', async () => {
    const asHr = await call(hr.token, 'GET', `/employees/${employeeId}`);
    assert.strictEqual(asHr.status, 200);
    assert.strictEqual(asHr.body.data.employmentContracts.length, 2);
    assert.strictEqual(asHr.body.data.access.canEdit, true);
    assert.strictEqual(asHr.body.data.userId, undefined);
    const ashaUser = await prisma.user.findFirst({ where: { email: `${TAG}-asha@utc.test` } });
    const ashaToken = generateAccessToken({ userId: ashaUser!.id, email: ashaUser!.email, roleId: salesRole.id, roleName: salesRole.name });
    const self = await call(ashaToken, 'GET', `/employees/${employeeId}`);
    assert.strictEqual(self.status, 200);
    assert.strictEqual(self.body.data.access.isSelf, true);
    assert.strictEqual(self.body.data.access.canEdit, false);
    const other = await call(sales.token, 'GET', `/employees/${employeeId}`);
    assert.strictEqual(other.status, 403);
  });

  await step('updating joining details changes only the fields sent', async () => {
    const r = await call(hr.token, 'PATCH', `/employees/${employeeId}`, { onboardingStatus: 'COMPLETED', workLocation: 'Dubai' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const row = await prisma.employee.findUnique({ where: { id: employeeId }, include: { onboarding: true } });
    assert.strictEqual(row?.onboarding?.onboardingStatus, 'COMPLETED');
    assert.strictEqual(row?.onboarding?.workLocation, 'Dubai');
    assert.strictEqual(row?.onboarding?.phone, '+91 98765 43210');
    assert.strictEqual(row?.firstName, 'Asha');
    const self = await call(hr.token, 'PATCH', `/employees/${employeeId}`, { reportingManagerId: employeeId });
    assert.strictEqual(self.status, 400);
  });

  await step('dashboard and activity come from real data', async () => {
    const d = await call(hr.token, 'GET', '/dashboard');
    assert.strictEqual(d.status, 200);
    assert.ok(d.body.data.totals.totalEmployees >= 22);
    assert.ok(d.body.data.totals.withoutSystemUser >= 20);
    const a = await call(hr.token, 'GET', `/employees/${employeeId}/activity`);
    const actions = a.body.data.map((l: any) => l.action);
    for (const expected of ['HRMS_EMPLOYEE_JOINED', 'HRMS_DOCUMENT_ADDED', 'HRMS_DOCUMENT_VERIFICATION', 'HRMS_DOCUMENT_ARCHIVED', 'HRMS_CONTRACT_ADDED', 'HRMS_CONTRACT_TERMINATED', 'HRMS_SYSTEM_USER_CREATED', 'HRMS_JOINING_UPDATED']) {
      assert.ok(actions.includes(expected), `missing audit ${expected}`);
    }
  });

  await step('round-robin eligibility skips employees without a login and is otherwise unchanged', async () => {
    const eligible = await getEligibleSalesExecutives();
    const ids = new Set(eligible.map((e: any) => e.id ?? e.employeeId));
    const noLogin = await prisma.employee.findMany({ where: { lastName: TAG }, select: { id: true } });
    for (const e of noLogin) assert.ok(!ids.has(e.id));
  });

  server.close();
  await prisma.$disconnect();
  console.log(`\nhrmsOnboarding integration: ${passed} passed`);
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect().catch(() => undefined);
  process.exit(1);
});

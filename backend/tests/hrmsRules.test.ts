/**
 * HRMS pure-rule tests (no database, no network).
 *   npx tsx tests/hrmsRules.test.ts
 */
import assert from 'assert';
import {
  canAssignRole,
  contractDisplayStatus,
  formatEmploymentId,
  hasPermission,
  isPrivilegedRoleName,
  parseEmploymentIdNumber,
  parseGoogleDriveLink,
  validateRemarks,
} from '../src/utils/hrmsRules';
import { contractSchema, joinEmployeeSchema, systemUserSchema } from '../src/validators/hrmsValidator';

let passed = 0;
const test = (name: string, fn: () => void) => {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`  FAIL ${name}`);
    throw err;
  }
};

const FILE_ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz012345';

test('formats Employment IDs with 4-digit padding', () => {
  assert.strictEqual(formatEmploymentId(1), 'UTC-EMP-0001');
  assert.strictEqual(formatEmploymentId(42), 'UTC-EMP-0042');
  assert.strictEqual(formatEmploymentId(9999), 'UTC-EMP-9999');
  assert.strictEqual(formatEmploymentId(10000), 'UTC-EMP-10000');
  assert.throws(() => formatEmploymentId(0));
  assert.throws(() => formatEmploymentId(1.5));
});

test('parses Employment ID numbers and ignores other formats', () => {
  assert.strictEqual(parseEmploymentIdNumber('UTC-EMP-0042'), 42);
  assert.strictEqual(parseEmploymentIdNumber('EMP0042'), null);
  assert.strictEqual(parseEmploymentIdNumber('deleted_1_UTC-EMP-0042'), null);
});

test('accepts Google Drive and Docs links with a file or folder id', () => {
  const ok = [
    `https://drive.google.com/file/d/${FILE_ID}/view?usp=sharing`,
    `https://drive.google.com/file/u/1/d/${FILE_ID}/view`,
    `https://drive.google.com/drive/folders/${FILE_ID}`,
    `https://drive.google.com/drive/u/0/folders/${FILE_ID}?usp=drive_link`,
    `https://drive.google.com/open?id=${FILE_ID}`,
    `https://docs.google.com/document/d/${FILE_ID}/edit`,
    `https://docs.google.com/spreadsheets/d/${FILE_ID}/edit#gid=0`,
    `https://docs.google.com/presentation/d/e/${FILE_ID}/pub`,
    `  https://DRIVE.GOOGLE.COM/file/d/${FILE_ID}/view  `,
  ];
  for (const url of ok) {
    const r = parseGoogleDriveLink(url);
    assert.ok(r.ok, `expected valid: ${url} -> ${!r.ok ? r.error : ''}`);
    if (r.ok) assert.strictEqual(r.fileId, FILE_ID);
  }
});

test('rejects non-Drive, insecure, look-alike and id-less links', () => {
  const bad = [
    '',
    '   ',
    'not a url',
    `http://drive.google.com/file/d/${FILE_ID}/view`,
    `https://drive.google.com.evil.com/file/d/${FILE_ID}/view`,
    `https://evil.com/drive.google.com/file/d/${FILE_ID}`,
    `https://user:pass@drive.google.com/file/d/${FILE_ID}/view`,
    `https://drive.google.com:8443/file/d/${FILE_ID}/view`,
    'https://drive.google.com/',
    'https://drive.google.com/drive/my-drive',
    'https://drive.google.com/file/d/short/view',
    'javascript:alert(1)',
    `https://dropbox.com/s/${FILE_ID}`,
    `https://drive.google.com/file/d/${FILE_ID}/view?x=${'a'.repeat(2100)}`,
  ];
  for (const url of bad) {
    assert.strictEqual(parseGoogleDriveLink(url).ok, false, `expected invalid: ${url.slice(0, 80)}`);
  }
  assert.strictEqual(parseGoogleDriveLink(undefined).ok, false);
  assert.strictEqual(parseGoogleDriveLink(123).ok, false);
});

test('remarks are mandatory and bounded', () => {
  assert.strictEqual(validateRemarks('').ok, false);
  assert.strictEqual(validateRemarks('  ab ').ok, false);
  assert.strictEqual(validateRemarks(undefined).ok, false);
  assert.strictEqual(validateRemarks('x'.repeat(1001)).ok, false);
  const r = validateRemarks('  Original verified  ');
  assert.ok(r.ok && r.value === 'Original verified');
});

test('administrator roles are privileged and only assignable by super admins', () => {
  for (const name of ['CEO / Super Admin', 'Admin', 'ADMIN', 'SUPER_ADMIN', 'System Admin']) {
    assert.ok(isPrivilegedRoleName(name), name);
  }
  for (const name of ['HR Manager', 'Sales Executive', 'Accountant']) {
    assert.ok(!isPrivilegedRoleName(name), name);
  }
  assert.ok(canAssignRole('HR Manager', 'Sales Executive'));
  assert.ok(!canAssignRole('HR Manager', 'Admin'));
  assert.ok(!canAssignRole('HR Manager', 'System Admin'));
  assert.ok(canAssignRole('CEO / Super Admin', 'Admin'));
  assert.ok(canAssignRole('Admin', 'Admin'));
});

test('hasPermission mirrors the middleware (super admin bypass, explicit permission otherwise)', () => {
  assert.ok(hasPermission({ roleName: 'CEO / Super Admin', permissions: [] }, 'employees:view'));
  assert.ok(hasPermission({ roleName: 'HR Manager', permissions: ['employees:view'] }, 'employees:view'));
  assert.ok(!hasPermission({ roleName: 'Sales Executive', permissions: ['sales_crm:view'] }, 'employees:view'));
  assert.ok(!hasPermission(undefined, 'employees:view'));
});

test('contract display status marks past ACTIVE contracts as EXPIRED (end date inclusive)', () => {
  const now = new Date('2026-12-10T10:00:00Z');
  assert.strictEqual(contractDisplayStatus({ status: 'ACTIVE', endDate: null }, now), 'ACTIVE');
  assert.strictEqual(contractDisplayStatus({ status: 'ACTIVE', endDate: '2026-12-10T00:00:00Z' }, now), 'ACTIVE');
  assert.strictEqual(contractDisplayStatus({ status: 'ACTIVE', endDate: '2026-12-08T00:00:00Z' }, now), 'EXPIRED');
  assert.strictEqual(contractDisplayStatus({ status: 'SUPERSEDED', endDate: '2020-01-01T00:00:00Z' }, now), 'SUPERSEDED');
});

test('joining validator requires name and joining date, normalises optional fields', () => {
  assert.strictEqual(joinEmployeeSchema.safeParse({ lastName: 'X', joiningDate: '2026-12-01' }).success, false);
  assert.strictEqual(joinEmployeeSchema.safeParse({ firstName: 'A', lastName: 'B' }).success, false);
  assert.strictEqual(joinEmployeeSchema.safeParse({ firstName: 'A', lastName: 'B', joiningDate: 'nope' }).success, false);
  assert.strictEqual(joinEmployeeSchema.safeParse({ firstName: 'A', lastName: 'B', joiningDate: '2026-12-01', personalEmail: 'bad' }).success, false);
  assert.strictEqual(joinEmployeeSchema.safeParse({ firstName: 'A', lastName: 'B', joiningDate: '2026-12-01', phone: 'abc' }).success, false);
  const r = joinEmployeeSchema.parse({ firstName: ' Asha ', lastName: 'Nair', joiningDate: '2026-12-01', personalEmail: 'Asha@Mail.COM', phone: '', departmentId: '' });
  assert.strictEqual(r.firstName, 'Asha');
  assert.strictEqual(r.personalEmail, 'asha@mail.com');
  assert.strictEqual(r.phone, null);
  assert.strictEqual(r.departmentId, null);
  assert.strictEqual(r.employmentType, 'FULL_TIME');
});

test('contract validator rejects an end date before the start date', () => {
  const base = { contractType: 'FIXED_TERM', driveUrl: 'x', remarks: 'y' };
  assert.strictEqual(contractSchema.safeParse({ ...base, startDate: '2026-12-01', endDate: '2026-11-30' }).success, false);
  assert.strictEqual(contractSchema.safeParse({ ...base, startDate: '2026-12-01', endDate: '2026-12-01' }).success, true);
  assert.strictEqual(contractSchema.safeParse({ ...base, startDate: '2026-12-01' }).success, true);
  assert.strictEqual(contractSchema.safeParse({ ...base, contractType: 'BOGUS', startDate: '2026-12-01' }).success, false);
});

test('system user validator needs mode, email and role; CREATE needs a password', () => {
  assert.strictEqual(systemUserSchema.safeParse({ mode: 'CREATE', email: 'a@b.co', roleId: 'r' }).success, false);
  assert.strictEqual(systemUserSchema.safeParse({ mode: 'CREATE', email: 'a@b.co', roleId: 'r', password: 'P' }).success, true);
  assert.strictEqual(systemUserSchema.safeParse({ mode: 'LINK_EXISTING', email: 'a@b.co', roleId: 'r' }).success, true);
  assert.strictEqual(systemUserSchema.safeParse({ email: 'a@b.co', roleId: 'r', password: 'P' }).success, false);
});

console.log(`\nhrmsRules: ${passed} passed`);

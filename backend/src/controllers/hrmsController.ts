import { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import prisma from '../utils/prisma';
import { logAudit } from '../utils/auditLogger';
import { hashPassword, validatePasswordStrength } from '../utils/password.utils';
import { allocateEmploymentId, peekNextEmploymentId } from '../services/hrmsService';
import { getHrmsSchemaStatus, isMissingTableError } from '../services/hrmsSchemaService';
import {
  canAssignRole,
  contractDisplayStatus,
  hasPermission,
  isPrivilegedRoleName,
  parseGoogleDriveLink,
  validateRemarks,
} from '../utils/hrmsRules';
import {
  contractSchema,
  directoryQuerySchema,
  driveDocumentSchema,
  joinEmployeeSchema,
  remarksOnlySchema,
  systemUserSchema,
  updateDriveDocumentSchema,
  updateJoiningSchema,
  verifyDocumentSchema,
} from '../validators/hrmsValidator';

const AUDIT_MODULE = 'HRMS';

class HttpError extends Error {
  constructor(public status: number, message: string, public extra?: Record<string, unknown>) {
    super(message);
  }
}

const param = (req: Request, name: string) => String((req.params as Record<string, string>)[name] || '');

const sendError = (res: Response, error: unknown, fallback: string) => {
  if (error instanceof HttpError) {
    return res.status(error.status).json({ success: false, message: error.message, ...(error.extra || {}) });
  }
  if (error instanceof z.ZodError) {
    const first = error.issues[0];
    return res.status(400).json({
      success: false,
      message: first ? `${first.path.join('.') || 'input'}: ${first.message}` : 'Invalid input',
      errors: error.issues.map(i => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  if (isMissingTableError(error)) {
    const schema = getHrmsSchemaStatus();
    console.error(`[HRMS] ${fallback}: HRMS database tables are missing (schema state ${schema.state}${schema.error ? `: ${schema.error}` : ''})`);
    return res.status(503).json({
      success: false,
      code: 'HRMS_SCHEMA_MISSING',
      message: 'HRMS database tables are not installed yet. The server applies them automatically on startup; please retry shortly or contact the administrator if this persists.',
    });
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    return res.status(409).json({ success: false, message: 'A conflicting record already exists. Please retry.' });
  }
  console.error(`[HRMS] ${fallback}:`, error instanceof Error ? error.message : error);
  return res.status(500).json({ success: false, message: fallback });
};

const requireDriveLink = (raw: unknown) => {
  const link = parseGoogleDriveLink(raw);
  if (!link.ok) throw new HttpError(400, link.error);
  return link;
};

const requireRemarks = (raw: unknown, label?: string) => {
  const remarks = validateRemarks(raw, label);
  if (!remarks.ok) throw new HttpError(400, remarks.error);
  return remarks.value;
};

const fullName = (e: { firstName: string; lastName: string }) => `${e.firstName} ${e.lastName}`.trim();

const activeEmployeeWhere: Prisma.EmployeeWhereInput = { status: { not: 'DELETED' } };

async function loadEmployeeOr404(id: string) {
  const employee = await prisma.employee.findFirst({ where: { id, ...activeEmployeeWhere } });
  if (!employee) throw new HttpError(404, 'Employee not found');
  return employee;
}

async function validateOrgReferences(data: {
  departmentId?: string | null;
  designationId?: string | null;
  reportingManagerId?: string | null;
}, selfId?: string) {
  if (data.departmentId) {
    const dept = await prisma.department.findUnique({ where: { id: data.departmentId } });
    if (!dept) throw new HttpError(400, 'Selected department does not exist');
  }
  if (data.designationId) {
    const designation = await prisma.designation.findUnique({ where: { id: data.designationId } });
    if (!designation || !designation.isActive) throw new HttpError(400, 'Selected designation does not exist or is inactive');
    if (data.departmentId && designation.departmentId !== data.departmentId) {
      throw new HttpError(400, 'Selected designation does not belong to the selected department');
    }
  }
  if (data.reportingManagerId) {
    if (selfId && data.reportingManagerId === selfId) throw new HttpError(400, 'An employee cannot report to themselves');
    const manager = await prisma.employee.findFirst({ where: { id: data.reportingManagerId, ...activeEmployeeWhere } });
    if (!manager) throw new HttpError(400, 'Selected reporting manager does not exist');
  }
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------
export const getHrmsDashboard = async (_req: Request, res: Response) => {
  try {
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const in30Days = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

    const [
      totalEmployees,
      activeEmployees,
      joinedThisMonth,
      onboardingInProgress,
      withoutSystemUser,
      pendingDocuments,
      rejectedDocuments,
      contractsExpiringSoon,
      contractsExpiringSoonCount,
      employeesWithoutContract,
      departmentGroups,
      departments,
      recentJoiners,
    ] = await Promise.all([
      prisma.employee.count({ where: activeEmployeeWhere }),
      prisma.employee.count({ where: { status: 'ACTIVE' } }),
      prisma.employee.count({ where: { ...activeEmployeeWhere, joiningDate: { gte: monthStart } } }),
      prisma.employeeOnboarding.count({ where: { onboardingStatus: 'IN_PROGRESS', employee: activeEmployeeWhere } }),
      prisma.employee.count({ where: { ...activeEmployeeWhere, userId: null } }),
      prisma.employeeDriveDocument.count({ where: { verificationStatus: 'PENDING', isArchived: false, employee: activeEmployeeWhere } }),
      prisma.employeeDriveDocument.count({ where: { verificationStatus: 'REJECTED', isArchived: false, employee: activeEmployeeWhere } }),
      prisma.employmentContract.findMany({
        where: { status: 'ACTIVE', endDate: { gte: now, lte: in30Days }, employee: activeEmployeeWhere },
        orderBy: { endDate: 'asc' },
        take: 10,
        select: {
          id: true, contractType: true, endDate: true, version: true,
          employee: { select: { id: true, employeeId: true, firstName: true, lastName: true } },
        },
      }),
      prisma.employmentContract.count({
        where: { status: 'ACTIVE', endDate: { gte: now, lte: in30Days }, employee: activeEmployeeWhere },
      }),
      prisma.employee.count({ where: { ...activeEmployeeWhere, employmentContracts: { none: { status: 'ACTIVE' } } } }),
      prisma.employee.groupBy({ by: ['departmentId'], where: activeEmployeeWhere, _count: { _all: true } }),
      prisma.department.findMany({ select: { id: true, name: true } }),
      prisma.employee.findMany({
        where: activeEmployeeWhere,
        orderBy: [{ joiningDate: 'desc' }, { createdAt: 'desc' }],
        take: 8,
        select: {
          id: true, employeeId: true, firstName: true, lastName: true, joiningDate: true, status: true, userId: true,
          department: { select: { name: true } },
          designation: { select: { name: true } },
          onboarding: { select: { onboardingStatus: true } },
        },
      }),
    ]);

    const deptNames = new Map(departments.map(d => [d.id, d.name]));
    const departmentBreakdown = departmentGroups
      .map(g => ({
        departmentId: g.departmentId,
        name: g.departmentId ? deptNames.get(g.departmentId) || 'Unknown' : 'Unassigned',
        count: g._count._all,
      }))
      .sort((a, b) => b.count - a.count);

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      data: {
        totals: {
          totalEmployees,
          activeEmployees,
          joinedThisMonth,
          onboardingInProgress,
          withoutSystemUser,
          pendingDocuments,
          rejectedDocuments,
          contractsExpiringSoon: contractsExpiringSoonCount,
          employeesWithoutContract,
        },
        departmentBreakdown,
        contractsExpiringSoon,
        recentJoiners: recentJoiners.map(e => ({ ...e, hasSystemUser: !!e.userId, userId: undefined })),
      },
    });
  } catch (error) {
    sendError(res, error, 'Failed to load HRMS dashboard');
  }
};

// ---------------------------------------------------------------------------
// Lookups for forms
// ---------------------------------------------------------------------------
export const getHrmsLookups = async (req: Request, res: Response) => {
  try {
    const [departments, designations, managers, roles] = await Promise.all([
      prisma.department.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true } }),
      prisma.designation.findMany({ where: { isActive: true }, orderBy: { name: 'asc' }, select: { id: true, name: true, departmentId: true } }),
      prisma.employee.findMany({
        where: { status: 'ACTIVE' },
        orderBy: { firstName: 'asc' },
        select: { id: true, employeeId: true, firstName: true, lastName: true, designation: { select: { name: true } } },
      }),
      hasPermission(req.user, 'user_management:create')
        ? prisma.role.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true, description: true } })
        : Promise.resolve([]),
    ]);

    const requesterRole = req.user?.roleName;
    res.json({
      success: true,
      data: {
        departments,
        designations,
        managers,
        roles: roles.map(r => ({
          ...r,
          privileged: isPrivilegedRoleName(r.name),
          assignable: canAssignRole(requesterRole, r.name),
        })),
      },
    });
  } catch (error) {
    sendError(res, error, 'Failed to load HRMS lookups');
  }
};

export const getNextEmploymentId = async (_req: Request, res: Response) => {
  try {
    const next = await peekNextEmploymentId(prisma);
    res.json({ success: true, data: { employmentId: next, reserved: false } });
  } catch (error) {
    sendError(res, error, 'Failed to preview the next Employment ID');
  }
};

// ---------------------------------------------------------------------------
// Employee joining
// ---------------------------------------------------------------------------
export const joinEmployee = async (req: Request, res: Response) => {
  try {
    const data = joinEmployeeSchema.parse(req.body);
    await validateOrgReferences(data);

    if (data.personalEmail) {
      const duplicate = await prisma.employeeOnboarding.findFirst({
        where: { personalEmail: { equals: data.personalEmail, mode: 'insensitive' }, employee: activeEmployeeWhere },
        select: { employee: { select: { employeeId: true } } },
      });
      if (duplicate) {
        throw new HttpError(409, `An employee with this personal email already exists (${duplicate.employee.employeeId})`);
      }
    }

    const emergencyContact = [data.emergencyContactName, data.emergencyContactPhone].filter(Boolean).join(' - ') || null;

    const employee = await prisma.$transaction(async (tx) => {
      const employmentId = await allocateEmploymentId(tx);
      return tx.employee.create({
        data: {
          employeeId: employmentId,
          firstName: data.firstName,
          lastName: data.lastName,
          dateOfBirth: data.dateOfBirth,
          address: data.address,
          emergencyContact,
          joiningDate: data.joiningDate,
          status: 'ACTIVE',
          employmentType: data.employmentType,
          departmentId: data.departmentId,
          designationId: data.designationId,
          reportingManagerId: data.reportingManagerId,
          onboarding: {
            create: {
              personalEmail: data.personalEmail,
              phone: data.phone,
              gender: data.gender ?? null,
              workLocation: data.workLocation,
              probationEndDate: data.probationEndDate,
              emergencyContactName: data.emergencyContactName,
              emergencyContactPhone: data.emergencyContactPhone,
              notes: data.notes,
              onboardingStatus: 'IN_PROGRESS',
              createdById: req.user?.userId ?? null,
            },
          },
        },
        select: { id: true, employeeId: true, firstName: true, lastName: true },
      });
    }, { timeout: 15000 });

    await logAudit({
      req,
      action: 'HRMS_EMPLOYEE_JOINED',
      module: AUDIT_MODULE,
      recordId: employee.id,
      newValue: {
        employmentId: employee.employeeId,
        name: fullName(employee),
        joiningDate: data.joiningDate,
        departmentId: data.departmentId,
        designationId: data.designationId,
        employmentType: data.employmentType,
      },
      details: `Employee joined: ${employee.employeeId} (${fullName(employee)})`,
    });

    res.status(201).json({ success: true, data: employee });
  } catch (error) {
    sendError(res, error, 'Failed to save employee joining details');
  }
};

export const updateJoiningDetails = async (req: Request, res: Response) => {
  try {
    const id = param(req, 'id');
    const existing = await prisma.employee.findFirst({
      where: { id, ...activeEmployeeWhere },
      include: { onboarding: true },
    });
    if (!existing) throw new HttpError(404, 'Employee not found');

    const parsed = updateJoiningSchema.parse(req.body);
    const present = new Set(Object.keys(req.body || {}));
    const pick = <K extends keyof typeof parsed>(key: K) => (present.has(key as string) ? parsed[key] : undefined);

    const departmentId = present.has('departmentId') ? parsed.departmentId ?? null : existing.departmentId;
    const designationId = present.has('designationId') ? parsed.designationId ?? null : existing.designationId;
    await validateOrgReferences({
      departmentId,
      designationId: present.has('designationId') || present.has('departmentId') ? designationId : null,
      reportingManagerId: present.has('reportingManagerId') ? parsed.reportingManagerId ?? null : null,
    }, id);

    if (present.has('personalEmail') && parsed.personalEmail) {
      const duplicate = await prisma.employeeOnboarding.findFirst({
        where: {
          personalEmail: { equals: parsed.personalEmail, mode: 'insensitive' },
          employeeId: { not: id },
          employee: activeEmployeeWhere,
        },
      });
      if (duplicate) throw new HttpError(409, 'Another employee already uses this personal email');
    }

    const employeeData: Prisma.EmployeeUncheckedUpdateInput = {};
    for (const key of ['firstName', 'lastName', 'dateOfBirth', 'address', 'joiningDate', 'employmentType', 'departmentId', 'designationId', 'reportingManagerId'] as const) {
      const value = pick(key);
      if (value !== undefined) (employeeData as Record<string, unknown>)[key] = value;
    }

    const onboardingData: Record<string, unknown> = {};
    for (const key of ['personalEmail', 'phone', 'gender', 'workLocation', 'probationEndDate', 'emergencyContactName', 'emergencyContactPhone', 'notes', 'onboardingStatus'] as const) {
      const value = pick(key);
      if (value !== undefined) onboardingData[key] = value;
    }

    if (present.has('emergencyContactName') || present.has('emergencyContactPhone')) {
      const name = present.has('emergencyContactName') ? parsed.emergencyContactName : existing.onboarding?.emergencyContactName;
      const phoneValue = present.has('emergencyContactPhone') ? parsed.emergencyContactPhone : existing.onboarding?.emergencyContactPhone;
      employeeData.emergencyContact = [name, phoneValue].filter(Boolean).join(' - ') || null;
    }

    const updated = await prisma.$transaction(async (tx) => {
      if (Object.keys(employeeData).length > 0) {
        await tx.employee.update({ where: { id }, data: employeeData });
      }
      if (Object.keys(onboardingData).length > 0) {
        await tx.employeeOnboarding.upsert({
          where: { employeeId: id },
          update: onboardingData,
          create: { employeeId: id, ...onboardingData, createdById: req.user?.userId ?? null },
        });
      }
      return tx.employee.findUnique({ where: { id }, select: { id: true, employeeId: true, firstName: true, lastName: true } });
    });

    const changedFields = [...Object.keys(employeeData), ...Object.keys(onboardingData)];
    await logAudit({
      req,
      action: 'HRMS_JOINING_UPDATED',
      module: AUDIT_MODULE,
      recordId: id,
      previousValue: Object.fromEntries(changedFields.map(f => [f, (existing as any)[f] ?? (existing.onboarding as any)?.[f] ?? null])),
      newValue: { ...employeeData, ...onboardingData },
      details: `Updated joining details for ${existing.employeeId}: ${changedFields.join(', ') || 'no changes'}`,
    });

    res.json({ success: true, data: updated });
  } catch (error) {
    sendError(res, error, 'Failed to update joining details');
  }
};

// ---------------------------------------------------------------------------
// Directory & profile
// ---------------------------------------------------------------------------
export const getEmployeeDirectory = async (req: Request, res: Response) => {
  try {
    const q = directoryQuerySchema.parse(req.query);
    const where: Prisma.EmployeeWhereInput = { ...activeEmployeeWhere };
    const and: Prisma.EmployeeWhereInput[] = [];

    if (q.status && q.status !== 'ALL') where.status = q.status;
    if (q.departmentId && q.departmentId !== 'ALL') where.departmentId = q.departmentId;
    if (q.employmentType && q.employmentType !== 'ALL') where.employmentType = q.employmentType;
    if (q.onboardingStatus && q.onboardingStatus !== 'ALL') and.push({ onboarding: { onboardingStatus: q.onboardingStatus } });
    if (q.systemUser === 'yes') and.push({ userId: { not: null } });
    if (q.systemUser === 'no') and.push({ userId: null });
    if (q.search) {
      const s = q.search;
      and.push({
        OR: [
          { firstName: { contains: s, mode: 'insensitive' } },
          { lastName: { contains: s, mode: 'insensitive' } },
          { employeeId: { contains: s, mode: 'insensitive' } },
          { user: { email: { contains: s, mode: 'insensitive' } } },
          { onboarding: { personalEmail: { contains: s, mode: 'insensitive' } } },
          { onboarding: { phone: { contains: s } } },
        ],
      });
    }
    if (and.length) where.AND = and;

    const [total, items] = await Promise.all([
      prisma.employee.count({ where }),
      prisma.employee.findMany({
        where,
        orderBy: [{ joiningDate: 'desc' }, { createdAt: 'desc' }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        select: {
          id: true, employeeId: true, firstName: true, lastName: true, status: true, employmentType: true,
          joiningDate: true, profilePhoto: true,
          department: { select: { id: true, name: true } },
          designation: { select: { id: true, name: true } },
          user: { select: { email: true, isActive: true, role: { select: { name: true } } } },
          onboarding: { select: { onboardingStatus: true, phone: true, workLocation: true } },
          _count: { select: { driveDocuments: { where: { isArchived: false } } } },
        },
      }),
    ]);

    res.json({ success: true, data: { items, total, page: q.page, pageSize: q.pageSize } });
  } catch (error) {
    sendError(res, error, 'Failed to load employee directory');
  }
};

export const getEmployeeProfile = async (req: Request, res: Response) => {
  try {
    const id = param(req, 'id');
    const employee = await prisma.employee.findFirst({
      where: { id, ...activeEmployeeWhere },
      select: {
        id: true, employeeId: true, firstName: true, lastName: true, status: true, employmentType: true,
        joiningDate: true, exitDate: true, dateOfBirth: true, address: true, emergencyContact: true, profilePhoto: true,
        createdAt: true, updatedAt: true, userId: true,
        department: { select: { id: true, name: true } },
        designation: { select: { id: true, name: true } },
        reportingManager: { select: { id: true, employeeId: true, firstName: true, lastName: true } },
        user: { select: { id: true, email: true, isActive: true, lastLogin: true, role: { select: { id: true, name: true } } } },
        onboarding: true,
        driveDocuments: { orderBy: [{ isArchived: 'asc' }, { createdAt: 'desc' }] },
        employmentContracts: { orderBy: { version: 'desc' } },
      },
    });
    if (!employee) throw new HttpError(404, 'Employee not found');

    const isSelf = !!employee.userId && employee.userId === req.user?.userId;
    if (!isSelf && !hasPermission(req.user, 'employees:view')) {
      throw new HttpError(403, "Forbidden: Missing required permission 'employees:view'");
    }

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      data: {
        ...employee,
        userId: undefined,
        employmentContracts: employee.employmentContracts.map(c => ({ ...c, displayStatus: contractDisplayStatus(c) })),
        access: {
          isSelf,
          canEdit: hasPermission(req.user, 'employees:edit'),
          canVerify: hasPermission(req.user, 'employees:approve'),
          canArchive: hasPermission(req.user, 'employees:delete'),
          canCreateSystemUser: hasPermission(req.user, 'user_management:create'),
          canViewActivity: hasPermission(req.user, 'employees:view'),
        },
      },
    });
  } catch (error) {
    sendError(res, error, 'Failed to load employee profile');
  }
};

export const getEmployeeActivity = async (req: Request, res: Response) => {
  try {
    const id = param(req, 'id');
    await loadEmployeeOr404(id);
    const logs = await prisma.auditLog.findMany({
      where: { module: AUDIT_MODULE, recordId: id },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: { id: true, action: true, details: true, userEmail: true, userRole: true, status: true, createdAt: true },
    });
    res.json({ success: true, data: logs });
  } catch (error) {
    sendError(res, error, 'Failed to load employee activity');
  }
};

// ---------------------------------------------------------------------------
// Google Drive documents
// ---------------------------------------------------------------------------
export const addDriveDocument = async (req: Request, res: Response) => {
  try {
    const id = param(req, 'id');
    const employee = await loadEmployeeOr404(id);
    const data = driveDocumentSchema.parse(req.body);
    const link = requireDriveLink(data.driveUrl);
    const remarks = requireRemarks(data.remarks);

    const document = await prisma.employeeDriveDocument.create({
      data: {
        employeeId: id,
        documentType: data.documentType,
        title: data.title,
        driveUrl: link.url,
        driveFileId: link.fileId,
        remarks,
        createdById: req.user?.userId ?? null,
      },
    });

    await logAudit({
      req,
      action: 'HRMS_DOCUMENT_ADDED',
      module: AUDIT_MODULE,
      recordId: id,
      newValue: { documentId: document.id, documentType: document.documentType, title: document.title, remarks },
      details: `Drive document "${document.title}" (${document.documentType}) linked to ${employee.employeeId}`,
    });

    res.status(201).json({ success: true, data: document });
  } catch (error) {
    sendError(res, error, 'Failed to add document link');
  }
};

async function loadDocumentOr404(docId: string) {
  const document = await prisma.employeeDriveDocument.findUnique({
    where: { id: docId },
    include: { employee: { select: { id: true, employeeId: true, status: true } } },
  });
  if (!document || document.employee.status === 'DELETED') throw new HttpError(404, 'Document not found');
  return document;
}

export const updateDriveDocument = async (req: Request, res: Response) => {
  try {
    const document = await loadDocumentOr404(param(req, 'docId'));
    if (document.isArchived) throw new HttpError(400, 'Archived documents cannot be edited');
    const data = updateDriveDocumentSchema.parse(req.body);
    const remarks = requireRemarks(data.remarks);

    const update: Prisma.EmployeeDriveDocumentUncheckedUpdateInput = { remarks, updatedById: req.user?.userId ?? null };
    if (data.documentType) update.documentType = data.documentType;
    if (data.title) update.title = data.title;
    let linkChanged = false;
    if (data.driveUrl !== undefined) {
      const link = requireDriveLink(data.driveUrl);
      if (link.url !== document.driveUrl) {
        linkChanged = true;
        update.driveUrl = link.url;
        update.driveFileId = link.fileId;
        // A new link has to be verified again.
        update.verificationStatus = 'PENDING';
        update.verificationRemarks = null;
        update.verifiedById = null;
        update.verifiedAt = null;
      }
    }

    const updated = await prisma.employeeDriveDocument.update({ where: { id: document.id }, data: update });

    await logAudit({
      req,
      action: 'HRMS_DOCUMENT_UPDATED',
      module: AUDIT_MODULE,
      recordId: document.employeeId,
      previousValue: { documentId: document.id, documentType: document.documentType, title: document.title, driveUrl: document.driveUrl, remarks: document.remarks },
      newValue: { documentType: updated.documentType, title: updated.title, driveUrl: updated.driveUrl, remarks },
      details: `Drive document "${updated.title}" updated${linkChanged ? ' (link changed, verification reset)' : ''}`,
    });

    res.json({ success: true, data: updated });
  } catch (error) {
    sendError(res, error, 'Failed to update document link');
  }
};

export const verifyDriveDocument = async (req: Request, res: Response) => {
  try {
    const document = await loadDocumentOr404(param(req, 'docId'));
    if (document.isArchived) throw new HttpError(400, 'Archived documents cannot be verified');
    const data = verifyDocumentSchema.parse(req.body);
    const remarks = requireRemarks(data.remarks, 'Verification remarks');

    const updated = await prisma.employeeDriveDocument.update({
      where: { id: document.id },
      data: {
        verificationStatus: data.status,
        verificationRemarks: remarks,
        verifiedById: data.status === 'PENDING' ? null : req.user?.userId ?? null,
        verifiedAt: data.status === 'PENDING' ? null : new Date(),
      },
    });

    await logAudit({
      req,
      action: 'HRMS_DOCUMENT_VERIFICATION',
      module: AUDIT_MODULE,
      recordId: document.employeeId,
      previousValue: { documentId: document.id, verificationStatus: document.verificationStatus },
      newValue: { verificationStatus: data.status, remarks },
      details: `Drive document "${document.title}" marked ${data.status}`,
    });

    res.json({ success: true, data: updated });
  } catch (error) {
    sendError(res, error, 'Failed to update document verification');
  }
};

export const archiveDriveDocument = async (req: Request, res: Response) => {
  try {
    const document = await loadDocumentOr404(param(req, 'docId'));
    if (document.isArchived) throw new HttpError(400, 'Document is already archived');
    const { remarks: rawRemarks } = remarksOnlySchema.parse(req.body);
    const remarks = requireRemarks(rawRemarks, 'Archive remarks');

    // Soft archive only: the record and its link stay for history; nothing in Google Drive is touched.
    const updated = await prisma.employeeDriveDocument.update({
      where: { id: document.id },
      data: { isArchived: true, remarks, updatedById: req.user?.userId ?? null },
    });

    await logAudit({
      req,
      action: 'HRMS_DOCUMENT_ARCHIVED',
      module: AUDIT_MODULE,
      recordId: document.employeeId,
      previousValue: { documentId: document.id, remarks: document.remarks },
      newValue: { isArchived: true, remarks },
      details: `Drive document "${document.title}" archived`,
    });

    res.json({ success: true, data: updated });
  } catch (error) {
    sendError(res, error, 'Failed to archive document');
  }
};

// ---------------------------------------------------------------------------
// Employment contracts (versioned history)
// ---------------------------------------------------------------------------
export const addEmploymentContract = async (req: Request, res: Response) => {
  try {
    const id = param(req, 'id');
    const employee = await loadEmployeeOr404(id);
    const data = contractSchema.parse(req.body);
    const link = requireDriveLink(data.driveUrl);
    const remarks = requireRemarks(data.remarks);

    const { contract, superseded } = await prisma.$transaction(async (tx) => {
      const latest = await tx.employmentContract.findFirst({ where: { employeeId: id }, orderBy: { version: 'desc' }, select: { version: true } });
      const supersededResult = await tx.employmentContract.updateMany({
        where: { employeeId: id, status: 'ACTIVE' },
        data: { status: 'SUPERSEDED' },
      });
      const created = await tx.employmentContract.create({
        data: {
          employeeId: id,
          version: (latest?.version ?? 0) + 1,
          contractType: data.contractType,
          startDate: data.startDate,
          endDate: data.endDate,
          driveUrl: link.url,
          driveFileId: link.fileId,
          remarks,
          status: 'ACTIVE',
          createdById: req.user?.userId ?? null,
        },
      });
      return { contract: created, superseded: supersededResult.count };
    });

    await logAudit({
      req,
      action: 'HRMS_CONTRACT_ADDED',
      module: AUDIT_MODULE,
      recordId: id,
      newValue: { contractId: contract.id, version: contract.version, contractType: contract.contractType, startDate: contract.startDate, endDate: contract.endDate, remarks },
      details: `Employment contract v${contract.version} (${contract.contractType}) added for ${employee.employeeId}${superseded ? `; ${superseded} previous contract(s) superseded` : ''}`,
    });

    res.status(201).json({ success: true, data: { ...contract, displayStatus: contractDisplayStatus(contract) } });
  } catch (error) {
    sendError(res, error, 'Failed to add employment contract');
  }
};

export const terminateEmploymentContract = async (req: Request, res: Response) => {
  try {
    const contract = await prisma.employmentContract.findUnique({
      where: { id: param(req, 'contractId') },
      include: { employee: { select: { id: true, employeeId: true, status: true } } },
    });
    if (!contract || contract.employee.status === 'DELETED') throw new HttpError(404, 'Contract not found');
    if (contract.status !== 'ACTIVE') throw new HttpError(400, 'Only the active contract can be terminated');
    const { remarks: rawRemarks } = remarksOnlySchema.parse(req.body);
    const remarks = requireRemarks(rawRemarks, 'Termination remarks');

    const updated = await prisma.employmentContract.update({
      where: { id: contract.id },
      data: { status: 'TERMINATED', remarks: `${contract.remarks}\n[Terminated] ${remarks}` },
    });

    await logAudit({
      req,
      action: 'HRMS_CONTRACT_TERMINATED',
      module: AUDIT_MODULE,
      recordId: contract.employeeId,
      previousValue: { contractId: contract.id, status: contract.status },
      newValue: { status: 'TERMINATED', remarks },
      details: `Employment contract v${contract.version} terminated for ${contract.employee.employeeId}`,
    });

    res.json({ success: true, data: { ...updated, displayStatus: contractDisplayStatus(updated) } });
  } catch (error) {
    sendError(res, error, 'Failed to terminate contract');
  }
};

// ---------------------------------------------------------------------------
// System user (login) linked to the Employment ID
// ---------------------------------------------------------------------------
export const createSystemUserForEmployee = async (req: Request, res: Response) => {
  try {
    const id = param(req, 'id');
    const employee = await loadEmployeeOr404(id);
    if (employee.userId) throw new HttpError(409, 'This employee already has a system user');

    const data = systemUserSchema.parse(req.body);
    const role = await prisma.role.findUnique({ where: { id: data.roleId } });
    if (!role) throw new HttpError(400, 'Selected role does not exist');
    if (!canAssignRole(req.user?.roleName, role.name)) {
      throw new HttpError(403, `Only a CEO / Super Admin can assign the "${role.name}" role`);
    }

    const existingUser = await prisma.user.findFirst({
      where: { email: { equals: data.email, mode: 'insensitive' } },
      include: { employee: { select: { id: true, employeeId: true } }, role: { select: { name: true } } },
    });

    let userId: string;
    let action: 'HRMS_SYSTEM_USER_CREATED' | 'HRMS_SYSTEM_USER_LINKED';
    let previousRole: string | null = null;

    if (data.mode === 'CREATE') {
      if (existingUser) {
        throw new HttpError(409, existingUser.employee
          ? `This email is already used by employee ${existingUser.employee.employeeId}`
          : 'A system user with this email already exists and is not linked to an employee. Use "Link existing user" instead.',
        { code: 'EMAIL_IN_USE', canLink: !existingUser.employee && existingUser.isActive });
      }
      const strength = await validatePasswordStrength(data.password);
      if (!strength.isValid) throw new HttpError(400, strength.message || 'Password does not meet the security policy');
      const passwordHash = await hashPassword(data.password);

      userId = await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: { email: data.email, passwordHash, roleId: role.id, isActive: employee.status === 'ACTIVE' },
        });
        const linked = await tx.employee.updateMany({ where: { id, userId: null }, data: { userId: user.id } });
        if (linked.count !== 1) throw new HttpError(409, 'This employee was linked to a system user by someone else. Refresh and try again.');
        return user.id;
      });
      action = 'HRMS_SYSTEM_USER_CREATED';
    } else {
      if (!existingUser) throw new HttpError(404, 'No system user exists with this email');
      if (existingUser.employee) throw new HttpError(409, `This user is already linked to employee ${existingUser.employee.employeeId}`);
      if (!existingUser.isActive) throw new HttpError(400, 'This system user is deactivated and cannot be linked');
      if (existingUser.role?.name && !canAssignRole(req.user?.roleName, existingUser.role.name)) {
        throw new HttpError(403, `Only a CEO / Super Admin can link a user that holds the "${existingUser.role.name}" role`);
      }
      previousRole = existingUser.role?.name ?? null;

      userId = await prisma.$transaction(async (tx) => {
        const linked = await tx.employee.updateMany({ where: { id, userId: null }, data: { userId: existingUser.id } });
        if (linked.count !== 1) throw new HttpError(409, 'This employee was linked to a system user by someone else. Refresh and try again.');
        if (existingUser.roleId !== role.id) {
          await tx.user.update({ where: { id: existingUser.id }, data: { roleId: role.id } });
        }
        return existingUser.id;
      });
      action = 'HRMS_SYSTEM_USER_LINKED';
    }

    await logAudit({
      req,
      action,
      module: AUDIT_MODULE,
      recordId: id,
      previousValue: previousRole ? { role: previousRole } : undefined,
      newValue: { userId, email: data.email, role: role.name, employmentId: employee.employeeId },
      details: `${action === 'HRMS_SYSTEM_USER_CREATED' ? 'Created' : 'Linked'} system user ${data.email} (${role.name}) for ${employee.employeeId}`,
    });

    res.status(201).json({ success: true, data: { userId, email: data.email, role: { id: role.id, name: role.name } } });
  } catch (error) {
    sendError(res, error, 'Failed to create system user');
  }
};


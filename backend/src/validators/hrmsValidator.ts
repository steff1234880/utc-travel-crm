import { z } from 'zod';
import {
  CONTRACT_TYPES,
  DOCUMENT_TYPES,
  EMPLOYMENT_TYPES,
  GENDERS,
  ONBOARDING_STATUSES,
  REMARKS_MAX_LENGTH,
} from '../utils/hrmsRules';

const optionalText = (max: number) =>
  z.string().trim().max(max).optional().nullable().transform(v => (v ? v : null));

const optionalId = z.string().trim().optional().nullable().transform(v => (v ? v : null));

const dateString = z
  .string()
  .trim()
  .refine(v => v !== '' && !Number.isNaN(Date.parse(v)), 'Invalid date');

const optionalDate = z
  .string()
  .trim()
  .optional()
  .nullable()
  .refine(v => !v || !Number.isNaN(Date.parse(v)), 'Invalid date')
  .transform(v => (v ? new Date(v) : null));

const phone = z
  .string()
  .trim()
  .max(20)
  .refine(v => v === '' || /^\+?[0-9\s\-()]{6,20}$/.test(v), 'Invalid phone number')
  .optional()
  .nullable()
  .transform(v => (v ? v : null));

export const joinEmployeeSchema = z.object({
  firstName: z.string().trim().min(1, 'First name is required').max(80),
  lastName: z.string().trim().min(1, 'Last name is required').max(80),
  personalEmail: z
    .string()
    .trim()
    .toLowerCase()
    .max(254)
    .refine(v => v === '' || z.string().email().safeParse(v).success, 'Invalid email address')
    .optional()
    .nullable()
    .transform(v => (v ? v : null)),
  phone,
  dateOfBirth: optionalDate,
  gender: z.enum(GENDERS).optional().nullable(),
  address: optionalText(500),
  emergencyContactName: optionalText(120),
  emergencyContactPhone: phone,
  joiningDate: dateString.transform(v => new Date(v)),
  departmentId: optionalId,
  designationId: optionalId,
  employmentType: z.enum(EMPLOYMENT_TYPES).default('FULL_TIME'),
  reportingManagerId: optionalId,
  workLocation: optionalText(120),
  probationEndDate: optionalDate,
  notes: optionalText(2000),
});

export const updateJoiningSchema = joinEmployeeSchema
  .partial()
  .extend({
    onboardingStatus: z.enum(ONBOARDING_STATUSES).optional(),
  });

export const driveDocumentSchema = z.object({
  documentType: z.enum(DOCUMENT_TYPES),
  title: z.string().trim().min(1, 'Title is required').max(150),
  driveUrl: z.string(),
  remarks: z.string(),
});

export const updateDriveDocumentSchema = z.object({
  documentType: z.enum(DOCUMENT_TYPES).optional(),
  title: z.string().trim().min(1).max(150).optional(),
  driveUrl: z.string().optional(),
  remarks: z.string(),
});

export const verifyDocumentSchema = z.object({
  status: z.enum(['VERIFIED', 'REJECTED', 'PENDING']),
  remarks: z.string(),
});

export const remarksOnlySchema = z.object({
  remarks: z.string(),
});

export const contractSchema = z
  .object({
    contractType: z.enum(CONTRACT_TYPES),
    startDate: dateString.transform(v => new Date(v)),
    endDate: optionalDate,
    driveUrl: z.string(),
    remarks: z.string(),
  })
  .refine(c => !c.endDate || c.endDate.getTime() >= c.startDate.getTime(), {
    message: 'End date cannot be before start date',
    path: ['endDate'],
  });

export const systemUserSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('CREATE'),
    email: z.string().trim().toLowerCase().email('Invalid email address').max(254),
    roleId: z.string().trim().min(1, 'Role is required'),
    password: z.string().min(1, 'Password is required').max(128),
  }),
  z.object({
    mode: z.literal('LINK_EXISTING'),
    email: z.string().trim().toLowerCase().email('Invalid email address').max(254),
    roleId: z.string().trim().min(1, 'Role is required'),
  }),
]);

export const directoryQuerySchema = z.object({
  search: z.string().trim().max(100).optional(),
  departmentId: z.string().trim().optional(),
  status: z.string().trim().optional(),
  employmentType: z.string().trim().optional(),
  onboardingStatus: z.string().trim().optional(),
  systemUser: z.enum(['yes', 'no']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export { REMARKS_MAX_LENGTH };

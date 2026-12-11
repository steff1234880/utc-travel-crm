import { Router } from 'express';
import { authenticate, requirePermission } from '../middleware/authMiddleware';
import { ensureHrmsSchema } from '../services/hrmsSchemaService';
import {
  addDriveDocument,
  addEmploymentContract,
  archiveDriveDocument,
  createSystemUserForEmployee,
  getEmployeeActivity,
  getEmployeeDirectory,
  getEmployeeProfile,
  getHrmsDashboard,
  getHrmsLookups,
  getNextEmploymentId,
  joinEmployee,
  terminateEmploymentContract,
  updateDriveDocument,
  updateJoiningDetails,
  verifyDriveDocument,
} from '../controllers/hrmsController';

/**
 * HRMS - Employee Joining & Onboarding.
 * Every route is authenticated and checked against the existing RBAC permissions
 * (CEO / Super Admin / Admin bypass, as everywhere else in the CRM).
 */
const router = Router();

router.use(authenticate);

// Make sure the HRMS tables exist before any HRMS query runs (instant once the schema is ready;
// retries automatically if the startup check could not reach the database).
router.use(async (_req, _res, next) => {
  await ensureHrmsSchema();
  next();
});

router.get('/dashboard', requirePermission('hr:view'), getHrmsDashboard);
router.get('/lookups', requirePermission('employees:view'), getHrmsLookups);

router.get('/employees/next-id', requirePermission('employees:create'), getNextEmploymentId);
router.get('/employees', requirePermission('employees:view'), getEmployeeDirectory);
router.post('/employees', requirePermission('employees:create'), joinEmployee);
// Profile: employees:view, or the employee viewing their own record (checked in the controller).
router.get('/employees/:id', getEmployeeProfile);
router.patch('/employees/:id', requirePermission('employees:edit'), updateJoiningDetails);
router.get('/employees/:id/activity', requirePermission('employees:view'), getEmployeeActivity);

router.post('/employees/:id/documents', requirePermission('employees:edit'), addDriveDocument);
router.patch('/documents/:docId', requirePermission('employees:edit'), updateDriveDocument);
router.post('/documents/:docId/verify', requirePermission('employees:approve'), verifyDriveDocument);
router.post('/documents/:docId/archive', requirePermission('employees:delete'), archiveDriveDocument);

router.post('/employees/:id/contracts', requirePermission('employees:edit'), addEmploymentContract);
router.post('/contracts/:contractId/terminate', requirePermission('employees:edit'), terminateEmploymentContract);

router.post('/employees/:id/system-user', requirePermission('user_management:create'), createSystemUserForEmployee);

export default router;

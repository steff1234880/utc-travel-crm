import { Router } from 'express';
import { receiveConnectorLeadController } from '../controllers/leadAdsConnectorController';

const router = Router();

// Facebook / Instagram Instant Form leads from an approved connector (shared-secret authenticated).
router.post('/', receiveConnectorLeadController);

export default router;

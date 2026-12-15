import { Router } from 'express';
import {
  getOAuthUrlController,
  handleOAuthCallbackController,
  getMetaConfigController,
  updateMetaConfigController,
  connectAccountController,
  disconnectAccountController,
  verifyWebhookController,
  handleWebhookEventController,
  sendWhatsAppMessageController,
  testWhatsAppConnectionController,
  getWhatsAppTemplatesController,
  getConversationsController,
  getMetaMessageMediaController,
  trackCapiEventController,
  getMetaAnalyticsController,
  simulateMetaLeadController,
  retryFacebookLeadgenSubscriptionController,
} from '../controllers/metaController';
import { runMetaLeadBackfillController } from '../controllers/metaLeadBackfillController';
import { authenticate, authorizeRole, requireModuleAccess } from '../middleware/authMiddleware';

const router = Router();

// ==========================================
// 1. Meta Webhook Endpoints (Public for Meta verification & updates)
// ==========================================
router.get('/webhook', verifyWebhookController);
router.post('/webhook', handleWebhookEventController);

// ==========================================
// 2. Browser Pixel to Server CAPI Bridge (Public/Client tracking)
// ==========================================
router.post('/capi/event', trackCapiEventController);

// ==========================================
// 3. Protected Meta Integration Management (RBAC: System Settings / Marketing)
// ==========================================
router.get('/config', authenticate, requireModuleAccess('System Settings'), getMetaConfigController);
router.patch('/config', authenticate, requireModuleAccess('System Settings'), updateMetaConfigController);
router.get('/oauth/url', authenticate, requireModuleAccess('System Settings'), getOAuthUrlController);
router.post('/oauth/callback', authenticate, requireModuleAccess('System Settings'), handleOAuthCallbackController);
router.post('/connect', authenticate, requireModuleAccess('System Settings'), connectAccountController);
router.post('/disconnect', authenticate, requireModuleAccess('System Settings'), disconnectAccountController);
router.post('/facebook/leadgen-subscription/retry', authenticate, requireModuleAccess('System Settings'), retryFacebookLeadgenSubscriptionController);
// Historical Lead Ads backfill: admins only (Super Admin / CEO / Admin). Dry run unless dryRun === false.
router.post('/leads/backfill', authenticate, authorizeRole(['ADMIN']), runMetaLeadBackfillController);

// ==========================================
// 4. WhatsApp & Omni Messaging (Enquiries / Sales CRM)
// ==========================================
router.get('/conversations', authenticate, getConversationsController);
router.get('/messages/:messageId/media', authenticate, getMetaMessageMediaController);
router.get('/whatsapp/templates', authenticate, getWhatsAppTemplatesController);
router.post('/whatsapp/send', authenticate, sendWhatsAppMessageController);
router.post('/whatsapp/test-connection', authenticate, requireModuleAccess('System Settings'), testWhatsAppConnectionController);

// ==========================================
// 5. Meta Analytics & Simulator
// ==========================================
router.get('/analytics', authenticate, getMetaAnalyticsController);
router.post('/simulate-lead', authenticate, simulateMetaLeadController);

export default router;


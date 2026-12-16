import { Request, Response } from 'express';
import { randomUUID } from 'crypto';
import prisma from '../utils/prisma';
import { assignLeadAutomatically } from '../services/leadAssignmentService';
import { resolveDefaultPipelineStageId } from '../services/pipelineStageService';
import { generateUniqueEnquiryReference } from '../services/enquiryReferenceService';
import { extractWhatsAppAttribution, formatAttributionNotes } from '../services/whatsappAttributionService';
import { sendUpgrowWhatsAppMessage, getUpgrowApiKey, isUpgrowWhatsAppEnabled } from '../services/upgrowWhatsAppService';
import {
  checkAndRecordProcessedEvent,
  isEventAlreadyProcessed,
  recordProcessedEvent,
} from '../services/metaService';

// Expected verification secret if configured by admin for Upgrow webhook
const UPGROW_WEBHOOK_SECRET = process.env.UPGROW_WEBHOOK_SECRET || process.env.META_VERIFY_TOKEN || 'utc_upgrow_webhook_secret_2026';

/**
 * 1. GET /api/upgrow/whatsapp/webhook - Webhook Verification / Challenge Handshake
 */
export async function verifyUpgrowWebhookController(req: Request, res: Response): Promise<void> {
  try {
    const token = req.query['token'] || req.query['verify_token'] || req.query['hub.verify_token'];
    const challenge = req.query['challenge'] || req.query['hub.challenge'];

    if (token && token === UPGROW_WEBHOOK_SECRET) {
      res.status(200).send(challenge || 'VERIFIED');
      return;
    }

    // Default friendly acknowledgment for webhook setup checkers
    res.status(200).json({
      status: isUpgrowWhatsAppEnabled() ? 'UPGROW_WEBHOOK_READY' : 'UPGROW_DISABLED',
      enabled: isUpgrowWhatsAppEnabled(),
      service: 'UTC Travel CRM WhatsApp Gateway',
      time: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('[Upgrow Webhook] Verification error:', error);
    res.sendStatus(500);
  }
}

function maskSenderForLog(sender?: string | null): string {
  if (!sender) return 'unknown';
  const str = String(sender).trim();
  const digits = str.replace(/\D/g, '');
  if (digits.length >= 6) {
    return `+${digits.slice(0, 2)}***${digits.slice(-4)}`;
  }
  if (str.length > 4) {
    return `${str.slice(0, 2)}***${str.slice(-2)}`;
  }
  return '***';
}

function logWebhookStep(
  step: 'WEBHOOK_RECEIVED' | 'RAW_PAYLOAD_SAVED' | 'RAW_PAYLOAD_SAVE_FAILED' | 'PROCESSING_STARTED' | 'PROCESSING_COMPLETED' | 'PROCESSING_FAILED',
  meta: Record<string, any>
): void {
  const payload = {
    service: 'UpgrowWhatsAppWebhook',
    step,
    timestamp: new Date().toISOString(),
    ...meta,
  };
  if (step === 'RAW_PAYLOAD_SAVE_FAILED' || step === 'PROCESSING_FAILED') {
    console.error(`[Upgrow Webhook] ${JSON.stringify(payload)}`);
  } else {
    console.log(`[Upgrow Webhook] ${JSON.stringify(payload)}`);
  }
}

// Per-key asynchronous mutex queue to prevent race conditions during concurrent webhook deliveries
const processingLocks = new Map<string, Promise<void>>();

async function withConcurrencyLock<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
  const prev = processingLocks.get(lockKey) || Promise.resolve();
  let releaseLock!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  const chained = prev.then(() => current, () => current);
  processingLocks.set(lockKey, chained);

  await prev.catch(() => {});
  try {
    return await task();
  } finally {
    releaseLock();
    if (processingLocks.get(lockKey) === chained) {
      processingLocks.delete(lockKey);
    }
  }
}

/**
 * Safely converts a candidate scalar phone field to a string (ignores objects, arrays, booleans, or message IDs)
 */
function toSafeScalarString(val: any): string {
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  return '';
}

/**
 * Extracts raw phone string across all supported UpGrow, message, and Meta Cloud API payload paths.
 * Explicitly ignores message_id or wamid.* strings.
 */
export function extractRawPhoneFromPayload(body: any): string {
  if (!body || typeof body !== 'object') return '';

  const leadData = (body.lead && typeof body.lead === 'object') ? body.lead : {};
  const contactData = (body.contact && typeof body.contact === 'object') ? body.contact : {};
  const dataObj = (body.data && typeof body.data === 'object') ? body.data : {};
  const messageObj = (body.message && typeof body.message === 'object') ? body.message : {};
  const firstMsg = Array.isArray(body.messages) && body.messages[0] && typeof body.messages[0] === 'object' ? body.messages[0] : {};
  const firstContact = Array.isArray(body.contacts) && body.contacts[0] && typeof body.contacts[0] === 'object' ? body.contacts[0] : {};
  const metaValue = body.entry?.[0]?.changes?.[0]?.value || {};
  const metaFirstMsg = Array.isArray(metaValue.messages) && metaValue.messages[0] && typeof metaValue.messages[0] === 'object' ? metaValue.messages[0] : {};
  const metaFirstContact = Array.isArray(metaValue.contacts) && metaValue.contacts[0] && typeof metaValue.contacts[0] === 'object' ? metaValue.contacts[0] : {};

  const candidates: any[] = [
    // UpGrow top-level and nested paths
    body.phone,
    body.sender,
    body.from,
    body.wa_id,
    body.mobile,
    body.number,
    body.whatsapp,
    contactData.phone,
    contactData.wa_id,
    firstContact.wa_id,
    firstContact.phone,
    dataObj.phone,
    dataObj.wa_id,
    dataObj.from,
    dataObj.sender,
    dataObj.mobile,
    dataObj.whatsapp,
    leadData.phone,
    leadData.whatsapp,
    leadData.mobile,
    leadData.wa_id,
    // Message payload paths
    messageObj.from,
    messageObj.phone,
    messageObj.sender,
    firstMsg.from,
    firstMsg.phone,
    // Meta Cloud API paths
    metaFirstMsg.from,
    metaFirstContact.wa_id,
  ];

  const messageIdVals = new Set(
    [
      body.message_id,
      body.messageId,
      messageObj.message_id,
      messageObj.id,
      firstMsg.id,
      metaFirstMsg.id,
    ]
      .map(v => toSafeScalarString(v))
      .filter(Boolean)
  );

  for (const raw of candidates) {
    const str = toSafeScalarString(raw);
    if (!str) continue;
    // Never treat a message_id or wamid.* as a phone number
    if (str.startsWith('wamid.') || messageIdVals.has(str)) continue;
    return str;
  }

  return '';
}

/**
 * Normalizes a phone string by stripping formatting characters while preserving country code.
 * Validates that it contains at least 10 digits and is not a malformed short ID.
 */
export function normalizeAndValidatePhone(rawPhone: string): {
  isValid: boolean;
  normalizedPhone: string;
  phoneFormatted: string;
  last10Digits: string;
} {
  const str = toSafeScalarString(rawPhone);
  if (!str || str.startsWith('wamid.')) {
    return { isValid: false, normalizedPhone: '', phoneFormatted: '', last10Digits: '' };
  }

  // Strip spaces, brackets, hyphens, dots, and non-digit characters
  const digitsOnly = str.replace(/\D/g, '');

  // Never allow empty or fewer-than-10-digit numbers (or absurdly long >15-digit IDs) to match customers
  if (digitsOnly.length < 10 || digitsOnly.length > 15) {
    return {
      isValid: false,
      normalizedPhone: digitsOnly,
      phoneFormatted: digitsOnly ? `+${digitsOnly}` : '',
      last10Digits: '',
    };
  }

  return {
    isValid: true,
    normalizedPhone: digitsOnly,
    phoneFormatted: `+${digitsOnly}`,
    last10Digits: digitsOnly.slice(-10),
  };
}

/**
 * Extracts customer display name from all supported UpGrow and Meta Cloud API locations
 */
export function extractSenderNameFromPayload(body: any): string {
  if (!body || typeof body !== 'object') return '';

  const leadData = (body.lead && typeof body.lead === 'object') ? body.lead : {};
  const contactData = (body.contact && typeof body.contact === 'object') ? body.contact : {};
  const dataObj = (body.data && typeof body.data === 'object') ? body.data : {};
  const metaValue = body.entry?.[0]?.changes?.[0]?.value || {};

  const candidates = [
    body.name,
    body.sender_name,
    body.senderName,
    body.contact_name,
    body.full_name,
    leadData.name,
    leadData.full_name,
    leadData.first_name ? `${leadData.first_name} ${leadData.last_name || ''}`.trim() : '',
    contactData.name,
    contactData.full_name,
    contactData.profile?.name,
    dataObj.name,
    dataObj.full_name,
    dataObj.contact?.name,
    body.contacts?.[0]?.profile?.name,
    body.contacts?.[0]?.name?.formatted_name,
    metaValue.contacts?.[0]?.profile?.name,
  ];

  for (const c of candidates) {
    const str = toSafeScalarString(c);
    if (str) return str;
  }
  return '';
}

/**
 * Extracts message content and normalized message type across text, media, interactive,
 * button, location, contact, referral/CTWA ad, and unsupported message payloads.
 */
export function extractMessageContentAndType(body: any): {
  content: string;
  messageType: string;
  hasInboundMessageOrLeadSignal: boolean;
} {
  if (!body || typeof body !== 'object') {
    return { content: '', messageType: 'TEXT', hasInboundMessageOrLeadSignal: false };
  }

  const leadData = (body.lead && typeof body.lead === 'object') ? body.lead : null;
  const dataObj = (body.data && typeof body.data === 'object') ? body.data : {};
  const metaValue = body.entry?.[0]?.changes?.[0]?.value || {};
  const metaMsg = Array.isArray(metaValue.messages) && metaValue.messages[0] ? metaValue.messages[0] : null;
  const arrayMsg = Array.isArray(body.messages) && body.messages[0] ? body.messages[0] : null;
  const objMsg = (body.message && typeof body.message === 'object') ? body.message : null;

  // Primary message object to inspect (Meta Cloud API message, messages[0], body.message, body.data, or root body)
  const msgNode = metaMsg || arrayMsg || objMsg || (dataObj.message && typeof dataObj.message === 'object' ? dataObj.message : null) || body;

  const explicitTypeRaw =
    toSafeScalarString(metaMsg?.type) ||
    toSafeScalarString(arrayMsg?.type) ||
    toSafeScalarString(objMsg?.type) ||
    toSafeScalarString(dataObj?.type) ||
    toSafeScalarString(body.message_type) ||
    toSafeScalarString(body.type);

  let detectedType = explicitTypeRaw ? explicitTypeRaw.toUpperCase() : 'TEXT';

  // 1. Direct Text extraction
  const textCandidates = [
    typeof body.message === 'string' ? body.message : '',
    objMsg?.text?.body,
    typeof objMsg?.text === 'string' ? objMsg.text : '',
    objMsg?.body,
    objMsg?.content,
    arrayMsg?.text?.body,
    typeof arrayMsg?.text === 'string' ? arrayMsg.text : '',
    arrayMsg?.body,
    metaMsg?.text?.body,
    typeof metaMsg?.text === 'string' ? metaMsg.text : '',
    typeof body.text === 'string' ? body.text : body.text?.body,
    typeof body.content === 'string' ? body.content : '',
    typeof body.body === 'string' ? body.body : '',
    typeof dataObj.text === 'string' ? dataObj.text : dataObj.text?.body,
    typeof dataObj.message === 'string' ? dataObj.message : '',
    typeof dataObj.content === 'string' ? dataObj.content : '',
    leadData?.message,
    leadData?.notes,
    leadData?.enquiry,
  ];

  for (const tc of textCandidates) {
    const str = toSafeScalarString(tc);
    if (str) {
      return { content: str, messageType: detectedType || 'TEXT', hasInboundMessageOrLeadSignal: true };
    }
  }

  // 2. Interactive messages (button_reply / list_reply)
  const interactive =
    metaMsg?.interactive ||
    arrayMsg?.interactive ||
    objMsg?.interactive ||
    dataObj?.interactive ||
    body.interactive;

  if (interactive && typeof interactive === 'object') {
    const btnTitle = toSafeScalarString(interactive.button_reply?.title) || toSafeScalarString(interactive.button_reply?.id);
    if (btnTitle) {
      return { content: btnTitle, messageType: 'INTERACTIVE', hasInboundMessageOrLeadSignal: true };
    }
    const listTitle = toSafeScalarString(interactive.list_reply?.title) || toSafeScalarString(interactive.list_reply?.description) || toSafeScalarString(interactive.list_reply?.id);
    if (listTitle) {
      const listDesc = toSafeScalarString(interactive.list_reply?.description);
      const combined = (listDesc && listDesc !== listTitle) ? `${listTitle} - ${listDesc}` : listTitle;
      return { content: combined, messageType: 'INTERACTIVE', hasInboundMessageOrLeadSignal: true };
    }
  }

  // 3. Quick-Reply Button messages (button.text / button.payload)
  const buttonObj =
    metaMsg?.button ||
    arrayMsg?.button ||
    objMsg?.button ||
    dataObj?.button ||
    body.button;

  if (buttonObj && typeof buttonObj === 'object') {
    const btnText = toSafeScalarString(buttonObj.text) || toSafeScalarString(buttonObj.title) || toSafeScalarString(buttonObj.payload);
    if (btnText) {
      return { content: btnText, messageType: 'BUTTON', hasInboundMessageOrLeadSignal: true };
    }
  }

  // 4. Image messages and captions
  const imageObj = metaMsg?.image || arrayMsg?.image || objMsg?.image || dataObj?.image || body.image;
  if (imageObj || detectedType === 'IMAGE') {
    const caption = toSafeScalarString(imageObj?.caption) || toSafeScalarString(msgNode?.caption) || toSafeScalarString(body.caption);
    return {
      content: caption ? `[Image] ${caption}` : '[Image Attachment]',
      messageType: 'IMAGE',
      hasInboundMessageOrLeadSignal: true,
    };
  }

  // 5. Document messages and filenames/captions
  const docObj = metaMsg?.document || arrayMsg?.document || objMsg?.document || dataObj?.document || body.document;
  if (docObj || detectedType === 'DOCUMENT') {
    const filename = toSafeScalarString(docObj?.filename) || toSafeScalarString(body.filename);
    const caption = toSafeScalarString(docObj?.caption) || toSafeScalarString(msgNode?.caption) || toSafeScalarString(body.caption);
    const details = [filename, caption].filter(Boolean).join(' - ');
    return {
      content: details ? `[Document: ${details}]` : '[Document Attachment]',
      messageType: 'DOCUMENT',
      hasInboundMessageOrLeadSignal: true,
    };
  }

  // 6. Video messages and captions
  const videoObj = metaMsg?.video || arrayMsg?.video || objMsg?.video || dataObj?.video || body.video;
  if (videoObj || detectedType === 'VIDEO') {
    const caption = toSafeScalarString(videoObj?.caption) || toSafeScalarString(msgNode?.caption) || toSafeScalarString(body.caption);
    return {
      content: caption ? `[Video] ${caption}` : '[Video Attachment]',
      messageType: 'VIDEO',
      hasInboundMessageOrLeadSignal: true,
    };
  }

  // 7. Audio / Voice messages
  const audioObj = metaMsg?.audio || arrayMsg?.audio || objMsg?.audio || dataObj?.audio || body.audio || metaMsg?.voice || body.voice;
  if (audioObj || detectedType === 'AUDIO' || detectedType === 'VOICE') {
    return {
      content: '[Audio Message]',
      messageType: 'AUDIO',
      hasInboundMessageOrLeadSignal: true,
    };
  }

  // 8. Location messages
  const locObj = metaMsg?.location || arrayMsg?.location || objMsg?.location || dataObj?.location || body.location;
  if (locObj && typeof locObj === 'object') {
    const locName = toSafeScalarString(locObj.name) || toSafeScalarString(locObj.address);
    const coords = (locObj.latitude !== undefined && locObj.longitude !== undefined)
      ? `${locObj.latitude}, ${locObj.longitude}`
      : '';
    const desc = [locName, coords].filter(Boolean).join(' ');
    return {
      content: desc ? `[Location: ${desc}]` : '[Location Shared]',
      messageType: 'LOCATION',
      hasInboundMessageOrLeadSignal: true,
    };
  }

  // 9. Contact card messages (message.contacts or type === 'contacts' / 'contact')
  const msgContacts = metaMsg?.contacts || arrayMsg?.contacts || objMsg?.contacts || dataObj?.contacts || (detectedType === 'CONTACTS' || detectedType === 'CONTACT' ? body.contacts : null);
  if (Array.isArray(msgContacts) && msgContacts.length > 0 && (msgContacts[0]?.name || msgContacts[0]?.phones || detectedType.startsWith('CONTACT'))) {
    const cName = toSafeScalarString(msgContacts[0]?.name?.formatted_name) || toSafeScalarString(msgContacts[0]?.name?.first_name) || toSafeScalarString(msgContacts[0]?.name);
    const cPhone = toSafeScalarString(msgContacts[0]?.phones?.[0]?.phone) || toSafeScalarString(msgContacts[0]?.phones?.[0]?.wa_id);
    const desc = [cName, cPhone].filter(Boolean).join(' ');
    return {
      content: desc ? `[Shared Contact: ${desc}]` : '[Contact Card Shared]',
      messageType: 'CONTACTS',
      hasInboundMessageOrLeadSignal: true,
    };
  }

  // 10. Referral / Click-to-WhatsApp Ad Headline or Body when message text is absent
  const referral =
    metaMsg?.referral ||
    arrayMsg?.referral ||
    objMsg?.referral ||
    dataObj?.referral ||
    body.referral;

  if (referral && typeof referral === 'object') {
    const headline = toSafeScalarString(referral.headline) || toSafeScalarString(referral.campaign_name) || toSafeScalarString(referral.ad_name);
    const refBody = toSafeScalarString(referral.body);
    const combined = [headline, refBody].filter(Boolean).join(' — ');
    return {
      content: combined ? `[Click-to-WhatsApp Ad: ${combined}]` : '[Click-to-WhatsApp Ad Enquiry]',
      messageType: detectedType || 'REFERRAL',
      hasInboundMessageOrLeadSignal: true,
    };
  }

  const rootHeadline = toSafeScalarString(body.headline);
  if (rootHeadline) {
    return {
      content: `[Click-to-WhatsApp Ad: ${rootHeadline}]`,
      messageType: detectedType || 'REFERRAL',
      hasInboundMessageOrLeadSignal: true,
    };
  }

  // 11. Unsupported / Withheld Meta Message or Errors array inside message
  const msgErrors = metaMsg?.errors || arrayMsg?.errors || objMsg?.errors;
  if (detectedType === 'UNSUPPORTED' || detectedType === 'UNKNOWN' || (Array.isArray(msgErrors) && msgErrors.length > 0)) {
    const errTitle = toSafeScalarString(msgErrors?.[0]?.title) || toSafeScalarString(msgErrors?.[0]?.details) || toSafeScalarString(msgErrors?.[0]?.message);
    return {
      content: errTitle ? `[Unsupported WhatsApp Message: ${errTitle}]` : '[Unsupported WhatsApp Message — Text unavailable from Meta]',
      messageType: 'UNSUPPORTED',
      hasInboundMessageOrLeadSignal: true,
    };
  }

  // Check if there is any lead/contact/message signal even without a text body
  const hasSignal = Boolean(
    metaMsg ||
    arrayMsg ||
    objMsg ||
    leadData ||
    body.destination ||
    body.campaign ||
    body.campaign_name ||
    (Array.isArray(metaValue.contacts) && metaValue.contacts.length > 0) ||
    (Array.isArray(body.contacts) && body.contacts.length > 0) ||
    body.contact ||
    (body.data && typeof body.data === 'object')
  );

  const fallbackDesc = detectedType && detectedType !== 'TEXT'
    ? `[WhatsApp ${detectedType} Message]`
    : 'Incoming enquiry via WhatsApp';

  return {
    content: fallbackDesc,
    messageType: detectedType || 'TEXT',
    hasInboundMessageOrLeadSignal: hasSignal,
  };
}

/**
 * Extracts ONLY a confirmed unique WhatsApp message ID for deduplication.
 * NEVER uses generic body.id (which can be a static Flow ID, Campaign ID, or Contact ID)
 * unless body.id explicitly starts with 'wamid.'.
 * NEVER uses Date.now() as a deduplication key.
 */
export interface CampaignFormSubmission {
  isForm: true;
  name: string;
  rawPhone: string;
  destination: string;
  campaignName: string;
  submissionId: string | null;
  formId: string | null;
  content: string;
}

/**
 * Detects and extracts campaign form submission payloads separately from WhatsApp messages.
 * Returns null for standard WhatsApp messages and status callbacks.
 */
export function extractCampaignFormSubmission(body: any): CampaignFormSubmission | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;

  // 1. Meta Leadgen: entry[].changes[].value.field_data
  const change = body.entry?.[0]?.changes?.[0];
  const changeVal = change?.value;
  if (change?.field === 'leadgen' || Array.isArray(changeVal?.field_data)) {
    const fields = Array.isArray(changeVal?.field_data) ? changeVal.field_data : [];
    let name = '';
    let rawPhone = '';
    let destination = '';
    for (const f of fields) {
      const k = toSafeScalarString(f?.name).toLowerCase();
      const v = toSafeScalarString(Array.isArray(f?.values) ? f.values[0] : f?.value);
      if (!v) continue;
      if (!name && (k.includes('name') || k === 'full_name')) name = v;
      else if (!rawPhone && (k.includes('phone') || k.includes('mobile') || k.includes('whatsapp'))) rawPhone = v;
      else if (!destination && (k.includes('city') || k.includes('destination') || k.includes('location'))) destination = v;
    }
    const formId = toSafeScalarString(changeVal?.form_id) || null;
    const submissionId = toSafeScalarString(changeVal?.leadgen_id) || null;
    const campaignName = toSafeScalarString(changeVal?.campaign_name || body.campaign_name) || (formId ? `Form ${formId}` : '');
    return {
      isForm: true,
      name,
      rawPhone,
      destination: destination || 'General Enquiry',
      campaignName,
      submissionId,
      formId,
      content: `Campaign Form Submission${campaignName ? ` (${campaignName})` : ''}${destination ? ` - ${destination}` : ''}`,
    };
  }

  const eventName = toSafeScalarString(body.event || body.type).toLowerCase();

  // 2. Nested lead: event: "lead_submitted" with lead.{name, phone}
  if (eventName === 'lead_submitted' && body.lead && typeof body.lead === 'object') {
    const l = body.lead;
    const name = toSafeScalarString(l.name || l.full_name || body.full_name || body.name);
    const rawPhone = toSafeScalarString(l.phone || l.phone_number || l.mobile || l.whatsapp);
    const destination = toSafeScalarString(l.destination || l.city || l.location || body.destination || body.city) || 'General Enquiry';
    const campaignName = toSafeScalarString(l.campaign_name || body.campaign_name || body.campaign);
    const formId = toSafeScalarString(l.form_id || body.form_id) || null;
    const submissionId = toSafeScalarString(l.id || l.submission_id || body.submission_id || body.event_id) || null;
    return {
      isForm: true,
      name,
      rawPhone,
      destination,
      campaignName,
      submissionId,
      formId,
      content: `Campaign Form Submission${campaignName ? ` (${campaignName})` : ''}${destination !== 'General Enquiry' ? ` - ${destination}` : ''}`,
    };
  }

  // 3. Generic form: event: "form_submission" with fields.{name, phone}
  if (eventName === 'form_submission' && body.fields && typeof body.fields === 'object') {
    const fl = body.fields;
    const name = toSafeScalarString(fl.name || fl.full_name || body.full_name || body.name);
    const rawPhone = toSafeScalarString(fl.phone || fl.phone_number || fl.mobile || fl.whatsapp);
    const destination = toSafeScalarString(fl.destination || fl.city || fl.location || body.destination || body.city) || 'General Enquiry';
    const campaignName = toSafeScalarString(body.campaign_name || fl.campaign_name || body.campaign);
    const formId = toSafeScalarString(body.form_id || fl.form_id) || null;
    const submissionId = toSafeScalarString(body.submission_id || body.id || fl.submission_id) || null;
    return {
      isForm: true,
      name,
      rawPhone,
      destination,
      campaignName,
      submissionId,
      formId,
      content: `Campaign Form Submission${campaignName ? ` (${campaignName})` : ''}${destination !== 'General Enquiry' ? ` - ${destination}` : ''}`,
    };
  }

  // 4. Flat form: full_name / phone_number / form_id (without WhatsApp message structures)
  const hasWhatsAppStructure = Boolean(
    body.messages || body.message || body.wa_id || body.entry?.[0]?.changes?.[0]?.value?.messages
  );
  if (!hasWhatsAppStructure && (body.form_id || body.phone_number)) {
    const name = toSafeScalarString(body.full_name || body.name);
    const rawPhone = toSafeScalarString(body.phone_number || body.phone || body.mobile);
    const destination = toSafeScalarString(body.destination || body.city || body.location) || 'General Enquiry';
    const campaignName = toSafeScalarString(body.campaign_name || body.campaign);
    const formId = toSafeScalarString(body.form_id) || null;
    const submissionId = toSafeScalarString(body.submission_id || body.lead_id || body.id) || null;
    return {
      isForm: true,
      name,
      rawPhone,
      destination,
      campaignName,
      submissionId,
      formId,
      content: `Campaign Form Submission${campaignName ? ` (${campaignName})` : ''}${destination !== 'General Enquiry' ? ` - ${destination}` : ''}`,
    };
  }

  return null;
}

export function extractTrustworthyMessageId(body: any): string | null {
  if (!body || typeof body !== 'object') return null;

  const messageObj = (body.message && typeof body.message === 'object') ? body.message : {};
  const dataObj = (body.data && typeof body.data === 'object') ? body.data : {};
  const firstMsg = Array.isArray(body.messages) && body.messages[0] && typeof body.messages[0] === 'object' ? body.messages[0] : {};
  const metaFirstMsg = body.entry?.[0]?.changes?.[0]?.value?.messages?.[0] || {};

  const explicitCandidates = [
    // 1. Prefer explicit wamid.* anywhere
    toSafeScalarString(body.wamid),
    toSafeScalarString(metaFirstMsg.id),
    toSafeScalarString(firstMsg.id),
    toSafeScalarString(messageObj.id),
    toSafeScalarString(messageObj.message_id),
    toSafeScalarString(messageObj.messageId),
    toSafeScalarString(body.message_id),
    toSafeScalarString(body.messageId),
    toSafeScalarString(dataObj.message_id),
    toSafeScalarString(dataObj.messageId),
    // Only allow body.id if it is explicitly a WhatsApp message ID (wamid.*)
    toSafeScalarString(body.id).startsWith('wamid.') ? toSafeScalarString(body.id) : '',
  ].filter(Boolean);

  // If any candidate starts with wamid., prefer it immediately
  const wamidCandidate = explicitCandidates.find(c => c.startsWith('wamid.'));
  if (wamidCandidate) return wamidCandidate;

  return explicitCandidates[0] || null;
}

/**
 * Determines whether the incoming webhook payload is strictly a delivery/read status callback
 * (and NOT a new lead or inbound customer message that happens to contain body.status = "success" / "NEW").
 */
export function classifyStatusCallback(body: any): {
  isStatusCallback: boolean;
  statusUpdates: Array<{ msgId: string; normalizedStatus: string }>;
} {
  if (!body || typeof body !== 'object') {
    return { isStatusCallback: false, statusUpdates: [] };
  }

  const DELIVERY_STATUS_KEYWORDS = new Set([
    'SENT',
    'DELIVERED',
    'READ',
    'SEEN',
    'FAILED',
    'UNDELIVERED',
    'DELETED',
    'WARNING',
  ]);

  function mapToNormalizedStatus(rawStatus: string): string {
    const upper = rawStatus.toUpperCase().trim();
    if (upper.includes('DELIVER') || upper === 'DELIVERED') return 'DELIVERED';
    if (upper.includes('READ') || upper === 'SEEN') return 'READ';
    if (upper.includes('FAIL') || upper === 'ERROR' || upper === 'UNDELIVERED') return 'FAILED';
    return 'SENT';
  }

  const metaValue = body.entry?.[0]?.changes?.[0]?.value || {};
  const statusesArray = Array.isArray(body.statuses)
    ? body.statuses
    : (Array.isArray(metaValue.statuses) ? metaValue.statuses : null);

  // Check if the payload also carries inbound messages or lead objects
  const hasMetaMessages = Array.isArray(metaValue.messages) && metaValue.messages.length > 0;
  const hasRootMessages = Array.isArray(body.messages) && body.messages.length > 0;
  const hasLeadObject = Boolean(body.lead && typeof body.lead === 'object' && Object.keys(body.lead).length > 0);
  const hasMessageObjectOrText = Boolean(
    body.message ||
    body.text ||
    body.content ||
    body.interactive ||
    body.button ||
    body.image ||
    body.document ||
    body.audio ||
    body.video ||
    body.location ||
    body.referral ||
    body.destination
  );

  // Case A: Explicit statuses array (Meta Cloud API or UpGrow statuses array) WITHOUT inbound messages
  if (statusesArray && statusesArray.length > 0 && !hasMetaMessages && !hasRootMessages && !hasLeadObject) {
    const updates: Array<{ msgId: string; normalizedStatus: string }> = [];
    for (const s of statusesArray) {
      const id = toSafeScalarString(s?.id) || toSafeScalarString(s?.message_id) || toSafeScalarString(s?.messageId);
      const st = toSafeScalarString(s?.status);
      if (id && st) {
        updates.push({ msgId: id, normalizedStatus: mapToNormalizedStatus(st) });
      }
    }
    return { isStatusCallback: true, statusUpdates: updates };
  }

  // Case B: Explicit status event type ("message_status", "status_update", "delivery_status")
  const eventType = toSafeScalarString(body.event || body.event_type || body.type).toLowerCase();
  const isExplicitStatusEvent =
    eventType === 'message_status' ||
    eventType === 'status_update' ||
    eventType === 'delivery_status' ||
    eventType === 'message.status';

  if (isExplicitStatusEvent && !hasLeadObject && !hasMetaMessages && !hasRootMessages) {
    const msgId =
      toSafeScalarString(body.message_id) ||
      toSafeScalarString(body.messageId) ||
      toSafeScalarString(body.wamid) ||
      toSafeScalarString(body.id);
    const rawStatus = toSafeScalarString(body.message_status || body.status);
    if (msgId && rawStatus) {
      return {
        isStatusCallback: true,
        statusUpdates: [{ msgId, normalizedStatus: mapToNormalizedStatus(rawStatus) }],
      };
    }
    return { isStatusCallback: true, statusUpdates: [] };
  }

  // Case C: Payload has no explicit event type, no lead/message/phone content,
  // and has an explicit delivery status keyword (SENT/DELIVERED/READ/FAILED) for a specific message_id
  const rawDeliveryStatus = toSafeScalarString(body.message_status || body.status).toUpperCase();
  const explicitMsgId = toSafeScalarString(body.message_id) || toSafeScalarString(body.messageId) || (toSafeScalarString(body.id).startsWith('wamid.') ? toSafeScalarString(body.id) : '');
  const extractedPhone = extractRawPhoneFromPayload(body);

  if (
    explicitMsgId &&
    DELIVERY_STATUS_KEYWORDS.has(rawDeliveryStatus) &&
    !hasLeadObject &&
    !hasMessageObjectOrText &&
    !hasMetaMessages &&
    !hasRootMessages &&
    !extractedPhone
  ) {
    return {
      isStatusCallback: true,
      statusUpdates: [{ msgId: explicitMsgId, normalizedStatus: mapToNormalizedStatus(rawDeliveryStatus) }],
    };
  }

  return { isStatusCallback: false, statusUpdates: [] };
}

/**
 * 2. POST /api/upgrow/whatsapp/webhook - Inbound WhatsApp Messages, Leads & Status Updates
 */
export async function handleUpgrowWebhookController(req: Request, res: Response): Promise<void> {
  const receivedAt = new Date();
  const body = req.body;

  // Integration switched OFF: acknowledge so UpGrow does not retry, but store and process nothing.
  if (!isUpgrowWhatsAppEnabled()) {
    console.log(`[Upgrow Webhook] Ignored at ${receivedAt.toISOString()}: integration is disabled.`);
    res.status(200).json({ received: true, processed: false, status: 'UPGROW_DISABLED' });
    return;
  }

  // Validate basic JSON payload structure
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    logWebhookStep('RAW_PAYLOAD_SAVE_FAILED', {
      receivedAt: receivedAt.toISOString(),
      reason: 'Invalid or empty JSON request body',
    });
    if (!res.headersSent) {
      res.status(400).json({ received: false, error: 'Invalid webhook payload' });
    }
    return;
  }

  // Optional secret verification via header or query parameter if configured
  const incomingSecret = req.headers['x-webhook-secret'] || req.headers['x-api-key'] || req.query['secret'];
  if (process.env.UPGROW_WEBHOOK_SECRET && incomingSecret && incomingSecret !== process.env.UPGROW_WEBHOOK_SECRET) {
    logWebhookStep('RAW_PAYLOAD_SAVE_FAILED', {
      receivedAt: receivedAt.toISOString(),
      reason: 'Webhook secret mismatch',
    });
    if (!res.headersSent) {
      res.status(401).json({ received: false, error: 'Unauthorized webhook secret' });
    }
    return;
  }

  // Extract preliminary metadata for Phase 1 raw webhook logging (without modifying or discarding original body)
  const candidatePhone = extractRawPhoneFromPayload(body);
  const candidateName = extractSenderNameFromPayload(body);
  const { content: candidateContent, messageType: detectedMessageType } = extractMessageContentAndType(body);
  const trustworthyMessageId = extractTrustworthyMessageId(body);

  const statusCallbackId =
    toSafeScalarString(body.statuses?.[0]?.id) ||
    toSafeScalarString(body.entry?.[0]?.changes?.[0]?.value?.statuses?.[0]?.id) ||
    '';

  const uniqueFallbackId = `upgrow_raw_${receivedAt.getTime()}_${Math.random().toString(36).substring(2, 8)}`;
  const rawExternalId = trustworthyMessageId || statusCallbackId || uniqueFallbackId;
  const rawSenderId = candidatePhone ? (candidatePhone.replace(/\D/g, '') || candidatePhone) : 'WEBHOOK_EVENT';
  const rawRecipientId = toSafeScalarString(body.recipient || body.to || body.entry?.[0]?.changes?.[0]?.value?.metadata?.display_phone_number) || 'UTC_WHATSAPP';

  logWebhookStep('WEBHOOK_RECEIVED', {
    receivedAt: receivedAt.toISOString(),
    eventId: rawExternalId,
    trustworthyMessageId,
    hasExplicitEventId: Boolean(trustworthyMessageId),
    sender: maskSenderForLog(candidatePhone),
    payloadKeys: Object.keys(body),
  });

  // ─── 1. Durable Raw Webhook Persistence BEFORE HTTP 200 & Business Logic ─────
  let rawWebhookRecordId: string;
  try {
    const persistedRecord = await prisma.metaMessage.create({
      data: {
        platform: 'WHATSAPP',
        externalId: rawExternalId,
        senderId: rawSenderId,
        senderName: candidateName || null,
        recipientId: rawRecipientId,
        direction: 'INBOUND',
        type: detectedMessageType || 'TEXT',
        content: candidateContent || '[RAW_WEBHOOK_EVENT]',
        status: 'RECEIVED',
        errorCode: `${UPGROW_QUEUE_PREFIX}0`,
        rawPayload: body,
      }
    }).catch(async (createErr: any) => {
      // If externalId already exists in MetaMessage (e.g. duplicate delivery or status update for existing message),
      // still persist a durable raw webhook log row with a collision-safe externalId so the raw event is never lost.
      if (createErr?.code === 'P2002') {
        const retryExternalId = `${rawExternalId}_dup_${receivedAt.getTime()}_${Math.random().toString(36).substring(2, 6)}`;
        return await prisma.metaMessage.create({
          data: {
            platform: 'WHATSAPP',
            externalId: retryExternalId,
            senderId: rawSenderId,
            senderName: candidateName || null,
            recipientId: rawRecipientId,
            direction: 'INBOUND',
            type: detectedMessageType || 'TEXT',
            content: candidateContent || '[RAW_WEBHOOK_EVENT_DUPLICATE]',
            status: 'RECEIVED',
            errorCode: `${UPGROW_QUEUE_PREFIX}0`,
            rawPayload: body,
          }
        });
      }
      throw createErr;
    });

    rawWebhookRecordId = persistedRecord.id;

    logWebhookStep('RAW_PAYLOAD_SAVED', {
      rawRecordId: rawWebhookRecordId,
      persistedExternalId: persistedRecord.externalId,
      eventId: rawExternalId,
      trustworthyMessageId,
      sender: maskSenderForLog(candidatePhone),
      receivedAt: receivedAt.toISOString(),
    });
  } catch (dbErr: any) {
    logWebhookStep('RAW_PAYLOAD_SAVE_FAILED', {
      eventId: rawExternalId,
      sender: maskSenderForLog(candidatePhone),
      receivedAt: receivedAt.toISOString(),
      errorCode: dbErr?.code || 'DB_PERSISTENCE_ERROR',
      errorMessage: dbErr?.message || String(dbErr),
    });

    if (!res.headersSent) {
      res.status(500).json({
        received: false,
        error: 'Failed to persist incoming webhook event',
      });
    }
    return;
  }

  // Acknowledge with HTTP 200 ONLY after the raw webhook payload has been durably saved in PostgreSQL
  if (!res.headersSent) {
    res.status(200).json({
      received: true,
      eventId: rawExternalId,
      recordId: rawWebhookRecordId,
    });
  }

  // ─── 2. Asynchronous Downstream Processing ───
  // The raw row is durably queued (status RECEIVED + UPGROW_Q marker). If this process dies before
  // processing finishes, the recovery sweeper re-claims and reprocesses the row.
  void processUpgrowWebhookRecord(rawWebhookRecordId).catch((err: any) => {
    console.error('[Upgrow Webhook] Inline processing dispatch error:', err?.message || err);
  });
}

// ─── Durable processing queue / recovery (Phase 1) ─────────────────────────────
// Queue state lives on the raw MetaMessage row (no schema change):
//   status RECEIVED   + errorCode "UPGROW_Q:<attemptsSoFar>"          → waiting to be (re)processed
//   status PROCESSING + errorCode "UPGROW_LEASE:<attempt>:<token>"     → claimed by one worker (lease = updatedAt + LEASE_MS)
//   terminal statuses (DELIVERED / IGNORED / DUPLICATE / status-callback / FAILED) clear the marker.
// Rows without an UPGROW_ marker (legacy rows, Meta rows, outbound rows) are never touched by recovery.
export const UPGROW_QUEUE_PREFIX = 'UPGROW_Q:';
export const UPGROW_LEASE_PREFIX = 'UPGROW_LEASE:';

function envMs(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}
const leaseMs = () => envMs('UPGROW_WEBHOOK_LEASE_MS', 5 * 60 * 1000);
const maxAttempts = () => envMs('UPGROW_WEBHOOK_MAX_ATTEMPTS', 5);
const retryBaseMs = () => envMs('UPGROW_WEBHOOK_RETRY_BASE_MS', 30 * 1000);
const recoveryGraceMs = () => envMs('UPGROW_WEBHOOK_RECOVERY_GRACE_MS', 30 * 1000);

function parseAttempt(code: string | null | undefined): number {
  if (!code) return 0;
  const rest = code.startsWith(UPGROW_LEASE_PREFIX)
    ? code.slice(UPGROW_LEASE_PREFIX.length)
    : code.startsWith(UPGROW_QUEUE_PREFIX) ? code.slice(UPGROW_QUEUE_PREFIX.length) : '';
  const n = parseInt(rest.split(':')[0], 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function retryBackoffMs(attemptsSoFar: number): number {
  if (attemptsSoFar <= 0) return 0;
  return Math.min(retryBaseMs() * 2 ** (attemptsSoFar - 1), 30 * 60 * 1000);
}

/** Test-only hook executed at the start of processing (used to simulate crashes/failures). */
let processingTestHook: ((recordId: string, attempt: number) => Promise<void> | void) | null = null;
export function __setUpgrowProcessingTestHook(hook: typeof processingTestHook): void {
  processingTestHook = hook;
}

/**
 * Atomically claims a queued (or lease-expired) raw webhook row.
 * Uses a single conditional UPDATE (compare-and-swap on status + errorCode marker), so across any number
 * of processes/instances at most one worker can win a given row.
 */
export async function claimUpgrowWebhookRecord(
  recordId: string,
  now: Date = new Date()
): Promise<{ leaseTag: string; attempt: number } | null> {
  const rec = await prisma.metaMessage.findUnique({
    where: { id: recordId },
    select: { status: true, errorCode: true, updatedAt: true },
  });
  if (!rec || !rec.errorCode) return null;

  const isQueued = rec.status === 'RECEIVED' && rec.errorCode.startsWith(UPGROW_QUEUE_PREFIX);
  const isExpiredLease =
    rec.status === 'PROCESSING' &&
    rec.errorCode.startsWith(UPGROW_LEASE_PREFIX) &&
    rec.updatedAt.getTime() < now.getTime() - leaseMs();
  if (!isQueued && !isExpiredLease) return null;

  // Q:<n> = n attempts so far; LEASE:<n> = attempt n never finished (crash/restart). Next attempt is n+1 either way.
  const effectiveAttempt = parseAttempt(rec.errorCode) + 1;

  if (effectiveAttempt > maxAttempts()) {
    await prisma.metaMessage.updateMany({
      where: { id: recordId, status: rec.status, errorCode: rec.errorCode },
      data: {
        status: 'FAILED',
        errorCode: 'MAX_ATTEMPTS_EXCEEDED',
        errorMessage: `Processing abandoned after ${effectiveAttempt - 1} attempts (lease expired or repeated failures)`,
      },
    });
    return null;
  }

  const leaseTag = `${UPGROW_LEASE_PREFIX}${effectiveAttempt}:${randomUUID()}`;
  const claimed = await prisma.metaMessage.updateMany({
    where: { id: recordId, status: rec.status, errorCode: rec.errorCode },
    data: { status: 'PROCESSING', errorCode: leaseTag },
  });
  return claimed.count === 1 ? { leaseTag, attempt: effectiveAttempt } : null;
}

/**
 * Claims and processes one raw webhook row. Safe to call from the webhook handler, the recovery
 * sweeper, or several instances concurrently. Returns true if this call performed the processing.
 */
export async function processUpgrowWebhookRecord(recordId: string): Promise<boolean> {
  // While disabled, leave queued rows exactly as they are (no claim, no status change).
  if (!isUpgrowWhatsAppEnabled()) return false;

  const claim = await claimUpgrowWebhookRecord(recordId);
  if (!claim) return false;

  const record = await prisma.metaMessage.findUnique({
    where: { id: recordId },
    select: { id: true, externalId: true, rawPayload: true },
  });
  const body: any = record?.rawPayload;
  if (!record || !body || typeof body !== 'object' || Array.isArray(body)) {
    await prisma.metaMessage.updateMany({
      where: { id: recordId, errorCode: claim.leaseTag },
      data: { status: 'FAILED', errorCode: 'MISSING_RAW_PAYLOAD', errorMessage: 'Raw payload missing; cannot reprocess' },
    });
    return true;
  }

  await runUpgrowWebhookProcessing(record.id, body, record.externalId || record.id, claim.leaseTag, claim.attempt);
  return true;
}

/**
 * Finds raw webhook rows left unprocessed (server restart, crash, failed attempt) and reprocesses them.
 */
export async function recoverPendingUpgrowWebhooks(limit = 50): Promise<{ scanned: number; processed: number }> {
  const now = Date.now();
  const candidates = await prisma.metaMessage.findMany({
    where: {
      platform: 'WHATSAPP',
      direction: 'INBOUND',
      status: { in: ['RECEIVED', 'PROCESSING'] },
      errorCode: { startsWith: 'UPGROW_' },
      updatedAt: { lt: new Date(now - recoveryGraceMs()) },
    },
    select: { id: true, status: true, errorCode: true, updatedAt: true },
    orderBy: { createdAt: 'asc' },
    take: limit,
  });

  let processed = 0;
  for (const c of candidates) {
    const age = now - c.updatedAt.getTime();
    if (c.status === 'RECEIVED' && age < retryBackoffMs(parseAttempt(c.errorCode))) continue;
    if (c.status === 'PROCESSING' && age < leaseMs()) continue;
    try {
      if (await processUpgrowWebhookRecord(c.id)) processed++;
    } catch (err: any) {
      console.error('[Upgrow Webhook] Recovery error for record', c.id, err?.message || err);
    }
  }
  if (processed > 0) {
    console.log(`[Upgrow Webhook] Recovery sweep reprocessed ${processed}/${candidates.length} pending webhook(s)`);
  }
  return { scanned: candidates.length, processed };
}

let recoveryTimer: NodeJS.Timeout | null = null;
let recoveryRunning = false;

/** Starts the background recovery sweeper (runs once shortly after startup, then periodically). */
export function startUpgrowWebhookRecovery(): void {
  if (recoveryTimer) return;
  if (!isUpgrowWhatsAppEnabled()) {
    console.log('[Upgrow Webhook] Recovery sweeper not started: integration is disabled (UPGROW_WHATSAPP_ENABLED != true).');
    return;
  }
  const tick = async () => {
    if (recoveryRunning) return;
    recoveryRunning = true;
    try {
      await recoverPendingUpgrowWebhooks();
    } catch (err: any) {
      console.error('[Upgrow Webhook] Recovery sweep failed:', err?.message || err);
    } finally {
      recoveryRunning = false;
    }
  };
  setTimeout(tick, 15 * 1000).unref();
  recoveryTimer = setInterval(tick, envMs('UPGROW_WEBHOOK_RECOVERY_INTERVAL_MS', 60 * 1000));
  recoveryTimer.unref();
}

export function stopUpgrowWebhookRecovery(): void {
  if (recoveryTimer) clearInterval(recoveryTimer);
  recoveryTimer = null;
}

async function runUpgrowWebhookProcessing(
  rawWebhookRecordId: string,
  body: any,
  rawExternalId: string,
  leaseTag: string,
  attempt: number
): Promise<void> {
  const trustworthyMessageId = extractTrustworthyMessageId(body);
  const candidatePhone = extractRawPhoneFromPayload(body);
  const rawRecipientId = toSafeScalarString(body.recipient || body.to || body.entry?.[0]?.changes?.[0]?.value?.metadata?.display_phone_number) || 'UTC_WHATSAPP';

    logWebhookStep('PROCESSING_STARTED', {
      rawRecordId: rawWebhookRecordId,
      eventId: rawExternalId,
      trustworthyMessageId,
      sender: maskSenderForLog(candidatePhone),
      attempt,
    });

    try {
      if (processingTestHook) await processingTestHook(rawWebhookRecordId, attempt);

      // ─── Case 1: Strict Delivery / Status Updates (sent, delivered, read, failed) ───
      const statusCheck = classifyStatusCallback(body);
      if (statusCheck.isStatusCallback) {
        let lastAppliedStatus = 'STATUS_CALLBACK';
        for (const upd of statusCheck.statusUpdates) {
          lastAppliedStatus = upd.normalizedStatus;
          await prisma.metaMessage.updateMany({
            where: {
              externalId: upd.msgId,
              id: { not: rawWebhookRecordId },
            },
            data: { status: upd.normalizedStatus }
          }).catch(() => {});
        }

        await prisma.metaMessage.updateMany({
          where: { id: rawWebhookRecordId, errorCode: leaseTag },
          data: {
            status: lastAppliedStatus,
            content: `[STATUS_CALLBACK: ${lastAppliedStatus}]`,
            errorCode: null,
          }
        }).catch(() => {});

        logWebhookStep('PROCESSING_COMPLETED', {
          rawRecordId: rawWebhookRecordId,
          eventId: rawExternalId,
          outcome: 'STATUS_UPDATE_APPLIED',
          updatesCount: statusCheck.statusUpdates.length,
          normalizedStatus: lastAppliedStatus,
        });
        return;
      }

      // ─── Case 1b: Campaign Form Submission ────────────────────────────────────────
      const formSubmission = extractCampaignFormSubmission(body);
      if (formSubmission) {
        const formPhone = normalizeAndValidatePhone(formSubmission.rawPhone);
        if (!formSubmission.rawPhone || !formPhone.isValid) {
          const errorReason = !formSubmission.rawPhone
            ? 'No phone number found in campaign form submission'
            : `Invalid phone number in campaign form (${formPhone.normalizedPhone.length} digits; minimum 10 required)`;

          await prisma.metaMessage.updateMany({
            where: { id: rawWebhookRecordId, errorCode: leaseTag },
            data: {
              status: 'IGNORED',
              content: formSubmission.content,
              errorCode: null,
              errorMessage: errorReason,
            }
          }).catch(() => {});

          logWebhookStep('PROCESSING_COMPLETED', {
            rawRecordId: rawWebhookRecordId,
            eventId: rawExternalId,
            outcome: 'IGNORED_INVALID_FORM_PHONE',
            reason: errorReason,
          });
          return;
        }

        const formEventId = formSubmission.submissionId ? `form:${formSubmission.submissionId}` : null;
        const formSource = formSubmission.campaignName
          ? `Campaign Form - ${formSubmission.campaignName}`
          : 'Campaign Form';
        const formLockKey = `upgrow_wa:${formPhone.last10Digits}`;

        const formOutcome = await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${formLockKey}))`;

          if (formEventId) {
            const alreadyDone = await tx.metaProcessedEvent.findUnique({ where: { eventId: formEventId } });
            if (alreadyDone) {
              const dupRes = await tx.metaMessage.updateMany({
                where: { id: rawWebhookRecordId, errorCode: leaseTag },
                data: {
                  status: 'DUPLICATE',
                  content: formSubmission.content,
                  errorCode: null,
                  errorMessage: `Duplicate form submission (${formEventId}) ignored`,
                }
              });
              return { status: 'DUPLICATE' as const, leaseLost: dupRes.count === 0 };
            }
          }

          let customer = await tx.customer.findFirst({
            where: {
              OR: [
                { whatsappNumber: { contains: formPhone.last10Digits } },
                { phone: { contains: formPhone.last10Digits } },
              ]
            },
            orderBy: { createdAt: 'asc' },
          });

          if (!customer) {
            const nameParts = (formSubmission.name || 'Campaign Lead').trim().split(/\s+/);
            const firstName = nameParts[0] || 'Campaign';
            const lastName = nameParts.slice(1).join(' ') || 'Lead';
            customer = await tx.customer.create({
              data: {
                firstName,
                lastName,
                email: `${formPhone.normalizedPhone}@form.utctravel.com`,
                phone: formPhone.phoneFormatted,
                whatsappNumber: formPhone.phoneFormatted,
              }
            });
          }

          const activeEnquiry = await tx.enquiry.findFirst({
            where: {
              customerId: customer.id,
              status: { notIn: ['CLOSED', 'LOST', 'NOT_INTERESTED'] },
            },
            orderBy: { createdAt: 'desc' },
          });

          const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
          let enquiryId: string;
          let createdNewEnquiry = false;

          const hasExplicitDifferentDest = Boolean(
            activeEnquiry &&
            formSubmission.destination &&
            formSubmission.destination !== 'General Enquiry' &&
            activeEnquiry.destination &&
            activeEnquiry.destination.toLowerCase() !== formSubmission.destination.toLowerCase()
          );

          const isWithin24Hours = activeEnquiry
            ? (Date.now() - activeEnquiry.createdAt.getTime()) <= TWENTY_FOUR_HOURS_MS
            : false;

          if (activeEnquiry && isWithin24Hours && !hasExplicitDifferentDest) {
            enquiryId = activeEnquiry.id;
          } else {
            const referenceNumber = await generateUniqueEnquiryReference();
            const newEnquiry = await tx.enquiry.create({
              data: {
                referenceNumber,
                source: formSource,
                status: 'NEW',
                customerId: customer.id,
                destination: formSubmission.destination || 'General Enquiry',
                message: formSubmission.content,
                preferredContact: 'PHONE',
              }
            });
            enquiryId = newEnquiry.id;
            createdNewEnquiry = true;

            const pipelineStageId = await resolveDefaultPipelineStageId(undefined, tx);
            const salesLead = await tx.salesLead.create({
              data: {
                title: `${formSource}: ${newEnquiry.destination} (${newEnquiry.referenceNumber})`,
                source: formSource,
                status: 'NEW',
                customerId: customer.id,
                pipelineStageId,
                enquiryId: newEnquiry.id,
              }
            });

            const assignResult = await assignLeadAutomatically(salesLead.id, tx);
            if (assignResult?.assignedTo?.id) {
              await tx.enquiryAssignment.create({
                data: {
                  enquiryId: newEnquiry.id,
                  employeeId: assignResult.assignedTo.id,
                }
              }).catch(() => {});
            }
          }

          if (formEventId) {
            await tx.metaProcessedEvent.create({
              data: {
                eventId: formEventId,
                eventType: 'CAMPAIGN_FORM',
                payloadSummary: `${formSource} (${formPhone.phoneFormatted})`,
              }
            });
          }

          const updRes = await tx.metaMessage.updateMany({
            where: { id: rawWebhookRecordId, errorCode: leaseTag },
            data: {
              status: 'DELIVERED',
              content: formSubmission.content,
              senderId: formPhone.normalizedPhone,
              senderName: formSubmission.name || null,
              customerId: customer.id,
              enquiryId,
              errorCode: null,
              errorMessage: null,
            }
          });

          return {
            status: 'DELIVERED' as const,
            leaseLost: updRes.count === 0,
            customerId: customer.id,
            enquiryId,
            createdNewEnquiry,
          };
        }, { maxWait: 10000, timeout: 25000 });

        logWebhookStep('PROCESSING_COMPLETED', {
          rawRecordId: rawWebhookRecordId,
          eventId: rawExternalId,
          outcome: formOutcome.status === 'DUPLICATE' ? 'DUPLICATE_FORM_IGNORED' : 'CAMPAIGN_FORM_PROCESSED',
          ...formOutcome,
        });
        return;
      }

      // ─── Case 2: Inbound Message / New Lead ───────────────────────────────────────
      const rawPhone = extractRawPhoneFromPayload(body);
      const rawName = extractSenderNameFromPayload(body);
      const { content: rawContent, messageType } = extractMessageContentAndType(body);
      const phoneValidation = normalizeAndValidatePhone(rawPhone);

      if (!rawPhone || !phoneValidation.isValid) {
        const errorReason = !rawPhone
          ? 'No sender phone number found in webhook payload'
          : `Invalid sender phone number (${phoneValidation.normalizedPhone.length} digits; minimum 10 required)`;

        await prisma.metaMessage.updateMany({
          where: { id: rawWebhookRecordId, errorCode: leaseTag },
          data: {
            status: 'IGNORED',
            errorCode: !rawPhone ? 'MISSING_PHONE' : 'INVALID_PHONE',
            errorMessage: errorReason,
          }
        }).catch(() => {});

        logWebhookStep('PROCESSING_COMPLETED', {
          rawRecordId: rawWebhookRecordId,
          eventId: rawExternalId,
          sender: maskSenderForLog(rawPhone),
          outcome: !rawPhone ? 'IGNORED_MISSING_PHONE' : 'IGNORED_INVALID_PHONE',
        });
        return;
      }

      const { normalizedPhone, phoneFormatted, last10Digits } = phoneValidation;
      const leadData = (body.lead && typeof body.lead === 'object') ? body.lead : {};
      const metaFirstMsg = body.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
      const msgNodeForAttribution = metaFirstMsg || (Array.isArray(body.messages) ? body.messages[0] : null) || body.message || body;

      // Serialize processing per normalized phone (and trustworthyMessageId) so concurrent deliveries
      // for the same customer or same message ID never race to create duplicate customers/enquiries/leads.
      const lockKey = `wa_phone_${last10Digits}`;

      await withConcurrencyLock(lockKey, async () => {
        const txResult = await prisma.$transaction(async (tx) => {
          // Cross-instance PostgreSQL advisory lock per customer phone (covers both new & existing customers)
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

          // ─── 3. Trustworthy Message-ID Deduplication Check (Authoritative, inside TX) ─
          if (trustworthyMessageId) {
            const existingEvt = await tx.metaProcessedEvent.findUnique({
              where: { eventId: trustworthyMessageId }
            });
            if (existingEvt) {
              return { outcome: 'DUPLICATE' as const };
            }
          }

          // ─── 4. Customer Find or Create (Safe 10-Digit Validated Match) ─────────
          let customer = await tx.customer.findFirst({
            where: {
              OR: [
                { whatsappNumber: { contains: last10Digits } },
                { phone: { contains: last10Digits } }
              ]
            }
          });

          const parsedName = (rawName || 'WhatsApp Traveller').trim().split(' ');
          const firstName = parsedName[0] || 'WhatsApp';
          const lastName = parsedName.slice(1).join(' ') || 'Traveller';

          if (!customer) {
            customer = await tx.customer.create({
              data: {
                firstName,
                lastName,
                email: `${normalizedPhone}@whatsapp.utctravel.com`,
                phone: phoneFormatted,
                whatsappNumber: phoneFormatted,
              }
            });
          } else if (rawName && (customer.firstName === 'WhatsApp' || !customer.lastName)) {
            await tx.customer.update({
              where: { id: customer.id },
              data: { firstName, lastName }
            }).catch(() => {});
          }

          // ─── 5. Enquiry Mapping & Creation (24-Hour Repeat-Enquiry Rule) ───────
          let enquiryId: string | undefined = undefined;
          const now = new Date();
          const explicitDestination = toSafeScalarString(leadData.destination || body.destination || body.data?.destination);

          const activeEnquiry = await tx.enquiry.findFirst({
            where: {
              customerId: customer.id,
              status: { notIn: ['CLOSED', 'LOST', 'NOT_INTERESTED'] }
            },
            include: {
              assignments: true,
              salesLead: true,
            },
            orderBy: { createdAt: 'desc' }
          });

          const within24Hours = activeEnquiry
            ? (now.getTime() - activeEnquiry.createdAt.getTime()) <= 24 * 60 * 60 * 1000
            : false;
          const destinationChanged = Boolean(
            activeEnquiry &&
            explicitDestination &&
            activeEnquiry.destination &&
            explicitDestination.toLowerCase() !== activeEnquiry.destination.toLowerCase()
          );

          if (activeEnquiry && within24Hours && !destinationChanged) {
            enquiryId = activeEnquiry.id;

            // Self-healing: If the active enquiry has an unassigned or missing SalesLead, ensure it gets linked & assigned
            if (!activeEnquiry.salesLead) {
              const pipelineStageId = await resolveDefaultPipelineStageId(undefined, tx);
              const createdLead = await tx.salesLead.create({
                data: {
                  title: `WhatsApp (Upgrow): ${activeEnquiry.destination || 'General'} (${activeEnquiry.referenceNumber})`,
                  source: activeEnquiry.source || 'WhatsApp (Upgrow)',
                  status: 'NEW',
                  customerId: customer.id,
                  pipelineStageId,
                  enquiryId: activeEnquiry.id,
                }
              });
              await assignLeadAutomatically(createdLead.id, tx).catch(err => {
                console.error('[Upgrow WhatsApp] Auto-assignment error on active lead:', err);
              });
            } else if (!activeEnquiry.salesLead.assignedToId || activeEnquiry.assignments.length === 0 || !activeEnquiry.salesLead.pipelineStageId) {
              if (!activeEnquiry.salesLead.pipelineStageId) {
                const defaultStageId = await resolveDefaultPipelineStageId(undefined, tx);
                await tx.salesLead.update({
                  where: { id: activeEnquiry.salesLead.id },
                  data: { pipelineStageId: defaultStageId }
                }).catch(() => {});
              }
              await assignLeadAutomatically(activeEnquiry.salesLead.id, tx).catch(err => {
                console.error('[Upgrow WhatsApp] Auto-assignment error on unassigned lead:', err);
              });
            }
          } else {
            // New enquiry: either no active enquiry, >24h expired, or explicit new destination
            const referenceNumber = await generateUniqueEnquiryReference();

            const attribution = await extractWhatsAppAttribution(msgNodeForAttribution, body);
            const sourceName = attribution.sourceTag;
            const campaignAttributionNote = formatAttributionNotes(attribution);

            let destination = explicitDestination;
            if (!destination && attribution.campaignName && attribution.campaignName !== 'Meta Ad') {
              destination = attribution.campaignName;
            }
            if (!destination) {
              destination = 'General Enquiry';
            }

            const newEnquiry = await tx.enquiry.create({
              data: {
                referenceNumber,
                source: sourceName,
                status: 'NEW',
                customerId: customer.id,
                destination,
                message: rawContent || 'Incoming enquiry via WhatsApp',
                preferredContact: 'WHATSAPP',
              }
            });

            enquiryId = newEnquiry.id;

            const pipelineStageId = await resolveDefaultPipelineStageId(undefined, tx);

            const salesLead = await tx.salesLead.create({
              data: {
                title: `${sourceName}: ${destination} (${newEnquiry.referenceNumber})`,
                source: sourceName,
                status: 'NEW',
                customerId: customer.id,
                pipelineStageId,
                enquiryId: newEnquiry.id,
                requirements: campaignAttributionNote ? {
                  create: {
                    destination,
                    notes: campaignAttributionNote,
                  }
                } : undefined,
              }
            });

            if (campaignAttributionNote) {
              await tx.auditLog.create({
                data: {
                  userId: null,
                  userEmail: 'WhatsApp Webhook Gateway',
                  action: 'WHATSAPP_CAMPAIGN_ATTRIBUTION',
                  module: 'Enquiries',
                  recordId: newEnquiry.id,
                  details: `Originating Campaign: ${sourceName}. ${campaignAttributionNote.replace(/\n/g, ' | ')}`,
                }
              }).catch(() => {});
            }

            // ─── 6. Strict Sequential Round-Robin Lead Assignment ──────────────────
            const assignResult = await assignLeadAutomatically(salesLead.id, tx).catch((err) => {
              console.error('[Upgrow WhatsApp] Error in sequential round robin assignment:', err);
              return null;
            });

            if (assignResult?.assignedTo?.id) {
              const existingAssignment = await tx.enquiryAssignment.findFirst({
                where: { enquiryId: newEnquiry.id, employeeId: assignResult.assignedTo.id }
              });
              if (!existingAssignment) {
                await tx.enquiryAssignment.create({
                  data: {
                    enquiryId: newEnquiry.id,
                    employeeId: assignResult.assignedTo.id,
                  }
                }).catch(() => {});
              }
            }
          }

          // ─── 7. Mark Confirmed Unique Message ID as Processed INSIDE Transaction ─
          if (trustworthyMessageId) {
            await tx.metaProcessedEvent.create({
              data: {
                eventId: trustworthyMessageId,
                eventType: 'MESSAGE',
                payloadSummary: `Upgrow WhatsApp ${trustworthyMessageId} from ${maskSenderForLog(phoneFormatted)}`,
              }
            });
          }

          return { outcome: 'PROCESSED' as const, customer, enquiryId };
        }, { maxWait: 10000, timeout: 25000 });

        if (txResult.outcome === 'DUPLICATE') {
          await prisma.metaMessage.updateMany({
            where: { id: rawWebhookRecordId, errorCode: leaseTag },
            data: {
              status: 'DUPLICATE',
              errorCode: 'DUPLICATE_EVENT',
              errorMessage: `Duplicate messageId ${trustworthyMessageId} skipped`,
            }
          }).catch(() => {});

          logWebhookStep('PROCESSING_COMPLETED', {
            rawRecordId: rawWebhookRecordId,
            eventId: trustworthyMessageId,
            sender: maskSenderForLog(phoneFormatted),
            outcome: 'DUPLICATE_SKIPPED',
          });
          return;
        }

        const { customer, enquiryId } = txResult;

        // ─── 8. Update Raw Inbound Message Record with Linked Customer & Enquiry ────
        await prisma.metaMessage.updateMany({
          where: { id: rawWebhookRecordId, errorCode: leaseTag },
          data: {
            senderId: normalizedPhone,
            senderName: rawName || `${customer.firstName} ${customer.lastName || ''}`.trim(),
            recipientId: rawRecipientId,
            type: messageType || 'TEXT',
            content: rawContent || '[WhatsApp Attachment/Media]',
            status: 'DELIVERED',
            customerId: customer.id,
            enquiryId: enquiryId || null,
            errorCode: null,
            errorMessage: null,
          }
        });

        logWebhookStep('PROCESSING_COMPLETED', {
          rawRecordId: rawWebhookRecordId,
          eventId: trustworthyMessageId || rawExternalId,
          trustworthyMessageId,
          sender: maskSenderForLog(phoneFormatted),
          customerId: customer.id,
          enquiryId: enquiryId || null,
          outcome: 'PROCESSED_AND_LINKED',
        });
      });
    } catch (err: any) {
      const errorCode = err?.code ? String(err.code) : 'PROCESSING_ERROR';
      const errorMessage = err?.message ? String(err.message).slice(0, 1000) : String(err).slice(0, 1000);
      const exhausted = attempt >= maxAttempts();

      // Fenced on our lease tag: if the lease was taken over by another worker, do not overwrite its state.
      await prisma.metaMessage.updateMany({
        where: { id: rawWebhookRecordId, errorCode: leaseTag },
        data: exhausted
          ? { status: 'FAILED', errorCode, errorMessage: `[attempt ${attempt}] ${errorMessage}` }
          : { status: 'RECEIVED', errorCode: `${UPGROW_QUEUE_PREFIX}${attempt}`, errorMessage: `[attempt ${attempt}] ${errorCode}: ${errorMessage}`.slice(0, 1000) },
      }).catch((updateErr: any) => {
        console.error('[Upgrow Webhook] Failed to record processing error on raw MetaMessage row:', updateErr?.message || updateErr);
      });

      logWebhookStep('PROCESSING_FAILED', {
        rawRecordId: rawWebhookRecordId,
        eventId: rawExternalId,
        trustworthyMessageId,
        sender: maskSenderForLog(candidatePhone),
        attempt,
        willRetry: !exhausted,
        errorCode,
        errorMessage: err?.message || String(err),
      });
    }
}

/**
 * 3. POST /api/upgrow/whatsapp/send - Secure Backend Outbound Dispatch
 * Accessible by authenticated CRM staff (Sales Executives, Managers, Admins)
 */
export async function sendUpgrowWhatsAppMessageController(req: Request, res: Response): Promise<void> {
  try {
    const { to, text, message, type, templateName, mediaUrl, enquiryId, customerId } = req.body;

    if (!to) {
      res.status(400).json({ success: false, message: 'Recipient phone number (to) is required.' });
      return;
    }

    const messageContent = text || message || '';
    if (!messageContent && !templateName && !mediaUrl) {
      res.status(400).json({ success: false, message: 'Message text, template, or media is required.' });
      return;
    }

    // Consent Validation
    if (customerId) {
      const customer = await prisma.customer.findUnique({ where: { id: customerId } });
      if (customer && (customer as any).marketingConsent === false) {
        res.status(400).json({
          success: false,
          message: 'Customer has opted out of messaging consent.'
        });
        return;
      }
    }

    const result = await sendUpgrowWhatsAppMessage({
      to,
      text: messageContent,
      type,
      templateName,
      mediaUrl,
      enquiryId,
      customerId,
    });

    if (result.success) {
      res.status(200).json({
        success: true,
        message: 'WhatsApp message dispatched successfully via Upgrow Sales Flow.',
        data: result,
      });
    } else {
      res.status(400).json({
        success: false,
        message: result.error || 'Failed to dispatch message via Upgrow Sales Flow.',
      });
    }
  } catch (err: any) {
    console.error('[Upgrow WhatsApp] send controller error:', err);
    res.status(500).json({ success: false, message: 'Internal server error while sending message.' });
  }
}

/**
 * 4. GET /api/upgrow/whatsapp/status - Check Upgrow Service Connection Status
 */
export async function getUpgrowStatusController(_req: Request, res: Response): Promise<void> {
  const apiKeyConfigured = Boolean(getUpgrowApiKey());
  res.status(200).json({
    success: true,
    data: {
      provider: 'Upgrow Sales Flow / UpGrow Connect',
      enabled: isUpgrowWhatsAppEnabled(),
      isConfigured: apiKeyConfigured,
      apiBase: 'https://wa.upgrowsalesflow.com/api/v1/',
      messageEndpoint: 'https://wa.upgrowsalesflow.com/api/v1/messages.php',
      webhookUrl: '/api/upgrow/whatsapp/webhook',
    }
  });
}


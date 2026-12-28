import { useState, useEffect } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../../../services/api';
import { 
  ArrowLeft, Phone, Mail, Calendar, MapPin, Wallet, Clock, Users, ChevronDown, StickyNote,
  MessageCircle, Plus, CheckCircle2, XCircle, AlertCircle, Edit, Check, Trash2, Activity, UserCheck 
} from 'lucide-react';
import { Timeline, TimelineEvent } from '../../../components/common/Timeline';
import { timelineService } from '../../../services/timelineService';
import { useAuth } from '../../../context/AuthContext';
import { toDateTimeInput, fromDateTimeInput } from '../../../utils/timeUtils';
import EnquiryAssignmentModal from '../../../components/admin/crm/EnquiryAssignmentModal';
import LeadFormResponses, { LeadFormResponse } from '../../../components/admin/crm/LeadFormResponses';
import { parseLeadMessage, isPlaceholderLeadEmail } from '../../../components/admin/crm/leadMessage';

interface FollowUpItem {
  id: string;
  type: string;
  notes?: string;
  scheduledFor: string;
  status: string;
  employeeId: string;
  employee?: { id: string; firstName: string; lastName: string };
}

interface EnquiryDetailData {
  id: string;
  referenceNumber: string;
  source: string;
  status: string;
  destination?: string;
  travelDate?: string;
  travellerCount?: number;
  adultCount?: number;
  childCount?: number;
  budgetRange?: string;
  message?: string;
  specialRequests?: string;
  createdAt: string;
  customer: {
    id: string;
    firstName: string;
    lastName?: string;
    email: string;
    phone?: string;
    whatsappNumber?: string;
  };
  package?: { title: string; slug: string; basePrice?: number; currency?: string } | null;
  assignments: Array<{ employee: { id: string; firstName: string; lastName: string } }>;
  salesLead?: {
    id: string;
    assignedToId?: string | null;
    assignmentType?: string | null;
    assignedTo?: { id: string; firstName: string; lastName: string } | null;
  } | null;
  notes: Array<{ id: string; text: string; createdAt: string; authorId: string }>;
  followUps: FollowUpItem[];
  statusHistory: Array<{ id: string; oldStatus?: string; newStatus: string; createdAt: string; remarks?: string }>;
  messages?: Array<{
    id: string;
    platform: string;
    externalId?: string;
    senderId: string;
    senderName?: string;
    direction: 'INBOUND' | 'OUTBOUND';
    content: string;
    status: string;
    type: string;
    templateName?: string;
    createdAt: string;
  }>;
  formResponses?: LeadFormResponse[];
}

function VoiceMessagePlayer({ messageId }: { messageId: string }) {
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadAudio = async () => {
    if (audioUrl || loading) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.get(`/meta/messages/${messageId}/media`, { responseType: 'blob' });
      const url = URL.createObjectURL(res.data);
      setAudioUrl(url);
    } catch (err: any) {
      setError('Audio unavailable or expired');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    return () => {
      if (audioUrl) URL.revokeObjectURL(audioUrl);
    };
  }, [audioUrl]);

  if (error) {
    return <p className="text-[11px] italic opacity-75 mt-1">{error}</p>;
  }
  if (audioUrl) {
    return (
      <audio controls autoPlay preload="metadata" src={audioUrl} className="w-full max-w-[260px] h-8 mt-1.5" />
    );
  }
  return (
    <button
      type="button"
      onClick={loadAudio}
      disabled={loading}
      className="mt-1.5 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-[11px] font-medium transition-colors"
    >
      {loading ? 'Loading audio...' : '▶ Play Voice Note'}
    </button>
  );
}

const CARD = 'bg-white rounded-2xl shadow-sm border border-slate-200/80';

const STATUS_STYLES: Record<string, string> = {
  NEW: 'bg-sky-50 border-sky-200 text-sky-800',
  FOLLOW_UP: 'bg-amber-50 border-amber-200 text-amber-900',
  CONVERTED: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  NOT_INTERESTED: 'bg-slate-100 border-slate-300 text-slate-700',
  LOST: 'bg-slate-100 border-slate-300 text-slate-700',
  CLOSED: 'bg-slate-100 border-slate-300 text-slate-700',
};

const FOLLOW_UP_TYPES: Record<string, string> = {
  CALL: 'Phone call',
  WHATSAPP: 'WhatsApp',
  EMAIL: 'Email',
  MEETING: 'Meeting',
  OTHER: 'Other',
};

const formatDate = (value: string) => new Date(value).toLocaleDateString(undefined, { dateStyle: 'medium' });
const formatDateTime = (value: string) =>
  new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const initialsOf = (name: string) =>
  name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join('').toUpperCase();

function Fact({ icon: Icon, label, value }: { icon: typeof MapPin; label: string; value?: string | null }) {
  return (
    <div className="flex items-start gap-3 min-w-0">
      <div className="w-9 h-9 rounded-lg bg-slate-100 text-slate-500 flex items-center justify-center shrink-0">
        <Icon className="w-4 h-4" />
      </div>
      <div className="min-w-0">
        <dt className="text-xs text-slate-500">{label}</dt>
        <dd className={`text-sm mt-0.5 break-words ${value ? 'font-semibold text-slate-900' : 'text-slate-400'}`}>
          {value || 'Not specified'}
        </dd>
      </div>
    </div>
  );
}

function PendingFollowUp({ item, overdue, disabled, onStatus, onEdit }: {
  item: FollowUpItem;
  overdue: boolean;
  disabled: boolean;
  onStatus: (status: 'COMPLETED' | 'CANCELLED') => void;
  onEdit: () => void;
}) {
  return (
    <div className={`border rounded-xl p-3.5 ${overdue ? 'bg-red-50/60 border-red-200' : 'bg-white border-slate-200'}`}>
      <div className="flex items-start justify-between gap-2">
        <p className="text-sm font-semibold text-slate-900">{FOLLOW_UP_TYPES[item.type] || item.type}</p>
        <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${overdue ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-800'}`}>
          {overdue ? 'Overdue' : 'Upcoming'}
        </span>
      </div>
      <p className={`text-xs mt-0.5 ${overdue ? 'text-red-700' : 'text-slate-500'}`}>{formatDateTime(item.scheduledFor)}</p>
      {item.notes && <p className="text-sm text-slate-700 mt-2 whitespace-pre-wrap break-words">{item.notes}</p>}
      {item.employee && (
        <p className="text-xs text-slate-500 mt-1">Assigned to {item.employee.firstName} {item.employee.lastName}</p>
      )}
      <div className="flex items-center gap-1 mt-3">
        <button
          type="button"
          disabled={disabled}
          onClick={() => onStatus('COMPLETED')}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white transition-colors disabled:opacity-50"
        >
          <Check className="w-3.5 h-3.5" /> Complete
        </button>
        <button
          type="button"
          onClick={onEdit}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-slate-600 hover:bg-slate-100 transition-colors"
        >
          <Edit className="w-3.5 h-3.5" /> Reschedule
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => onStatus('CANCELLED')}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-slate-600 hover:bg-red-50 hover:text-red-700 transition-colors disabled:opacity-50"
        >
          <XCircle className="w-3.5 h-3.5" /> Cancel
        </button>
      </div>
    </div>
  );
}

export default function EnquiryDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { hasRole, hasPermission } = useAuth();

  const [isFollowUpModalOpen, setIsFollowUpModalOpen] = useState(false);
  const [isNoteModalOpen, setIsNoteModalOpen] = useState(false);
  const [isEditFollowUpMode, setIsEditFollowUpMode] = useState(false);
  const [editingFollowUpId, setEditingFollowUpId] = useState<string | null>(null);
  const [isAssignModalOpen, setIsAssignModalOpen] = useState(false);

  const canManageAssignments =
    hasRole(['CEO / Super Admin', 'SUPER_ADMIN', 'CEO', 'Admin', 'ADMIN', 'Sales Manager', 'SALES_MANAGER']) ||
    hasPermission('enquiries:manage') ||
    hasPermission('sales_crm:manage');

  const canDeleteEnquiry =
    hasRole(['CEO / Super Admin', 'SUPER_ADMIN', 'CEO', 'Admin', 'ADMIN', 'Sales Manager', 'SALES_MANAGER']);

  // Delete modal states
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const handleDeleteConfirm = async () => {
    if (!id) return;
    setIsDeleting(true);
    setDeleteError(null);
    try {
      const res = await api.delete(`/enquiries/${id}`);
      if (res.data.success) {
        queryClient.invalidateQueries({ queryKey: ['enquiries'] });
        queryClient.invalidateQueries({ queryKey: ['enquiry-stats'] });
        navigate('/admin/enquiries', { state: { message: 'Enquiry deleted successfully.' } });
      } else {
        setDeleteError(res.data.message || 'Failed to delete enquiry.');
      }
    } catch (err: any) {
      console.error('Delete enquiry error:', err);
      const msg = err.response?.data?.message || err.message || 'Failed to delete enquiry. Please try again.';
      setDeleteError(msg);
    } finally {
      setIsDeleting(false);
    }
  };

  const [followUpFormData, setFollowUpFormData] = useState({
    type: 'CALL',
    scheduledFor: '',
    employeeId: '',
    notes: '',
  });

  const [newNoteText, setNewNoteText] = useState('');
  const [waReplyText, setWaReplyText] = useState('');
  const [isSendingWa, setIsSendingWa] = useState(false);
  const [sendMode, setSendMode] = useState<'TEXT' | 'TEMPLATE'>('TEXT');
  const [selectedTemplateName, setSelectedTemplateName] = useState('');
  const [templateParam1, setTemplateParam1] = useState('');
  const [templateParam2, setTemplateParam2] = useState('');

  // Fetch approved WhatsApp message templates
  const { data: templatesData } = useQuery<{ data: any[] }>({
    queryKey: ['whatsapp-templates'],
    queryFn: async () => {
      const res = await api.get('/meta/whatsapp/templates');
      return res.data;
    },
  });

  const templates = templatesData?.data || [];

  // Fetch enquiry detail
  const { data: enquiryData, isLoading, isError, refetch } = useQuery<{ data: EnquiryDetailData }>({
    queryKey: ['enquiry', id],
    queryFn: async () => {
      const res = await api.get(`/enquiries/${id}`);
      return res.data;
    },
    enabled: !!id,
  });

  // Fetch employees for follow-up assignment dropdown
  const { data: employeesData } = useQuery<{ data: Array<{ id: string; firstName: string; lastName: string }> }>({
    queryKey: ['employees-simple'],
    queryFn: async () => {
      const res = await api.get('/hr/employees');
      return res.data;
    },
  });

  const enquiry = enquiryData?.data;
  const employees = employeesData?.data || [];

  const { data: timelineEvents = [], isLoading: isLoadingTimeline } = useQuery<TimelineEvent[]>({
    queryKey: ['timeline', 'ENQUIRY', id],
    queryFn: async () => {
      const res = await timelineService.getTimeline('ENQUIRY', id!);
      return res;
    },
    enabled: !!id,
  });

  // Update Status Mutation
  const updateStatusMutation = useMutation({
    mutationFn: async (newStatus: string) => {
      const res = await api.patch(`/enquiries/${id}/status`, { status: newStatus });
      return res.data;
    },
    onSuccess: (data) => {
      setFeedback({ type: 'success', message: data.message || 'Status updated successfully' });
      queryClient.invalidateQueries({ queryKey: ['enquiry', id] });
      queryClient.invalidateQueries({ queryKey: ['enquiry-stats'] });
    },
    onError: (err: any) => {
      setFeedback({ type: 'error', message: err.response?.data?.message || 'Failed to update status' });
    }
  });

  // Add Note Mutation
  const addNoteMutation = useMutation({
    mutationFn: async (text: string) => {
      const res = await api.post(`/enquiries/${id}/notes`, { text });
      return res.data;
    },
    onSuccess: () => {
      setFeedback({ type: 'success', message: 'Internal note added successfully' });
      setNewNoteText('');
      setIsNoteModalOpen(false);
      queryClient.invalidateQueries({ queryKey: ['enquiry', id] });
    },
    onError: (err: any) => {
      setFeedback({ type: 'error', message: err.response?.data?.message || 'Failed to add note' });
    }
  });

  // Schedule Follow-Up Mutation
  const scheduleFollowUpMutation = useMutation({
    mutationFn: async (payload: typeof followUpFormData) => {
      const res = await api.post(`/enquiries/${id}/followups`, payload);
      return res.data;
    },
    onSuccess: () => {
      setFeedback({ type: 'success', message: 'Follow-up scheduled successfully!' });
      closeFollowUpModal();
      queryClient.invalidateQueries({ queryKey: ['enquiry', id] });
      queryClient.invalidateQueries({ queryKey: ['enquiry-stats'] });
    },
    onError: (err: any) => {
      const msg = err.response?.data?.errors?.[0]?.message || err.response?.data?.message || 'Failed to schedule follow-up';
      setFeedback({ type: 'error', message: msg });
    }
  });

  // Update / Patch Follow-Up Mutation
  const updateFollowUpMutation = useMutation({
    mutationFn: async ({ followUpId, payload }: { followUpId: string; payload: Partial<typeof followUpFormData> & { status?: string } }) => {
      const res = await api.patch(`/enquiries/followups/${followUpId}`, payload);
      return res.data;
    },
    onSuccess: () => {
      setFeedback({ type: 'success', message: 'Follow-up updated successfully!' });
      closeFollowUpModal();
      queryClient.invalidateQueries({ queryKey: ['enquiry', id] });
      queryClient.invalidateQueries({ queryKey: ['enquiry-stats'] });
    },
    onError: (err: any) => {
      const msg = err.response?.data?.message || 'Failed to update follow-up';
      setFeedback({ type: 'error', message: msg });
    }
  });

  // Outbound WhatsApp Reply Dispatch
  const handleSendWhatsAppReply = async () => {
    const recipientPhone = enquiry?.customer?.whatsappNumber || enquiry?.customer?.phone;
    if (!recipientPhone) {
      setFeedback({ type: 'error', message: 'Customer phone number or WhatsApp number is missing' });
      return;
    }

    if (sendMode === 'TEXT' && !waReplyText.trim()) return;
    if (sendMode === 'TEMPLATE' && !selectedTemplateName) {
      setFeedback({ type: 'error', message: 'Please select an approved WhatsApp template' });
      return;
    }

    setIsSendingWa(true);
    try {
      const payload: any = {
        to: recipientPhone,
        enquiryId: id,
        customerId: enquiry?.customer?.id,
      };

      if (sendMode === 'TEMPLATE') {
        payload.templateName = selectedTemplateName;
        payload.languageCode = 'en_US';
        const params: any[] = [];
        if (templateParam1) params.push({ type: 'text', text: templateParam1 });
        if (templateParam2) params.push({ type: 'text', text: templateParam2 });
        if (params.length > 0) {
          payload.components = [
            {
              type: 'body',
              parameters: params,
            }
          ];
        }
      } else {
        payload.text = waReplyText.trim();
      }

      const res = await api.post('/meta/whatsapp/send', payload);

      if (res.data.success) {
        setFeedback({ type: 'success', message: 'WhatsApp message dispatched successfully' });
        setWaReplyText('');
        if (sendMode === 'TEMPLATE') {
          setTemplateParam1('');
          setTemplateParam2('');
        }
        queryClient.invalidateQueries({ queryKey: ['enquiry', id] });
      } else {
        setFeedback({ type: 'error', message: res.data.message || 'Failed to send WhatsApp message' });
      }
    } catch (err: any) {
      const errData = err.response?.data;
      if (errData?.code === 'OUTSIDE_24_HOUR_WINDOW') {
        setSendMode('TEMPLATE');
        if (templates.length > 0 && !selectedTemplateName) {
          setSelectedTemplateName(templates[0].name);
          setTemplateParam1(enquiry?.customer?.firstName || 'Traveller');
          setTemplateParam2(enquiry?.package?.title || enquiry?.destination || 'Vacation Tour');
        }
      }
      setFeedback({
        type: 'error',
        message: errData?.message || 'Failed to send WhatsApp message'
      });
    } finally {
      setIsSendingWa(false);
    }
  };

  const closeFollowUpModal = () => {
    setIsFollowUpModalOpen(false);
    setIsEditFollowUpMode(false);
    setEditingFollowUpId(null);
    setFollowUpFormData({ type: 'CALL', scheduledFor: '', employeeId: '', notes: '' });
  };

  const handleOpenScheduleModal = () => {
    setIsEditFollowUpMode(false);
    setEditingFollowUpId(null);
    
    // Default to tomorrow 10:00 AM
    const now = new Date();
    now.setDate(now.getDate() + 1);
    now.setHours(10, 0, 0, 0);
    const defaultDatetime = toDateTimeInput(now);

    setFollowUpFormData({
      type: 'CALL',
      scheduledFor: defaultDatetime,
      employeeId: employees[0]?.id || '',
      notes: '',
    });
    setIsFollowUpModalOpen(true);
  };

  const handleEditFollowUp = (item: FollowUpItem) => {
    setIsEditFollowUpMode(true);
    setEditingFollowUpId(item.id);

    setFollowUpFormData({
      type: item.type,
      scheduledFor: toDateTimeInput(item.scheduledFor),
      employeeId: item.employeeId || employees[0]?.id || '',
      notes: item.notes || '',
    });
    setIsFollowUpModalOpen(true);
  };

  const handleFollowUpSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!followUpFormData.scheduledFor) {
      setFeedback({ type: 'error', message: 'Please select a date and time for the follow-up.' });
      return;
    }

    const payload = { ...followUpFormData, scheduledFor: fromDateTimeInput(followUpFormData.scheduledFor) };
    if (isEditFollowUpMode && editingFollowUpId) {
      updateFollowUpMutation.mutate({ followUpId: editingFollowUpId, payload });
    } else {
      scheduleFollowUpMutation.mutate(payload);
    }
  };

  if (isLoading) {
    return <div className="p-12 text-center text-slate-500">Loading enquiry details from database...</div>;
  }

  if (isError || !enquiry) {
    return (
      <div className="p-12 text-center text-red-500">
        <AlertCircle className="w-12 h-12 mx-auto mb-3" />
        <h2 className="text-xl font-bold">Failed to load enquiry.</h2>
        <p className="text-slate-500 mt-1 mb-4">Please check your database connection or backend server status.</p>
        <button onClick={() => refetch()} className="px-4 py-2 bg-blue-600 text-white rounded-lg font-bold">Retry</button>
      </div>
    );
  }

  const now = new Date();
  const followUps = enquiry.followUps || [];

  const byDate = (a: FollowUpItem, b: FollowUpItem) => +new Date(a.scheduledFor) - +new Date(b.scheduledFor);
  const pendingFollowUps = followUps.filter(f => f.status === 'PENDING').sort(byDate);
  const completedFollowUps = followUps.filter(f => f.status !== 'PENDING').sort((a, b) => byDate(b, a));

  const { customer } = enquiry;
  // The Meta importer fills a missing last name with the word "Lead"
  const lastName = enquiry.source.endsWith('Lead Ad') && customer.lastName === 'Lead' ? '' : customer.lastName || '';
  const customerName = `${customer.firstName} ${lastName}`.trim();
  const customerEmail = isPlaceholderLeadEmail(customer.email) ? '' : customer.email;
  const whatsappDigits = (customer.whatsappNumber || customer.phone || '').replace(/[^0-9]/g, '');

  const leadMessage = parseLeadMessage(enquiry.message);
  const formResponses = enquiry.formResponses?.length ? enquiry.formResponses : leadMessage?.answers;

  const enquiryAssignee = enquiry.assignments?.[0]?.employee;
  const leadAssignee = enquiry.salesLead?.assignedTo;
  const assignee = enquiryAssignee || leadAssignee;
  const assigneeName = assignee ? `${assignee.firstName} ${assignee.lastName}`.trim() : '';

  return (
    <div className="max-w-7xl mx-auto p-4 sm:p-6">
      
      {/* Toast Feedback */}
      {feedback && (
        <div className={`mb-6 p-4 rounded-xl flex items-center justify-between shadow-sm ${
          feedback.type === 'success' ? 'bg-green-50 text-green-800 border border-green-200' : 'bg-red-50 text-red-800 border border-red-200'
        }`}>
          <div className="flex items-center">
            {feedback.type === 'success' ? <CheckCircle2 className="w-5 h-5 mr-3 shrink-0" /> : <AlertCircle className="w-5 h-5 mr-3 shrink-0" />}
            <span className="font-medium text-sm">{feedback.message}</span>
          </div>
          <button onClick={() => setFeedback(null)} className="text-slate-400 hover:text-slate-600 font-bold ml-4">✕</button>
        </div>
      )}

      <Link to="/admin/enquiries" className="inline-flex items-center text-sm text-slate-500 hover:text-blue-600 font-medium transition-colors mb-4">
        <ArrowLeft className="w-4 h-4 mr-2" /> Back to Enquiries
      </Link>

      {/* Customer header: who it is, how to reach them, where the enquiry stands */}
      <div className={`${CARD} p-6 mb-6`}>
        <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-5">
          <div className="flex items-start gap-4 min-w-0">
            <div className="w-14 h-14 rounded-full bg-blue-100 text-blue-700 text-lg font-bold hidden sm:flex items-center justify-center shrink-0">
              {initialsOf(customerName)}
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <h1 className="text-2xl font-bold text-slate-900 tracking-tight break-words">{customerName}</h1>
                <span className={`px-2.5 py-0.5 rounded-full text-xs font-semibold border ${
                  enquiry.source.includes('WhatsApp')
                    ? enquiry.source.includes('Organic')
                      ? 'bg-slate-100 text-slate-700 border-slate-200'
                      : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : 'bg-blue-50 text-blue-700 border-blue-200'
                }`}>
                  {enquiry.source.replace(/_/g, ' ')}
                </span>
              </div>
              <p className="text-sm text-slate-500 mt-1">
                {enquiry.referenceNumber} · Received {formatDateTime(enquiry.createdAt)}
              </p>
              <div className="flex flex-wrap gap-x-5 gap-y-1.5 mt-3 text-sm">
                <span className="inline-flex items-center gap-2 text-slate-700">
                  <Phone className="w-4 h-4 text-slate-400 shrink-0" />
                  {customer.phone || <span className="text-slate-400">No phone number</span>}
                </span>
                <span className="inline-flex items-center gap-2 text-slate-700 min-w-0">
                  <Mail className="w-4 h-4 text-slate-400 shrink-0" />
                  {customerEmail
                    ? <a href={`mailto:${customerEmail}`} className="hover:text-blue-600 hover:underline break-all">{customerEmail}</a>
                    : <span className="text-slate-400">No email provided</span>}
                </span>
              </div>
            </div>
          </div>

          <div className="shrink-0 lg:w-60">
            <label htmlFor="enquiry-status" className="block text-xs text-slate-500 mb-1">Status</label>
            <select
              id="enquiry-status"
              value={enquiry.status}
              onChange={(e) => updateStatusMutation.mutate(e.target.value)}
              disabled={updateStatusMutation.isPending}
              className={`w-full border text-sm rounded-lg px-3 py-2.5 font-semibold cursor-pointer focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60 ${
                STATUS_STYLES[enquiry.status] || 'bg-blue-50 border-blue-200 text-blue-800'
              }`}
            >
              <option value="NEW">New Lead</option>
              <option value="CONTACTED">Contacted</option>
              <option value="FOLLOW_UP">Follow-up Required</option>
              <option value="REQUIREMENT_COLLECTION">Requirement Collection</option>
              <option value="QUOTATION_PREPARATION">Quotation Prep</option>
              <option value="QUOTATION_SENT">Quotation Sent</option>
              <option value="CONVERTED">Converted (Won)</option>
              <option value="NOT_INTERESTED">Not Interested</option>
              <option value="LOST">Lost</option>
              <option value="CLOSED">Closed</option>
            </select>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 mt-5 pt-5 border-t border-slate-100">
          {customer.phone && (
            <a
              href={`tel:${customer.phone.replace(/[^0-9+]/g, '')}`}
              className="bg-blue-600 text-white px-4 py-2 rounded-lg font-semibold hover:bg-blue-700 inline-flex items-center text-sm transition-colors"
            >
              <Phone className="w-4 h-4 mr-2" /> Call
            </a>
          )}
          {whatsappDigits && (
            <a
              href={`https://wa.me/${whatsappDigits}`}
              target="_blank"
              rel="noreferrer"
              className="bg-emerald-600 text-white px-4 py-2 rounded-lg font-semibold hover:bg-emerald-700 inline-flex items-center text-sm transition-colors"
            >
              <MessageCircle className="w-4 h-4 mr-2" /> WhatsApp
            </a>
          )}
          <button
            type="button"
            onClick={handleOpenScheduleModal}
            className="bg-white border border-slate-300 text-slate-700 hover:bg-slate-50 px-4 py-2 rounded-lg font-semibold text-sm inline-flex items-center transition-colors"
          >
            <Clock className="w-4 h-4 mr-2" /> Schedule Follow-up
          </button>
          <button
            type="button"
            onClick={() => setIsNoteModalOpen(true)}
            className="bg-white border border-slate-300 text-slate-700 hover:bg-slate-50 px-4 py-2 rounded-lg font-semibold text-sm inline-flex items-center transition-colors"
          >
            <StickyNote className="w-4 h-4 mr-2" /> Add Note
          </button>
          {canDeleteEnquiry && (
            <button
              type="button"
              onClick={() => { setIsDeleteModalOpen(true); setDeleteError(null); }}
              className="text-slate-500 hover:text-red-600 hover:bg-red-50 px-3 py-2 rounded-lg font-semibold text-sm inline-flex items-center transition-colors sm:ml-auto"
            >
              <Trash2 className="w-4 h-4 mr-2" /> Delete
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
        
        {/* Left Column: Requirements, conversation, activity */}
        <div className="lg:col-span-2 space-y-6 min-w-0">
          
          <section className={`${CARD} p-6`}>
            <h2 className="text-base font-bold text-slate-900 mb-4">Trip Requirements</h2>
            <dl className="grid grid-cols-1 sm:grid-cols-2 gap-5">
              <Fact icon={MapPin} label="Package / destination" value={enquiry.package?.title || enquiry.destination || 'General Enquiry'} />
              <Fact icon={Calendar} label="Travel date" value={enquiry.travelDate} />
              <Fact icon={Users} label="Travellers" value={enquiry.travellerCount ? String(enquiry.travellerCount) : null} />
              <Fact icon={Wallet} label="Budget / amount" value={enquiry.budgetRange} />
            </dl>

            {leadMessage ? (
              <details className="group mt-5 border border-slate-200 rounded-xl">
                <summary className="flex items-center justify-between cursor-pointer list-none [&::-webkit-details-marker]:hidden px-4 py-3 text-sm font-semibold text-slate-700">
                  Ad and lead details
                  <ChevronDown className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-180" />
                </summary>
                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-5 gap-y-3 px-4 py-4 border-t border-slate-200">
                  {leadMessage.details.map(({ label, value }) => (
                    <div key={label} className="min-w-0">
                      <dt className="text-xs text-slate-500">{label}</dt>
                      <dd className="text-sm text-slate-800 break-words">
                        {label === 'Lead Created' && !isNaN(Date.parse(value)) ? formatDateTime(value) : value}
                      </dd>
                    </div>
                  ))}
                </dl>
              </details>
            ) : enquiry.message?.includes('PACKAGE BOOKING') ? (
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 mt-5">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                  <p className="text-sm font-semibold text-slate-900">Website package booking</p>
                  <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-100 text-amber-800">Payment pending</span>
                </div>
                <p className="text-sm text-slate-700 whitespace-pre-wrap break-words leading-relaxed">{enquiry.message}</p>
              </div>
            ) : enquiry.message ? (
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 mt-5">
                <p className="text-xs text-slate-500 mb-1.5">Message</p>
                <p className="text-sm text-slate-700 whitespace-pre-wrap break-words leading-relaxed">{enquiry.message}</p>
              </div>
            ) : null}

            <LeadFormResponses source={enquiry.source} responses={formResponses} />
          </section>

          {/* WhatsApp / Omni Channel Conversation History Card */}
          <section className={`${CARD} overflow-hidden`}>
            <div className="px-6 pt-6 pb-4 flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <MessageCircle className="w-4 h-4 text-emerald-600" /> WhatsApp Conversation ({enquiry.messages?.length || 0})
              </h2>
              <span className="text-xs text-slate-500">
                {customer.whatsappNumber || customer.phone || 'No phone recorded'}
              </span>
            </div>

            <div className="px-6 pb-6 space-y-4">
              {/* Message Thread List */}
              <div className="max-h-72 overflow-y-auto space-y-3 p-3 bg-slate-50 rounded-xl border border-slate-100">
                {(!enquiry.messages || enquiry.messages.length === 0) ? (
                  <div className="text-center py-6 text-slate-400 text-xs">
                    No WhatsApp messages exchanged yet for this enquiry.
                  </div>
                ) : (
                  enquiry.messages.map((msg) => (
                    <div
                      key={msg.id}
                      className={`flex flex-col ${msg.direction === 'OUTBOUND' ? 'items-end' : 'items-start'}`}
                    >
                      <div
                        className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-xs shadow-2xs ${
                          msg.direction === 'OUTBOUND'
                            ? 'bg-emerald-600 text-white rounded-tr-none'
                            : 'bg-white text-slate-800 border border-slate-200/80 rounded-tl-none'
                        }`}
                      >
                        <div className="flex items-center gap-2 mb-1 opacity-80 text-[10px]">
                          <span className="font-bold">{msg.direction === 'OUTBOUND' ? 'Agent / System' : (msg.senderName || 'Customer')}</span>
                          <span>•</span>
                          <span>{new Date(msg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                        </div>
                        <p className="whitespace-pre-wrap leading-relaxed">{msg.content}</p>
                        {(msg.type === 'AUDIO' || msg.type === 'VOICE' || msg.content?.includes('[Audio Message]') || msg.content?.includes('Voice Note')) && (
                          <VoiceMessagePlayer messageId={msg.id} />
                        )}
                        <div className="flex items-center justify-end gap-1 mt-1 opacity-70 text-[9px] uppercase font-mono">
                          <span>{msg.status}</span>
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>

              {/* Messaging Controls: Freeform vs WhatsApp Template */}
              <div className="border-t border-slate-100 pt-3 space-y-3">
                <div className="flex items-center justify-between text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-bold text-slate-700">Send Mode:</span>
                    <button
                      type="button"
                      onClick={() => setSendMode('TEXT')}
                      className={`px-2.5 py-1 rounded-lg font-bold text-[11px] transition-colors ${
                        sendMode === 'TEXT' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                    >
                      Freeform Text (Within 24h)
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setSendMode('TEMPLATE');
                        if (templates.length > 0 && !selectedTemplateName) {
                          setSelectedTemplateName(templates[0].name);
                          setTemplateParam1(enquiry.customer?.firstName || 'Traveller');
                          setTemplateParam2(enquiry.package?.title || enquiry.destination || 'Vacation Tour');
                        }
                      }}
                      className={`px-2.5 py-1 rounded-lg font-bold text-[11px] transition-colors ${
                        sendMode === 'TEMPLATE' ? 'bg-indigo-100 text-indigo-800' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                    >
                      Approved Template (Anytime)
                    </button>
                  </div>
                </div>

                {sendMode === 'TEXT' ? (
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={waReplyText}
                      onChange={(e) => setWaReplyText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          handleSendWhatsAppReply();
                        }
                      }}
                      placeholder="Type a WhatsApp reply to customer..."
                      disabled={isSendingWa}
                      className="flex-1 px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                    <button
                      type="button"
                      onClick={handleSendWhatsAppReply}
                      disabled={isSendingWa || !waReplyText.trim()}
                      className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl transition-colors disabled:opacity-50 flex items-center gap-1.5 shadow-2xs"
                    >
                      <MessageCircle className="w-3.5 h-3.5" />
                      {isSendingWa ? 'Sending...' : 'Send Reply'}
                    </button>
                  </div>
                ) : (
                  <div className="bg-indigo-50/60 border border-indigo-100 rounded-xl p-3.5 space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
                      <div className="sm:col-span-1">
                        <label className="block text-[10px] font-bold text-slate-600 mb-1">Approved Template</label>
                        <select
                          value={selectedTemplateName}
                          onChange={(e) => setSelectedTemplateName(e.target.value)}
                          className="w-full px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg text-xs font-medium"
                        >
                          {templates.map((tpl) => (
                            <option key={tpl.name} value={tpl.name}>
                              {tpl.name} ({tpl.language || 'en_US'})
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="block text-[10px] font-bold text-slate-600 mb-1">Parameter 1 (e.g. Name)</label>
                        <input
                          type="text"
                          value={templateParam1}
                          onChange={(e) => setTemplateParam1(e.target.value)}
                          placeholder="Recipient Name"
                          className="w-full px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg text-xs"
                        />
                      </div>

                      <div>
                        <label className="block text-[10px] font-bold text-slate-600 mb-1">Parameter 2 (e.g. Tour)</label>
                        <input
                          type="text"
                          value={templateParam2}
                          onChange={(e) => setTemplateParam2(e.target.value)}
                          placeholder="Destination / Tour"
                          className="w-full px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg text-xs"
                        />
                      </div>
                    </div>

                    <div className="flex justify-between items-center pt-1">
                      <span className="text-[10px] text-indigo-700">
                        Template messages bypass the 24-hour window per Meta Business messaging policy.
                      </span>
                      <button
                        type="button"
                        onClick={handleSendWhatsAppReply}
                        disabled={isSendingWa || !selectedTemplateName}
                        className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl transition-colors disabled:opacity-50 flex items-center gap-1.5 shadow-2xs"
                      >
                        <MessageCircle className="w-3.5 h-3.5" />
                        {isSendingWa ? 'Sending...' : 'Send Template'}
                      </button>
                    </div>
                  </div>
                )}

                <p className="text-[10px] text-slate-400 mt-1">
                  Sends directly via UTC WhatsApp Cloud API to {enquiry.customer?.whatsappNumber || enquiry.customer?.phone || 'client'}.
                </p>
              </div>
            </div>
          </section>

          <section className={`${CARD} p-6`}>
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2 mb-5">
              <Activity className="w-4 h-4 text-slate-500" /> Activity Timeline
            </h2>
            <div className="max-h-[600px] overflow-y-auto p-1 pb-8">
              <Timeline events={timelineEvents} loading={isLoadingTimeline} light />
            </div>
          </section>
        </div>
        
        {/* Right Column: Follow-ups, Notes, Assignment */}
        <div className="space-y-6 min-w-0">

          {/* Assignment Ownership Card */}
          <section className={`${CARD} p-6`}>
            <div className="flex items-center justify-between gap-3 mb-4">
              <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <UserCheck className="w-4 h-4 text-slate-500" /> Sales Executive
              </h2>
              {canManageAssignments && assignee && (
                <button
                  type="button"
                  onClick={() => setIsAssignModalOpen(true)}
                  className="text-sm font-semibold text-blue-600 hover:text-blue-800 hover:underline"
                >
                  Reassign
                </button>
              )}
            </div>

            {assignee ? (
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-slate-100 text-slate-600 text-sm font-bold flex items-center justify-center shrink-0">
                  {initialsOf(assigneeName)}
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-slate-900 break-words">{assigneeName}</p>
                  {!enquiryAssignee ? (
                    <p className="text-xs text-slate-500">
                      {enquiry.salesLead?.assignmentType === 'AUTO' ? 'Auto-assigned from sales lead' : 'Assigned on the sales lead'}
                    </p>
                  ) : leadAssignee && leadAssignee.id !== enquiryAssignee.id ? (
                    <p className="text-xs text-amber-700">
                      Sales lead is with {leadAssignee.firstName} {leadAssignee.lastName}
                    </p>
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-center">
                <p className="text-sm font-semibold text-amber-900">Unassigned</p>
                <p className="text-xs text-amber-800 mt-1">Waiting in the Sales Manager queue.</p>
                {canManageAssignments && (
                  <button
                    type="button"
                    onClick={() => setIsAssignModalOpen(true)}
                    className="mt-3 px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-semibold transition-colors"
                  >
                    Assign to Executive
                  </button>
                )}
              </div>
            )}
          </section>

          {/* Follow-ups Card */}
          <section className={`${CARD} p-6`}>
            <div className="flex items-center justify-between gap-3 mb-4">
              <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <Clock className="w-4 h-4 text-slate-500" /> Follow-ups
                {pendingFollowUps.length > 0 && (
                  <span className="text-xs font-semibold bg-amber-100 text-amber-800 px-2 py-0.5 rounded-full">
                    {pendingFollowUps.length} pending
                  </span>
                )}
              </h2>
              <button
                type="button"
                onClick={handleOpenScheduleModal}
                className="inline-flex items-center gap-1 text-sm font-semibold text-blue-600 hover:text-blue-800 hover:underline shrink-0"
              >
                <Plus className="w-4 h-4" /> Schedule
              </button>
            </div>

            {pendingFollowUps.length > 0 ? (
              <div className="space-y-3">
                {pendingFollowUps.map(item => (
                  <PendingFollowUp
                    key={item.id}
                    item={item}
                    overdue={new Date(item.scheduledFor) < now}
                    disabled={updateFollowUpMutation.isPending}
                    onStatus={(status) => updateFollowUpMutation.mutate({ followUpId: item.id, payload: { status } })}
                    onEdit={() => handleEditFollowUp(item)}
                  />
                ))}
              </div>
            ) : (
              <p className="text-sm text-slate-500">
                {followUps.length === 0 ? 'No follow-ups scheduled yet.' : 'Nothing pending. Schedule the next follow-up.'}
              </p>
            )}

            {completedFollowUps.length > 0 && (
              <div className="mt-5 pt-4 border-t border-slate-100">
                <p className="text-xs text-slate-500 mb-3">History ({completedFollowUps.length})</p>
                <ul className="space-y-3">
                  {completedFollowUps.map(item => (
                    <li key={item.id} className="flex items-start gap-2.5">
                      {item.status === 'COMPLETED'
                        ? <CheckCircle2 className="w-4 h-4 mt-0.5 text-emerald-600 shrink-0" />
                        : <XCircle className="w-4 h-4 mt-0.5 text-slate-400 shrink-0" />}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline justify-between gap-2">
                          <p className="text-sm font-medium text-slate-800">
                            {FOLLOW_UP_TYPES[item.type] || item.type}
                            {item.status !== 'COMPLETED' && (
                              <span className="text-slate-500 font-normal"> · {item.status.charAt(0) + item.status.slice(1).toLowerCase()}</span>
                            )}
                          </p>
                          <span className="text-xs text-slate-500 shrink-0">{formatDate(item.scheduledFor)}</span>
                        </div>
                        {item.notes && <p className="text-sm text-slate-600 whitespace-pre-wrap break-words">{item.notes}</p>}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          {/* Internal Notes Card */}
          <section className={`${CARD} p-6`}>
            <div className="flex items-center justify-between gap-3 mb-4">
              <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <StickyNote className="w-4 h-4 text-slate-500" /> Internal Notes
              </h2>
              <button
                type="button"
                onClick={() => setIsNoteModalOpen(true)}
                className="inline-flex items-center gap-1 text-sm font-semibold text-blue-600 hover:text-blue-800 hover:underline"
              >
                <Plus className="w-4 h-4" /> Add
              </button>
            </div>
            {enquiry.notes.length === 0 ? (
              <p className="text-sm text-slate-500">No notes added yet.</p>
            ) : (
              <ul className="max-h-80 overflow-y-auto divide-y divide-slate-100">
                {enquiry.notes.map((note) => (
                  <li key={note.id} className="py-3 first:pt-0 last:pb-0">
                    <p className="text-sm text-slate-800 whitespace-pre-wrap break-words">{note.text}</p>
                    <p className="text-xs text-slate-500 mt-1">{formatDateTime(note.createdAt)}</p>
                  </li>
                ))}
              </ul>
            )}
          </section>

        </div>
      </div>

      {/* Schedule / Edit Follow-Up Modal */}
      {isFollowUpModalOpen && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl w-full max-w-md overflow-hidden shadow-2xl">
            <div className="p-6 border-b border-slate-100">
              <h2 className="text-2xl font-black text-slate-900 tracking-tight">
                {isEditFollowUpMode ? 'Edit / Reschedule Follow-up' : 'Schedule Follow-up'}
              </h2>
            </div>
            
            <form onSubmit={handleFollowUpSubmit} className="p-6 space-y-4">
              <div>
                <label className="block text-sm font-bold text-slate-700 mb-1">Follow-up Type</label>
                <select 
                  value={followUpFormData.type} 
                  onChange={e => setFollowUpFormData({ ...followUpFormData, type: e.target.value })}
                  className="w-full px-4 py-2 border border-slate-200 rounded-lg focus:ring-2 focus:ring-blue-500"
                >
                  <option value="CALL">Phone Call</option>
                  <option value="WHATSAPP">WhatsApp Message</option>
                  <option value="EMAIL">Email</option>
                  <option value="MEETING">Meeting</option>
                  <option value="OTHER">Other</option>
                </select>
              </div>

              <div>
                <label className="block text-sm font-bold text-slate-700 mb-1">Scheduled Date & Time</label>
                <input 
                  required
                  type="datetime-local" 
                  value={followUpFormData.scheduledFor}
                  onChange={e => setFollowUpFormData({ ...followUpFormData, scheduledFor: e.target.value })}
                  className="w-full px-4 py-2 border border-slate-200 rounded-lg focus:ring-2 focus:ring-blue-500"
                />
              </div>

              <div>
                <label className="block text-sm font-bold text-slate-700 mb-1">Assign to Employee</label>
                <select 
                  value={followUpFormData.employeeId} 
                  onChange={e => setFollowUpFormData({ ...followUpFormData, employeeId: e.target.value })}
                  className="w-full px-4 py-2 border border-slate-200 rounded-lg focus:ring-2 focus:ring-blue-500"
                >
                  <option value="">Default (Auto-assign)</option>
                  {employees.map(emp => (
                    <option key={emp.id} value={emp.id}>{emp.firstName} {emp.lastName}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-sm font-bold text-slate-700 mb-1">Notes / Action Details</label>
                <textarea 
                  rows={3}
                  value={followUpFormData.notes}
                  onChange={e => setFollowUpFormData({ ...followUpFormData, notes: e.target.value })}
                  placeholder="e.g. Call regarding package quotation feedback"
                  className="w-full px-4 py-2 border border-slate-200 rounded-lg focus:ring-2 focus:ring-blue-500"
                ></textarea>
              </div>

              <div className="pt-4 flex justify-end gap-3 border-t border-slate-100">
                <button type="button" onClick={closeFollowUpModal} className="px-4 py-2 text-slate-600 font-bold hover:bg-slate-100 rounded-lg">Cancel</button>
                <button type="submit" disabled={scheduleFollowUpMutation.isPending || updateFollowUpMutation.isPending} className="px-4 py-2 bg-blue-600 text-white font-bold rounded-lg hover:bg-blue-700 disabled:opacity-50">
                  {scheduleFollowUpMutation.isPending || updateFollowUpMutation.isPending ? 'Saving...' : (isEditFollowUpMode ? 'Save Changes' : 'Schedule Follow-up')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Add Internal Note Modal */}
      {isNoteModalOpen && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl w-full max-w-md overflow-hidden shadow-2xl">
            <div className="p-6 border-b border-slate-100">
              <h2 className="text-2xl font-black text-slate-900 tracking-tight">Add Internal Note</h2>
            </div>
            <form onSubmit={(e) => { e.preventDefault(); if (newNoteText.trim()) addNoteMutation.mutate(newNoteText); }} className="p-6 space-y-4">
              <div>
                <label className="block text-sm font-bold text-slate-700 mb-1">Note Text</label>
                <textarea 
                  required
                  rows={4}
                  value={newNoteText}
                  onChange={e => setNewNoteText(e.target.value)}
                  placeholder="Type internal notes regarding this lead..."
                  className="w-full px-4 py-2 border border-slate-200 rounded-lg focus:ring-2 focus:ring-blue-500"
                ></textarea>
              </div>
              <div className="pt-4 flex justify-end gap-3 border-t border-slate-100">
                <button type="button" onClick={() => setIsNoteModalOpen(false)} className="px-4 py-2 text-slate-600 font-bold hover:bg-slate-100 rounded-lg">Cancel</button>
                <button type="submit" disabled={addNoteMutation.isPending} className="px-4 py-2 bg-blue-600 text-white font-bold rounded-lg hover:bg-blue-700 disabled:opacity-50">
                  {addNoteMutation.isPending ? 'Saving...' : 'Add Note'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {isDeleteModalOpen && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-xl border border-slate-100 flex flex-col">
            <div className="flex items-center space-x-3 mb-4 text-red-600">
              <div className="p-3 bg-red-100 rounded-full">
                <Trash2 className="w-6 h-6" />
              </div>
              <h3 className="text-xl font-bold text-slate-900">Delete Enquiry?</h3>
            </div>

            <p className="text-slate-600 text-sm mb-4 leading-relaxed">
              Are you sure you want to delete this enquiry? This action cannot be undone.
            </p>

            <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 text-xs text-slate-600 mb-6 space-y-1">
              <div><span className="font-semibold text-slate-800">Reference:</span> {enquiry.referenceNumber}</div>
              <div><span className="font-semibold text-slate-800">Customer:</span> {enquiry.customer.firstName} {enquiry.customer.lastName || ''}</div>
              <div><span className="font-semibold text-slate-800">Source:</span> {enquiry.source}</div>
            </div>

            {deleteError && (
              <div className="mb-4 p-3 bg-red-50 border border-red-200 text-red-700 text-sm rounded-lg flex items-start">
                <AlertCircle className="w-4 h-4 mr-2 mt-0.5 shrink-0" />
                <span>{deleteError}</span>
              </div>
            )}

            <div className="flex justify-end space-x-3">
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => { setIsDeleteModalOpen(false); setDeleteError(null); }}
                className="bg-white border border-slate-200 text-slate-700 px-4 py-2 rounded-lg hover:bg-slate-50 font-medium text-sm transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isDeleting}
                onClick={handleDeleteConfirm}
                className="bg-red-600 hover:bg-red-700 text-white px-4 py-2 rounded-lg font-medium text-sm shadow-sm transition-colors flex items-center disabled:opacity-50"
              >
                {isDeleting ? 'Deleting...' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Enquiry Assignment Modal */}
      {isAssignModalOpen && (
        <EnquiryAssignmentModal
          isOpen={isAssignModalOpen}
          onClose={() => setIsAssignModalOpen(false)}
          onSuccess={() => {
            setFeedback({ type: 'success', message: 'Enquiry assigned successfully.' });
            refetch();
            queryClient.invalidateQueries({ queryKey: ['enquiries'] });
            queryClient.invalidateQueries({ queryKey: ['enquiry-stats'] });
          }}
          enquiry={{
            id: enquiry.id,
            referenceNumber: enquiry.referenceNumber,
            customer: enquiry.customer,
            currentAssignee: enquiry.assignments?.[0]?.employee || enquiry.salesLead?.assignedTo || null,
          }}
        />
      )}

    </div>
  );
}

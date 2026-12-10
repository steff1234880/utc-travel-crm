import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft, FileText, FileSignature, KeyRound, History, UserCircle, Plus, CheckCircle2, XCircle, Archive, Pencil, X,
} from 'lucide-react';
import api from '../../../services/api';
import {
  Alert, CONTRACT_TYPES, DOCUMENT_TYPES, DriveLink, EMPLOYMENT_TYPES, Field, GENDERS, ONBOARDING_STATUSES, StatusBadge,
  apiError, checkDriveLink, checkRemarks, formatDate, formatDateTime, inputClass, primaryButton, secondaryButton, toDateInput,
  type Lookups,
} from './hrmsShared';

interface DriveDocument {
  id: string;
  documentType: string;
  title: string;
  driveUrl: string;
  remarks: string;
  verificationStatus: string;
  verificationRemarks?: string | null;
  verifiedAt?: string | null;
  isArchived: boolean;
  createdAt: string;
  updatedAt: string;
}

interface Contract {
  id: string;
  version: number;
  contractType: string;
  startDate: string;
  endDate?: string | null;
  driveUrl: string;
  remarks: string;
  status: string;
  displayStatus: string;
  createdAt: string;
}

interface Profile {
  id: string;
  employeeId: string;
  firstName: string;
  lastName: string;
  status: string;
  employmentType: string;
  joiningDate: string;
  dateOfBirth?: string | null;
  address?: string | null;
  department?: { id: string; name: string } | null;
  designation?: { id: string; name: string } | null;
  reportingManager?: { id: string; employeeId: string; firstName: string; lastName: string } | null;
  user?: { id: string; email: string; isActive: boolean; lastLogin?: string | null; role?: { id: string; name: string } | null } | null;
  onboarding?: {
    personalEmail?: string | null; phone?: string | null; gender?: string | null; workLocation?: string | null;
    probationEndDate?: string | null; emergencyContactName?: string | null; emergencyContactPhone?: string | null;
    onboardingStatus: string; notes?: string | null;
  } | null;
  driveDocuments: DriveDocument[];
  employmentContracts: Contract[];
  access: { isSelf: boolean; canEdit: boolean; canVerify: boolean; canArchive: boolean; canCreateSystemUser: boolean; canViewActivity: boolean };
}

type Tab = 'overview' | 'documents' | 'contracts' | 'access' | 'activity';

const card = 'bg-white rounded-2xl border border-slate-200/80 shadow-xs';

function Info({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <p className="text-[11px] font-bold uppercase tracking-wide text-slate-400">{label}</p>
      <p className="text-sm text-slate-800 mt-0.5 break-words">{children || '—'}</p>
    </div>
  );
}

/** Small dialog that collects mandatory remarks before an action. */
function RemarksDialog({ title, confirmLabel, label, onCancel, onConfirm, pending, extra }: {
  title: string; confirmLabel: string; label?: string; pending: boolean;
  onCancel: () => void; onConfirm: (remarks: string) => void; extra?: ReactNode;
}) {
  const [remarks, setRemarks] = useState('');
  const [touched, setTouched] = useState(false);
  const error = checkRemarks(remarks, label || 'Remarks');
  return (
    <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4" role="dialog" aria-modal="true">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-md p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="font-bold text-slate-900">{title}</h3>
          <button onClick={onCancel} className="text-slate-400 hover:text-slate-700" aria-label="Close"><X className="w-4 h-4" /></button>
        </div>
        {extra}
        <Field label={label || 'Remarks'} required error={touched ? error : null}>
          <textarea className={inputClass} rows={3} value={remarks} onChange={e => setRemarks(e.target.value)} maxLength={1000} autoFocus />
        </Field>
        <div className="flex justify-end gap-2">
          <button className={secondaryButton} onClick={onCancel}>Cancel</button>
          <button
            className={primaryButton}
            disabled={pending}
            onClick={() => { setTouched(true); if (!error) onConfirm(remarks.trim()); }}
          >
            {pending ? 'Saving…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function EmployeeProfile() {
  const { id = '' } = useParams();
  const [searchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Tab>('overview');
  const [notice, setNotice] = useState<string | null>(searchParams.get('joined') ? 'Employee joining saved.' : null);

  const { data: profile, isLoading, isError, error } = useQuery<Profile>({
    queryKey: ['hrms-employee', id],
    queryFn: async () => (await api.get(`/hrms/employees/${id}`)).data.data,
    enabled: !!id,
  });

  const refresh = (message?: string) => {
    queryClient.invalidateQueries({ queryKey: ['hrms-employee', id] });
    queryClient.invalidateQueries({ queryKey: ['hrms-activity', id] });
    queryClient.invalidateQueries({ queryKey: ['hrms-dashboard'] });
    queryClient.invalidateQueries({ queryKey: ['hrms-directory'] });
    if (message) setNotice(message);
  };

  if (isLoading) return <div className="p-8 text-center text-slate-500">Loading employee…</div>;
  if (isError || !profile) {
    return (
      <div className="p-8 text-center">
        <p className="text-red-600 font-semibold">{apiError(error, 'Failed to load employee')}</p>
        <Link to="/admin/hrms/directory" className="text-sm font-bold text-[#8b182b] hover:underline">Back to directory</Link>
      </div>
    );
  }

  const tabs: { key: Tab; label: string; icon: typeof FileText; show: boolean }[] = [
    { key: 'overview', label: 'Overview', icon: UserCircle, show: true },
    { key: 'documents', label: `Documents (${profile.driveDocuments.filter(d => !d.isArchived).length})`, icon: FileText, show: true },
    { key: 'contracts', label: `Contracts (${profile.employmentContracts.length})`, icon: FileSignature, show: true },
    { key: 'access', label: 'System Login', icon: KeyRound, show: profile.access.canCreateSystemUser || !!profile.user },
    { key: 'activity', label: 'Activity', icon: History, show: profile.access.canViewActivity },
  ];

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-6xl mx-auto space-y-6">
      <div>
        <Link to="/admin/hrms/directory" className="inline-flex items-center gap-1 text-xs font-bold text-slate-500 hover:text-slate-800 mb-3">
          <ArrowLeft className="w-3.5 h-3.5" /> Employee Directory
        </Link>
        <div className={`${card} p-5 flex flex-col sm:flex-row sm:items-center gap-4`}>
          <div className="w-14 h-14 rounded-2xl bg-[#8b182b] text-white font-black text-xl flex items-center justify-center shrink-0">
            {profile.firstName.charAt(0)}{profile.lastName.charAt(0)}
          </div>
          <div className="flex-1 min-w-0">
            <h1 className="text-xl sm:text-2xl font-black text-slate-900 truncate">{profile.firstName} {profile.lastName}</h1>
            <p className="text-sm text-slate-500">
              <span className="font-bold text-[#8b182b]">{profile.employeeId}</span>
              {' · '}{profile.designation?.name || 'No designation'}{' · '}{profile.department?.name || 'No department'}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <StatusBadge status={profile.status} />
            {profile.onboarding && <StatusBadge status={profile.onboarding.onboardingStatus} label={`Onboarding: ${ONBOARDING_STATUSES[profile.onboarding.onboardingStatus] || profile.onboarding.onboardingStatus}`} />}
            {profile.user ? <StatusBadge status="ACTIVE" label="Login active" /> : <StatusBadge status="PENDING" label="No login" />}
          </div>
        </div>
      </div>

      {notice && (
        <div className="flex items-start gap-2">
          <div className="flex-1"><Alert tone="success">{notice}</Alert></div>
          <button className="text-slate-400 hover:text-slate-700 mt-3" onClick={() => setNotice(null)} aria-label="Dismiss"><X className="w-4 h-4" /></button>
        </div>
      )}

      <div className="flex gap-1 overflow-x-auto border-b border-slate-200">
        {tabs.filter(t => t.show).map(t => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`flex items-center gap-1.5 px-4 py-2.5 text-sm font-bold whitespace-nowrap border-b-2 -mb-px ${tab === t.key ? 'border-[#8b182b] text-[#8b182b]' : 'border-transparent text-slate-500 hover:text-slate-800'}`}
          >
            <t.icon className="w-4 h-4" /> {t.label}
          </button>
        ))}
      </div>

      {tab === 'overview' && <OverviewTab profile={profile} onSaved={refresh} />}
      {tab === 'documents' && <DocumentsTab profile={profile} onChanged={refresh} />}
      {tab === 'contracts' && <ContractsTab profile={profile} onChanged={refresh} />}
      {tab === 'access' && <AccessTab profile={profile} onChanged={refresh} />}
      {tab === 'activity' && <ActivityTab employeeId={profile.id} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
function OverviewTab({ profile, onSaved }: { profile: Profile; onSaved: (msg?: string) => void }) {
  const [editing, setEditing] = useState(false);
  const o = profile.onboarding;

  if (editing) return <EditJoining profile={profile} onDone={(saved) => { setEditing(false); if (saved) onSaved('Joining details updated.'); }} />;

  return (
    <div className={`${card} p-5 sm:p-6 space-y-6`}>
      <div className="flex items-center justify-between">
        <h2 className="font-bold text-slate-900">Joining Details</h2>
        {profile.access.canEdit && (
          <button className={secondaryButton} onClick={() => setEditing(true)}><Pencil className="w-4 h-4" /> Edit</button>
        )}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
        <Info label="Employment ID">{profile.employeeId}</Info>
        <Info label="Joining Date">{formatDate(profile.joiningDate)}</Info>
        <Info label="Employment Type">{EMPLOYMENT_TYPES[profile.employmentType] || profile.employmentType}</Info>
        <Info label="Department">{profile.department?.name}</Info>
        <Info label="Designation">{profile.designation?.name}</Info>
        <Info label="Reporting Manager">
          {profile.reportingManager ? `${profile.reportingManager.firstName} ${profile.reportingManager.lastName} (${profile.reportingManager.employeeId})` : null}
        </Info>
        <Info label="Work Location">{o?.workLocation}</Info>
        <Info label="Probation Ends">{o?.probationEndDate ? formatDate(o.probationEndDate) : null}</Info>
        <Info label="Onboarding Status">{o ? ONBOARDING_STATUSES[o.onboardingStatus] || o.onboardingStatus : null}</Info>
        <Info label="Personal Email">{o?.personalEmail}</Info>
        <Info label="Phone">{o?.phone}</Info>
        <Info label="Date of Birth">{profile.dateOfBirth ? formatDate(profile.dateOfBirth) : null}</Info>
        <Info label="Gender">{o?.gender ? GENDERS[o.gender] || o.gender : null}</Info>
        <Info label="Emergency Contact">{[o?.emergencyContactName, o?.emergencyContactPhone].filter(Boolean).join(' · ')}</Info>
        <Info label="Address">{profile.address}</Info>
      </div>
      {o?.notes && <Info label="Joining Notes"><span className="whitespace-pre-wrap">{o.notes}</span></Info>}
    </div>
  );
}

function EditJoining({ profile, onDone }: { profile: Profile; onDone: (saved: boolean) => void }) {
  const o = profile.onboarding;
  const initial = {
    firstName: profile.firstName,
    lastName: profile.lastName,
    joiningDate: toDateInput(profile.joiningDate),
    employmentType: profile.employmentType,
    departmentId: profile.department?.id || '',
    designationId: profile.designation?.id || '',
    reportingManagerId: profile.reportingManager?.id || '',
    workLocation: o?.workLocation || '',
    probationEndDate: toDateInput(o?.probationEndDate),
    onboardingStatus: o?.onboardingStatus || 'IN_PROGRESS',
    personalEmail: o?.personalEmail || '',
    phone: o?.phone || '',
    emergencyContactName: o?.emergencyContactName || '',
    emergencyContactPhone: o?.emergencyContactPhone || '',
    address: profile.address || '',
    notes: o?.notes || '',
  };
  const [form, setForm] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const { data: lookups } = useQuery<Lookups>({ queryKey: ['hrms-lookups'], queryFn: async () => (await api.get('/hrms/lookups')).data.data });
  const designations = useMemo(
    () => (lookups?.designations || []).filter(d => !form.departmentId || d.departmentId === form.departmentId),
    [lookups, form.departmentId],
  );

  const mutation = useMutation({
    mutationFn: async () => {
      const changed: Record<string, string | null> = {};
      for (const key of Object.keys(form) as (keyof typeof form)[]) {
        if (form[key] !== initial[key]) changed[key] = form[key].trim() === '' ? null : form[key].trim();
      }
      if (Object.keys(changed).length === 0) return false;
      if (changed.departmentId !== undefined && changed.designationId === undefined) changed.designationId = form.designationId || null;
      await api.patch(`/hrms/employees/${profile.id}`, changed);
      return true;
    },
    onSuccess: (saved) => onDone(saved),
    onError: (e) => setError(apiError(e, 'Failed to update joining details')),
  });

  const set = (key: keyof typeof form, value: string) => setForm(prev => {
    const next = { ...prev, [key]: value };
    if (key === 'departmentId' && !lookups?.designations.some(d => d.id === prev.designationId && (!value || d.departmentId === value))) next.designationId = '';
    return next;
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!form.firstName.trim() || !form.lastName.trim() || !form.joiningDate) { setError('Name and joining date are required'); return; }
    mutation.mutate();
  };

  return (
    <form onSubmit={submit} className={`${card} p-5 sm:p-6 space-y-4`}>
      <h2 className="font-bold text-slate-900">Edit Joining Details</h2>
      {error && <Alert tone="error">{error}</Alert>}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        <Field label="First Name" required><input className={inputClass} value={form.firstName} onChange={e => set('firstName', e.target.value)} /></Field>
        <Field label="Last Name" required><input className={inputClass} value={form.lastName} onChange={e => set('lastName', e.target.value)} /></Field>
        <Field label="Joining Date" required><input type="date" className={inputClass} value={form.joiningDate} onChange={e => set('joiningDate', e.target.value)} /></Field>
        <Field label="Employment Type">
          <select className={inputClass} value={form.employmentType} onChange={e => set('employmentType', e.target.value)}>
            {Object.entries(EMPLOYMENT_TYPES).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </Field>
        <Field label="Department">
          <select className={inputClass} value={form.departmentId} onChange={e => set('departmentId', e.target.value)}>
            <option value="">None</option>
            {lookups?.departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </Field>
        <Field label="Designation">
          <select className={inputClass} value={form.designationId} onChange={e => set('designationId', e.target.value)}>
            <option value="">None</option>
            {designations.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </Field>
        <Field label="Reporting Manager">
          <select className={inputClass} value={form.reportingManagerId} onChange={e => set('reportingManagerId', e.target.value)}>
            <option value="">None</option>
            {lookups?.managers.filter(m => m.id !== profile.id).map(m => <option key={m.id} value={m.id}>{m.firstName} {m.lastName} ({m.employeeId})</option>)}
          </select>
        </Field>
        <Field label="Onboarding Status">
          <select className={inputClass} value={form.onboardingStatus} onChange={e => set('onboardingStatus', e.target.value)}>
            {Object.entries(ONBOARDING_STATUSES).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </Field>
        <Field label="Work Location"><input className={inputClass} value={form.workLocation} onChange={e => set('workLocation', e.target.value)} /></Field>
        <Field label="Probation End Date"><input type="date" className={inputClass} value={form.probationEndDate} onChange={e => set('probationEndDate', e.target.value)} /></Field>
        <Field label="Personal Email"><input type="email" className={inputClass} value={form.personalEmail} onChange={e => set('personalEmail', e.target.value)} /></Field>
        <Field label="Phone"><input className={inputClass} value={form.phone} onChange={e => set('phone', e.target.value)} /></Field>
        <Field label="Emergency Contact Name"><input className={inputClass} value={form.emergencyContactName} onChange={e => set('emergencyContactName', e.target.value)} /></Field>
        <Field label="Emergency Contact Phone"><input className={inputClass} value={form.emergencyContactPhone} onChange={e => set('emergencyContactPhone', e.target.value)} /></Field>
        <div className="sm:col-span-2 lg:col-span-3">
          <Field label="Address"><textarea className={inputClass} rows={2} value={form.address} onChange={e => set('address', e.target.value)} /></Field>
        </div>
        <div className="sm:col-span-2 lg:col-span-3">
          <Field label="Joining Notes"><textarea className={inputClass} rows={3} value={form.notes} onChange={e => set('notes', e.target.value)} /></Field>
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <button type="button" className={secondaryButton} onClick={() => onDone(false)}>Cancel</button>
        <button type="submit" className={primaryButton} disabled={mutation.isPending}>{mutation.isPending ? 'Saving…' : 'Save Changes'}</button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
function DriveLinkForm({ title, submitLabel, initial, typeOptions, withDates, onCancel, onSubmit, pending, error }: {
  title: string; submitLabel: string; pending: boolean; error: string | null;
  initial?: { type: string; title?: string; driveUrl: string };
  typeOptions: Record<string, string>; withDates?: boolean;
  onCancel: () => void;
  onSubmit: (v: { type: string; title: string; driveUrl: string; remarks: string; startDate: string; endDate: string }) => void;
}) {
  const [v, setV] = useState({
    type: initial?.type || Object.keys(typeOptions)[0],
    title: initial?.title || '',
    driveUrl: initial?.driveUrl || '',
    remarks: '',
    startDate: new Date().toISOString().slice(0, 10),
    endDate: '',
  });
  const [touched, setTouched] = useState(false);
  const errors = {
    title: !withDates && !v.title.trim() ? 'Title is required' : null,
    driveUrl: checkDriveLink(v.driveUrl),
    remarks: checkRemarks(v.remarks),
    endDate: withDates && v.endDate && v.endDate < v.startDate ? 'End date cannot be before start date' : null,
    startDate: withDates && !v.startDate ? 'Start date is required' : null,
  };
  const valid = Object.values(errors).every(e => !e);

  return (
    <form
      className={`${card} p-5 space-y-4 border-[#8b182b]/30`}
      onSubmit={(e) => { e.preventDefault(); setTouched(true); if (valid) onSubmit(v); }}
      noValidate
    >
      <h3 className="font-bold text-slate-900">{title}</h3>
      <Alert tone="info">
        Paste a Google Drive share link. Files are not uploaded to the CRM — make sure the Drive sharing settings allow HR to open it.
      </Alert>
      {error && <Alert tone="error">{error}</Alert>}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Field label={withDates ? 'Contract Type' : 'Document Type'} required>
          <select className={inputClass} value={v.type} onChange={e => setV({ ...v, type: e.target.value })}>
            {Object.entries(typeOptions).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Field>
        {withDates ? (
          <>
            <Field label="Start Date" required error={touched ? errors.startDate : null}>
              <input type="date" className={inputClass} value={v.startDate} onChange={e => setV({ ...v, startDate: e.target.value })} />
            </Field>
            <Field label="End Date" hint="Leave empty for an open-ended contract" error={touched ? errors.endDate : null}>
              <input type="date" className={inputClass} value={v.endDate} min={v.startDate} onChange={e => setV({ ...v, endDate: e.target.value })} />
            </Field>
          </>
        ) : (
          <Field label="Title" required error={touched ? errors.title : null}>
            <input className={inputClass} value={v.title} onChange={e => setV({ ...v, title: e.target.value })} maxLength={150} />
          </Field>
        )}
        <div className="sm:col-span-2">
          <Field label="Google Drive Link" required error={touched ? errors.driveUrl : null} hint="https://drive.google.com/file/d/… or https://docs.google.com/…">
            <input className={inputClass} value={v.driveUrl} onChange={e => setV({ ...v, driveUrl: e.target.value })} placeholder="https://drive.google.com/file/d/..." />
          </Field>
        </div>
        <div className="sm:col-span-2">
          <Field label="Remarks" required error={touched ? errors.remarks : null}>
            <textarea className={inputClass} rows={2} value={v.remarks} onChange={e => setV({ ...v, remarks: e.target.value })} maxLength={1000} />
          </Field>
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <button type="button" className={secondaryButton} onClick={onCancel}>Cancel</button>
        <button type="submit" className={primaryButton} disabled={pending}>{pending ? 'Saving…' : submitLabel}</button>
      </div>
    </form>
  );
}

function DocumentsTab({ profile, onChanged }: { profile: Profile; onChanged: (msg?: string) => void }) {
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<DriveDocument | null>(null);
  const [dialog, setDialog] = useState<{ kind: 'verify' | 'reject' | 'archive'; doc: DriveDocument } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);

  const save = useMutation({
    mutationFn: async (v: { type: string; title: string; driveUrl: string; remarks: string }) => {
      const body = { documentType: v.type, title: v.title.trim(), driveUrl: v.driveUrl.trim(), remarks: v.remarks.trim() };
      if (editing) await api.patch(`/hrms/documents/${editing.id}`, body);
      else await api.post(`/hrms/employees/${profile.id}/documents`, body);
    },
    onSuccess: () => { onChanged(editing ? 'Document updated.' : 'Document link added.'); setAdding(false); setEditing(null); setFormError(null); },
    onError: (e) => setFormError(apiError(e, 'Failed to save document link')),
  });

  const action = useMutation({
    mutationFn: async ({ kind, doc, remarks }: { kind: 'verify' | 'reject' | 'archive'; doc: DriveDocument; remarks: string }) => {
      if (kind === 'archive') await api.post(`/hrms/documents/${doc.id}/archive`, { remarks });
      else await api.post(`/hrms/documents/${doc.id}/verify`, { status: kind === 'verify' ? 'VERIFIED' : 'REJECTED', remarks });
      return kind;
    },
    onSuccess: (kind) => { setDialog(null); setActionError(null); onChanged(kind === 'archive' ? 'Document archived.' : kind === 'verify' ? 'Document verified.' : 'Document rejected.'); },
    onError: (e) => { setDialog(null); setActionError(apiError(e, 'Action failed')); },
  });

  const docs = profile.driveDocuments.filter(d => showArchived || !d.isArchived);
  const { canEdit, canVerify, canArchive } = profile.access;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-xs font-semibold text-slate-600">
          <input type="checkbox" checked={showArchived} onChange={e => setShowArchived(e.target.checked)} /> Show archived
        </label>
        {canEdit && !adding && !editing && (
          <button className={primaryButton} onClick={() => { setAdding(true); setFormError(null); }}><Plus className="w-4 h-4" /> Add Drive Document</button>
        )}
      </div>
      {actionError && <Alert tone="error">{actionError}</Alert>}

      {(adding || editing) && (
        <DriveLinkForm
          key={editing?.id || 'new'}
          title={editing ? `Edit "${editing.title}"` : 'Add Document (Google Drive link)'}
          submitLabel={editing ? 'Save Changes' : 'Add Document'}
          initial={editing ? { type: editing.documentType, title: editing.title, driveUrl: editing.driveUrl } : undefined}
          typeOptions={DOCUMENT_TYPES}
          pending={save.isPending}
          error={formError}
          onCancel={() => { setAdding(false); setEditing(null); setFormError(null); }}
          onSubmit={(v) => save.mutate(v)}
        />
      )}

      {docs.length === 0 ? (
        <div className={`${card} p-8 text-center text-sm text-slate-500`}>No documents linked yet.</div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {docs.map(doc => (
            <div key={doc.id} className={`${card} p-4 space-y-3 ${doc.isArchived ? 'opacity-60' : ''}`}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-bold text-slate-900 truncate">{doc.title}</p>
                  <p className="text-xs text-slate-500">{DOCUMENT_TYPES[doc.documentType] || doc.documentType} · added {formatDate(doc.createdAt)}</p>
                </div>
                <div className="flex gap-1 shrink-0">
                  {doc.isArchived && <StatusBadge status="ARCHIVED" />}
                  <StatusBadge status={doc.verificationStatus} />
                </div>
              </div>
              <DriveLink href={doc.driveUrl} />
              <p className="text-sm text-slate-700 whitespace-pre-wrap"><span className="font-semibold text-slate-500">Remarks: </span>{doc.remarks}</p>
              {doc.verificationRemarks && (
                <p className="text-xs text-slate-600 whitespace-pre-wrap">
                  <span className="font-semibold">Verification ({formatDate(doc.verifiedAt)}): </span>{doc.verificationRemarks}
                </p>
              )}
              {!doc.isArchived && (canEdit || canVerify || canArchive) && (
                <div className="flex flex-wrap gap-2 pt-1">
                  {canVerify && doc.verificationStatus !== 'VERIFIED' && (
                    <button className={secondaryButton} onClick={() => setDialog({ kind: 'verify', doc })}><CheckCircle2 className="w-4 h-4 text-emerald-600" /> Verify</button>
                  )}
                  {canVerify && doc.verificationStatus !== 'REJECTED' && (
                    <button className={secondaryButton} onClick={() => setDialog({ kind: 'reject', doc })}><XCircle className="w-4 h-4 text-red-600" /> Reject</button>
                  )}
                  {canEdit && (
                    <button className={secondaryButton} onClick={() => { setEditing(doc); setAdding(false); setFormError(null); }}><Pencil className="w-4 h-4" /> Edit</button>
                  )}
                  {canArchive && (
                    <button className={secondaryButton} onClick={() => setDialog({ kind: 'archive', doc })}><Archive className="w-4 h-4" /> Archive</button>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {dialog && (
        <RemarksDialog
          title={dialog.kind === 'archive' ? `Archive "${dialog.doc.title}"` : dialog.kind === 'verify' ? `Verify "${dialog.doc.title}"` : `Reject "${dialog.doc.title}"`}
          confirmLabel={dialog.kind === 'archive' ? 'Archive' : dialog.kind === 'verify' ? 'Mark Verified' : 'Mark Rejected'}
          label={dialog.kind === 'archive' ? 'Archive remarks' : 'Verification remarks'}
          extra={dialog.kind === 'archive' ? <p className="text-xs text-slate-500">The link stays in the history. Nothing in Google Drive is deleted.</p> : undefined}
          pending={action.isPending}
          onCancel={() => setDialog(null)}
          onConfirm={(remarks) => action.mutate({ kind: dialog.kind, doc: dialog.doc, remarks })}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
function ContractsTab({ profile, onChanged }: { profile: Profile; onChanged: (msg?: string) => void }) {
  const [adding, setAdding] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [terminating, setTerminating] = useState<Contract | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const active = profile.employmentContracts.find(c => c.status === 'ACTIVE');

  const add = useMutation({
    mutationFn: async (v: { type: string; driveUrl: string; remarks: string; startDate: string; endDate: string }) => {
      await api.post(`/hrms/employees/${profile.id}/contracts`, {
        contractType: v.type, startDate: v.startDate, endDate: v.endDate || null, driveUrl: v.driveUrl.trim(), remarks: v.remarks.trim(),
      });
    },
    onSuccess: () => { setAdding(false); setFormError(null); onChanged('Contract added.'); },
    onError: (e) => setFormError(apiError(e, 'Failed to add contract')),
  });

  const terminate = useMutation({
    mutationFn: async ({ contract, remarks }: { contract: Contract; remarks: string }) => api.post(`/hrms/contracts/${contract.id}/terminate`, { remarks }),
    onSuccess: () => { setTerminating(null); setActionError(null); onChanged('Contract terminated.'); },
    onError: (e) => { setTerminating(null); setActionError(apiError(e, 'Failed to terminate contract')); },
  });

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center">
        <p className="text-sm text-slate-500">
          {active ? `Active: v${active.version} ${CONTRACT_TYPES[active.contractType] || active.contractType}` : 'No active contract.'}
          {' '}Adding a new contract supersedes the active one; history is kept.
        </p>
        {profile.access.canEdit && !adding && (
          <button className={primaryButton} onClick={() => { setAdding(true); setFormError(null); }}><Plus className="w-4 h-4" /> New Contract</button>
        )}
      </div>
      {actionError && <Alert tone="error">{actionError}</Alert>}
      {adding && (
        <DriveLinkForm
          title="New Employment Contract (Google Drive link)"
          submitLabel="Add Contract"
          typeOptions={CONTRACT_TYPES}
          withDates
          pending={add.isPending}
          error={formError}
          onCancel={() => { setAdding(false); setFormError(null); }}
          onSubmit={(v) => add.mutate(v)}
        />
      )}
      {profile.employmentContracts.length === 0 ? (
        <div className={`${card} p-8 text-center text-sm text-slate-500`}>No contracts recorded yet.</div>
      ) : (
        <ol className="relative border-l-2 border-slate-200 ml-3 space-y-4">
          {profile.employmentContracts.map(c => (
            <li key={c.id} className="ml-5">
              <span className={`absolute -left-[9px] w-4 h-4 rounded-full border-2 border-white ${c.status === 'ACTIVE' ? 'bg-[#8b182b]' : 'bg-slate-300'}`} />
              <div className={`${card} p-4 space-y-2`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-bold text-slate-900">v{c.version} · {CONTRACT_TYPES[c.contractType] || c.contractType}</p>
                  <StatusBadge status={c.displayStatus} />
                </div>
                <p className="text-sm text-slate-600">{formatDate(c.startDate)} → {c.endDate ? formatDate(c.endDate) : 'Open-ended'}</p>
                <DriveLink href={c.driveUrl} />
                <p className="text-sm text-slate-700 whitespace-pre-wrap"><span className="font-semibold text-slate-500">Remarks: </span>{c.remarks}</p>
                <p className="text-[11px] text-slate-400">Recorded {formatDateTime(c.createdAt)}</p>
                {profile.access.canEdit && c.status === 'ACTIVE' && (
                  <button className={secondaryButton} onClick={() => setTerminating(c)}><XCircle className="w-4 h-4 text-red-600" /> Terminate</button>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
      {terminating && (
        <RemarksDialog
          title={`Terminate contract v${terminating.version}`}
          confirmLabel="Terminate"
          label="Termination remarks"
          pending={terminate.isPending}
          onCancel={() => setTerminating(null)}
          onConfirm={(remarks) => terminate.mutate({ contract: terminating, remarks })}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
function AccessTab({ profile, onChanged }: { profile: Profile; onChanged: (msg?: string) => void }) {
  const [mode, setMode] = useState<'CREATE' | 'LINK_EXISTING'>('CREATE');
  const [email, setEmail] = useState(profile.onboarding?.personalEmail || '');
  const [roleId, setRoleId] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [canLink, setCanLink] = useState(false);

  const { data: lookups } = useQuery<Lookups>({
    queryKey: ['hrms-lookups'],
    queryFn: async () => (await api.get('/hrms/lookups')).data.data,
    enabled: !profile.user && profile.access.canCreateSystemUser,
  });

  const mutation = useMutation({
    mutationFn: async () => {
      const body = mode === 'CREATE' ? { mode, email: email.trim(), roleId, password } : { mode, email: email.trim(), roleId };
      return (await api.post(`/hrms/employees/${profile.id}/system-user`, body)).data.data;
    },
    onSuccess: () => { setPassword(''); setConfirm(''); onChanged(mode === 'CREATE' ? 'System login created.' : 'Existing user linked.'); },
    onError: (e) => {
      setError(apiError(e, 'Failed to create system login'));
      const data = (e as { response?: { data?: { canLink?: boolean } } })?.response?.data;
      setCanLink(!!data?.canLink);
    },
  });

  if (profile.user) {
    return (
      <div className={`${card} p-5 sm:p-6 space-y-4`}>
        <h2 className="font-bold text-slate-900">System Login</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
          <Info label="Login Email">{profile.user.email}</Info>
          <Info label="Role">{profile.user.role?.name}</Info>
          <Info label="Account">{profile.user.isActive ? 'Active' : 'Disabled'}</Info>
          <Info label="Last Login">{profile.user.lastLogin ? formatDateTime(profile.user.lastLogin) : 'Never'}</Info>
        </div>
        <p className="text-xs text-slate-500">Role changes, password resets and deactivation are managed in Settings → User Management.</p>
      </div>
    );
  }

  if (!profile.access.canCreateSystemUser) {
    return <div className={`${card} p-8 text-center text-sm text-slate-500`}>No system login has been created for this employee.</div>;
  }

  const roles = lookups?.roles || [];
  const selectedRole = roles.find(r => r.id === roleId);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setCanLink(false);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return setError('Enter a valid login email');
    if (!roleId) return setError('Select a role');
    if (mode === 'CREATE') {
      if (!password) return setError('Enter an initial password');
      if (password !== confirm) return setError('Passwords do not match');
    }
    mutation.mutate();
  };

  return (
    <form onSubmit={submit} className={`${card} p-5 sm:p-6 space-y-4`} noValidate>
      <div>
        <h2 className="font-bold text-slate-900">Create System Login</h2>
        <p className="text-sm text-slate-500 mt-1">
          The login is linked to <span className="font-bold text-[#8b182b]">{profile.employeeId}</span>. One employee can have only one login, and one login can belong to only one employee.
        </p>
      </div>
      <div className="flex gap-2">
        {(['CREATE', 'LINK_EXISTING'] as const).map(m => (
          <button
            type="button"
            key={m}
            onClick={() => { setMode(m); setError(null); }}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold border ${mode === m ? 'bg-[#8b182b] text-white border-[#8b182b]' : 'bg-white text-slate-600 border-slate-200'}`}
          >
            {m === 'CREATE' ? 'Create new login' : 'Link existing user'}
          </button>
        ))}
      </div>
      {error && (
        <Alert tone="error">
          {error}
          {canLink && mode === 'CREATE' && (
            <button type="button" className="ml-2 underline font-bold" onClick={() => { setMode('LINK_EXISTING'); setError(null); setCanLink(false); }}>
              Link that user instead
            </button>
          )}
        </Alert>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Field label="Login Email" required>
          <input type="email" autoComplete="off" className={inputClass} value={email} onChange={e => setEmail(e.target.value)} />
        </Field>
        <Field label="Role" required hint="Administrator roles can only be assigned by a CEO / Super Admin.">
          <select className={inputClass} value={roleId} onChange={e => setRoleId(e.target.value)}>
            <option value="">Select role</option>
            {roles.map(r => (
              <option key={r.id} value={r.id} disabled={!r.assignable}>
                {r.name}{r.privileged ? ' (administrator)' : ''}{r.assignable ? '' : ' — not permitted'}
              </option>
            ))}
          </select>
        </Field>
        {mode === 'CREATE' && (
          <>
            <Field label="Initial Password" required hint="Must meet the password policy in Security Settings.">
              <input type="password" autoComplete="new-password" className={inputClass} value={password} onChange={e => setPassword(e.target.value)} />
            </Field>
            <Field label="Confirm Password" required>
              <input type="password" autoComplete="new-password" className={inputClass} value={confirm} onChange={e => setConfirm(e.target.value)} />
            </Field>
          </>
        )}
      </div>
      {selectedRole?.privileged && (
        <Alert tone="info">"{selectedRole.name}" grants administrator-level access to the whole CRM.</Alert>
      )}
      <div className="flex justify-end">
        <button type="submit" className={primaryButton} disabled={mutation.isPending}>
          <KeyRound className="w-4 h-4" /> {mutation.isPending ? 'Saving…' : mode === 'CREATE' ? 'Create Login' : 'Link User'}
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
function ActivityTab({ employeeId }: { employeeId: string }) {
  const { data, isLoading, isError } = useQuery<{ id: string; action: string; details?: string | null; userEmail?: string | null; status: string; createdAt: string }[]>({
    queryKey: ['hrms-activity', employeeId],
    queryFn: async () => (await api.get(`/hrms/employees/${employeeId}/activity`)).data.data,
  });
  if (isLoading) return <div className={`${card} p-8 text-center text-sm text-slate-500`}>Loading activity…</div>;
  if (isError) return <div className={`${card} p-8 text-center text-sm text-red-600`}>Failed to load activity</div>;
  if (!data || data.length === 0) return <div className={`${card} p-8 text-center text-sm text-slate-500`}>No HRMS activity recorded yet.</div>;
  return (
    <ul className={`${card} divide-y divide-slate-100`}>
      {data.map(log => (
        <li key={log.id} className="px-5 py-3">
          <div className="flex flex-wrap justify-between gap-2">
            <p className="text-sm font-bold text-slate-800">{log.action.replace(/^HRMS_/, '').replace(/_/g, ' ')}</p>
            <p className="text-xs text-slate-400">{formatDateTime(log.createdAt)}</p>
          </div>
          {log.details && <p className="text-sm text-slate-600">{log.details}</p>}
          <p className="text-[11px] text-slate-400">by {log.userEmail || 'system'}</p>
        </li>
      ))}
    </ul>
  );
}

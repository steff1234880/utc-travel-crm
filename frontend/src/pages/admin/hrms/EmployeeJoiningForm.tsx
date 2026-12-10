import { useMemo, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowLeft, Save, UserPlus } from 'lucide-react';
import api from '../../../services/api';
import {
  Alert, EMPLOYMENT_TYPES, Field, GENDERS, apiError, inputClass, primaryButton, secondaryButton, type Lookups,
} from './hrmsShared';

const today = () => new Date().toISOString().slice(0, 10);

const emptyForm = {
  firstName: '',
  lastName: '',
  personalEmail: '',
  phone: '',
  dateOfBirth: '',
  gender: '',
  address: '',
  emergencyContactName: '',
  emergencyContactPhone: '',
  joiningDate: today(),
  departmentId: '',
  designationId: '',
  employmentType: 'FULL_TIME',
  reportingManagerId: '',
  workLocation: '',
  probationEndDate: '',
  notes: '',
};

type FormState = typeof emptyForm;

function validate(form: FormState): Partial<Record<keyof FormState, string>> {
  const errors: Partial<Record<keyof FormState, string>> = {};
  if (!form.firstName.trim()) errors.firstName = 'First name is required';
  if (!form.lastName.trim()) errors.lastName = 'Last name is required';
  if (!form.joiningDate) errors.joiningDate = 'Joining date is required';
  if (form.personalEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.personalEmail.trim())) errors.personalEmail = 'Invalid email address';
  const phoneOk = (v: string) => !v || /^\+?[0-9\s\-()]{6,20}$/.test(v.trim());
  if (!phoneOk(form.phone)) errors.phone = 'Invalid phone number';
  if (!phoneOk(form.emergencyContactPhone)) errors.emergencyContactPhone = 'Invalid phone number';
  if (form.dateOfBirth && form.dateOfBirth >= today()) errors.dateOfBirth = 'Date of birth must be in the past';
  if (form.probationEndDate && form.joiningDate && form.probationEndDate < form.joiningDate) {
    errors.probationEndDate = 'Probation end cannot be before the joining date';
  }
  return errors;
}

export default function EmployeeJoiningForm() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<FormState>(emptyForm);
  const [touched, setTouched] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const { data: lookups } = useQuery<Lookups>({
    queryKey: ['hrms-lookups'],
    queryFn: async () => (await api.get('/hrms/lookups')).data.data,
  });
  const { data: nextId } = useQuery<{ employmentId: string }>({
    queryKey: ['hrms-next-id'],
    queryFn: async () => (await api.get('/hrms/employees/next-id')).data.data,
  });

  const designations = useMemo(
    () => (lookups?.designations || []).filter(d => !form.departmentId || d.departmentId === form.departmentId),
    [lookups, form.departmentId],
  );

  const errors = validate(form);
  const showError = (key: keyof FormState) => (touched ? errors[key] : undefined);

  const set = (key: keyof FormState, value: string) => {
    setForm(prev => {
      const next = { ...prev, [key]: value };
      if (key === 'departmentId' && prev.designationId) {
        const still = lookups?.designations.find(d => d.id === prev.designationId && (!value || d.departmentId === value));
        if (!still) next.designationId = '';
      }
      return next;
    });
  };

  const mutation = useMutation({
    mutationFn: async () => {
      const payload: Record<string, string | null> = {};
      for (const [k, v] of Object.entries(form)) payload[k] = v.trim() === '' ? null : v.trim();
      payload.joiningDate = form.joiningDate;
      payload.employmentType = form.employmentType;
      return (await api.post('/hrms/employees', payload)).data.data as { id: string; employeeId: string };
    },
    onSuccess: (employee) => {
      queryClient.invalidateQueries({ queryKey: ['hrms-dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['hrms-directory'] });
      queryClient.invalidateQueries({ queryKey: ['hrms-next-id'] });
      queryClient.invalidateQueries({ queryKey: ['hr-stats'] });
      navigate(`/admin/hrms/employees/${employee.id}?joined=1`);
    },
    onError: (error) => setServerError(apiError(error, 'Failed to save employee joining details')),
  });

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    setServerError(null);
    if (Object.keys(errors).length > 0) return;
    mutation.mutate();
  };

  const section = 'bg-white rounded-2xl border border-slate-200/80 shadow-xs p-5 sm:p-6';

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-5xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <Link to="/admin/hrms" className="inline-flex items-center gap-1 text-xs font-bold text-slate-500 hover:text-slate-800 mb-2">
            <ArrowLeft className="w-3.5 h-3.5" /> HRMS Dashboard
          </Link>
          <h1 className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight flex items-center gap-2">
            <UserPlus className="w-7 h-7 text-[#8b182b]" /> Employee Joining
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            Records a new joiner. Documents, contracts and the system login are added from the employee profile after saving.
          </p>
        </div>
        <div className="bg-[#8b182b]/5 border border-[#8b182b]/20 rounded-xl px-4 py-2 text-right">
          <p className="text-[11px] font-bold text-slate-500 uppercase tracking-wide">Employment ID</p>
          <p className="text-lg font-black text-[#8b182b]">{nextId?.employmentId || 'UTC-EMP-…'}</p>
          <p className="text-[10px] text-slate-400">Assigned automatically on save</p>
        </div>
      </div>

      {serverError && <Alert tone="error">{serverError}</Alert>}

      <form onSubmit={onSubmit} className="space-y-6" noValidate>
        <section className={section}>
          <h2 className="font-bold text-slate-900 mb-4">Personal Details</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="First Name" required error={showError('firstName')}>
              <input className={inputClass} value={form.firstName} onChange={e => set('firstName', e.target.value)} maxLength={80} />
            </Field>
            <Field label="Last Name" required error={showError('lastName')}>
              <input className={inputClass} value={form.lastName} onChange={e => set('lastName', e.target.value)} maxLength={80} />
            </Field>
            <Field label="Personal Email" error={showError('personalEmail')} hint="Not the login email — the login is created separately.">
              <input type="email" className={inputClass} value={form.personalEmail} onChange={e => set('personalEmail', e.target.value)} />
            </Field>
            <Field label="Phone" error={showError('phone')}>
              <input className={inputClass} value={form.phone} onChange={e => set('phone', e.target.value)} />
            </Field>
            <Field label="Date of Birth" error={showError('dateOfBirth')}>
              <input type="date" className={inputClass} value={form.dateOfBirth} max={today()} onChange={e => set('dateOfBirth', e.target.value)} />
            </Field>
            <Field label="Gender">
              <select className={inputClass} value={form.gender} onChange={e => set('gender', e.target.value)}>
                <option value="">Select</option>
                {Object.entries(GENDERS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </Field>
            <div className="sm:col-span-2">
              <Field label="Address">
                <textarea className={inputClass} rows={2} value={form.address} onChange={e => set('address', e.target.value)} maxLength={500} />
              </Field>
            </div>
            <Field label="Emergency Contact Name">
              <input className={inputClass} value={form.emergencyContactName} onChange={e => set('emergencyContactName', e.target.value)} />
            </Field>
            <Field label="Emergency Contact Phone" error={showError('emergencyContactPhone')}>
              <input className={inputClass} value={form.emergencyContactPhone} onChange={e => set('emergencyContactPhone', e.target.value)} />
            </Field>
          </div>
        </section>

        <section className={section}>
          <h2 className="font-bold text-slate-900 mb-4">Employment Details</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="Joining Date" required error={showError('joiningDate')}>
              <input type="date" className={inputClass} value={form.joiningDate} onChange={e => set('joiningDate', e.target.value)} />
            </Field>
            <Field label="Employment Type" required>
              <select className={inputClass} value={form.employmentType} onChange={e => set('employmentType', e.target.value)}>
                {Object.entries(EMPLOYMENT_TYPES).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </Field>
            <Field label="Department">
              <select className={inputClass} value={form.departmentId} onChange={e => set('departmentId', e.target.value)}>
                <option value="">Select department</option>
                {lookups?.departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </Field>
            <Field label="Designation" hint={form.departmentId ? undefined : 'Pick a department to narrow the list'}>
              <select className={inputClass} value={form.designationId} onChange={e => set('designationId', e.target.value)}>
                <option value="">Select designation</option>
                {designations.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </Field>
            <Field label="Reporting Manager">
              <select className={inputClass} value={form.reportingManagerId} onChange={e => set('reportingManagerId', e.target.value)}>
                <option value="">None</option>
                {lookups?.managers.map(m => (
                  <option key={m.id} value={m.id}>{m.firstName} {m.lastName} ({m.employeeId}){m.designation?.name ? ` — ${m.designation.name}` : ''}</option>
                ))}
              </select>
            </Field>
            <Field label="Work Location">
              <input className={inputClass} value={form.workLocation} onChange={e => set('workLocation', e.target.value)} maxLength={120} />
            </Field>
            <Field label="Probation End Date" error={showError('probationEndDate')}>
              <input type="date" className={inputClass} value={form.probationEndDate} min={form.joiningDate || undefined} onChange={e => set('probationEndDate', e.target.value)} />
            </Field>
            <div className="sm:col-span-2">
              <Field label="Joining Notes">
                <textarea className={inputClass} rows={3} value={form.notes} onChange={e => set('notes', e.target.value)} maxLength={2000} />
              </Field>
            </div>
          </div>
        </section>

        <div className="flex justify-end gap-2">
          <Link to="/admin/hrms" className={secondaryButton}>Cancel</Link>
          <button type="submit" className={primaryButton} disabled={mutation.isPending}>
            <Save className="w-4 h-4" /> {mutation.isPending ? 'Saving…' : 'Save Joining'}
          </button>
        </div>
      </form>
    </div>
  );
}

import { useEffect, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Search, UserPlus, ChevronLeft, ChevronRight } from 'lucide-react';
import api from '../../../services/api';
import { useAuth } from '../../../context/AuthContext';
import {
  EMPLOYMENT_TYPES, ONBOARDING_STATUSES, StatusBadge, formatDate, inputClass, primaryButton, secondaryButton, type Lookups,
} from './hrmsShared';

interface DirectoryItem {
  id: string;
  employeeId: string;
  firstName: string;
  lastName: string;
  status: string;
  employmentType: string;
  joiningDate: string;
  department?: { id: string; name: string } | null;
  designation?: { id: string; name: string } | null;
  user?: { email: string; isActive: boolean; role?: { name: string } | null } | null;
  onboarding?: { onboardingStatus: string; phone?: string | null; workLocation?: string | null } | null;
  _count: { driveDocuments: number };
}

const PAGE_SIZE = 25;

export default function EmployeeDirectory() {
  const { hasPermission } = useAuth();
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [filters, setFilters] = useState({ departmentId: 'ALL', status: 'ALL', employmentType: 'ALL', onboardingStatus: 'ALL', systemUser: '' });
  const [page, setPage] = useState(1);

  useEffect(() => {
    const t = setTimeout(() => { setSearch(searchInput.trim()); setPage(1); }, 300);
    return () => clearTimeout(t);
  }, [searchInput]);

  const { data: lookups } = useQuery<Lookups>({
    queryKey: ['hrms-lookups'],
    queryFn: async () => (await api.get('/hrms/lookups')).data.data,
  });

  const { data, isLoading, isError, isFetching } = useQuery<{ items: DirectoryItem[]; total: number }>({
    queryKey: ['hrms-directory', search, filters, page],
    queryFn: async () => {
      const params: Record<string, string | number> = { page, pageSize: PAGE_SIZE };
      if (search) params.search = search;
      for (const [k, v] of Object.entries(filters)) if (v && v !== 'ALL') params[k] = v;
      return (await api.get('/hrms/employees', { params })).data.data;
    },
    placeholderData: keepPreviousData,
  });

  const setFilter = (key: keyof typeof filters, value: string) => {
    setFilters(prev => ({ ...prev, [key]: value }));
    setPage(1);
  };

  const total = data?.total || 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const select = 'border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-700 bg-white focus:outline-none focus:ring-2 focus:ring-[#8b182b]/40';

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight">Employee Directory</h1>
          <p className="text-sm text-slate-500 mt-1">{total} employee{total === 1 ? '' : 's'}{isFetching ? ' · updating…' : ''}</p>
        </div>
        {hasPermission('employees:create') && (
          <Link to="/admin/hrms/join" className={primaryButton}><UserPlus className="w-4 h-4" /> New Joining</Link>
        )}
      </div>

      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs p-4 flex flex-col lg:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            className={`${inputClass} pl-9`}
            placeholder="Search name, Employment ID, email or phone"
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
            maxLength={100}
          />
        </div>
        <div className="flex flex-wrap gap-2">
          <select className={select} value={filters.departmentId} onChange={e => setFilter('departmentId', e.target.value)}>
            <option value="ALL">All departments</option>
            {lookups?.departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
          <select className={select} value={filters.status} onChange={e => setFilter('status', e.target.value)}>
            <option value="ALL">All statuses</option>
            {['ACTIVE', 'INACTIVE', 'ON_LEAVE', 'RESIGNED', 'TERMINATED'].map(s => <option key={s} value={s}>{s.replace('_', ' ')}</option>)}
          </select>
          <select className={select} value={filters.employmentType} onChange={e => setFilter('employmentType', e.target.value)}>
            <option value="ALL">All types</option>
            {Object.entries(EMPLOYMENT_TYPES).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          <select className={select} value={filters.onboardingStatus} onChange={e => setFilter('onboardingStatus', e.target.value)}>
            <option value="ALL">Any onboarding</option>
            {Object.entries(ONBOARDING_STATUSES).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          <select className={select} value={filters.systemUser} onChange={e => setFilter('systemUser', e.target.value)}>
            <option value="">Login: any</option>
            <option value="yes">Has login</option>
            <option value="no">No login</option>
          </select>
        </div>
      </div>

      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs overflow-x-auto">
        {isLoading ? (
          <p className="p-8 text-center text-slate-500">Loading employees…</p>
        ) : isError ? (
          <p className="p-8 text-center text-red-600 font-semibold">Failed to load employees</p>
        ) : !data || data.items.length === 0 ? (
          <p className="p-8 text-center text-slate-500">No employees match these filters.</p>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-[11px] uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3 font-bold">Employee</th>
                <th className="px-4 py-3 font-bold">Department / Designation</th>
                <th className="px-4 py-3 font-bold">Joined</th>
                <th className="px-4 py-3 font-bold">Status</th>
                <th className="px-4 py-3 font-bold">Onboarding</th>
                <th className="px-4 py-3 font-bold">System Login</th>
                <th className="px-4 py-3 font-bold text-right">Docs</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {data.items.map(e => (
                <tr key={e.id} className="hover:bg-slate-50">
                  <td className="px-4 py-3">
                    <Link to={`/admin/hrms/employees/${e.id}`} className="font-bold text-slate-900 hover:text-[#8b182b]">
                      {e.firstName} {e.lastName}
                    </Link>
                    <p className="text-xs text-slate-500">{e.employeeId}</p>
                  </td>
                  <td className="px-4 py-3">
                    <p className="text-slate-800">{e.department?.name || '—'}</p>
                    <p className="text-xs text-slate-500">{e.designation?.name || '—'}</p>
                  </td>
                  <td className="px-4 py-3 text-slate-600 whitespace-nowrap">{formatDate(e.joiningDate)}</td>
                  <td className="px-4 py-3"><StatusBadge status={e.status} /></td>
                  <td className="px-4 py-3">
                    {e.onboarding ? <StatusBadge status={e.onboarding.onboardingStatus} label={ONBOARDING_STATUSES[e.onboarding.onboardingStatus]} /> : <span className="text-xs text-slate-400">—</span>}
                  </td>
                  <td className="px-4 py-3">
                    {e.user ? (
                      <div>
                        <p className="text-xs text-slate-800 truncate max-w-[200px]">{e.user.email}</p>
                        <p className="text-[11px] text-slate-500">{e.user.role?.name || 'No role'}{e.user.isActive ? '' : ' · disabled'}</p>
                      </div>
                    ) : (
                      <StatusBadge status="PENDING" label="Not created" />
                    )}
                  </td>
                  <td className="px-4 py-3 text-right text-slate-600">{e._count.driveDocuments}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {pages > 1 && (
        <div className="flex items-center justify-end gap-2">
          <button className={secondaryButton} disabled={page <= 1} onClick={() => setPage(p => p - 1)}><ChevronLeft className="w-4 h-4" /></button>
          <span className="text-sm text-slate-600">Page {page} of {pages}</span>
          <button className={secondaryButton} disabled={page >= pages} onClick={() => setPage(p => p + 1)}><ChevronRight className="w-4 h-4" /></button>
        </div>
      )}
    </div>
  );
}

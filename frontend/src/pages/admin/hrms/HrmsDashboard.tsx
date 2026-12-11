import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  Users, UserCheck, UserPlus, ClipboardList, KeyRound, FileWarning, FileX, CalendarClock, FileSignature, ChevronRight,
} from 'lucide-react';
import api from '../../../services/api';
import { useAuth } from '../../../context/AuthContext';
import { ONBOARDING_STATUSES, StatusBadge, formatDate, primaryButton, secondaryButton } from './hrmsShared';

interface DashboardData {
  totals: {
    totalEmployees: number;
    activeEmployees: number;
    joinedThisMonth: number;
    onboardingInProgress: number;
    withoutSystemUser: number;
    pendingDocuments: number;
    rejectedDocuments: number;
    contractsExpiringSoon: number;
    employeesWithoutContract: number;
  };
  departmentBreakdown: { departmentId: string | null; name: string; count: number }[];
  contractsExpiringSoon: {
    id: string; contractType: string; endDate: string; version: number;
    employee: { id: string; employeeId: string; firstName: string; lastName: string };
  }[];
  recentJoiners: {
    id: string; employeeId: string; firstName: string; lastName: string; joiningDate: string; status: string;
    hasSystemUser: boolean;
    department?: { name: string } | null;
    designation?: { name: string } | null;
    onboarding?: { onboardingStatus: string } | null;
  }[];
}

export default function HrmsDashboard() {
  const { hasPermission } = useAuth();
  const canJoin = hasPermission('employees:create');

  const { data, isLoading, isError, error, refetch, isFetching } = useQuery<DashboardData>({
    queryKey: ['hrms-dashboard'],
    queryFn: async () => (await api.get('/hrms/dashboard')).data.data,
    // Permission / validation errors will not fix themselves; only retry server or network failures
    retry: (failureCount, err: any) => {
      const status = err?.response?.status;
      return (!status || status >= 500) && failureCount < 2;
    },
  });

  if (isLoading) return <div className="p-8 text-center text-slate-500">Loading HRMS dashboard...</div>;
  if (isError || !data) {
    const status = (error as any)?.response?.status;
    const serverMessage = (error as any)?.response?.data?.message || (error as any)?.response?.data?.error;
    const detail =
      status === 403
        ? 'You do not have permission to view the HRMS dashboard (requires HR view access). Ask an administrator to update your role.'
        : status === 401
          ? 'Your session has expired. Please sign in again.'
          : serverMessage || (status ? `The server returned an error (HTTP ${status}).` : 'The server could not be reached. Check your connection and try again.');
    return (
      <div className="p-8 text-center">
        <p className="text-red-600 font-semibold mb-2">Failed to load HRMS dashboard</p>
        <p className="text-sm text-slate-500 mb-4 max-w-lg mx-auto">{detail}</p>
        {status !== 403 && (
          <button className={secondaryButton} onClick={() => refetch()} disabled={isFetching}>
            {isFetching ? 'Retrying...' : 'Retry'}
          </button>
        )}
      </div>
    );
  }

  const t = data.totals;
  const cards = [
    { label: 'Total Employees', value: t.totalEmployees, icon: Users, tone: 'bg-blue-50 text-blue-600' },
    { label: 'Active Employees', value: t.activeEmployees, icon: UserCheck, tone: 'bg-emerald-50 text-emerald-600' },
    { label: 'Joined This Month', value: t.joinedThisMonth, icon: UserPlus, tone: 'bg-purple-50 text-purple-600' },
    { label: 'Onboarding In Progress', value: t.onboardingInProgress, icon: ClipboardList, tone: 'bg-indigo-50 text-indigo-600' },
    { label: 'Without System Login', value: t.withoutSystemUser, icon: KeyRound, tone: 'bg-amber-50 text-amber-600' },
    { label: 'Documents Pending Review', value: t.pendingDocuments, icon: FileWarning, tone: 'bg-orange-50 text-orange-600' },
    { label: 'Documents Rejected', value: t.rejectedDocuments, icon: FileX, tone: 'bg-red-50 text-red-600' },
    { label: 'Contracts Ending in 30 Days', value: t.contractsExpiringSoon, icon: CalendarClock, tone: 'bg-rose-50 text-rose-600' },
    { label: 'No Active Contract', value: t.employeesWithoutContract, icon: FileSignature, tone: 'bg-slate-100 text-slate-600' },
  ];
  const maxDept = Math.max(1, ...data.departmentBreakdown.map(d => d.count));

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight">HRMS — Joining & Onboarding</h1>
          <p className="text-sm text-slate-500 mt-1">Live view of new joiners, onboarding progress, documents and contracts.</p>
        </div>
        <div className="flex gap-2">
          <Link to="/admin/hrms/directory" className={secondaryButton}>Employee Directory</Link>
          {canJoin && <Link to="/admin/hrms/join" className={primaryButton}><UserPlus className="w-4 h-4" /> New Joining</Link>}
        </div>
      </div>

      {t.totalEmployees === 0 && (
        <div className="bg-white p-5 rounded-2xl border border-dashed border-slate-300 text-center">
          <p className="font-bold text-slate-800">No employees have joined yet</p>
          <p className="text-sm text-slate-500 mt-1">
            {canJoin ? 'Use New Joining to add the first employee; their onboarding progress will appear here.' : 'Onboarding statistics will appear here once employees are added.'}
          </p>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {cards.map(card => (
          <div key={card.label} className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-xs flex items-center justify-between">
            <div>
              <p className="text-xs font-semibold text-slate-500 mb-1">{card.label}</p>
              <p className="text-2xl font-black text-slate-900">{card.value}</p>
            </div>
            <div className={`p-3 rounded-xl ${card.tone}`}><card.icon className="w-5 h-5" /></div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 bg-white rounded-2xl border border-slate-200/80 shadow-xs overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
            <h2 className="font-bold text-slate-900">Recent Joiners</h2>
            <Link to="/admin/hrms/directory" className="text-xs font-bold text-[#8b182b] hover:underline">View all</Link>
          </div>
          {data.recentJoiners.length === 0 ? (
            <p className="p-6 text-sm text-slate-500 text-center">No employees yet.</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {data.recentJoiners.map(e => (
                <li key={e.id}>
                  <Link to={`/admin/hrms/employees/${e.id}`} className="flex items-center gap-3 px-5 py-3 hover:bg-slate-50">
                    <div className="w-9 h-9 rounded-full bg-[#8b182b]/10 text-[#8b182b] font-bold text-sm flex items-center justify-center shrink-0">
                      {e.firstName.charAt(0)}{e.lastName.charAt(0)}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-bold text-slate-900 truncate">{e.firstName} {e.lastName}</p>
                      <p className="text-xs text-slate-500 truncate">
                        {e.employeeId} · {e.designation?.name || 'No designation'} · {e.department?.name || 'No department'}
                      </p>
                    </div>
                    <div className="hidden sm:flex flex-col items-end gap-1">
                      <span className="text-xs text-slate-500">Joined {formatDate(e.joiningDate)}</span>
                      <div className="flex gap-1">
                        {e.onboarding && <StatusBadge status={e.onboarding.onboardingStatus} label={ONBOARDING_STATUSES[e.onboarding.onboardingStatus]} />}
                        {!e.hasSystemUser && <StatusBadge status="PENDING" label="No login" />}
                      </div>
                    </div>
                    <ChevronRight className="w-4 h-4 text-slate-300" />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="space-y-6">
          <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs p-5">
            <h2 className="font-bold text-slate-900 mb-4">Employees by Department</h2>
            {data.departmentBreakdown.length === 0 ? (
              <p className="text-sm text-slate-500">No data yet.</p>
            ) : (
              <ul className="space-y-3">
                {data.departmentBreakdown.map(d => (
                  <li key={d.departmentId || 'none'}>
                    <div className="flex justify-between text-xs font-semibold text-slate-600 mb-1">
                      <span className="truncate">{d.name}</span><span>{d.count}</span>
                    </div>
                    <div className="h-2 rounded-full bg-slate-100">
                      <div className="h-2 rounded-full bg-[#8b182b]" style={{ width: `${(d.count / maxDept) * 100}%` }} />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs p-5">
            <h2 className="font-bold text-slate-900 mb-4">Contracts Ending Soon</h2>
            {data.contractsExpiringSoon.length === 0 ? (
              <p className="text-sm text-slate-500">No contracts end in the next 30 days.</p>
            ) : (
              <ul className="space-y-2">
                {data.contractsExpiringSoon.map(c => (
                  <li key={c.id}>
                    <Link to={`/admin/hrms/employees/${c.employee.id}`} className="flex justify-between text-sm hover:underline">
                      <span className="font-semibold text-slate-800 truncate">{c.employee.firstName} {c.employee.lastName}</span>
                      <span className="text-slate-500 shrink-0 ml-2">{formatDate(c.endDate)}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

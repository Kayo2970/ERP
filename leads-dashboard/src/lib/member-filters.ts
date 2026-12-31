/**
 * Shared Members Directory filtering and facet option extraction.
 * Reused by the Members Directory page and Mail Merge recipient picker.
 */

export interface MemberFilterCriteria {
  search?: string;
  division?: string;
  campus?: string;
  department?: string;
  program?: string;
  status?: string;
}

export function isPendingCredentials(m: Record<string, any>): boolean {
  if (m.status === 'Terminated' || m.approvalStatus === 'pending_create' || m.approvalStatus === 'rejected') {
    return false;
  }
  return !m.hasPassword || !!m.mustSetupPassword;
}

export function filterMembers<T extends Record<string, any>>(
  members: T[],
  criteria: MemberFilterCriteria
): T[] {
  const {
    search = '',
    division = 'ALL',
    campus = 'ALL',
    department = 'ALL',
    program = 'ALL',
    status = 'ALL',
  } = criteria;
  const q = search.trim().toLowerCase();

  return members.filter((m) => {
    if (division === 'TERMINATED') {
      if (m.status !== 'Terminated') return false;
    } else if (division === 'PENDING_CREDENTIALS') {
      if (!isPendingCredentials(m)) return false;
    } else if (division && division !== 'ALL' && m.division !== division) {
      return false;
    }

    if (campus && campus !== 'ALL' && (m.memberCampus || 'GG Campus') !== campus) {
      return false;
    }
    if (department && department !== 'ALL' && (m.department || '').trim() !== department) {
      return false;
    }
    if (program && program !== 'ALL' && (m.program || '').trim() !== program) {
      return false;
    }

    if (status === 'ACTIVE') {
      if (m.status === 'Terminated' || !m.hasPassword || m.mustSetupPassword) return false;
    } else if (status === 'PENDING_CREDENTIALS') {
      if (!isPendingCredentials(m)) return false;
    } else if (status === 'TERMINATED') {
      if (m.status !== 'Terminated') return false;
    }

    if (!q) return true;
    return (
      (m.name || '').toLowerCase().includes(q) ||
      (m.email || '').toLowerCase().includes(q) ||
      (m.role || '').toLowerCase().includes(q) ||
      (m.division || '').toLowerCase().includes(q) ||
      (m.department || '').toLowerCase().includes(q) ||
      (m.program || '').toLowerCase().includes(q) ||
      (m.batch || '').toLowerCase().includes(q) ||
      (m.memberCampus || 'GG Campus').toLowerCase().includes(q)
    );
  });
}

export function getMemberFilterOptions<T extends Record<string, any>>(members: T[]): {
  divisions: string[];
  campuses: string[];
  departments: string[];
  programs: string[];
  statuses: string[];
} {
  const sortAlpha = (vals: Iterable<string>) =>
    Array.from(new Set(Array.from(vals).map((v) => v.trim()).filter(Boolean))).sort((a, b) =>
      a.localeCompare(b)
    );

  const divisions = sortAlpha(members.map((m) => String(m.division || '')));
  const campuses = sortAlpha(members.map((m) => String(m.memberCampus || 'GG Campus')));
  const departments = sortAlpha(members.map((m) => String(m.department || '')));
  const programs = sortAlpha(members.map((m) => String(m.program || '')));
  const statuses = ['ACTIVE', 'PENDING_CREDENTIALS', 'TERMINATED'];

  return { divisions, campuses, departments, programs, statuses };
}

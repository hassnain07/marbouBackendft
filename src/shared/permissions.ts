import type { AdminRole } from '@prisma/client';

// Slice 5 review: users.write guards PATCH /admin/users/:id (SUPER_ADMIN + CONTENT_MODERATOR);
// badges.manage guards badge add/remove and stays SUPER_ADMIN-only (see DEVIATIONS.md).
export const ROLE_PERMISSIONS: Record<AdminRole, string[]> = {
  SUPER_ADMIN: ['*'],
  CONTENT_MODERATOR: [
    'listings.moderate',
    'users.suspend',
    'users.write',
    'reports.manage',
    'appeals.manage',
    'blacklist.manage',
    'verification.review',
    'analytics.read',
    'users.read',
  ],
  SUPPORT_AGENT: [
    'tickets.manage',
    'cv.manage',
    'verification.review',
    'users.read',
    'lookup.rentals_appointments',
    'analytics.read',
  ],
  FINANCIAL_AUDITOR: [
    'payments.decide',
    'payments.read',
    'auditlog.read',
    'analytics.read',
    'users.read',
  ],
};

export function hasPerm(role: AdminRole, perm: string): boolean {
  const perms = ROLE_PERMISSIONS[role] ?? [];
  return perms.includes('*') || perms.includes(perm);
}

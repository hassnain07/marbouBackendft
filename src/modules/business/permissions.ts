import { db } from '../../shared/db';

export type BizRole = 'OWNER' | 'MANAGER' | 'EDITOR' | 'SUPPORT' | null;

const ROLE_RANK: Record<string, number> = { OWNER: 4, MANAGER: 3, EDITOR: 2, SUPPORT: 1 };

export async function businessRole(userId: string, businessId: string): Promise<BizRole> {
  const staff = await db.businessStaff.findFirst({
    where: { businessId, userId, acceptedAt: { not: null } },
    select: { role: true },
  });
  return (staff?.role as BizRole) ?? null;
}

export function roleAtLeast(role: BizRole, min: string): boolean {
  if (!role) return false;
  return (ROLE_RANK[role] ?? 0) >= (ROLE_RANK[min] ?? 0);
}

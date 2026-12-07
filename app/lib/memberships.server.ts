import {
  endMembership as endMembershipRow,
  endOrganizationMemberships as endOrganizationRows,
  findActiveMembership as findActiveMembershipRow,
  findActiveOrganization as findActiveOrganizationRow,
  listMemberships as listMembershipRows,
  resolveActiveOrg as resolveActiveOrgRow,
  setMembershipRole as setMembershipRoleRow,
  upsertMembership as upsertMembershipRow,
  type MembershipRole,
  type MembershipRow,
  type ResolvedOrg,
} from "../../server/src/db/memberships";
import { db } from "./db.server";

/** app 层包装：把共享 SQLite 连接传给框架无关的成员关系实现（server/src/db/memberships.ts）。 */

export type { MembershipRole, MembershipRow, ResolvedOrg };

export function listMemberships(userId: string): MembershipRow[] {
  return listMembershipRows(db(), userId);
}

export function findActiveMembership(userId: string, orgId: string): ReturnType<typeof findActiveMembershipRow> {
  return findActiveMembershipRow(db(), userId, orgId);
}

export function upsertMembership(userId: string, orgId: string, role: MembershipRole, createdBy: string | null = null): void {
  upsertMembershipRow(db(), userId, orgId, role, createdBy);
}

export function endMembership(userId: string, orgId: string): void {
  endMembershipRow(db(), userId, orgId);
}

export function endOrganizationMemberships(orgId: string): void {
  endOrganizationRows(db(), orgId);
}

export function setMembershipRole(userId: string, orgId: string, role: MembershipRole): void {
  setMembershipRoleRow(db(), userId, orgId, role);
}

export function findActiveOrganization(orgId: string): ReturnType<typeof findActiveOrganizationRow> {
  return findActiveOrganizationRow(db(), orgId);
}

export function resolveActiveOrg(
  userId: string,
  activeOrgId: string | null,
  legacy: { orgId: string | null; role: string },
): ResolvedOrg | null {
  return resolveActiveOrgRow(db(), userId, activeOrgId, legacy);
}

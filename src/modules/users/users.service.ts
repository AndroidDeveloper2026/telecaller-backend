import bcrypt from 'bcryptjs';
import { Contact, DEPARTMENTS, User } from '../../models';
import { badRequest, conflict } from '../../common/http';
import { esc, pageOf, paging } from '../../common/util';

export const hash = (pw: string) => bcrypt.hash(pw, 12);
export const sanitize = (u: any) => { const o = u?.toObject ? u.toObject() : { ...u }; delete o.passwordHash; delete o.refreshTokenHash; delete o.refreshSessions; return o; };

export const DEPT_LABEL: Record<string, string> = { ADMISSION: 'Admission', LOAN: 'Loan' };
/** Telecallers and Operations Coordinators each belong to exactly one department (Admission or Loan); only admins cover both. */
export const deptsFor = (role: string, department?: string) => (role === 'ADMIN' ? [...DEPARTMENTS] : department ? [department] : []);
export async function createUser(d: { name: string; email: string; password: string; phone?: string; role?: string; teamLead?: string | null; department?: string }) {
  if (await User.exists({ email: d.email.toLowerCase() })) throw conflict('Email already in use');
  const role = d.role || 'EMPLOYEE';
  if (role !== 'ADMIN' && !d.department) throw badRequest(`Department (Admission or Loan) is required for ${role === 'COORDINATOR' ? 'an Operations Coordinator' : 'a telecaller'}`);
  return sanitize(await User.create({ name: d.name, email: d.email, phone: d.phone, role, teamLead: d.teamLead || null, departments: deptsFor(role, d.department), passwordHash: await hash(d.password) }));
}
/** One-time, idempotent backfill for data created before departments existed (LEGACY_DEPARTMENT, default LOAN). */
export async function migrateDepartments() {
  const want = String(process.env.LEGACY_DEPARTMENT || 'LOAN').toUpperCase(); const legacy = DEPARTMENTS.includes(want) ? want : 'LOAN';
  const emp = await User.updateMany({ role: 'EMPLOYEE', $or: [{ departments: { $exists: false } }, { departments: { $size: 0 } }] }, { departments: [legacy] });
  // admins cover both. Coordinators that pre-date departments keep working for both until an admin assigns them one (Coordinators -> Edit).
  const lead = await User.updateMany({ $or: [{ role: 'ADMIN', $expr: { $ne: [{ $size: { $ifNull: ['$departments', []] } }, DEPARTMENTS.length] } }, { role: 'COORDINATOR', $or: [{ departments: { $exists: false } }, { departments: { $size: 0 } }] }] }, { departments: DEPARTMENTS });
  const con = await Contact.updateMany({ $or: [{ department: { $exists: false } }, { department: null }] }, { department: legacy });
  const n = emp.modifiedCount + lead.modifiedCount + con.modifiedCount; if (n) console.log(`[migrate] departments backfilled (${legacy}): ${emp.modifiedCount} telecallers, ${lead.modifiedCount} coordinators/admins, ${con.modifiedCount} contacts`);
}
/** Ids of the telecallers who report to a coordinator. */
export const teamOf = async (coordinatorId: string) => (await User.find({ role: 'EMPLOYEE', teamLead: coordinatorId }).select('_id').lean()).map((u: any) => u._id);
export async function listUsers(q: any, role = 'EMPLOYEE') {
  const f: any = { role };
  if (q.department) f.departments = q.department;
  if (q.status) f.status = q.status; if (q.presence) f.presence = q.presence;
  if (q.search) { const r = new RegExp(esc(q.search), 'i'); f.$or = [{ name: r }, { email: r }, { phone: r }]; }
  const p = paging(q, ['name', 'email', 'createdAt', 'status']);
  const [items, total] = await Promise.all([User.find(f).sort(p.sort).skip(p.skip).limit(p.limit).lean(), User.countDocuments(f)]);
  return pageOf(items, total, p.page, p.limit);
}
export async function seedAdmin() {
  if (await User.exists({ role: 'ADMIN' })) return;
  const email = process.env.SEED_ADMIN_EMAIL, password = process.env.SEED_ADMIN_PASSWORD;
  if (!email || !password) return console.warn('[warn] No admin exists and SEED_ADMIN_* not set');
  await createUser({ name: process.env.SEED_ADMIN_NAME || 'Admin', email, password, role: 'ADMIN' }); console.log(`Seeded admin ${email}`);
}


//------- 19-11-2026 ---------------------
// import bcrypt from 'bcryptjs';
// import { User } from '../../models';
// import { conflict } from '../../common/http';
// import { esc, pageOf, paging } from '../../common/util';

// export const hash = (pw: string) => bcrypt.hash(pw, 12);
// export const sanitize = (u: any) => { const o = u?.toObject ? u.toObject() : { ...u }; delete o.passwordHash; delete o.refreshTokenHash; return o; };

// export async function createUser(d: { name: string; email: string; password: string; phone?: string; role?: string; teamLead?: string | null }) {
//   if (await User.exists({ email: d.email.toLowerCase() })) throw conflict('Email already in use');
//   return sanitize(await User.create({ name: d.name, email: d.email, phone: d.phone, role: d.role || 'EMPLOYEE', teamLead: d.teamLead || null, passwordHash: await hash(d.password) }));
// }
// /** Ids of the telecallers who report to a coordinator. */
// export const teamOf = async (coordinatorId: string) => (await User.find({ role: 'EMPLOYEE', teamLead: coordinatorId }).select('_id').lean()).map((u: any) => u._id);
// export async function listUsers(q: any, role = 'EMPLOYEE') {
//   const f: any = { role };
//   if (q.status) f.status = q.status; if (q.presence) f.presence = q.presence;
//   if (q.search) { const r = new RegExp(esc(q.search), 'i'); f.$or = [{ name: r }, { email: r }, { phone: r }]; }
//   const p = paging(q, ['name', 'email', 'createdAt', 'status']);
//   const [items, total] = await Promise.all([User.find(f).sort(p.sort).skip(p.skip).limit(p.limit).lean(), User.countDocuments(f)]);
//   return pageOf(items, total, p.page, p.limit);
// }
// export async function seedAdmin() {
//   if (await User.exists({ role: 'ADMIN' })) return;
//   const email = process.env.SEED_ADMIN_EMAIL, password = process.env.SEED_ADMIN_PASSWORD;
//   if (!email || !password) return console.warn('[warn] No admin exists and SEED_ADMIN_* not set');
//   await createUser({ name: process.env.SEED_ADMIN_NAME || 'Admin', email, password, role: 'ADMIN' }); console.log(`Seeded admin ${email}`);
// }

import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { AuditLog, Department, User, WorkUsage, WpRule, WP_CATEGORIES } from '../../models';
import { badRequest, conflict, notFound, validate } from '../../common/http';
import { dayStr, objectId, pageOf, paging } from '../../common/util';
import { audit, ensureEmployeeCode, filterQ, iconsFor, loadRange, classifier, shiftDay } from './workpulse.core';
import { autoCloseOpenDays } from './workpulse.jobs';

const keyOf = (n: string) => n.trim().toLowerCase().replace(/\s+/g, ' ');
const A: ['ADMIN'] = ['ADMIN'], M: ['ADMIN', 'COORDINATOR'] = ['ADMIN', 'COORDINATOR'];
const name = z.string().trim().min(2).max(60);

async function checkCoordinators(ids: string[] = []) {
  if (!ids.length) return [];
  const found = await User.find({ _id: { $in: ids }, role: 'COORDINATOR', status: 'ACTIVE' }).select('_id').lean();
  if (found.length !== new Set(ids).size) throw badRequest('One or more coordinators are invalid or inactive');
  return ids;
}

export function registerAdmin(r: any) {
  /* ---------------- departments (backend) ---------------- */
  r('get', '/departments', M, 'Backend departments with employee counts (coordinators see only their own)', validate({ query: z.object({ includeInactive: z.enum(['true', 'false']).optional() }) }), async (req: any) => {
    const f: any = {}; if (req.user.role === 'COORDINATOR') f.coordinators = req.user.id; if (req.q.includeInactive !== 'true' && req.user.role !== 'ADMIN') f.active = true;
    const items: any[] = await Department.find(f).sort({ name: 1 }).populate('coordinators', 'name').lean();
    const counts: any[] = await User.aggregate([{ $match: { role: 'STAFF', workDepartment: { $in: items.map((d) => d._id) } } }, { $group: { _id: '$workDepartment', total: { $sum: 1 }, active: { $sum: { $cond: [{ $eq: ['$status', 'ACTIVE'] }, 1, 0] } } } }]);
    const cm = new Map(counts.map((c) => [String(c._id), c]));
    return { items: items.map((d) => ({ _id: String(d._id), name: d.name, active: d.active, coordinators: (d.coordinators || []).map((c: any) => ({ _id: String(c._id), name: c.name })), employees: cm.get(String(d._id))?.active || 0, totalEmployees: cm.get(String(d._id))?.total || 0, createdAt: d.createdAt })) };
  });
  r('post', '/departments', A, 'Create a backend department', validate({ body: z.object({ name, coordinators: z.array(objectId).max(50).optional() }).strict() }), async (req: any) => {
    const key = keyOf(req.body.name); if (await Department.exists({ key })) throw conflict('A department with this name already exists');
    const d: any = await Department.create({ name: req.body.name.trim(), key, coordinators: await checkCoordinators(req.body.coordinators), createdBy: req.user.id });
    audit(req.user.id, 'department.create', 'Department', String(d._id), { name: d.name }); return d;
  });
  r('patch', '/departments/:id', A, 'Rename, activate/deactivate or assign coordinators to a department', validate({ body: z.object({ name: name.optional(), active: z.boolean().optional(), coordinators: z.array(objectId).max(50).optional() }).strict() }), async (req: any) => {
    const d: any = await Department.findById(objectId.parse(req.params.id)); if (!d) throw notFound('Department not found');
    const before = { name: d.name, active: d.active, coordinators: d.coordinators.map(String) };
    if (req.body.name !== undefined) { const key = keyOf(req.body.name); if (await Department.exists({ key, _id: { $ne: d._id } })) throw conflict('A department with this name already exists'); d.name = req.body.name.trim(); d.key = key; }
    if (req.body.active !== undefined) d.active = req.body.active;
    if (req.body.coordinators) d.coordinators = await checkCoordinators(req.body.coordinators);
    await d.save();
    if (req.body.name !== undefined && before.name !== d.name) audit(req.user.id, 'department.rename', 'Department', String(d._id), { from: before.name, to: d.name });
    if (req.body.active !== undefined && before.active !== d.active) audit(req.user.id, d.active ? 'department.activate' : 'department.deactivate', 'Department', String(d._id), { name: d.name });
    if (req.body.coordinators) audit(req.user.id, 'department.coordinators', 'Department', String(d._id), { name: d.name, from: before.coordinators, to: req.body.coordinators });
    return d;
  });

  /* ---------------- people: backend staff + coordinator assignment ---------------- */
  r('get', '/people', A, 'Everyone WorkPulse monitors, with category, department and coordinator', validate({ query: filterQ }), async (req: any) => {
    const L = await loadRange(req, { ...req.q, day: dayStr(), from: undefined, to: undefined });
    return { items: L.perUser.map((p) => ({ ...p.rows[0].employee, state: p.rows[0].state, online: p.rows[0].online, lastSeenAt: p.rows[0].lastSeenAt })) };
  });
  r('post', '/staff', A, 'Create a backend employee in a department', validate({ body: z.object({ name, email: z.string().email(), phone: z.string().max(20).optional(), password: z.string().min(8).max(72), departmentId: objectId, coordinatorId: objectId.optional() }).strict() }), async (req: any) => {
    const b = req.body; if (await User.exists({ email: b.email.toLowerCase() })) throw conflict('Email already in use');
    const d: any = await Department.findById(b.departmentId); if (!d || !d.active) throw badRequest('Choose an active department');
    if (b.coordinatorId) await checkCoordinators([b.coordinatorId]);
    const u: any = await User.create({ name: b.name, email: b.email, phone: b.phone, role: 'STAFF', passwordHash: await bcrypt.hash(b.password, 12), workDepartment: d._id, wpCoordinator: b.coordinatorId || null });
    const code = await ensureEmployeeCode(u); audit(req.user.id, 'staff.create', 'User', String(u._id), { name: u.name, department: d.name, code });
    return { _id: String(u._id), name: u.name, email: u.email, employeeCode: code };
  });
  r('patch', '/people/:id', A, 'Edit a monitored person: transfer department (backend staff), assign coordinator, activate/deactivate', validate({
    body: z.object({ name: name.optional(), phone: z.string().max(20).optional(), status: z.enum(['ACTIVE', 'INACTIVE']).optional(), departmentId: objectId.optional(), coordinatorId: objectId.nullable().optional() }).strict(),
  }), async (req: any) => {
    const u: any = await User.findOne({ _id: objectId.parse(req.params.id), role: { $in: ['EMPLOYEE', 'COORDINATOR', 'STAFF'] } }); if (!u) throw notFound('Employee not found');
    const b = req.body; const set: any = {};
    if (b.name) set.name = b.name; if (b.phone !== undefined) set.phone = b.phone;
    if (b.status && b.status !== u.status) { set.status = b.status; audit(req.user.id, b.status === 'ACTIVE' ? 'people.activate' : 'people.deactivate', 'User', String(u._id), { name: u.name }); if (b.status === 'INACTIVE') await User.updateOne({ _id: u._id }, { $unset: { refreshSessions: 1 } }); }
    if (b.departmentId) {
      if (u.role !== 'STAFF') throw badRequest('Only backend staff can be moved between backend departments');
      const d: any = await Department.findById(b.departmentId); if (!d || !d.active) throw badRequest('Choose an active department');
      if (String(u.workDepartment) !== String(d._id)) { const from: any = u.workDepartment ? await Department.findById(u.workDepartment).select('name') : null; set.workDepartment = d._id; audit(req.user.id, 'staff.transfer', 'User', String(u._id), { name: u.name, from: from?.name, to: d.name }); }
    }
    if (b.coordinatorId !== undefined) {
      if (b.coordinatorId) await checkCoordinators([b.coordinatorId]);
      if (u.role === 'EMPLOYEE') { // telecallers keep the existing team-lead model; the coordinator must cover the telecaller's department
        if (b.coordinatorId) { const c: any = await User.findById(b.coordinatorId).select('departments'); if (!(c.departments || []).includes((u.departments || [])[0])) throw badRequest("This coordinator does not cover the telecaller's department"); }
        set.teamLead = b.coordinatorId || null;
      } else set.wpCoordinator = b.coordinatorId || null;
      audit(req.user.id, 'people.coordinator', 'User', String(u._id), { name: u.name, coordinator: b.coordinatorId || null });
    }
    if (Object.keys(set).length) await User.updateOne({ _id: u._id }, set); return { ok: true };
  });
  r('post', '/people/:id/reset-password', A, 'Reset a monitored person\'s password', validate({ body: z.object({ password: z.string().min(8).max(72) }).strict() }), async (req: any) => {
    const u: any = await User.findOne({ _id: objectId.parse(req.params.id), role: { $in: ['EMPLOYEE', 'COORDINATOR', 'STAFF'] } }); if (!u) throw notFound('Employee not found');
    await User.updateOne({ _id: u._id }, { passwordHash: await bcrypt.hash(req.body.password, 12), $unset: { refreshSessions: 1 } }); audit(req.user.id, 'people.password_reset', 'User', String(u._id), { name: u.name }); return { ok: true };
  });

  /* ---------------- application / website classification ---------------- */
  r('get', '/rules', A, 'Classification rules', async () => ({ items: await WpRule.find().sort({ kind: 1, match: 1 }).lean() }));
  r('put', '/rules', A, 'Create or change a classification rule (matches when the name equals or contains the text)', validate({ body: z.object({ kind: z.enum(['app', 'site']), match: z.string().trim().min(2).max(160), category: z.enum(WP_CATEGORIES as [string, ...string[]]) }).strict() }), async (req: any) => {
    const match = req.body.match.toLowerCase(); const row = await WpRule.findOneAndUpdate({ kind: req.body.kind, match }, { $set: { category: req.body.category, createdBy: req.user.id } }, { upsert: true, new: true });
    audit(req.user.id, 'rule.set', 'WpRule', String(row._id), { kind: req.body.kind, match, category: req.body.category }); return row;
  });
  r('delete', '/rules/:id', A, 'Delete a classification rule', async (req: any) => { const row: any = await WpRule.findByIdAndDelete(objectId.parse(req.params.id)); if (!row) throw notFound('Rule not found'); audit(req.user.id, 'rule.delete', 'WpRule', String(row._id), { kind: row.kind, match: row.match }); return { ok: true }; });
  r('get', '/catalog', A, 'Applications and websites seen recently, with their current classification', validate({ query: z.object({ days: z.coerce.number().int().min(1).max(90).default(30) }) }), async (req: any) => {
    const from = shiftDay(dayStr(), -req.q.days), cls = await classifier();
    const agg = (field: 'apps' | 'sites') => WorkUsage.aggregate([{ $match: { day: { $gte: from } } }, { $unwind: `$${field}` }, { $group: { _id: `$${field}.name`, ms: { $sum: `$${field}.ms` }, stored: { $last: `$${field}.category` }, people: { $addToSet: '$employee' } } }, { $sort: { ms: -1 } }, { $limit: 300 }]);
    const [apps, sites] = await Promise.all([agg('apps'), agg('sites')]); const icons = await iconsFor(apps.map((a: any) => a._id));
    return { apps: apps.map((a: any) => ({ name: a._id, ms: a.ms, people: a.people.length, category: cls('app', a._id, a.stored), icon: icons[a._id] || null })), sites: sites.map((a: any) => ({ name: a._id, ms: a.ms, people: a.people.length, category: cls('site', a._id) })) };
  });

  /* ---------------- audit + jobs ---------------- */
  r('get', '/audit', A, 'Audit log of WorkPulse administration', validate({ query: z.object({ page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(30), action: z.string().max(40).optional() }) }), async (req: any) => {
    const f: any = { action: new RegExp(`^(workpulse|department|staff|rule|people)\\.${req.q.action ? req.q.action.replace(/[^a-z_.]/gi, '') : ''}`) };
    const p = paging(req.q, ['createdAt']); const [items, total] = await Promise.all([AuditLog.find(f).sort({ createdAt: -1 }).skip(p.skip).limit(p.limit).populate('actor', 'name role').lean(), AuditLog.countDocuments(f)]);
    return pageOf(items, total, p.page, p.limit);
  });
  r('post', '/jobs/auto-close', A, 'Run the missed End Day job now', async () => autoCloseOpenDays());
}

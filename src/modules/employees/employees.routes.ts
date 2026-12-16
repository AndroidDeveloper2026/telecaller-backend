import { Router } from 'express';
import { z } from 'zod';
import { Contact, DEPARTMENTS, User } from '../../models';
import { api, badRequest, conflict, notFound, validate } from '../../common/http';
import { objectId, pageQuery } from '../../common/util';
import { createUser, hash, listUsers, sanitize } from '../users/users.service';
import { employeeStats } from '../dashboard/dashboard.routes';

const id = z.object({ id: objectId });
const lead = objectId.nullable().optional(); const dept = z.string().refine((v) => DEPARTMENTS.includes(v), 'Unknown department');
const create = z.object({ name: z.string().min(2), email: z.string().email(), phone: z.string().optional(), password: z.string().min(8).max(72), department: dept, teamLead: lead }).strict();
const update = z.object({ name: z.string().min(2).optional(), email: z.string().email().optional(), phone: z.string().optional(), department: dept.optional(), teamLead: lead }).strict();
const checkLead = async (id?: string | null, department?: string) => {
  if (!id) return; const c: any = await User.findOne({ _id: id, role: 'COORDINATOR', status: 'ACTIVE' }).select('departments name').lean(); if (!c) throw badRequest('Operations Coordinator not found or inactive');
  if (department && !(c.departments || []).includes(department)) throw badRequest(`${c.name} is an ${(c.departments || []).join('/') || 'unassigned'}-department coordinator. A ${department.toLowerCase()} telecaller must report to a ${department.toLowerCase()} coordinator.`);
};
const listQ = pageQuery.extend({ status: z.enum(['ACTIVE', 'INACTIVE']).optional(), presence: z.string().optional(), department: dept.optional() });
const params = (req: any) => id.parse(req.params).id;

export const employeesRouter = Router(); const r = api(employeesRouter, 'employees', '/employees'); const A: ['ADMIN'] = ['ADMIN'];
r('get', '/', A, 'List employees', validate({ query: listQ }), async (req) => {
  const page: any = await listUsers(req.q); await User.populate(page.items, { path: 'teamLead', select: 'name' }); const ids = page.items.map((i: any) => i._id);
  const counts = await Contact.aggregate([{ $match: { assignedTo: { $in: ids } } }, { $group: { _id: '$assignedTo', n: { $sum: 1 } } }]); const m = new Map(counts.map((c: any) => [String(c._id), c.n]));
  page.items = page.items.map((i: any) => ({ ...i, passwordHash: undefined, refreshTokenHash: undefined, assignedCount: m.get(String(i._id)) || 0 })); return page;
});
r('post', '/', A, 'Create employee', validate({ body: create }), async (req) => { await checkLead(req.body.teamLead, req.body.department); return createUser({ ...req.body, role: 'EMPLOYEE' }); });
r('get', '/:id', A, 'Employee details with performance', async (req) => {
  const u: any = await User.findOne({ _id: params(req), role: 'EMPLOYEE' }).populate('teamLead', 'name').lean(); if (!u) throw notFound('Employee not found');
  return { ...sanitize(u), performance: await employeeStats(String(u._id)) };
});
r('patch', '/:id', A, 'Edit employee', validate({ body: update }), async (req) => {
  const { department, ...rest } = req.body; const patch: any = { ...rest };
  const cur: any = await User.findOne({ _id: params(req), role: 'EMPLOYEE' }).select('departments teamLead').lean(); if (!cur) throw notFound('Employee not found');
  await checkLead('teamLead' in req.body ? req.body.teamLead : cur.teamLead && String(cur.teamLead), department || cur.departments?.[0]);
  if (department) {
    // moving a telecaller between departments is only safe once their open work from the old department is cleared
    const open = await Contact.countDocuments({ assignedTo: params(req), status: { $ne: 'COMPLETED' }, department: { $ne: department } });
    if (open) throw conflict(`${open} open contact${open === 1 ? '' : 's'} from the other department ${open === 1 ? 'is' : 'are'} still assigned to this telecaller. Reassign or complete them first.`);
    patch.departments = [department];
  }
  const u = await User.findOneAndUpdate({ _id: params(req), role: 'EMPLOYEE' }, patch, { new: true }).lean(); if (!u) throw notFound('Employee not found'); return sanitize(u);
});
r('patch', '/:id/status', A, 'Activate / deactivate', validate({ body: z.object({ status: z.enum(['ACTIVE', 'INACTIVE']) }).strict() }), async (req) => {
  const u = await User.findOneAndUpdate({ _id: params(req), role: 'EMPLOYEE' }, { status: req.body.status, ...(req.body.status === 'INACTIVE' ? { presence: 'OFFLINE', $unset: { refreshTokenHash: 1, refreshSessions: 1 } } : {}) }, { new: true }).lean();
  if (!u) throw notFound('Employee not found'); return sanitize(u);
});
r('post', '/:id/reset-password', A, 'Reset password', validate({ body: z.object({ password: z.string().min(8).max(72) }).strict() }), async (req) => {
  const x = await User.updateOne({ _id: params(req), role: 'EMPLOYEE' }, { passwordHash: await hash(req.body.password), $unset: { refreshTokenHash: 1, refreshSessions: 1 } }); if (!x.matchedCount) throw notFound('Employee not found'); return { ok: true };
});
r('get', '/:id/performance', A, 'Employee performance', async (req) => {
  if (!(await User.exists({ _id: params(req), role: 'EMPLOYEE' }))) throw notFound('Employee not found'); return employeeStats(params(req));
});


//------ 19-11-2026 ---------------
// import { Router } from 'express';
// import { z } from 'zod';
// import { Contact, User } from '../../models';
// import { api, badRequest, notFound, validate } from '../../common/http';
// import { objectId, pageQuery } from '../../common/util';
// import { createUser, hash, listUsers, sanitize } from '../users/users.service';
// import { employeeStats } from '../dashboard/dashboard.routes';

// const id = z.object({ id: objectId });
// const lead = objectId.nullable().optional();
// const create = z.object({ name: z.string().min(2), email: z.string().email(), phone: z.string().optional(), password: z.string().min(8).max(72), teamLead: lead }).strict();
// const update = z.object({ name: z.string().min(2).optional(), email: z.string().email().optional(), phone: z.string().optional(), teamLead: lead }).strict();
// const checkLead = async (id?: string | null) => { if (id && !(await User.exists({ _id: id, role: 'COORDINATOR', status: 'ACTIVE' }))) throw badRequest('Operations Coordinator not found or inactive'); };
// const listQ = pageQuery.extend({ status: z.enum(['ACTIVE', 'INACTIVE']).optional(), presence: z.string().optional() });
// const params = (req: any) => id.parse(req.params).id;

// export const employeesRouter = Router(); const r = api(employeesRouter, 'employees', '/employees'); const A: ['ADMIN'] = ['ADMIN'];
// r('get', '/', A, 'List employees', validate({ query: listQ }), async (req) => {
//   const page: any = await listUsers(req.q); await User.populate(page.items, { path: 'teamLead', select: 'name' }); const ids = page.items.map((i: any) => i._id);
//   const counts = await Contact.aggregate([{ $match: { assignedTo: { $in: ids } } }, { $group: { _id: '$assignedTo', n: { $sum: 1 } } }]); const m = new Map(counts.map((c: any) => [String(c._id), c.n]));
//   page.items = page.items.map((i: any) => ({ ...i, passwordHash: undefined, refreshTokenHash: undefined, assignedCount: m.get(String(i._id)) || 0 })); return page;
// });
// r('post', '/', A, 'Create employee', validate({ body: create }), async (req) => { await checkLead(req.body.teamLead); return createUser({ ...req.body, role: 'EMPLOYEE' }); });
// r('get', '/:id', A, 'Employee details with performance', async (req) => {
//   const u: any = await User.findOne({ _id: params(req), role: 'EMPLOYEE' }).populate('teamLead', 'name').lean(); if (!u) throw notFound('Employee not found');
//   return { ...sanitize(u), performance: await employeeStats(String(u._id)) };
// });
// r('patch', '/:id', A, 'Edit employee', validate({ body: update }), async (req) => {
//   await checkLead(req.body.teamLead); const u = await User.findOneAndUpdate({ _id: params(req), role: 'EMPLOYEE' }, req.body, { new: true }).lean(); if (!u) throw notFound('Employee not found'); return sanitize(u);
// });
// r('patch', '/:id/status', A, 'Activate / deactivate', validate({ body: z.object({ status: z.enum(['ACTIVE', 'INACTIVE']) }).strict() }), async (req) => {
//   const u = await User.findOneAndUpdate({ _id: params(req), role: 'EMPLOYEE' }, { status: req.body.status, ...(req.body.status === 'INACTIVE' ? { presence: 'OFFLINE', $unset: { refreshTokenHash: 1 } } : {}) }, { new: true }).lean();
//   if (!u) throw notFound('Employee not found'); return sanitize(u);
// });
// r('post', '/:id/reset-password', A, 'Reset password', validate({ body: z.object({ password: z.string().min(8).max(72) }).strict() }), async (req) => {
//   const x = await User.updateOne({ _id: params(req), role: 'EMPLOYEE' }, { passwordHash: await hash(req.body.password), $unset: { refreshTokenHash: 1 } }); if (!x.matchedCount) throw notFound('Employee not found'); return { ok: true };
// });
// r('get', '/:id/performance', A, 'Employee performance', async (req) => {
//   if (!(await User.exists({ _id: params(req), role: 'EMPLOYEE' }))) throw notFound('Employee not found'); return employeeStats(params(req));
// });
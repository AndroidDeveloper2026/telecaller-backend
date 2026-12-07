import { Router } from 'express';
import { z } from 'zod';
import { Assignment, Contact, CONTACT_STATUS, DEPARTMENTS } from '../../models';
import { api, conflict, forbidden, notFound, validate } from '../../common/http';
import { AuthUser } from '../../common/auth';
import { esc, normalizePhone, objectId, oid, pageOf, pageQuery, paging } from '../../common/util';
import { toAdmins, toLead, toUser } from '../../common/socket';
import { CALL_TYPES, callAlerts, canCall, pendingFilter } from './call-priority';
import { User } from '../../models';
import { teamOf } from '../users/users.service';

const idP = (req: any) => objectId.parse(req.params.id);
const dept = z.enum(DEPARTMENTS as [string, ...string[]]);
const fields = { department: dept, name: z.string().min(1), phone: z.string(), email: z.string().email().optional(), company: z.string().optional(), city: z.string().optional(), priority: z.coerce.number().int().min(1).max(3).optional() };
const createS = z.object(fields).strict(); const updateS = z.object(fields).partial().strict();
const listQ = pageQuery.extend({ department: dept.optional(), status: z.enum(CONTACT_STATUS as [string, ...string[]]).optional(), assignedTo: objectId.optional(), unassigned: z.string().optional(), priority: z.coerce.number().int().optional(), disposition: z.string().optional(), followUps: z.string().optional() });

async function scope(q: any, u: AuthUser) {
  const f: any = {};
  if (u.role === 'EMPLOYEE') f.assignedTo = oid(u.id);
  else if (u.role === 'COORDINATOR') {
    const team = await teamOf(u.id);
    if (q.unassigned === 'true') { f.assignedTo = null; f.createdBy = oid(u.id); }
    else if (q.assignedTo) f.assignedTo = { $in: team.filter((t: any) => String(t) === q.assignedTo) };
    else f.$and = [{ $or: [{ assignedTo: { $in: team } }, { assignedTo: null, createdBy: oid(u.id) }] }];
  } else if (q.unassigned === 'true') f.assignedTo = null; else if (q.assignedTo) f.assignedTo = oid(q.assignedTo);
  if (q.department) f.department = q.department;
  if (q.status) f.status = q.status; if (q.followUps === 'true') f.status = 'FOLLOW_UP'; if (q.priority) f.priority = q.priority; if (q.disposition) f.lastDisposition = q.disposition;
  if (q.search) { const r = new RegExp(esc(q.search), 'i'); f.$or = [{ name: r }, { phone: r }, { company: r }, { email: r }, { city: r }]; }
  return f;
}
export async function getContact(id: string, u: AuthUser) {
  const c: any = await Contact.findById(id).populate('assignedTo', 'name').lean(); if (!c) throw notFound('Contact not found');
  if (u.role === 'EMPLOYEE' && String(c.assignedTo?._id) !== u.id) throw forbidden('Not your contact');
  if (u.role === 'COORDINATOR') { const mine = c.assignedTo ? await User.exists({ _id: c.assignedTo._id, teamLead: u.id }) : String(c.createdBy) === u.id; if (!mine) throw forbidden('Not your team\'s contact'); } return c;
}
const changed = (c: any) => { if (c?.assignedTo) toUser(String(c.assignedTo), 'contact.updated', c); toAdmins('dashboard.refresh', {}); };

export const contactsRouter = Router(); const r = api(contactsRouter, 'contacts', '/contacts');
r('get', '/', 'any', 'List contacts (employees see only their own)', validate({ query: listQ }), async (req) => {
  const q = req.q; const f = await scope(q, req.user!); const p = paging(q, ['name', 'phone', 'company', 'status', 'priority', 'createdAt', 'lastCalledAt', 'followUpAt']);
  const [items, total] = await Promise.all([Contact.find(f).populate('assignedTo', 'name').sort(p.sort).skip(p.skip).limit(p.limit).lean(), Contact.countDocuments(f)]);
  return pageOf(items, total, p.page, p.limit);
});
r('get', '/queue', ['EMPLOYEE'], 'My work queue: pending follow-ups first, then fresh calls, then the rest', async (req) => {
  const now = new Date(); const me = oid(req.user!.id);
  const [rows, pending] = await Promise.all([
    Contact.aggregate([
      { $match: { assignedTo: me, status: { $in: ['ASSIGNED', 'IN_PROGRESS', 'FOLLOW_UP'] } } },
      { $addFields: { tier: { $switch: { branches: [{ case: { $and: [{ $eq: ['$status', 'FOLLOW_UP'] }, { $eq: [{ $type: '$followUpAt' }, 'date'] }, { $lte: ['$followUpAt', now] }] }, then: 0 }, { case: { $eq: ['$status', 'ASSIGNED'] }, then: 1 }], default: 2 } } } },
      { $sort: { tier: 1, priority: 1, followUpAt: 1, createdAt: 1 } }, { $limit: 20 },
    ]),
    Contact.countDocuments(pendingFilter(req.user!.id, now)),
  ]);
  // locked = cannot be called yet because pending follow-ups must be attended first
  return { pending, items: rows.map(({ tier, ...c }: any) => ({ ...c, callType: CALL_TYPES[tier], locked: pending > 0 && tier !== 0 })) };
});
r('get', '/call-alerts', ['EMPLOYEE'], 'Pending and fresh call counts (drives the call alert popup)', async (req) => callAlerts(req.user!.id));
r('post', '/', ['ADMIN', 'COORDINATOR', 'EMPLOYEE'], 'Add contact (a telecaller\'s own lead is assigned to them automatically)', validate({ body: createS }), async (req) => {
  if (req.user!.role !== 'ADMIN' && !req.user!.departments.includes(req.body.department)) throw forbidden(`You work ${req.user!.departments.join(' / ').toLowerCase() || 'no'} contacts only`);
  const phone = normalizePhone(req.body.phone); if (!phone) throw conflict('Invalid phone number');
  if (await Contact.exists({ phone })) throw conflict('A contact with this phone number already exists');
  if (req.user!.role === 'EMPLOYEE') { // self-created lead: lands in the creator's own queue as a fresh call
    const me = req.user!.id; const c = await Contact.create({ ...req.body, phone, createdBy: me, assignedTo: me, assignedAt: new Date(), status: 'ASSIGNED' });
    await Assignment.create({ contact: c._id, employee: me, assignedBy: me, status: 'ACTIVE' });
    toUser(me, 'assignment.updated', { count: 1, self: true }); toAdmins('dashboard.refresh', {}); toLead(me, 'dashboard.refresh', {});
    return c;
  }
  return Contact.create({ ...req.body, phone, createdBy: req.user!.id });
});
r('get', '/:id/can-call', ['EMPLOYEE'], 'May I call this contact now? (due follow-ups come first)', async (req) => canCall(req.user!.id, await getContact(idP(req), req.user!)));
r('get', '/:id', 'any', 'Contact details', (req) => getContact(idP(req), req.user!));
r('patch', '/:id', ['ADMIN'], 'Edit contact', validate({ body: updateS }), async (req) => {
  const patch: any = { ...req.body };
  if (patch.department) {
    const cur: any = await Contact.findById(idP(req)).select('assignedTo').lean(); if (!cur) throw notFound('Contact not found');
    if (cur.assignedTo && !(await User.exists({ _id: cur.assignedTo, departments: patch.department }))) throw conflict('This contact is assigned to a telecaller from another department. Reassign it first.');
  }
  if (patch.phone) { const phone = normalizePhone(patch.phone); if (!phone) throw conflict('Invalid phone number'); if (await Contact.exists({ phone, _id: { $ne: idP(req) } })) throw conflict('A contact with this phone number already exists'); patch.phone = phone; }
  const c = await Contact.findByIdAndUpdate(idP(req), patch, { new: true }).lean(); if (!c) throw notFound('Contact not found'); return c;
});
r('delete', '/:id', ['ADMIN'], 'Delete contact', async (req) => { const x = await Contact.deleteOne({ _id: idP(req) }); if (!x.deletedCount) throw notFound('Contact not found'); return { ok: true }; });
r('patch', '/:id/complete', ['ADMIN', 'EMPLOYEE'], 'Mark contact completed', async (req) => {
  await getContact(idP(req), req.user!); const c = await Contact.findByIdAndUpdate(idP(req), { status: 'COMPLETED', $unset: { followUpAt: 1 } }, { new: true }).lean(); changed(c); return c;
});
r('patch', '/:id/follow-up', ['ADMIN', 'EMPLOYEE'], 'Schedule follow-up', validate({ body: z.object({ followUpAt: z.string().datetime({ offset: true }) }).strict() }), async (req) => {
  await getContact(idP(req), req.user!); const c = await Contact.findByIdAndUpdate(idP(req), { status: 'FOLLOW_UP', followUpAt: new Date(req.body.followUpAt) }, { new: true }).lean(); changed(c); return c;
});


//------ second change -------
// import { Router } from 'express';
// import { z } from 'zod';
// import { Contact, CONTACT_STATUS } from '../../models';
// import { api, conflict, forbidden, notFound, validate } from '../../common/http';
// import { AuthUser } from '../../common/auth';
// import { esc, normalizePhone, objectId, oid, pageOf, pageQuery, paging } from '../../common/util';
// import { toAdmins, toUser } from '../../common/socket';
// import { User } from '../../models';
// import { teamOf } from '../users/users.service';

// const idP = (req: any) => objectId.parse(req.params.id);
// const fields = { name: z.string().min(1), phone: z.string(), email: z.string().email().optional(), company: z.string().optional(), city: z.string().optional(), priority: z.coerce.number().int().min(1).max(3).optional() };
// const createS = z.object(fields).strict(); const updateS = z.object(fields).partial().strict();
// const listQ = pageQuery.extend({ status: z.enum(CONTACT_STATUS as [string, ...string[]]).optional(), assignedTo: objectId.optional(), unassigned: z.string().optional(), priority: z.coerce.number().int().optional(), disposition: z.string().optional(), followUps: z.string().optional() });

// async function scope(q: any, u: AuthUser) {
//   const f: any = {};
//   if (u.role === 'EMPLOYEE') f.assignedTo = oid(u.id);
//   else if (u.role === 'COORDINATOR') { const team = await teamOf(u.id); f.assignedTo = { $in: q.assignedTo ? team.filter((t: any) => String(t) === q.assignedTo) : team }; } else if (q.unassigned === 'true') f.assignedTo = null; else if (q.assignedTo) f.assignedTo = oid(q.assignedTo);
//   if (q.status) f.status = q.status; if (q.followUps === 'true') f.status = 'FOLLOW_UP'; if (q.priority) f.priority = q.priority; if (q.disposition) f.lastDisposition = q.disposition;
//   if (q.search) { const r = new RegExp(esc(q.search), 'i'); f.$or = [{ name: r }, { phone: r }, { company: r }, { email: r }, { city: r }]; }
//   return f;
// }
// export async function getContact(id: string, u: AuthUser) {
//   const c: any = await Contact.findById(id).populate('assignedTo', 'name').lean(); if (!c) throw notFound('Contact not found');
//   if (u.role === 'EMPLOYEE' && String(c.assignedTo?._id) !== u.id) throw forbidden('Not your contact');
//   if (u.role === 'COORDINATOR' && !(c.assignedTo && (await User.exists({ _id: c.assignedTo._id, teamLead: u.id })))) throw forbidden('Not your team\'s contact'); return c;
// }
// const changed = (c: any) => { if (c?.assignedTo) toUser(String(c.assignedTo), 'contact.updated', c); toAdmins('dashboard.refresh', {}); };

// export const contactsRouter = Router(); const r = api(contactsRouter, 'contacts', '/contacts');
// r('get', '/', 'any', 'List contacts (employees see only their own)', validate({ query: listQ }), async (req) => {
//   const q = req.q; const f = await scope(q, req.user!); const p = paging(q, ['name', 'phone', 'company', 'status', 'priority', 'createdAt', 'lastCalledAt', 'followUpAt']);
//   const [items, total] = await Promise.all([Contact.find(f).populate('assignedTo', 'name').sort(p.sort).skip(p.skip).limit(p.limit).lean(), Contact.countDocuments(f)]);
//   return pageOf(items, total, p.page, p.limit);
// });
// r('get', '/queue', ['EMPLOYEE'], 'My work queue (priority first)', async (req) => ({
//   items: await Contact.find({ assignedTo: oid(req.user!.id), status: { $in: ['ASSIGNED', 'IN_PROGRESS', 'FOLLOW_UP'] } }).sort({ priority: 1, followUpAt: 1, createdAt: 1 }).limit(20).lean(),
// }));
// r('post', '/', ['ADMIN'], 'Add contact', validate({ body: createS }), async (req) => {
//   const phone = normalizePhone(req.body.phone); if (!phone) throw conflict('Invalid phone number');
//   if (await Contact.exists({ phone })) throw conflict('A contact with this phone number already exists');
//   return Contact.create({ ...req.body, phone, createdBy: req.user!.id });
// });
// r('get', '/:id', 'any', 'Contact details', (req) => getContact(idP(req), req.user!));
// r('patch', '/:id', ['ADMIN'], 'Edit contact', validate({ body: updateS }), async (req) => {
//   const patch: any = { ...req.body };
//   if (patch.phone) { const phone = normalizePhone(patch.phone); if (!phone) throw conflict('Invalid phone number'); if (await Contact.exists({ phone, _id: { $ne: idP(req) } })) throw conflict('A contact with this phone number already exists'); patch.phone = phone; }
//   const c = await Contact.findByIdAndUpdate(idP(req), patch, { new: true }).lean(); if (!c) throw notFound('Contact not found'); return c;
// });
// r('delete', '/:id', ['ADMIN'], 'Delete contact', async (req) => { const x = await Contact.deleteOne({ _id: idP(req) }); if (!x.deletedCount) throw notFound('Contact not found'); return { ok: true }; });
// r('patch', '/:id/complete', ['ADMIN', 'EMPLOYEE'], 'Mark contact completed', async (req) => {
//   await getContact(idP(req), req.user!); const c = await Contact.findByIdAndUpdate(idP(req), { status: 'COMPLETED', $unset: { followUpAt: 1 } }, { new: true }).lean(); changed(c); return c;
// });
// r('patch', '/:id/follow-up', ['ADMIN', 'EMPLOYEE'], 'Schedule follow-up', validate({ body: z.object({ followUpAt: z.string().datetime({ offset: true }) }).strict() }), async (req) => {
//   await getContact(idP(req), req.user!); const c = await Contact.findByIdAndUpdate(idP(req), { status: 'FOLLOW_UP', followUpAt: new Date(req.body.followUpAt) }, { new: true }).lean(); changed(c); return c;
// });

//------- 12.11.2026 ------------
// import { Router } from 'express';
// import { z } from 'zod';
// import { Contact, CONTACT_STATUS } from '../../models';
// import { api, conflict, forbidden, notFound, validate } from '../../common/http';
// import { AuthUser } from '../../common/auth';
// import { esc, normalizePhone, objectId, oid, pageOf, pageQuery, paging } from '../../common/util';
// import { toAdmins, toUser } from '../../common/socket';

// const idP = (req: any) => objectId.parse(req.params.id);
// const fields = { name: z.string().min(1), phone: z.string(), email: z.string().email().optional(), company: z.string().optional(), city: z.string().optional(), priority: z.coerce.number().int().min(1).max(3).optional() };
// const createS = z.object(fields).strict(); const updateS = z.object(fields).partial().strict();
// const listQ = pageQuery.extend({ status: z.enum(CONTACT_STATUS as [string, ...string[]]).optional(), assignedTo: objectId.optional(), unassigned: z.string().optional(), priority: z.coerce.number().int().optional(), disposition: z.string().optional(), followUps: z.string().optional() });

// function scope(q: any, u: AuthUser) {
//   const f: any = {};
//   if (u.role === 'EMPLOYEE') f.assignedTo = oid(u.id); else if (q.unassigned === 'true') f.assignedTo = null; else if (q.assignedTo) f.assignedTo = oid(q.assignedTo);
//   if (q.status) f.status = q.status; if (q.followUps === 'true') f.status = 'FOLLOW_UP'; if (q.priority) f.priority = q.priority; if (q.disposition) f.lastDisposition = q.disposition;
//   if (q.search) { const r = new RegExp(esc(q.search), 'i'); f.$or = [{ name: r }, { phone: r }, { company: r }, { email: r }, { city: r }]; }
//   return f;
// }
// export async function getContact(id: string, u: AuthUser) {
//   const c: any = await Contact.findById(id).populate('assignedTo', 'name').lean(); if (!c) throw notFound('Contact not found');
//   if (u.role === 'EMPLOYEE' && String(c.assignedTo?._id) !== u.id) throw forbidden('Not your contact'); return c;
// }
// const changed = (c: any) => { if (c?.assignedTo) toUser(String(c.assignedTo), 'contact.updated', c); toAdmins('dashboard.refresh', {}); };

// export const contactsRouter = Router(); const r = api(contactsRouter, 'contacts', '/contacts');
// r('get', '/', 'any', 'List contacts (employees see only their own)', validate({ query: listQ }), async (req) => {
//   const q = req.q; const f = scope(q, req.user!); const p = paging(q, ['name', 'phone', 'company', 'status', 'priority', 'createdAt', 'lastCalledAt', 'followUpAt']);
//   const [items, total] = await Promise.all([Contact.find(f).populate('assignedTo', 'name').sort(p.sort).skip(p.skip).limit(p.limit).lean(), Contact.countDocuments(f)]);
//   return pageOf(items, total, p.page, p.limit);
// });
// r('get', '/queue', ['EMPLOYEE'], 'My work queue (priority first)', async (req) => ({
//   items: await Contact.find({ assignedTo: oid(req.user!.id), status: { $in: ['ASSIGNED', 'IN_PROGRESS', 'FOLLOW_UP'] } }).sort({ priority: 1, followUpAt: 1, createdAt: 1 }).limit(20).lean(),
// }));
// r('post', '/', ['ADMIN'], 'Add contact', validate({ body: createS }), async (req) => {
//   const phone = normalizePhone(req.body.phone); if (!phone) throw conflict('Invalid phone number');
//   if (await Contact.exists({ phone })) throw conflict('A contact with this phone number already exists');
//   return Contact.create({ ...req.body, phone, createdBy: req.user!.id });
// });
// r('get', '/:id', 'any', 'Contact details', (req) => getContact(idP(req), req.user!));
// r('patch', '/:id', ['ADMIN'], 'Edit contact', validate({ body: updateS }), async (req) => {
//   const patch: any = { ...req.body };
//   if (patch.phone) { const phone = normalizePhone(patch.phone); if (!phone) throw conflict('Invalid phone number'); if (await Contact.exists({ phone, _id: { $ne: idP(req) } })) throw conflict('A contact with this phone number already exists'); patch.phone = phone; }
//   const c = await Contact.findByIdAndUpdate(idP(req), patch, { new: true }).lean(); if (!c) throw notFound('Contact not found'); return c;
// });
// r('delete', '/:id', ['ADMIN'], 'Delete contact', async (req) => { const x = await Contact.deleteOne({ _id: idP(req) }); if (!x.deletedCount) throw notFound('Contact not found'); return { ok: true }; });
// r('patch', '/:id/complete', 'any', 'Mark contact completed', async (req) => {
//   await getContact(idP(req), req.user!); const c = await Contact.findByIdAndUpdate(idP(req), { status: 'COMPLETED', $unset: { followUpAt: 1 } }, { new: true }).lean(); changed(c); return c;
// });
// r('patch', '/:id/follow-up', 'any', 'Schedule follow-up', validate({ body: z.object({ followUpAt: z.string().datetime({ offset: true }) }).strict() }), async (req) => {
//   await getContact(idP(req), req.user!); const c = await Contact.findByIdAndUpdate(idP(req), { status: 'FOLLOW_UP', followUpAt: new Date(req.body.followUpAt) }, { new: true }).lean(); changed(c); return c;
// });

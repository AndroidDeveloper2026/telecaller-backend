import { Router } from 'express';
import { z } from 'zod';
import { BizDepartment, User, loadDepartments } from '../../models';
import { api, badRequest, conflict, notFound, validate } from '../../common/http';
import { esc } from '../../common/util';

/**
 * Business departments (Admission, Loan, ...). Admins and Operations Coordinators can add new ones;
 * every active department then appears on the sign-in screens (web + mobile) and in all department pickers.
 * Not to be confused with WorkPulse "Departments" (/workpulse/departments), which group backend staff.
 */
export const departmentsRouter = Router(); const r = api(departmentsRouter, 'Departments', '/departments');
const view = (d: any) => ({ key: d.key, name: d.name, active: d.active !== false });
const slug = (n: string) => n.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
const name = z.string().trim().min(2, 'Department name is too short').max(40, 'Department name is too long');
const sorted = () => BizDepartment.find().sort({ createdAt: 1, _id: 1 }).lean();

r('get', '/public', 'public', 'Active department names for the sign-in screen', async () => (await sorted()).filter((d: any) => d.active !== false).map(view));
r('get', '/', 'any', 'All departments, including inactive ones', async () => ({ items: (await sorted()).map(view) }));

r('post', '/', ['ADMIN', 'COORDINATOR'], 'Add a department (admin / operations coordinator)', validate({ body: z.object({ name }).strict() }), async (req) => {
  const key = slug(req.body.name);
  if (!key) throw badRequest('Enter a valid department name');
  if (await BizDepartment.exists({ $or: [{ key }, { name: new RegExp(`^${esc(req.body.name)}$`, 'i') }] })) throw conflict('A department with this name already exists');
  const d = await BizDepartment.create({ key, name: req.body.name, active: true, createdBy: req.user!.id });
  await User.updateMany({ role: 'ADMIN' }, { $addToSet: { departments: key } }); // admins cover every department
  await loadDepartments();
  return view(d);
});

r('patch', '/:key', ['ADMIN'], 'Rename or deactivate a department (admin)', validate({ body: z.object({ name: name.optional(), active: z.boolean().optional() }).strict() }), async (req) => {
  const d: any = await BizDepartment.findOne({ key: String(req.params.key).toUpperCase() });
  if (!d) throw notFound('Department not found');
  if (req.body.name !== undefined) {
    if (await BizDepartment.exists({ _id: { $ne: d._id }, name: new RegExp(`^${esc(req.body.name)}$`, 'i') })) throw conflict('A department with this name already exists');
    d.name = req.body.name;
  }
  if (req.body.active !== undefined) {
    if (req.body.active === false && (await BizDepartment.countDocuments({ active: { $ne: false }, _id: { $ne: d._id } })) === 0) throw badRequest('At least one department must stay active');
    d.active = req.body.active;
  }
  await d.save(); await loadDepartments();
  return view(d);
});

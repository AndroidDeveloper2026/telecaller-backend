import { Router } from 'express';
import { z } from 'zod';
import { LeadDepartment } from '../../models';
import { api, conflict, notFound, validate } from '../../common/http';
import { codeOf, refreshDepartments } from './departments.service';

const name = z.string().trim().min(2).max(40).refine((v) => codeOf(v).length > 0 && codeOf(v) !== 'FILE', 'Invalid name');
const pub = (d: any) => ({ _id: String(d._id), code: d.code, name: d.name, active: d.active });
const taken = async (n: string, skip?: string) => (await LeadDepartment.find().lean()).some((d: any) => String(d._id) !== skip && (d.code === codeOf(n) || codeOf(d.name) === codeOf(n)));

export const departmentsRouter = Router(); const r = api(departmentsRouter, 'departments', '/departments');
r('get', '/', 'public', 'List departments (used by the sign-in screen)', async () => ({ items: (await refreshDepartments()).map(pub) }));
r('post', '/', ['ADMIN', 'COORDINATOR'], 'Add a department', validate({ body: z.object({ name }).strict() }), async (req) => {
  if (await taken(req.body.name)) throw conflict('This department already exists');
  const d = await LeadDepartment.create({ name: req.body.name, code: codeOf(req.body.name), createdBy: req.user!.id });
  await refreshDepartments(); return pub(d);
});
r('patch', '/:id', ['ADMIN'], 'Rename or activate/deactivate a department', validate({ body: z.object({ name: name.optional(), active: z.boolean().optional() }).strict() }), async (req) => {
  const d: any = await LeadDepartment.findById(req.params.id); if (!d) throw notFound('Department not found');
  if (req.body.name && (await taken(req.body.name, String(d._id)))) throw conflict('This department already exists');
  d.set(req.body); await d.save(); await refreshDepartments(); return pub(d);
});

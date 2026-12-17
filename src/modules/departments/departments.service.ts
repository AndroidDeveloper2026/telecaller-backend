import { DEPARTMENTS, DEPT_LABEL, LeadDepartment } from '../../models';

export const codeOf = (name: string) => name.trim().toUpperCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');
export async function refreshDepartments() {
  const all: any[] = await LeadDepartment.find().sort({ createdAt: 1, code: 1 }).lean();
  DEPARTMENTS.splice(0, DEPARTMENTS.length, ...all.map((d) => d.code));
  all.forEach((d) => { DEPT_LABEL[d.code] = d.name; });
  return all;
}
export async function initDepartments() {
  for (const [code, name] of [['ADMISSION', 'Admission'], ['LOAN', 'Loan']]) await LeadDepartment.updateOne({ code }, { $setOnInsert: { code, name } }, { upsert: true });
  await refreshDepartments();
  setInterval(() => refreshDepartments().catch(() => {}), 30000).unref(); // picks up changes made by other instances
}

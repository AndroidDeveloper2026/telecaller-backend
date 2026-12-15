import { Router } from 'express';
import multer from 'multer';
import * as XLSX from 'xlsx';
import { extname } from 'path';
import { Contact, DEPARTMENTS, DEPT_NAMES, User } from '../../models';
import { api, badRequest } from '../../common/http';
import { normalizePhone, phoneKey } from '../../common/util';
import { assign, distribute } from '../assignments/assignments.routes';
import { teamOf } from '../users/users.service';
import { callTypeOf, pendingReasonOf } from '../contacts/call-priority';

// Sheet columns: S.no | Date | Customer Name | Phone Number | Business | Loan amount | District | Assigned person
const ALIASES: Record<string, string[]> = {
  sno: ['sno', 'slno', 'srno', 'serialno', 'serialnumber', 's'],
  date: ['date', 'leaddate', 'enquirydate', 'createddate'],
  name: ['name', 'fullname', 'customername', 'contactname', 'customer'],
  phone: ['phone', 'phonenumber', 'mobile', 'mobilenumber', 'contact', 'contactno', 'contactnumber', 'number', 'whatsapp'],
  email: ['email', 'emailid', 'emailaddress', 'mail'],
  company: ['company', 'companyname', 'organization', 'organisation', 'business', 'businessname', 'businesstype'],
  loan: ['loanamount', 'loan', 'amount', 'loanamt'],
  city: ['city', 'location', 'town', 'district'],
  department: ['department', 'dept', 'vertical', 'leadtype', 'category'],
  person: ['assignedperson', 'assignedto', 'assignee', 'assigned', 'telecaller', 'agent', 'employee'],
};
const key = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, '');
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const str = (v: any) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? '').trim());
/** "Admission", "admissions", "Loan", "loans" ... -> canonical department key. */
const parseDept = (v: any): string | undefined => { const s = norm(String(v ?? '')); if (!s) return undefined; const exact = DEPARTMENTS.find((k) => s === norm(k) || s === norm(DEPT_NAMES[k] || '')); if (exact) return exact; if (s === 'adm' && DEPARTMENTS.includes('ADMISSION')) return 'ADMISSION'; return DEPARTMENTS.find((k) => s.startsWith(norm(DEPT_NAMES[k] || k))); };
const deptNames = () => DEPARTMENTS.map((k) => DEPT_NAMES[k] || k).join(', ');
const parseLoan = (s: string) => { const n = Number(s.replace(/[^0-9.]/g, '')); return s && Number.isFinite(n) && /\d/.test(s) ? n : undefined; };
const parseDate = (v: any): Date | undefined => {
  if (v instanceof Date) return isNaN(+v) ? undefined : new Date(Math.round(+v / 86400000) * 86400000);
  const s = String(v ?? '').trim(); if (!s) return undefined;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/); let y: number, mo: number, d: number;
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else if ((m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/))) { d = +m[1]; mo = +m[2]; y = +m[3] < 100 ? 2000 + +m[3] : +m[3]; } // dd/mm/yyyy
  else return undefined;
  const dt = new Date(Date.UTC(y, mo - 1, d)); return dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d ? dt : undefined;
};
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (_req, f, cb) => (['.csv', '.xlsx', '.xls'].includes(extname(f.originalname).toLowerCase()) ? cb(null, true) : cb(badRequest('Only .csv, .xls, .xlsx files are allowed') as any)) });

/** Resolves the "Assigned person" cell to one active telecaller (exact name, email, phone, or unique first name). */
function personResolver(emps: any[], label = '') {
  const by = (f: (e: any) => string | undefined) => { const m = new Map<string, any[]>(); emps.forEach((e) => { const k = f(e); if (k) m.set(k, [...(m.get(k) || []), e]); }); return m; };
  const name = by((e) => norm(e.name)), email = by((e) => (e.email || '').toLowerCase()), phone = by((e) => (e.phone || '').replace(/\D/g, '').slice(-10)), first = by((e) => norm(String(e.name).trim().split(/\s+/)[0]));
  return (raw: string): { emp?: any; error?: string } => {
    const t = raw.trim(); const digits = t.replace(/\D/g, '');
    const hit = (m: Map<string, any[]>, k: string) => (k ? m.get(k) : undefined);
    const found = hit(name, norm(t)) || hit(email, t.toLowerCase()) || (digits.length >= 10 ? hit(phone, digits.slice(-10)) : undefined) || hit(first, norm(t));
    if (!found) return { error: `Assigned person "${t}" not found among your active ${label}telecallers` };
    if (found.length > 1) return { error: `Assigned person "${t}" matches more than one telecaller - use the full name` };
    return { emp: found[0] };
  };
}

export const uploadsRouter = Router(); const r = api(uploadsRouter, 'uploads', '/uploads');
r('post', '/contacts', ['ADMIN', 'COORDINATOR'], 'Import contacts from CSV/Excel. Rows with an "Assigned person" are assigned to that telecaller automatically; other rows are optionally split equally', upload.single('file'), async (req) => {
  if (!req.file) throw badRequest('File is required');
  const myDepts: string[] | null = req.user!.role === 'COORDINATOR' ? req.user!.departments : null; // a coordinator only uploads for their own department
  if (req.body.department && !parseDept(req.body.department)) throw badRequest(`Department must be one of: ${deptNames()}`);
  const bodyDept = parseDept(req.body.department) || (myDepts?.length === 1 ? myDepts[0] : undefined);
  const lead = req.user!.role === 'COORDINATOR'; const team = lead ? (await teamOf(req.user!.id)).map(String) : undefined;
  if (lead && !team!.length) throw badRequest('You have no telecallers in your team yet. Ask your admin to add some.');
  const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true }); const sheet = wb.Sheets[wb.SheetNames[0]]; if (!sheet) throw badRequest('File has no data');
  const rows = XLSX.utils.sheet_to_json<Record<string, any>>(sheet, { defval: '', raw: true });
  if (!rows.length) throw badRequest('File has no rows'); if (rows.length > 50000) throw badRequest('Maximum 50,000 rows per upload');
  const emps: any[] = await User.find({ role: 'EMPLOYEE', status: 'ACTIVE', ...(team ? { _id: { $in: team } } : {}) }).select('name email phone departments').lean();
  const resolvers: Record<string, ReturnType<typeof personResolver>> = Object.fromEntries(DEPARTMENTS.map((d) => [d, personResolver(emps.filter((e) => (e.departments || []).includes(d)), `${d.toLowerCase()} `)]));
  const errors: { row: number; reason: string }[] = []; const seen = new Set<string>(); const valid: any[] = []; let dupInFile = 0;
  rows.forEach((raw, i) => {
    const m: Record<string, any> = {}; const extra: Record<string, any> = {};
    for (const [k, v] of Object.entries(raw)) {
      const nk = key(k); const f = Object.keys(ALIASES).find((a) => ALIASES[a].includes(nk));
      if (f === 'sno') continue;
      if (f && m[f] === undefined) m[f] = f === 'date' ? v : str(v); else if (str(v) !== '') extra[k.slice(0, 50)] = str(v).slice(0, 500);
    }
    const phone = normalizePhone(m.phone); const name = m.name || '';
    const rowDept = m.department ? parseDept(m.department) : bodyDept; // a Department column wins over the chosen default
    if (m.department && !rowDept) return void errors.push({ row: i + 2, reason: `Department "${m.department}" must be one of: ${deptNames()}` });
    if (!rowDept) return void errors.push({ row: i + 2, reason: 'Missing department (choose one before uploading, or add a Department column)' });
    if (myDepts && !myDepts.includes(rowDept)) return void errors.push({ row: i + 2, reason: `You coordinate ${myDepts.join(' / ').toLowerCase()} only - this row is ${rowDept.toLowerCase()}` });
    if (!name) return void errors.push({ row: i + 2, reason: 'Missing name' }); if (!phone) return void errors.push({ row: i + 2, reason: 'Invalid phone number' });
    if (m.email && !/^\S+@\S+\.\S+$/.test(m.email)) return void errors.push({ row: i + 2, reason: 'Invalid email' });
    let emp: any; if (m.person) { const res = resolvers[rowDept](m.person); if (res.error) return void errors.push({ row: i + 2, reason: res.error }); emp = res.emp; }
    const pk = phoneKey(phone)!; if (seen.has(pk)) return void dupInFile++; seen.add(pk); // the same mobile number twice in one file, in any format
    const loan = m.loan ? parseLoan(m.loan) : undefined; if (m.loan && loan === undefined) extra['Loan amount'] = m.loan;
    const leadDate = m.date ? parseDate(m.date) : undefined; if (m.date && !leadDate) extra['Date'] = str(m.date);
    valid.push({ _row: i + 2, phoneKey: pk, department: rowDept, name: name.slice(0, 120), phone, email: m.email || undefined, company: m.company || undefined, city: m.city || undefined, loanAmount: loan, leadDate,
      extra: Object.keys(extra).length ? extra : undefined, createdBy: req.user!.id, _emp: emp ? String(emp._id) : undefined });
  });
  // ---- compare with what is already in the system, by mobile number (last 10 digits) ----
  const now = new Date();
  const existing: any[] = await Contact.find({ $or: [{ phoneKey: { $in: valid.map((v) => v.phoneKey) } }, { phone: { $in: valid.map((v) => v.phone) } }] })
    .select('phone phoneKey department status assignedTo createdBy callCount lastCalledAt followUpAt importedAt createdAt email company city loanAmount leadDate').lean();
  const exMap = new Map<string, any>(); existing.forEach((c: any) => { const k = c.phoneKey || phoneKey(c.phone); if (k && !exMap.has(k)) exMap.set(k, c); });
  const isNew = (v: any) => !exMap.has(v.phoneKey); const fresh = valid.filter(isNew); const matched = valid.filter((v) => !isNew(v));
  const inScope = (c: any) => !lead || (c.assignedTo ? team!.includes(String(c.assignedTo)) : String(c.createdBy) === req.user!.id); // a coordinator only touches their own team's customers

  // NEW customers: arrive today, so they are today's fresh calls
  let inserted: any[] = []; let raced = 0;
  if (fresh.length) {
    try { inserted = await Contact.insertMany(fresh.map(({ _emp, _row, ...c }) => ({ ...c, importedAt: now, lastImportedAt: now, importCount: 1 })), { ordered: false }); }
    catch (e: any) { if (e?.code !== 11000 && !e?.writeErrors) throw e; inserted = e.insertedDocs || []; raced = fresh.length - inserted.length; } // another import added the same number a moment ago: keep what was inserted, skip the rest
  }

  // EXISTING customers: never duplicated; assignment, status and call history are left exactly as they are
  const known = { updated: 0, completed: 0, unassigned: 0, pending: 0, fresh: 0, other: 0, pendingBy: { followUp: 0, retry: 0, carriedOver: 0 }, assignmentsKept: 0, outsideYourTeam: 0, departmentConflicts: 0 };
  const touch: any[] = []; const poolExisting: string[] = []; const groups = new Map<string, string[]>(); const add = (e: string, id: string) => groups.set(e, [...(groups.get(e) || []), id]);
  for (const v of matched) {
    const c = exMap.get(v.phoneKey);
    if (c.department && c.department !== v.department) { known.departmentConflicts++; errors.push({ row: v._row, reason: `Customer already exists in the ${String(c.department).toLowerCase()} department - left unchanged` }); continue; }
    if (!inScope(c)) { known.outsideYourTeam++; continue; }
    const fill: any = {}; // only fill details the customer record is missing
    for (const f of ['email', 'company', 'city', 'loanAmount', 'leadDate'] as const) if ((c[f] === undefined || c[f] === null || c[f] === '') && v[f] !== undefined && v[f] !== null) fill[f] = v[f];
    touch.push({ updateOne: { filter: { _id: c._id }, update: { $set: { lastImportedAt: now, ...fill }, $inc: { importCount: 1 } } } }); known.updated++;
    if (c.status === 'COMPLETED') known.completed++;
    else if (!c.assignedTo) known.unassigned++; // nobody to call them yet: classified once a telecaller is assigned
    else { const t = callTypeOf(c, now); if (t === 'PENDING') { known.pending++; const w = pendingReasonOf(c, now); known.pendingBy[w === 'FOLLOW_UP' ? 'followUp' : w === 'RETRY' ? 'retry' : 'carriedOver']++; } else if (t === 'FRESH') known.fresh++; else known.other++; }
    if (c.assignedTo) { if (v._emp && String(c.assignedTo) !== v._emp) known.assignmentsKept++; }
    else if (c.status !== 'COMPLETED') { if (v._emp) add(v._emp, String(c._id)); else poolExisting.push(String(c._id)); } // an unassigned customer can still be given to the named telecaller
  }
  if (touch.length) await Contact.bulkWrite(touch, { ordered: false });

  const pool: string[] = []; const idByPhone = new Map(inserted.map((c: any) => [c.phoneKey, String(c._id)]));
  fresh.forEach((v) => { const id = idByPhone.get(v.phoneKey); if (!id) return; if (v._emp) add(v._emp, id); else pool.push(id); });
  pool.push(...poolExisting);
  const people: { employeeId: string; name: string; assigned: number }[] = [];
  for (const [empId, ids] of groups) { const res = await assign(empId, ids, req.user!.id); people.push({ employeeId: empId, name: emps.find((e) => String(e._id) === empId)?.name, assigned: res.assigned }); }
  const distribution = req.body.distribute === 'true' && pool.length ? await distribute(req.user!.id, team, pool, lead ? req.user!.id : undefined) : null;
  const byDepartment = Object.fromEntries(DEPARTMENTS.map((d) => [d, inserted.filter((c: any) => c.department === d).length]));
  return { totalRows: rows.length, inserted: inserted.length, byDepartment, duplicates: dupInFile + matched.length + raced, invalid: errors.length - known.departmentConflicts, errors: errors.slice(0, 100), distribution,
    importedAt: now, newCustomers: inserted.length, existingCustomers: matched.length + raced, duplicatesInFile: dupInFile, existing: known,
    assignedByName: { total: people.reduce((t, p) => t + p.assigned, 0), people } };
});
//------ second change ---------
// import { Router } from 'express';
// import multer from 'multer';
// import * as XLSX from 'xlsx';
// import { extname } from 'path';
// import { Contact } from '../../models';
// import { api, badRequest } from '../../common/http';
// import { normalizePhone } from '../../common/util';
// import { distribute } from '../assignments/assignments.routes';

// const ALIASES: Record<string, string[]> = {
//   name: ['name', 'fullname', 'customername', 'contactname', 'customer'], phone: ['phone', 'phonenumber', 'mobile', 'mobilenumber', 'contact', 'contactno', 'contactnumber', 'number', 'whatsapp'],
//   email: ['email', 'emailid', 'emailaddress', 'mail'], company: ['company', 'companyname', 'organization', 'organisation'], city: ['city', 'location', 'town'],
// };
// const key = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, '');
// const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 },
//   fileFilter: (_req, f, cb) => (['.csv', '.xlsx', '.xls'].includes(extname(f.originalname).toLowerCase()) ? cb(null, true) : cb(badRequest('Only .csv, .xls, .xlsx files are allowed') as any)) });

// export const uploadsRouter = Router(); const r = api(uploadsRouter, 'uploads', '/uploads');
// r('post', '/contacts', ['ADMIN'], 'Import contacts from CSV/Excel (optional equal distribution)', upload.single('file'), async (req) => {
//   if (!req.file) throw badRequest('File is required');
//   const wb = XLSX.read(req.file.buffer, { type: 'buffer' }); const sheet = wb.Sheets[wb.SheetNames[0]]; if (!sheet) throw badRequest('File has no data');
//   const rows = XLSX.utils.sheet_to_json<Record<string, any>>(sheet, { defval: '', raw: false });
//   if (!rows.length) throw badRequest('File has no rows'); if (rows.length > 50000) throw badRequest('Maximum 50,000 rows per upload');
//   const errors: { row: number; reason: string }[] = []; const seen = new Set<string>(); const valid: any[] = []; let dupInFile = 0;
//   rows.forEach((raw, i) => {
//     const m: Record<string, any> = {}; const extra: Record<string, any> = {};
//     for (const [k, v] of Object.entries(raw)) { const nk = key(k); const f = Object.keys(ALIASES).find((a) => ALIASES[a].includes(nk)); if (f && m[f] === undefined) m[f] = String(v).trim(); else if (String(v).trim() !== '') extra[k.slice(0, 50)] = String(v).slice(0, 500); }
//     const phone = normalizePhone(m.phone);
//     if (!m.name) return void errors.push({ row: i + 2, reason: 'Missing name' }); if (!phone) return void errors.push({ row: i + 2, reason: 'Invalid phone number' });
//     if (m.email && !/^\S+@\S+\.\S+$/.test(m.email)) return void errors.push({ row: i + 2, reason: 'Invalid email' });
//     if (seen.has(phone)) return void dupInFile++; seen.add(phone);
//     valid.push({ name: m.name.slice(0, 120), phone, email: m.email || undefined, company: m.company || undefined, city: m.city || undefined, extra: Object.keys(extra).length ? extra : undefined, createdBy: req.user!.id });
//   });
//   const existing = new Set((await Contact.find({ phone: { $in: valid.map((v) => v.phone) } }).select('phone').lean()).map((c: any) => c.phone));
//   const fresh = valid.filter((v) => !existing.has(v.phone)); const inserted: any[] = fresh.length ? await Contact.insertMany(fresh, { ordered: false }) : [];
//   const distribution = req.body.distribute === 'true' && inserted.length ? await distribute(req.user!.id, undefined, inserted.map((c) => String(c._id))) : null;
//   return { totalRows: rows.length, inserted: inserted.length, duplicates: dupInFile + (valid.length - fresh.length), invalid: errors.length, errors: errors.slice(0, 100), distribution };
// });


//------ 12.11.2026 ----------------
// import { Router } from 'express';
// import multer from 'multer';
// import * as XLSX from 'xlsx';
// import { extname } from 'path';
// import { Contact } from '../../models';
// import { api, badRequest } from '../../common/http';
// import { normalizePhone } from '../../common/util';
// import { distribute } from '../assignments/assignments.routes';

// const ALIASES: Record<string, string[]> = {
//   name: ['name', 'fullname', 'customername', 'contactname', 'customer'], phone: ['phone', 'phonenumber', 'mobile', 'mobilenumber', 'contact', 'contactno', 'contactnumber', 'number', 'whatsapp'],
//   email: ['email', 'emailid', 'emailaddress', 'mail'], company: ['company', 'companyname', 'organization', 'organisation'], city: ['city', 'location', 'town'],
// };
// const key = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, '');
// const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 },
//   fileFilter: (_req, f, cb) => (['.csv', '.xlsx', '.xls'].includes(extname(f.originalname).toLowerCase()) ? cb(null, true) : cb(badRequest('Only .csv, .xls, .xlsx files are allowed') as any)) });

// export const uploadsRouter = Router(); const r = api(uploadsRouter, 'uploads', '/uploads');
// r('post', '/contacts', ['ADMIN'], 'Import contacts from CSV/Excel (optional equal distribution)', upload.single('file'), async (req) => {
//   if (!req.file) throw badRequest('File is required');
//   const wb = XLSX.read(req.file.buffer, { type: 'buffer' }); const sheet = wb.Sheets[wb.SheetNames[0]]; if (!sheet) throw badRequest('File has no data');
//   const rows = XLSX.utils.sheet_to_json<Record<string, any>>(sheet, { defval: '', raw: false });
//   if (!rows.length) throw badRequest('File has no rows'); if (rows.length > 50000) throw badRequest('Maximum 50,000 rows per upload');
//   const errors: { row: number; reason: string }[] = []; const seen = new Set<string>(); const valid: any[] = []; let dupInFile = 0;
//   rows.forEach((raw, i) => {
//     const m: Record<string, any> = {}; const extra: Record<string, any> = {};
//     for (const [k, v] of Object.entries(raw)) { const nk = key(k); const f = Object.keys(ALIASES).find((a) => ALIASES[a].includes(nk)); if (f && m[f] === undefined) m[f] = String(v).trim(); else if (String(v).trim() !== '') extra[k.slice(0, 50)] = String(v).slice(0, 500); }
//     const phone = normalizePhone(m.phone);
//     if (!m.name) return void errors.push({ row: i + 2, reason: 'Missing name' }); if (!phone) return void errors.push({ row: i + 2, reason: 'Invalid phone number' });
//     if (m.email && !/^\S+@\S+\.\S+$/.test(m.email)) return void errors.push({ row: i + 2, reason: 'Invalid email' });
//     if (seen.has(phone)) return void dupInFile++; seen.add(phone);
//     valid.push({ name: m.name.slice(0, 120), phone, email: m.email || undefined, company: m.company || undefined, city: m.city || undefined, extra: Object.keys(extra).length ? extra : undefined, createdBy: req.user!.id });
//   });
//   const existing = new Set((await Contact.find({ phone: { $in: valid.map((v) => v.phone) } }).select('phone').lean()).map((c: any) => c.phone));
//   const fresh = valid.filter((v) => !existing.has(v.phone)); const inserted: any[] = fresh.length ? await Contact.insertMany(fresh, { ordered: false }) : [];
//   const distribution = req.body.distribute === 'true' && inserted.length ? await distribute(req.user!.id, undefined, inserted.map((c) => String(c._id))) : null;
//   return { totalRows: rows.length, inserted: inserted.length, duplicates: dupInFile + (valid.length - fresh.length), invalid: errors.length, errors: errors.slice(0, 100), distribution };
// });

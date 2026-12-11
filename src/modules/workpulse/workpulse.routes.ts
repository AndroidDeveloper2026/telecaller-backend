import { Router, Request } from 'express';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import * as XLSX from 'xlsx';
import { z } from 'zod';
import { CallLog, Setting, User, WorkDay, WorkDevice, WorkUsage, WP_CATEGORIES, WP_EVENTS } from '../../models';
import { api, forbidden, HttpError, notFound, validate } from '../../common/http';
import { toAdmins, toUser } from '../../common/socket';
import { dayStr, objectId, startOfDay, startOfNextDay } from '../../common/util';
import { issue, sha } from '../auth/auth.routes';
import { sanitize } from '../users/users.service';
import { allowed, DEFAULT_POLICY, earlyByMin, lateByMin, next, ONLINE_WINDOW_MS, productivity, summarize, WpPolicy, WpStatus } from './workpulse.logic';

const dayS = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const iso = z.string().datetime({ offset: true });
const MAX_EVENTS_PER_DAY = 2000, CLOCK_SKEW_MS = 5 * 60 * 1000, DAY_MS = 86400000;
const safe = (v: any) => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v); // CSV/Excel formula-injection guard
const notify = (employeeId: string, teamLead?: any) => { const d = { employeeId }; toAdmins('workpulse.updated', d); if (teamLead) toUser(String(teamLead), 'workpulse.updated', d); };

const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 50, standardHeaders: true, legacyHeaders: false, message: { statusCode: 429, message: 'Too many login attempts. Try again later.', error: 'Too Many Requests' } });

/* ------------------------------ policy ------------------------------ */
const policyS = z.object({
  start: z.string().regex(/^\d{1,2}:\d{2}$/), end: z.string().regex(/^\d{1,2}:\d{2}$/), lunchStart: z.string().regex(/^\d{1,2}:\d{2}$/), lunchEnd: z.string().regex(/^\d{1,2}:\d{2}$/),
  lateGraceMin: z.coerce.number().int().min(0).max(180),
}).strict();
export async function getPolicy(): Promise<WpPolicy> {
  const row: any = await Setting.findOne({ key: 'workpulsePolicy' }).lean();
  return { ...DEFAULT_POLICY, ...(row?.value || {}) };
}

/* ----------------------------- helpers ------------------------------ */
const dayBounds = (day: string) => { const ref = new Date(`${day}T12:00:00Z`); return { from: startOfDay(ref), to: startOfNextDay(ref) }; };
const shiftDay = (day: string, delta: number) => new Date(Date.parse(`${day}T00:00:00Z`) + delta * DAY_MS).toISOString().slice(0, 10);
const touch = (employee: string, extra: any = {}) => WorkDevice.updateOne({ employee }, { $set: { lastSeenAt: new Date(), ...extra } }, { upsert: true }).catch(() => {});

/** Presents one employee-day. Handles the "device went silent" and "day never ended" cases so durations never run away. */
function present(u: any, day: string, today: string, wd: any, usage: any, device: any, calls: any, policy: WpPolicy, now: number) {
  const events = wd?.events || [];
  const lastEv = events.length ? Math.max(...events.map((e: any) => new Date(e.ts).getTime())) : 0;
  const seen = device?.lastSeenAt ? new Date(device.lastSeenAt).getTime() : 0;
  const isToday = day === today, online = isToday && now - seen < ONLINE_WINDOW_MS;
  const dayEnd = dayBounds(day).to.getTime();
  // How far the open state may accrue: live -> now; today but silent -> last heartbeat; a past day never closed -> its last event (what happened after is unknown, and is flagged via missedEnd)
  const asOf = online ? now : isToday ? Math.min(now, Math.max(lastEv, seen)) : Math.min(dayEnd, lastEv);
  const s = summarize(events, asOf), open = s.status === 'Working' || s.status === 'Idle' || s.status === 'OnBreak';
  const state = s.status === 'NotStarted' ? 'NOT_STARTED' : s.status === 'DayEnded' ? 'ENDED' : !isToday ? 'NOT_ENDED' : !online ? 'OFFLINE' : s.status === 'OnBreak' ? 'ON_BREAK' : s.status === 'Idle' ? 'IDLE' : 'WORKING';
  const prod = productivity(usage);
  const top = [...(usage?.apps || [])].sort((a: any, b: any) => b.ms - a.ms)[0];
  return {
    employee: { _id: String(u._id), name: u.name, email: u.email, phone: u.phone, departments: u.departments || [], teamLead: u.teamLead ? { _id: String(u.teamLead._id || u.teamLead), name: u.teamLead.name } : null },
    day, state, status: s.status, online, lastSeenAt: device?.lastSeenAt || null, startAt: s.startAt, endAt: s.endAt,
    activeMs: s.activeMs, breakMs: s.breakMs, idleMs: s.idleMs, breaks: s.breaks,
    lateByMin: lateByMin(s.startAt, policy), earlyByMin: earlyByMin(s.endAt, policy), missedEnd: !isToday && open,
    productivity: prod, topApp: top ? { name: top.name, ms: top.ms, category: top.category } : null,
    calls: calls?.calls || 0, talkSeconds: calls?.talk || 0,
  };
}

async function scope(req: Request, q: any) {
  const f: any = { role: 'EMPLOYEE' };
  if (!q.includeInactive) f.status = 'ACTIVE';
  if (req.user!.role === 'COORDINATOR') f.teamLead = req.user!.id; else if (q.teamLeadId) f.teamLead = q.teamLeadId;
  if (q.department) f.departments = q.department;
  if (q.search) { const r = new RegExp(String(q.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); f.$or = [{ name: r }, { email: r }]; }
  return User.find(f).select('name email phone departments teamLead status').populate('teamLead', 'name').sort({ name: 1 }).limit(500).lean();
}

async function overview(req: Request, q: any) {
  const now = Date.now(), today = dayStr(), day = q.day || today, policy = await getPolicy(), { from, to } = dayBounds(day);
  const users: any[] = await scope(req, q), ids = users.map((u) => u._id);
  const [days, usages, devices, calls] = await Promise.all([
    WorkDay.find({ employee: { $in: ids }, day }).lean(), WorkUsage.find({ employee: { $in: ids }, day }).lean(), WorkDevice.find({ employee: { $in: ids } }).lean(),
    CallLog.aggregate([{ $match: { employee: { $in: ids }, startTime: { $gte: from, $lt: to } } }, { $group: { _id: '$employee', calls: { $sum: 1 }, talk: { $sum: '$duration' } } }]),
  ]);
  const by = (a: any[], k = 'employee') => new Map(a.map((x) => [String(x[k] ?? x._id), x]));
  const dm = by(days), um = by(usages), vm = by(devices), cm = by(calls, '_id');
  let items = users.map((u) => present(u, day, today, dm.get(String(u._id)), um.get(String(u._id)), vm.get(String(u._id)), cm.get(String(u._id)), policy, now));
  if (q.state) items = items.filter((r) => r.state === q.state);
  const order: Record<string, number> = { WORKING: 0, IDLE: 1, ON_BREAK: 2, OFFLINE: 3, NOT_ENDED: 4, ENDED: 5, NOT_STARTED: 6 };
  items.sort((a, b) => order[a.state] - order[b.state] || a.employee.name.localeCompare(b.employee.name));
  const cnt = (s: string) => items.filter((r) => r.state === s).length, started = items.filter((r) => r.startAt);
  const tracked = items.reduce((n, r) => n + r.productivity.trackedMs, 0), productive = items.reduce((n, r) => n + r.productivity.productive, 0);
  return {
    day, today, policy, items,
    summary: {
      total: items.length, working: cnt('WORKING'), idle: cnt('IDLE'), onBreak: cnt('ON_BREAK'), offline: cnt('OFFLINE'), ended: cnt('ENDED') + cnt('NOT_ENDED'), notStarted: cnt('NOT_STARTED'),
      late: items.filter((r) => r.lateByMin > 0).length, present: started.length,
      activeMs: items.reduce((n, r) => n + r.activeMs, 0), idleMs: items.reduce((n, r) => n + r.idleMs, 0),
      productivityPct: tracked ? Math.round((productive / tracked) * 1000) / 10 : 0,
    },
  };
}

async function employeeFor(req: Request, id: string) {
  const f: any = { _id: objectId.parse(id), role: 'EMPLOYEE' };
  const u: any = await User.findOne(f).select('name email phone departments teamLead status').populate('teamLead', 'name').lean();
  if (!u) throw notFound('Employee not found');
  if (req.user!.role === 'COORDINATOR' && String(u.teamLead?._id || u.teamLead) !== req.user!.id) throw forbidden("Not your team's employee");
  return u;
}

/* ------------------------------- routes ------------------------------ */
export const workpulseRouter = Router(); const r = api(workpulseRouter, 'workpulse', '/workpulse');
const E: ['EMPLOYEE'] = ['EMPLOYEE'], M: ['ADMIN', 'COORDINATOR'] = ['ADMIN', 'COORDINATOR'];

/* ---- desktop app (employee) ---- */
r('post', '/login', 'public', 'WorkPulse desktop sign-in (telecaller accounts; does not change call presence)', loginLimit, validate({ body: z.object({ email: z.string().email(), password: z.string().min(1), department: z.enum(['ADMISSION', 'LOAN']) }).strict() }), async (req) => {
  const u: any = await User.findOne({ email: req.body.email.toLowerCase() }).select('+passwordHash');
  if (!u || !(await bcrypt.compare(req.body.password, u.passwordHash))) throw new HttpError(401, 'Invalid email or password');
  if (u.status !== 'ACTIVE') throw new HttpError(401, 'Account is deactivated');
  if (u.role !== 'EMPLOYEE') throw new HttpError(403, 'WorkPulse is for telecaller accounts. Admins and coordinators use the web dashboard.');
  if (!(u.departments || []).includes(req.body.department)) throw new HttpError(403, `This account is not in the ${req.body.department === 'LOAN' ? 'Loan' : 'Admission'} department. Select your own department.`);
  return { ...(await issue(u)), user: sanitize(u) };
});
r('post', '/logout', 'any', 'WorkPulse desktop sign-out (revokes this device only)', async (req) => {
  const rt = typeof req.body?.refreshToken === 'string' ? sha(req.body.refreshToken) : null;
  if (rt) await User.updateOne({ _id: req.user!.id }, { $pull: { refreshSessions: { $or: [{ h: rt }, { prev: rt }] } } });
  return { ok: true };
});
r('get', '/me', E, 'Desktop identity + heartbeat', async (req) => {
  const u: any = await User.findById(req.user!.id).select('name email teamLead departments').populate('teamLead', 'name').lean();
  await touch(req.user!.id); // heartbeat only: no socket push here, the dashboard polls for online/offline changes
  return { employee: { code: u.email, name: u.name, team: u.teamLead?.name || 'Unassigned', role: 'employee', department: (u.departments || [])[0] || '' }, policy: await getPolicy() };
});
r('post', '/device', E, 'Register desktop device', validate({ body: z.object({ hostname: z.string().max(120), platform: z.string().max(40), version: z.string().max(40) }).strict() }), async (req) => { await touch(req.user!.id, req.body); return { ok: true }; });
r('post', '/events', E, 'Sync attendance events from the desktop app', validate({
  body: z.object({ events: z.array(z.object({ id: z.string().min(8).max(64), type: z.enum(WP_EVENTS as [string, ...string[]]), ts: iso, day: dayS.optional(), reason: z.string().max(40).optional() }).strict()).min(1).max(200) }).strict(),
}), async (req) => {
  const emp = req.user!.id, now = Date.now(), today = dayStr(), accepted: string[] = [], rejected: string[] = [];
  const groups = new Map<string, any[]>();
  for (const e of req.body.events) { const day = e.day || dayStr(new Date(e.ts)); (groups.get(day) || groups.set(day, []).get(day)!).push(e); }
  for (const [day, list] of groups) {
    // a desktop clock may be a little off, but never days off
    if (Math.abs(Date.parse(`${day}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) > 2 * DAY_MS) { list.forEach((e) => rejected.push(e.id)); continue; }
    list.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    const doc: any = await WorkDay.findOne({ employee: emp, day }).select('events').lean(); const have: any[] = doc?.events || [];
    const known = new Set(have.map((e) => e.id)); let status: WpStatus = summarize(have, 0).status; let lastTs = have.length ? Math.max(...have.map((e) => new Date(e.ts).getTime())) : 0;
    const add: any[] = [];
    for (const e of list) {
      const t = Date.parse(e.ts);
      if (known.has(e.id)) { accepted.push(e.id); continue; } // retried batch: already stored
      if (t > now + CLOCK_SKEW_MS || t < lastTs || !allowed(status, e.type) || have.length + add.length >= MAX_EVENTS_PER_DAY) { rejected.push(e.id); continue; }
      add.push({ id: e.id, type: e.type, ts: new Date(t), reason: e.reason }); known.add(e.id); status = next(status, e.type); lastTs = t; accepted.push(e.id);
    }
    if (add.length) {
      const run = () => WorkDay.updateOne({ employee: emp, day }, { $push: { events: { $each: add } } }, { upsert: true });
      try { await run(); } catch (err: any) { if (err?.code === 11000) await run(); else throw err; } // two first-of-day requests racing
    }
  }
  const u: any = await User.findById(emp).select('teamLead').lean(); await touch(emp); notify(emp, u?.teamLead);
  return { accepted, rejected };
});
r('post', '/usage', E, 'Sync application and website usage totals for a day', validate({
  body: z.object({
    day: dayS,
    apps: z.array(z.object({ name: z.string().min(1).max(120), category: z.enum(WP_CATEGORIES as [string, ...string[]]), ms: z.number().min(0).max(DAY_MS) }).strict()).max(300),
    sites: z.array(z.object({ name: z.string().min(1).max(160), ms: z.number().min(0).max(DAY_MS) }).strict()).max(300),
  }).strict(),
}), async (req) => {
  const emp = req.user!.id, { day } = req.body;
  if (Math.abs(Date.parse(`${day}T00:00:00Z`) - Date.parse(`${dayStr()}T00:00:00Z`)) > 2 * DAY_MS) throw new HttpError(400, 'Day is out of range');
  // totals only ever grow during a day, so keep the larger figure (safe with retries and with the same account on two PCs)
  const cur: any = await WorkUsage.findOne({ employee: emp, day }).lean();
  const merge = <T extends { name: string; ms: number }>(old: T[] = [], inc: T[]) => { const m = new Map(old.map((x) => [x.name, { ...x }])); for (const x of inc) { const p = m.get(x.name); m.set(x.name, p ? { ...p, ...x, ms: Math.max(p.ms, x.ms) } : { ...x }); } return [...m.values()].sort((a, b) => b.ms - a.ms).slice(0, 300); };
  const apps = merge(cur?.apps, req.body.apps), sites = merge(cur?.sites, req.body.sites);
  const run = () => WorkUsage.updateOne({ employee: emp, day }, { $set: { apps, sites } }, { upsert: true });
  try { await run(); } catch (err: any) { if (err?.code === 11000) await run(); else throw err; }
  await touch(emp); return { ok: true };
});
r('post', '/reset-today', E, "Clear the caller's own records for a day (testing only; needs WORKPULSE_ALLOW_RESET=1)", validate({ body: z.object({ day: dayS }).strict() }), async (req) => {
  if (process.env.WORKPULSE_ALLOW_RESET !== '1') throw forbidden('Reset is disabled on this server');
  await Promise.all([WorkDay.deleteOne({ employee: req.user!.id, day: req.body.day }), WorkUsage.deleteOne({ employee: req.user!.id, day: req.body.day })]);
  notify(req.user!.id); return { ok: true };
});

/* ---- monitoring (admin / coordinator) ---- */
const overviewQ = z.object({ day: dayS.optional(), department: z.enum(['ADMISSION', 'LOAN']).optional(), teamLeadId: objectId.optional(), search: z.string().max(80).optional(), state: z.enum(['WORKING', 'IDLE', 'ON_BREAK', 'OFFLINE', 'ENDED', 'NOT_ENDED', 'NOT_STARTED']).optional(), includeInactive: z.coerce.boolean().optional() });
r('get', '/overview', M, 'Live work monitoring for all employees in scope (admin: everyone, coordinator: own team)', validate({ query: overviewQ }), (req) => overview(req, req.q));
r('get', '/policy', 'any', 'Work-hours policy', () => getPolicy());
r('put', '/policy', ['ADMIN'], 'Update work-hours policy', validate({ body: policyS }), async (req) => { await Setting.updateOne({ key: 'workpulsePolicy' }, { value: req.body }, { upsert: true }); return getPolicy(); });
r('get', '/export', M, 'Export the monitoring table (csv | xlsx)', validate({ query: overviewQ.extend({ format: z.enum(['csv', 'xlsx']).default('csv') }) }), async (req, res) => {
  const o = await overview(req, req.q); const min = (ms: number) => Math.round(ms / 60000); const t = (d: any) => (d ? new Date(d).toISOString() : '');
  const rows = o.items.map((x) => ({
    Date: o.day, Employee: safe(x.employee.name), Email: safe(x.employee.email), Department: x.employee.departments.join(', '), Coordinator: safe(x.employee.teamLead?.name || ''), Status: x.state,
    'Start': t(x.startAt), 'End': t(x.endAt), 'Late (min)': x.lateByMin, 'Left early (min)': x.earlyByMin, 'Active (min)': min(x.activeMs), 'Break (min)': min(x.breakMs), 'Idle (min)': min(x.idleMs), Breaks: x.breaks,
    'Productive (min)': min(x.productivity.productive), 'Neutral (min)': min(x.productivity.neutral), 'Unproductive (min)': min(x.productivity.unproductive), 'Productivity %': x.productivity.pct,
    'Top app': safe(x.topApp?.name || ''), Calls: x.calls, 'Talk time (s)': x.talkSeconds,
  }));
  const ws = XLSX.utils.json_to_sheet(rows); const name = `workpulse-${o.day}`;
  if (req.q.format === 'csv') { res.set({ 'Content-Type': 'text/csv', 'Content-Disposition': `attachment; filename="${name}.csv"` }); return void res.send(Buffer.from(XLSX.utils.sheet_to_csv(ws))); }
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'WorkPulse');
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${name}.xlsx"` }); res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
});
r('get', '/employees/:id', M, 'One employee: day detail, timeline, app usage and recent history', validate({ query: z.object({ day: dayS.optional(), history: z.coerce.number().int().min(1).max(31).default(7) }) }), async (req) => {
  const u = await employeeFor(req, String(req.params.id)), now = Date.now(), today = dayStr(), day = req.q.day || today, policy = await getPolicy(), { from, to } = dayBounds(day);
  const range = Array.from({ length: req.q.history }, (_, i) => shiftDay(day, -i)).reverse();
  const [wd, usage, device, calls, hDays, hUsage] = await Promise.all([
    WorkDay.findOne({ employee: u._id, day }).lean(), WorkUsage.findOne({ employee: u._id, day }).lean(), WorkDevice.findOne({ employee: u._id }).lean(),
    CallLog.aggregate([{ $match: { employee: u._id, startTime: { $gte: from, $lt: to } } }, { $group: { _id: '$employee', calls: { $sum: 1 }, talk: { $sum: '$duration' } } }]),
    WorkDay.find({ employee: u._id, day: { $in: range } }).lean(), WorkUsage.find({ employee: u._id, day: { $in: range } }).lean(),
  ]);
  const row = present(u, day, today, wd, usage, device, calls[0], policy, now);
  const hd = new Map((hDays as any[]).map((x) => [x.day, x])), hu = new Map((hUsage as any[]).map((x) => [x.day, x]));
  const history = range.map((d) => { const p = present(u, d, today, hd.get(d), hu.get(d), device, null, policy, now); return { day: d, state: p.state, startAt: p.startAt, endAt: p.endAt, activeMs: p.activeMs, breakMs: p.breakMs, idleMs: p.idleMs, lateByMin: p.lateByMin, productivityPct: p.productivity.pct }; });
  const events = ((wd as any)?.events || []).map((e: any) => ({ id: e.id, type: e.type, ts: e.ts, reason: e.reason })).sort((a: any, b: any) => +new Date(a.ts) - +new Date(b.ts));
  const sort = (a: any[] = []) => [...a].sort((x, y) => y.ms - x.ms);
  return { ...row, policy, device: device ? { hostname: (device as any).hostname, platform: (device as any).platform, version: (device as any).version, lastSeenAt: (device as any).lastSeenAt } : null, events, apps: sort((usage as any)?.apps), sites: sort((usage as any)?.sites).slice(0, 50), history };
});

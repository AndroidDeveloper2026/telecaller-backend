import { Router } from 'express';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { Setting, User, WorkDay, WorkDevice, WorkUsage, WpIcon, WP_CATEGORIES, WP_EVENTS } from '../../models';
import { api, forbidden, HttpError, validate } from '../../common/http';
import { toAdmins, toUser } from '../../common/socket';
import { dayStr } from '../../common/util';
import { issue, sha } from '../auth/auth.routes';
import { sanitize } from '../users/users.service';
import { allowed, categoryOf, next, summarize, WpStatus } from './workpulse.logic';
import { aggregate, cleanSite, applyRowFilters, assertCanSee, audit, DAY_MS, dayS, ensureEmployeeCode, filterQ, getPolicy, iconsFor, identityOf, loadRange, policyS, shiftDay, summaryOf } from './workpulse.core';
import { registerAdmin } from './workpulse.admin';
import { registerReports } from './workpulse.reports';

const iso = z.string().datetime({ offset: true });
const MAX_EVENTS_PER_DAY = 2000, CLOCK_SKEW_MS = 5 * 60 * 1000;
const notify = (employeeId: string, leads: any[] = []) => { const d = { employeeId }; toAdmins('workpulse.updated', d); leads.filter(Boolean).forEach((l) => toUser(String(l), 'workpulse.updated', d)); };
const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 50, standardHeaders: true, legacyHeaders: false, message: { statusCode: 429, message: 'Too many login attempts. Try again later.', error: 'Too Many Requests' } });
const touch = (employee: string, extra: any = {}) => WorkDevice.updateOne({ employee }, { $set: { lastSeenAt: new Date(), ...extra }, $setOnInsert: { firstSeenAt: new Date() } }, { upsert: true }).catch(() => {});
const MON = ['EMPLOYEE', 'COORDINATOR', 'STAFF'] as const;

export const workpulseRouter = Router(); export const r = api(workpulseRouter, 'workpulse', '/workpulse');
const E = [...MON] as ['EMPLOYEE', 'COORDINATOR', 'STAFF'], M = ['ADMIN', 'COORDINATOR'] as ['ADMIN', 'COORDINATOR'];

/* =============================== desktop app =============================== */
r('post', '/login', 'public', 'WorkPulse desktop sign-in (employees, operations coordinators and backend staff)', loginLimit, validate0(), async (req) => {
  const u: any = await User.findOne({ email: req.body.email.toLowerCase() }).select('+passwordHash');
  if (!u || !(await bcrypt.compare(req.body.password, u.passwordHash))) throw new HttpError(401, 'Invalid email or password');
  if (u.status !== 'ACTIVE') throw new HttpError(401, 'Account is deactivated');
  if (!MON.includes(u.role)) throw new HttpError(403, 'Admins monitor from the web dashboard. WorkPulse is for employees.');
  await ensureEmployeeCode(u); audit(String(u._id), 'workpulse.login', 'User', String(u._id), { category: categoryOf(u.role) });
  return { ...(await issue(u)), user: sanitize(u) };
});
r('post', '/logout', 'any', 'WorkPulse desktop sign-out (revokes this device only)', async (req) => {
  const rt = typeof req.body?.refreshToken === 'string' ? sha(req.body.refreshToken) : null;
  if (rt) await User.updateOne({ _id: req.user!.id }, { $pull: { refreshSessions: { $or: [{ h: rt }, { prev: rt }] } } });
  return { ok: true };
});
r('get', '/me', E, 'Desktop identity, policy and heartbeat', async (req) => {
  const u: any = await User.findById(req.user!.id).select('name email role departments teamLead wpCoordinator workDepartment employeeCode').lean();
  await touch(req.user!.id); await ensureEmployeeCode(u);
  const id = await identityOf(u);
  const wd: any = await WorkDay.findOne({ employee: u._id, day: dayStr() }).lean(); const policy = await getPolicy();
  const s = summarize(wd?.events || [], Date.now(), policy.idleThresholdMin * 60000);
  return {
    employee: { code: u.employeeCode, id: u.employeeCode, email: u.email, name: u.name, role: u.role.toLowerCase(), category: id.category, department: id.department, team: id.coordinator?.name || 'Unassigned', coordinator: id.coordinator?.name || 'Unassigned' },
    policy, today: { status: s.status, endAt: s.endAt, autoClosed: !!wd?.autoClosed, reason: s.endReason },
  };
});
r('post', '/device', E, 'Register desktop device', validate({ body: z.object({ hostname: z.string().max(120), platform: z.string().max(40), version: z.string().max(40) }).strict() }), async (req) => { await touch(req.user!.id, req.body); return { ok: true }; });
r('post', '/events', E, 'Sync attendance events from the desktop app', validate({
  body: z.object({ events: z.array(z.object({ id: z.string().min(8).max(64), type: z.enum(WP_EVENTS as [string, ...string[]]), ts: iso, day: dayS.optional(), reason: z.string().max(40).optional() }).strict()).min(1).max(200) }).strict(),
}), async (req) => {
  const emp = req.user!.id, now = Date.now(), today = dayStr(), accepted: string[] = [], rejected: string[] = [];
  const groups = new Map<string, any[]>();
  for (const e of req.body.events) { const day = e.day || dayStr(new Date(e.ts)); (groups.get(day) || groups.set(day, []).get(day)!).push(e); }
  for (const [day, list] of groups) {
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
      const auto = add.find((e) => e.type === 'END_DAY' && String(e.reason || '').startsWith('AUTO'));
      const upd: any = { $push: { events: { $each: add } } }; if (auto) upd.$set = { autoClosed: true, closedAt: new Date(), closeReason: auto.reason };
      const run = () => WorkDay.updateOne({ employee: emp, day }, upd, { upsert: true });
      try { await run(); } catch (err: any) { if (err?.code === 11000) await run(); else throw err; }
    }
  }
  const u: any = await User.findById(emp).select('teamLead wpCoordinator').lean(); await touch(emp); notify(emp, [u?.teamLead, u?.wpCoordinator]);
  return { accepted, rejected };
});
r('post', '/usage', E, 'Sync application and website usage totals for a day', validate({
  body: z.object({
    day: dayS,
    apps: z.array(z.object({ name: z.string().min(1).max(120), category: z.enum(WP_CATEGORIES as [string, ...string[]]), ms: z.number().min(0).max(DAY_MS), lastAt: iso.optional(), icon: z.string().max(20000).regex(/^data:image\/(png|jpeg|webp);base64,/).optional() }).strict()).max(300),
    sites: z.array(z.object({ name: z.string().min(1).max(160), ms: z.number().min(0).max(DAY_MS), lastAt: iso.optional() }).strict()).max(300),
  }).strict(),
}), async (req) => {
  const emp = req.user!.id, { day } = req.body;
  if (Math.abs(Date.parse(`${day}T00:00:00Z`) - Date.parse(`${dayStr()}T00:00:00Z`)) > 2 * DAY_MS) throw new HttpError(400, 'Day is out of range');
  const cur: any = await WorkUsage.findOne({ employee: emp, day }).lean();
  // totals only ever grow during a day, so keep the larger figure (safe with retries and with the same account on two PCs)
  const merge = (old: any[] = [], inc: any[]) => {
    const m = new Map(old.map((x) => [x.name, { ...x }]));
    for (const x of inc) { const p = m.get(x.name), at = x.lastAt ? new Date(x.lastAt) : undefined; m.set(x.name, p ? { ...p, ...x, lastAt: [p.lastAt, at].filter(Boolean).sort((a: any, b: any) => +new Date(b) - +new Date(a))[0], ms: Math.max(p.ms, x.ms) } : { ...x, lastAt: at }); }
    return [...m.values()].sort((a, b) => b.ms - a.ms).slice(0, 300).map(({ icon, ...rest }: any) => rest);
  };
  const siteMap = new Map<string, any>(); for (const s of req.body.sites) { const n = cleanSite(s.name), p = siteMap.get(n); siteMap.set(n, p ? { name: n, ms: p.ms + s.ms, lastAt: s.lastAt && (!p.lastAt || s.lastAt > p.lastAt) ? s.lastAt : p.lastAt } : { name: n, ms: s.ms, lastAt: s.lastAt }); }
  const apps = merge(cur?.apps, req.body.apps), sites = merge(cur?.sites, [...siteMap.values()]);
  const run = () => WorkUsage.updateOne({ employee: emp, day }, { $set: { apps, sites } }, { upsert: true });
  try { await run(); } catch (err: any) { if (err?.code === 11000) await run(); else throw err; }
  const icons = req.body.apps.filter((a: any) => a.icon); if (icons.length) await Promise.all(icons.slice(0, 40).map((a: any) => WpIcon.updateOne({ name: a.name }, { $set: { icon: a.icon } }, { upsert: true }).catch(() => {})));
  await touch(emp); return { ok: true };
});
r('post', '/reset-today', E, "Clear the caller's own records for a day (testing only; needs WORKPULSE_ALLOW_RESET=1)", validate({ body: z.object({ day: dayS }).strict() }), async (req) => {
  if (process.env.WORKPULSE_ALLOW_RESET !== '1') throw forbidden('Reset is disabled on this server');
  await Promise.all([WorkDay.deleteOne({ employee: req.user!.id, day: req.body.day }), WorkUsage.deleteOne({ employee: req.user!.id, day: req.body.day })]);
  notify(req.user!.id); return { ok: true };
});

/* =============================== monitoring =============================== */
r('get', '/overview', M, 'Monitoring dashboard for a day or date range, scoped to what the caller may see', validate({ query: filterQ }), async (req) => {
  const L = await loadRange(req, req.q);
  let items: any[] = L.perUser.map((p) => aggregate(p.rows, L.today)); const all = items; items = applyRowFilters(items, req.q);
  const order: Record<string, number> = { WORKING: 0, IDLE: 1, ON_BREAK: 2, OFFLINE: 3, NOT_ENDED: 4, NOT_STARTED: 5, ENDED: 6, ABSENT: 7, WEEK_OFF: 8 };
  items.sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9) || a.employee.name.localeCompare(b.employee.name));
  const incl = L.days.includes(L.today);
  return { from: L.from, to: L.to, today: L.today, policy: L.policy, items: items.map(({ _intervals, ...x }: any) => x), summary: summaryOf(items, incl, L.perUser.filter((p) => items.some((i) => i.employee._id === String(p.u._id)))), totalInScope: all.length };
});
r('get', '/attendance', M, 'Attendance for each person and day in a range', validate({ query: filterQ }), async (req) => {
  const L = await loadRange(req, req.q);
  const rows = L.perUser.flatMap((p) => p.rows).filter((x) => applyRowFilters([{ ...x, daysPresent: x.attendance === 'PRESENT' ? 1 : 0, lateDays: x.lateByMin > 0 ? 1 : 0, missedEndDays: x.missedEnd ? 1 : 0 }], req.q).length)
    .map(({ _intervals, ...x }) => x).sort((a, b) => b.day.localeCompare(a.day) || a.employee.name.localeCompare(b.employee.name));
  return { from: L.from, to: L.to, items: rows };
});
r('get', '/devices', M, 'Desktop devices, heartbeat and online/offline status', validate({ query: filterQ }), async (req) => {
  const L = await loadRange(req, { ...req.q, day: L0(req.q) });
  const devs: any[] = await WorkDevice.find({ employee: { $in: L.users.map((u) => u._id) } }).lean(); const dm = new Map(devs.map((d) => [String(d.employee), d]));
  const items = L.perUser.map((p) => { const row = p.rows[p.rows.length - 1], d = dm.get(String(p.u._id)); const seen = d?.lastSeenAt ? new Date(d.lastSeenAt).getTime() : 0;
    return { employee: row.employee, device: d ? { hostname: d.hostname, platform: d.platform, version: d.version, firstSeenAt: d.firstSeenAt } : null, lastSeenAt: d?.lastSeenAt || null, online: Date.now() - seen < L.policy.offlineAfterSec * 1000, offlineForMin: d?.lastSeenAt ? Math.max(0, Math.round((Date.now() - seen) / 60000)) : null, state: row.state, status: row.status }; });
  const f = req.q.online ? items.filter((i) => i.online === (req.q.online === 'true')) : items;
  return { items: f.sort((a, b) => Number(a.online) - Number(b.online) || a.employee.name.localeCompare(b.employee.name)), summary: { total: items.length, online: items.filter((i) => i.online).length, offline: items.filter((i) => !i.online && i.device).length, neverConnected: items.filter((i) => !i.device).length } };
});
const L0 = (q: any) => q.day || dayStr();
r('get', '/employees/:id', M, 'One employee: day detail, timeline, application/website usage and history', validate({ query: z.object({ day: dayS.optional(), history: z.coerce.number().int().min(1).max(31).default(7) }) }), async (req) => {
  const u = await assertCanSee(req, String(req.params.id)); const day = req.q.day || dayStr();
  const range = Array.from({ length: req.q.history }, (_, i) => shiftDay(day, -i)).reverse();
  const L = await loadRange(req, { employeeId: String(u._id), from: range[0], to: day > range[range.length - 1] ? day : range[range.length - 1], includeInactive: 'true' });
  const rows = L.perUser[0].rows, row = rows.find((x) => x.day === day)!;
  const wd: any = await WorkDay.findOne({ employee: u._id, day }).lean(), usage: any = await WorkUsage.findOne({ employee: u._id, day }).lean(), device: any = await WorkDevice.findOne({ employee: u._id }).lean();
  const cls = L.ctx.cls, tot = Math.max((usage?.apps || []).reduce((n: number, a: any) => n + a.ms, 0), 1), tots = Math.max((usage?.sites || []).reduce((n: number, a: any) => n + a.ms, 0), 1);
  const icons = await iconsFor((usage?.apps || []).map((a: any) => a.name));
  const apps = [...(usage?.apps || [])].sort((a: any, b: any) => b.ms - a.ms).map((a: any) => ({ name: a.name, ms: a.ms, category: cls('app', a.name, a.category), pct: Math.round((a.ms / tot) * 1000) / 10, lastAt: a.lastAt || null, icon: icons[a.name] || null }));
  const sites = [...(usage?.sites || [])].sort((a: any, b: any) => b.ms - a.ms).slice(0, 100).map((a: any) => ({ name: a.name, ms: a.ms, category: cls('site', a.name), pct: Math.round((a.ms / tots) * 1000) / 10, lastAt: a.lastAt || null }));
  const { _intervals, ...flat } = row;
  return {
    ...flat, policy: L.policy, device: device ? { hostname: device.hostname, platform: device.platform, version: device.version, lastSeenAt: device.lastSeenAt, firstSeenAt: device.firstSeenAt } : null,
    events: ((wd?.events || []) as any[]).map((e) => ({ id: e.id, type: e.type, ts: e.ts, reason: e.reason })).sort((a, b) => +new Date(a.ts) - +new Date(b.ts)),
    intervals: _intervals.map((i) => ({ kind: i.kind, from: new Date(i.from).toISOString(), to: new Date(i.to).toISOString() })),
    apps, sites, history: rows.filter((x) => range.includes(x.day)).map(({ _intervals: _i, ...x }) => ({ day: x.day, state: x.state, attendance: x.attendance, startAt: x.startAt, endAt: x.endAt, activeMs: x.activeMs, breakMs: x.breakMs, idleMs: x.idleMs, lateByMin: x.lateByMin, missedEnd: x.missedEnd, productivityPct: x.productivity.pct })),
  };
});

r('get', '/policy', 'any', 'Work-hours and monitoring policy', () => getPolicy());
r('put', '/policy', ['ADMIN'], 'Update work-hours and monitoring policy', validate({ body: policyS }), async (req) => { await Setting.updateOne({ key: 'workpulsePolicy' }, { value: req.body }, { upsert: true }); audit(req.user!.id, 'workpulse.policy.update', 'Setting', 'workpulsePolicy', req.body); return getPolicy(); });

registerAdmin(r); registerReports(r);

function validate0() { return validate({ body: z.object({ email: z.string().email(), password: z.string().min(1), department: z.string().optional() }).strict() }); }

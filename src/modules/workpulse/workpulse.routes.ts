import { Router } from 'express';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { Setting, User, WorkDay, WorkDevice, WorkMobileEvent, WorkUsage, WpIcon, WP_CATEGORIES, WP_EVENTS } from '../../models';
import { api, forbidden, HttpError, validate } from '../../common/http';
import { toAdmins, toUser } from '../../common/socket';
import { dayStr } from '../../common/util';
import { issue, sha } from '../auth/auth.routes';
import { sanitize } from '../users/users.service';
import { allowed, categoryOf, next, summarize, WpStatus } from './workpulse.logic';
import { buildDetail } from './workpulse.detail';
import { aggregate, cleanSite, deviceStatus, dayBounds, applyRowFilters, assertCanSee, audit, DAY_MS, dayS, ensureEmployeeCode, filterQ, getPolicy, iconsFor, identityOf, loadRange, policyS, shiftDay, summaryOf } from './workpulse.core';
import { registerAdmin } from './workpulse.admin';
import { registerReports } from './workpulse.reports';

const iso = z.string().datetime({ offset: true });
const MAX_EVENTS_PER_DAY = 2000, CLOCK_SKEW_MS = 5 * 60 * 1000;
const notify = (employeeId: string, leads: any[] = []) => { const d = { employeeId }; toAdmins('workpulse.updated', d); leads.filter(Boolean).forEach((l) => toUser(String(l), 'workpulse.updated', d)); };
const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 50, standardHeaders: true, legacyHeaders: false, message: { statusCode: 429, message: 'Too many login attempts. Try again later.', error: 'Too Many Requests' } });
/** Updates (or creates) the heartbeat of one device. Old desktop builds send no deviceKey: they keep using their existing desktop row. */
const touch = async (employee: string, type: 'DESKTOP' | 'MOBILE' = 'DESKTOP', deviceKey?: string, extra: any = {}, create = true) => {
  try {
    const existing = deviceKey ? null : (await WorkDevice.findOne({ employee, type }).sort({ lastSeenAt: -1 }).select('deviceKey').lean() as any)?.deviceKey;
    if (!deviceKey && !existing && !create) return; // a request without a device key never invents a device
    const key = deviceKey || existing || `${type.toLowerCase()}:legacy`;
    await WorkDevice.updateOne({ employee, deviceKey: key }, { $set: { type, lastSeenAt: new Date(), ...extra }, $setOnInsert: { firstSeenAt: new Date() } }, { upsert: true });
  } catch { /* heartbeat must never fail a request */ }
};
const devBody = z.object({ deviceKey: z.string().min(8).max(64), type: z.enum(['DESKTOP', 'MOBILE']), name: z.string().max(120), os: z.string().max(60).optional(), version: z.string().max(40).optional(), model: z.string().max(80).optional() }).strict();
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
r('get', '/me', E, 'Identity, policy, heartbeat and today\'s attendance events (shared by desktop and mobile)', validate({ query: z.object({ deviceKey: z.string().max(64).optional(), type: z.enum(['DESKTOP', 'MOBILE']).optional() }) }), async (req) => {
  const u: any = await User.findById(req.user!.id).select('name email role departments teamLead wpCoordinator workDepartment employeeCode').lean();
  await touch(req.user!.id, req.q.type || 'DESKTOP', req.q.deviceKey, {}, !req.q.type || req.q.type === 'DESKTOP'); await ensureEmployeeCode(u); // only a desktop heartbeat may implicitly create a (legacy) desktop row
  const id = await identityOf(u);
  const wd: any = await WorkDay.findOne({ employee: u._id, day: dayStr() }).lean(); const policy = await getPolicy();
  const s = summarize(wd?.events || [], Date.now(), policy.idleThresholdMin * 60000);
  return {
    employee: { code: u.employeeCode, id: u.employeeCode, email: u.email, name: u.name, role: u.role.toLowerCase(), category: id.category, department: id.department, team: id.coordinator?.name || 'Unassigned', coordinator: id.coordinator?.name || 'Unassigned' },
    policy, today: { status: s.status, startAt: s.startAt, endAt: s.endAt, autoClosed: !!wd?.autoClosed, reason: s.endReason, events: (wd?.events || []).map((e: any) => ({ id: e.id, type: e.type, ts: e.ts, reason: e.reason, source: e.source || 'DESKTOP' })) },
  };
});
r('get', '/me/today', E, "The caller's own unified activity for today (attendance, work/idle/break/call time, desktop + mobile, timeline, devices). Source of truth for the employee dashboards.", async (req) => {
  const u: any = await User.findById(req.user!.id).select('name email role departments teamLead wpCoordinator workDepartment employeeCode status').lean(); await ensureEmployeeCode(u);
  return buildDetail(u, dayStr(), 7);
});
r('post', '/devices/register', E, 'Register a device (desktop PC or phone) for the signed-in employee', validate({ body: devBody }), async (req) => {
  const b = req.body; await touch(req.user!.id, b.type, b.deviceKey, { hostname: b.name, platform: b.os, version: b.version, model: b.model, lastIp: req.ip }); return { ok: true };
});
r('post', '/heartbeat', E, 'Device heartbeat (online state, app foreground/background, current desktop activity)', validate({
  body: z.object({ deviceKey: z.string().min(8).max(64), type: z.enum(['DESKTOP', 'MOBILE']), appState: z.enum(['FOREGROUND', 'BACKGROUND']).optional(), current: z.object({ name: z.string().min(1).max(120), since: iso.optional() }).strict().optional() }).strict(),
}), async (req) => {
  const b = req.body, extra: any = {}; if (b.appState) extra.appState = b.appState;
  extra.current = b.current ? { name: b.current.name, since: b.current.since ? new Date(b.current.since) : new Date(), at: new Date() } : undefined; if (!b.current) extra.current = undefined;
  await touch(req.user!.id, b.type, b.deviceKey, extra); return { ok: true, serverTime: new Date().toISOString() };
});
r('post', '/mobile/events', E, 'Sync mobile app activity (foreground/background, interaction pulses, call markers). Idempotent by event id; late events are accepted.', validate({
  body: z.object({ deviceKey: z.string().min(8).max(64), events: z.array(z.object({ id: z.string().min(8).max(64), type: z.enum(['APP_FOREGROUND', 'APP_BACKGROUND', 'ACTIVITY', 'CALL_START', 'CALL_END']), ts: iso, screen: z.string().max(40).optional() }).strict()).min(1).max(300) }).strict(),
}), async (req) => {
  const emp = req.user!.id, now = Date.now(), accepted: string[] = [], rejected: string[] = [], docs: any[] = [];
  for (const e of req.body.events) { const t = Date.parse(e.ts); if (t > now + CLOCK_SKEW_MS || t < now - 3 * DAY_MS) { rejected.push(e.id); continue; } docs.push({ employee: emp, id: e.id, day: dayStr(new Date(t)), deviceKey: req.body.deviceKey, type: e.type, ts: new Date(t), screen: e.screen }); accepted.push(e.id); }
  if (docs.length) { try { await WorkMobileEvent.insertMany(docs, { ordered: false }); } catch (err: any) { if (err?.code !== 11000 && !(err?.writeErrors || []).every((w: any) => w.err?.code === 11000 || w.code === 11000)) throw err; } } // duplicates are fine: the retry already stored them
  const last = docs.filter((d) => d.type === 'APP_FOREGROUND' || d.type === 'APP_BACKGROUND').sort((a, b) => +b.ts - +a.ts)[0];
  await touch(emp, 'MOBILE', req.body.deviceKey, { lastSyncAt: new Date(), ...(last && last.ts.getTime() > now - 120000 ? { appState: last.type === 'APP_FOREGROUND' ? 'FOREGROUND' : 'BACKGROUND' } : {}) });
  const u: any = await User.findById(emp).select('teamLead wpCoordinator').lean(); notify(emp, [u?.teamLead, u?.wpCoordinator]); return { accepted, rejected };
});
r('post', '/device', E, 'Register desktop device (legacy endpoint; /devices/register is preferred)', validate({ body: z.object({ hostname: z.string().max(120), platform: z.string().max(40), version: z.string().max(40), deviceKey: z.string().min(8).max(64).optional() }).strict() }), async (req) => { const { deviceKey, ...d } = req.body; await touch(req.user!.id, 'DESKTOP', deviceKey, { ...d, lastIp: req.ip }); return { ok: true }; });
r('post', '/events', E, 'Sync attendance events from the desktop app', validate({
  body: z.object({ events: z.array(z.object({ id: z.string().min(8).max(64), type: z.enum(WP_EVENTS as [string, ...string[]]), ts: iso, day: dayS.optional(), reason: z.string().max(40).optional(), source: z.enum(['DESKTOP', 'MOBILE']).optional(), deviceKey: z.string().max(64).optional() }).strict()).min(1).max(200) }).strict(),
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
      add.push({ id: e.id, type: e.type, ts: new Date(t), reason: e.reason, source: e.source || 'DESKTOP', deviceKey: e.deviceKey }); known.add(e.id); status = next(status, e.type); lastTs = t; accepted.push(e.id);
    }
    if (add.length) {
      const auto = add.find((e) => e.type === 'END_DAY' && String(e.reason || '').startsWith('AUTO'));
      const upd: any = { $push: { events: { $each: add } } }; if (auto) upd.$set = { autoClosed: true, closedAt: new Date(), closeReason: auto.reason };
      const run = () => WorkDay.updateOne({ employee: emp, day }, upd, { upsert: true });
      try { await run(); } catch (err: any) { if (err?.code === 11000) await run(); else throw err; }
    }
  }
  const u: any = await User.findById(emp).select('teamLead wpCoordinator').lean(); const first = req.body.events[0]; if (accepted.length) await touch(emp, first.source || 'DESKTOP', first.deviceKey, { lastSyncAt: new Date() }, (first.source || 'DESKTOP') === 'DESKTOP'); notify(emp, [u?.teamLead, u?.wpCoordinator]);
  return { accepted, rejected };
});
r('post', '/usage', E, 'Sync application and website usage totals for a day', validate({
  body: z.object({
    day: dayS, deviceKey: z.string().max(64).optional(),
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
  await touch(emp, 'DESKTOP', req.body.deviceKey, { lastSyncAt: new Date() }); return { ok: true };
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
  return { from: L.from, to: L.to, today: L.today, policy: L.policy, items: items.map((x: any) => Object.fromEntries(Object.entries(x).filter(([k]) => !k.startsWith('_')))), summary: summaryOf(items, incl, L.perUser.filter((p) => items.some((i) => i.employee._id === String(p.u._id)))), totalInScope: all.length };
});
r('get', '/attendance', M, 'Attendance for each person and day in a range', validate({ query: filterQ }), async (req) => {
  const L = await loadRange(req, req.q);
  const rows = L.perUser.flatMap((p) => p.rows).filter((x) => applyRowFilters([{ ...x, daysPresent: x.attendance === 'PRESENT' ? 1 : 0, lateDays: x.lateByMin > 0 ? 1 : 0, missedEndDays: x.missedEnd ? 1 : 0 }], req.q).length)
    .map((x) => Object.fromEntries(Object.entries(x).filter(([k]) => !k.startsWith('_'))) as any).sort((a, b) => b.day.localeCompare(a.day) || a.employee.name.localeCompare(b.employee.name));
  return { from: L.from, to: L.to, items: rows };
});
r('get', '/devices', M, 'Every registered device (desktop and mobile) with heartbeat and status', validate({ query: filterQ }), async (req) => {
  const L = await loadRange(req, { ...req.q, day: L0(req.q) }), now = Date.now();
  const devs: any[] = await WorkDevice.find({ employee: { $in: L.users.map((u) => u._id) } }).lean(); const by = new Map<string, any[]>(); devs.forEach((d) => (by.get(String(d.employee)) || by.set(String(d.employee), []).get(String(d.employee))!).push(d));
  let items: any[] = L.perUser.flatMap((p): any[] => { const row = p.rows[p.rows.length - 1], list = by.get(String(p.u._id)) || [];
    if (!list.length) return [{ employee: row.employee, device: null, type: null as string | null, status: 'NONE', online: false, lastSeenAt: null, lastSyncAt: null, state: row.state }];
    return list.map((d) => { const st = deviceStatus(d, now, L.policy); return { employee: row.employee, device: { _id: String(d._id), name: d.hostname || d.type, os: d.platform, version: d.version, model: d.model, firstSeenAt: d.firstSeenAt, appState: d.appState }, type: d.type as string | null, status: st as string, online: st !== 'OFFLINE', lastSeenAt: d.lastSeenAt || null, lastSyncAt: d.lastSyncAt || null, state: row.state }; }); });
  if (req.q.device) items = items.filter((i) => i.type === req.q.device); if (req.q.online) items = items.filter((i) => i.online === (req.q.online === 'true'));
  const reg = items.filter((i) => i.device);
  return { items: items.sort((a, b) => Number(a.online) - Number(b.online) || a.employee.name.localeCompare(b.employee.name)), summary: { total: reg.length, online: reg.filter((i) => i.status === 'ONLINE').length, background: reg.filter((i) => i.status === 'BACKGROUND').length, offline: reg.filter((i) => i.status === 'OFFLINE').length, desktop: reg.filter((i) => i.type === 'DESKTOP').length, mobile: reg.filter((i) => i.type === 'MOBILE').length, neverConnected: items.filter((i) => !i.device).length } };
});
const L0 = (q: any) => q.day || dayStr();
r('get', '/employees/:id', M, 'Unified monitoring profile of one employee: desktop + mobile activity, timeline, usage, calls, devices, history', validate({ query: z.object({ day: dayS.optional(), history: z.coerce.number().int().min(1).max(31).default(7) }) }), async (req) => {
  const u = await assertCanSee(req, String(req.params.id)); return buildDetail(u, req.q.day || dayStr(), req.q.history);
});

r('get', '/policy', 'any', 'Work-hours and monitoring policy', () => getPolicy());
r('put', '/policy', ['ADMIN'], 'Update work-hours and monitoring policy', validate({ body: policyS }), async (req) => { await Setting.updateOne({ key: 'workpulsePolicy' }, { value: req.body }, { upsert: true }); audit(req.user!.id, 'workpulse.policy.update', 'Setting', 'workpulsePolicy', req.body); return getPolicy(); });

registerAdmin(r); registerReports(r);

function validate0() { return validate({ body: z.object({ email: z.string().email(), password: z.string().min(1), department: z.string().optional() }).strict() }); }

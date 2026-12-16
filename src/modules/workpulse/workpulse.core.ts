import { Request } from 'express';
import { z } from 'zod';
import { AuditLog, CallLog, Department, Setting, User, WorkDay, WorkDevice, WorkMobileEvent, WorkUsage, WpIcon, WpRule } from '../../models';
import { badRequest, forbidden, notFound } from '../../common/http';
import { dayStr, objectId, startOfDay, startOfNextDay, TZ } from '../../common/util';
import { Classifier, DEFAULT_POLICY, MONITORED_ROLES, WpPolicy, categoryOf, earlyByMin, hhmm, lateByMin, productivity } from './workpulse.logic';
import { Iv, Seg, unify } from './workpulse.unified';

export const DAY_MS = 86400000;
export const dayS = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
export const DEPT_LABEL: Record<string, string> = { ADMISSION: 'Admission', LOAN: 'Loan' };
export const dayBounds = (day: string) => { const ref = new Date(`${day}T12:00:00Z`); return { from: startOfDay(ref), to: startOfNextDay(ref) }; };
export const shiftDay = (day: string, delta: number) => new Date(Date.parse(`${day}T00:00:00Z`) + delta * DAY_MS).toISOString().slice(0, 10);
export const daysBetween = (from: string, to: string) => { const out: string[] = []; for (let d = from; d <= to && out.length < 100; d = shiftDay(d, 1)) out.push(d); return out; };
const dow = (day: string) => new Date(`${day}T12:00:00Z`).getUTCDay();

/* ------------------------------ policy / rules / audit ------------------------------ */
export type Policy = WpPolicy & { weekOff: number[] };
export async function getPolicy(): Promise<Policy> {
  const row: any = await Setting.findOne({ key: 'workpulsePolicy' }).lean();
  return { ...DEFAULT_POLICY, weekOff: [0], ...(row?.value || {}) };
}
const hm = z.string().regex(/^\d{1,2}:\d{2}$/);
export const policyS = z.object({
  start: hm, end: hm, lunchStart: hm, lunchEnd: hm, cutoff: hm, lateGraceMin: z.coerce.number().int().min(0).max(180), reminderMin: z.coerce.number().int().min(1).max(120),
  idleThresholdMin: z.coerce.number().int().min(1).max(60), offlineAfterSec: z.coerce.number().int().min(30).max(900), mobileBackgroundMin: z.coerce.number().int().min(5).max(240), weekOff: z.array(z.number().int().min(0).max(6)).max(6),
}).strict();

export async function classifier(): Promise<Classifier> {
  const rules: any[] = await WpRule.find().lean();
  const by = (k: string) => rules.filter((r) => r.kind === k);
  const app = by('app'), site = by('site');
  return (kind, name, stored) => {
    const n = String(name || '').toLowerCase(), list = kind === 'app' ? app : site;
    const exact = list.find((r) => r.match === n); if (exact) return exact.category;
    const part = list.filter((r) => n.includes(r.match)).sort((a, b) => b.match.length - a.match.length)[0];
    return part ? part.category : kind === 'app' ? stored || 'neutral' : 'neutral';
  };
}
export const audit = (actor: string | undefined, action: string, entity?: string, entityId?: string, meta?: any) =>
  AuditLog.create({ actor, action, entity, entityId, meta }).catch(() => {});

let seqLock: Promise<any> = Promise.resolve();
/** Employee IDs (RAD-0001 ...) are generated once and never change. */
export async function ensureEmployeeCode(u: any): Promise<string> {
  if (u.employeeCode) return u.employeeCode;
  const run = async () => {
    const fresh: any = await User.findById(u._id).select('employeeCode').lean(); if (fresh?.employeeCode) return fresh.employeeCode;
    const row: any = await Setting.findOneAndUpdate({ key: 'employeeSeq' }, { $inc: { value: 1 } }, { upsert: true, new: true });
    const code = `RAD-${String(row.value).padStart(4, '0')}`; await User.updateOne({ _id: u._id }, { employeeCode: code }); return code;
  };
  const p = seqLock.then(run, run); seqLock = p.catch(() => {}); const c = await p; u.employeeCode = c; return c;
}

/* ------------------------------ permissions ------------------------------ */
/** Mongo filter for the people the caller may monitor. Enforced on the server for every monitoring endpoint. */
export async function scopeFilter(req: Request): Promise<any> {
  const base: any = { role: { $in: MONITORED_ROLES } };
  if (req.user!.role === 'ADMIN') return base;
  if (req.user!.role !== 'COORDINATOR') throw forbidden('Insufficient permissions');
  const me = req.user!.id, depts = await Department.find({ coordinators: me }).select('_id').lean();
  return { ...base, _id: { $ne: me }, $or: [{ role: 'EMPLOYEE', teamLead: me }, { wpCoordinator: me }, { role: 'STAFF', workDepartment: { $in: depts.map((d: any) => d._id) } }] };
}
export async function assertCanSee(req: Request, id: string) {
  const f = { $and: [await scopeFilter(req), { _id: objectId.parse(id) }] };
  const u: any = await User.findOne(f).select('name email phone role departments teamLead wpCoordinator workDepartment status employeeCode').lean();
  if (!u) { if (await User.exists({ _id: id, role: { $in: MONITORED_ROLES } })) throw forbidden('This employee is not in your monitoring scope'); throw notFound('Employee not found'); }
  return u;
}

export const filterQ = z.object({
  day: dayS.optional(), from: dayS.optional(), to: dayS.optional(),
  category: z.enum(['TELECALLING', 'OC', 'BACKEND']).optional(), department: z.string().max(40).optional(), coordinatorId: objectId.optional(), employeeId: objectId.optional(),
  search: z.string().max(80).optional(), state: z.string().max(20).optional(), online: z.enum(['true', 'false']).optional(), attendance: z.enum(['PRESENT', 'ABSENT', 'LATE', 'MISSED_END']).optional(),
  includeInactive: z.enum(['true', 'false']).optional(), device: z.enum(['DESKTOP', 'MOBILE']).optional(),
});
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ROLE_OF: Record<string, string> = { TELECALLING: 'EMPLOYEE', OC: 'COORDINATOR', BACKEND: 'STAFF' };

export async function peopleFilter(req: Request, q: any) {
  const and: any[] = [await scopeFilter(req)];
  if (q.includeInactive !== 'true') and.push({ status: 'ACTIVE' });
  if (q.category) and.push({ role: ROLE_OF[q.category] });
  if (q.department) and.push(/^[a-f0-9]{24}$/i.test(q.department) ? { workDepartment: q.department } : { departments: q.department.toUpperCase() });
  if (q.employeeId) and.push({ _id: q.employeeId });
  if (q.device) and.push({ _id: { $in: await WorkDevice.distinct('employee', { type: q.device }) } });
  if (q.coordinatorId) { const ds = await Department.find({ coordinators: q.coordinatorId }).select('_id').lean(); and.push({ $or: [{ teamLead: q.coordinatorId }, { wpCoordinator: q.coordinatorId }, { workDepartment: { $in: ds.map((d: any) => d._id) } }] }); }
  if (q.search) { const r = new RegExp(esc(String(q.search)), 'i'); and.push({ $or: [{ name: r }, { email: r }, { employeeCode: r }] }); }
  return { $and: and };
}

/* ------------------------------ one employee-day ------------------------------ */
export interface Ctx { now: number; today: string; policy: Policy; cls: Classifier; dm: Map<string, any>; um: Map<string, any>; vm: Map<string, any[]>; cm: Map<string, any>; mm: Map<string, any[]>; cl: Map<string, any[]>; depts: Map<string, any>; coords: Map<string, any> }
const k = (id: any, day: string) => `${id}|${day}`;

export function identity(u: any, c: Ctx) {
  const dept = u.workDepartment ? c.depts.get(String(u.workDepartment)) : null;
  const lead = c.coords.get(String(u.teamLead || u.wpCoordinator || dept?.coordinators?.[0] || ''));
  return {
    _id: String(u._id), name: u.name, email: u.email, phone: u.phone, code: u.employeeCode || '', status: u.status, role: u.role, category: categoryOf(u.role),
    department: dept ? dept.name : DEPT_LABEL[(u.departments || [])[0]] || '—', departmentId: dept ? String(dept._id) : null, departments: u.departments || [],
    coordinator: lead ? { _id: String(lead._id), name: lead.name } : null,
  };
}

/** Identity (category, department name, coordinator) for a single user, outside a range load. */
export async function identityOf(u: any) {
  const dept: any = u.workDepartment ? await Department.findById(u.workDepartment).lean() : null;
  const ids = [u.teamLead, u.wpCoordinator, dept?.coordinators?.[0]].filter(Boolean); const cs: any[] = ids.length ? await User.find({ _id: { $in: ids } }).select('name').lean() : [];
  const c = { depts: new Map(dept ? [[String(dept._id), dept]] : []), coords: new Map(cs.map((x) => [String(x._id), x])) } as any;
  return identity(u, c);
}

/** ONLINE (heartbeat fresh), BACKGROUND (phone app in background, still considered connected) or OFFLINE. */
export function deviceStatus(d: any, now: number, pol: Policy): 'ONLINE' | 'BACKGROUND' | 'OFFLINE' {
  const age = now - (d?.lastSeenAt ? new Date(d.lastSeenAt).getTime() : 0);
  if (age < pol.offlineAfterSec * 1000) return d.type === 'MOBILE' && d.appState === 'BACKGROUND' ? 'BACKGROUND' : 'ONLINE';
  if (d.type === 'MOBILE' && d.appState === 'BACKGROUND' && age < pol.mobileBackgroundMin * 60000) return 'BACKGROUND';
  return 'OFFLINE';
}
const SEG_TO_LEGACY: Record<string, string> = { IDLE: 'idle', BREAK: 'break', OFFLINE: 'offline' };

export function present(u: any, day: string, c: Ctx) {
  const wd = c.dm.get(k(u._id, day)), usage = c.um.get(k(u._id, day)), devs: any[] = c.vm.get(String(u._id)) || [], calls = c.cm.get(k(u._id, day));
  const mob: any[] = c.mm.get(k(u._id, day)) || [], callIv: Iv[] = c.cl.get(k(u._id, day)) || [];
  const events = wd?.events || [], pol = c.policy;
  const lastEv = events.length ? Math.max(...events.map((e: any) => new Date(e.ts).getTime())) : 0;
  const lastMob = Math.max(0, ...mob.map((e) => new Date(e.ts).getTime()), ...callIv.map((x) => x[1]));
  const seen = Math.max(0, ...devs.map((d) => (d.lastSeenAt ? new Date(d.lastSeenAt).getTime() : 0)));
  const dStat = devs.map((d) => ({ type: d.type, status: deviceStatus(d, c.now, pol) }));
  const isToday = day === c.today, online = isToday && dStat.some((d) => d.status !== 'OFFLINE');
  const dayEnd = dayBounds(day).to.getTime(), lastAct = Math.max(lastEv, lastMob);
  // How far an open state may accrue: live -> now; today but every device silent -> last heartbeat; a past day never closed -> last known activity.
  const asOf = online ? c.now : isToday ? Math.min(c.now, Math.max(lastAct, seen)) : Math.min(dayEnd, lastAct);
  const desktopDay = !!(usage || events.some((e: any) => (e.source || 'DESKTOP') === 'DESKTOP'));
  const s = unify({ events, mobile: mob, calls: callIv, asOf, thrMs: pol.idleThresholdMin * 60000, desktopDay });
  const open = s.status === 'Working' || s.status === 'Idle' || s.status === 'OnBreak' || s.status === 'Offline';
  const cutoffTs = dayBounds(day).from.getTime() + (hhmm(pol.cutoff) ?? 1260) * 60000, weekOff = pol.weekOff.includes(dow(day));
  const dayOver = !isToday || c.now > cutoffTs, lastSeg: Seg | undefined = s.segments[s.segments.length - 1];
  let state: string;
  if (s.status === 'NotStarted') state = weekOff && !dayOver ? 'WEEK_OFF' : dayOver ? (weekOff ? 'WEEK_OFF' : 'ABSENT') : 'NOT_STARTED';
  else if (s.status === 'DayEnded') state = 'ENDED';
  else if (!isToday) state = 'NOT_ENDED';
  else if (!online) state = 'OFFLINE';
  else state = !lastSeg ? 'WORKING' : lastSeg.kind === 'BREAK' ? 'ON_BREAK' : lastSeg.kind === 'IDLE' ? 'IDLE' : lastSeg.kind === 'OFFLINE' ? 'OFFLINE' : 'WORKING'; // classification follows the unified timeline, not just desktop status
  const auto = !!(wd?.autoClosed || String(s.endReason || '').startsWith('AUTO'));
  const prod = productivity(usage, c.cls), top = [...(usage?.apps || [])].sort((a: any, b: any) => b.ms - a.ms)[0];
  const attendance = s.startAt ? 'PRESENT' : state === 'ABSENT' ? 'ABSENT' : state === 'WEEK_OFF' ? 'WEEK_OFF' : 'PENDING';
  const desk = devs.find((d) => d.type === 'DESKTOP');
  return {
    employee: identity(u, c), day, state, attendance, status: s.status, online, lastSeenAt: seen ? new Date(seen) : null, startAt: s.startAt, endAt: s.endAt, endReason: s.endReason, autoClosed: auto, closedAt: wd?.closedAt || null,
    activeMs: s.workMs, breakMs: s.breakMs, idleMs: s.idleMs, offlineMs: s.offlineMs, callMs: s.callMs, breaks: s.breaks, idleCount: s.idleCount,
    desktopActiveMs: s.desktop.activeMs, desktopIdleMs: s.desktop.idleMs, mobileActiveMs: s.mobile.activeMs,
    lateByMin: lateByMin(s.startAt, pol), earlyByMin: earlyByMin(s.endAt, pol, auto), missedEnd: auto || (!isToday && open), open,
    productivity: prod, topApp: top ? { name: top.name, ms: top.ms, category: c.cls('app', top.name, top.category) } : null,
    calls: calls?.calls || 0, talkSeconds: calls?.talk || 0,
    devices: dStat, deviceTypes: [...new Set(devs.map((d) => d.type))] as string[], desktopDay,
    device: desk ? { hostname: desk.hostname, platform: desk.platform, version: desk.version } : null,
    _segments: s.segments, _unified: s, _asOf: asOf, _intervals: s.segments.map((x) => ({ kind: (SEG_TO_LEGACY[x.kind] || 'work') as 'work' | 'idle' | 'break' | 'offline', from: x.from, to: x.to })),
  };
}
export type Row = ReturnType<typeof present>;

/* ------------------------------ range loading ------------------------------ */
/** Loads everything needed to present the given people for the given days. */
export async function loadCtx(users: any[], days: string[]): Promise<{ ctx: Ctx; policy: Policy }> {
  const now = Date.now(), today = dayStr(), policy = await getPolicy(), cls = await classifier();
  const ids = users.map((u) => u._id), b0 = dayBounds(days[0]).from, b1 = dayBounds(days[days.length - 1]).to;
  const lead = new Set<string>(); users.forEach((u) => [u.teamLead, u.wpCoordinator].forEach((x) => x && lead.add(String(x))));
  const [wds, uss, devs, calls, depts, mobs, clogs] = await Promise.all([
    WorkDay.find({ employee: { $in: ids }, day: { $in: days } }).lean(), WorkUsage.find({ employee: { $in: ids }, day: { $in: days } }).lean(), WorkDevice.find({ employee: { $in: ids } }).lean(),
    CallLog.aggregate([{ $match: { employee: { $in: ids }, startTime: { $gte: b0, $lt: b1 } } }, { $group: { _id: { e: '$employee', d: { $dateToString: { format: '%Y-%m-%d', date: '$startTime', timezone: TZ() } } }, calls: { $sum: 1 }, talk: { $sum: '$duration' } } }]),
    Department.find().lean(), WorkMobileEvent.find({ employee: { $in: ids }, day: { $in: days } }).select('employee day type ts screen').sort({ ts: 1 }).lean(),
    CallLog.find({ employee: { $in: ids }, startTime: { $gte: b0, $lt: b1 }, callStatus: 'CONNECTED', duration: { $gt: 0 } }).select('employee startTime duration').lean(),
  ]);
  (depts as any[]).forEach((d) => (d.coordinators || []).forEach((x: any) => lead.add(String(x))));
  const coordUsers: any[] = await User.find({ _id: { $in: [...lead] } }).select('name').lean();
  const group = <T,>(rows: any[], key: (x: any) => string, val: (x: any) => T) => { const m = new Map<string, T[]>(); for (const r of rows) { const kk = key(r); (m.get(kk) || m.set(kk, []).get(kk)!).push(val(r)); } return m; };
  const dv = new Map<string, any[]>(); for (const d of devs as any[]) (dv.get(String(d.employee)) || dv.set(String(d.employee), []).get(String(d.employee))!).push(d);
  const ctx: Ctx = {
    now, today, policy, cls, dm: new Map((wds as any[]).map((x) => [k(x.employee, x.day), x])), um: new Map((uss as any[]).map((x) => [k(x.employee, x.day), x])), vm: dv,
    cm: new Map((calls as any[]).map((x) => [k(x._id.e, x._id.d), x])), mm: group(mobs as any[], (x) => k(x.employee, x.day), (x) => x), depts: new Map((depts as any[]).map((d) => [String(d._id), d])),
    cl: group(clogs as any[], (x) => k(x.employee, dayStr(new Date(x.startTime))), (x): Iv => [new Date(x.startTime).getTime(), new Date(x.startTime).getTime() + x.duration * 1000]), coords: new Map(coordUsers.map((u) => [String(u._id), u])),
  };
  return { ctx, policy };
}

export async function loadRange(req: Request, q: any) {
  const today = dayStr(), from = q.from || q.day || today, to = q.to || q.day || from;
  if (from > to) throw badRequest('"from" must not be after "to"'); if (Date.parse(to) - Date.parse(from) > 62 * DAY_MS) throw badRequest('Choose a range of at most 62 days');
  const days = daysBetween(from, to);
  const users: any[] = await User.find(await peopleFilter(req, q)).select('name email phone role departments teamLead wpCoordinator workDepartment status employeeCode').sort({ name: 1 }).limit(1000).lean();
  const { ctx, policy } = await loadCtx(users, days);
  const perUser = users.map((u) => ({ u, rows: days.map((d) => present(u, d, ctx)) }));
  return { ctx, from, to, days, today, policy, users, perUser };
}

/** Collapses a person's days into one row (single day: the day itself). */
export function aggregate(rows: Row[], today: string) {
  if (rows.length === 1) return { ...rows[0], daysPresent: rows[0].attendance === 'PRESENT' ? 1 : 0, daysAbsent: rows[0].attendance === 'ABSENT' ? 1 : 0, lateDays: rows[0].lateByMin > 0 ? 1 : 0, missedEndDays: rows[0].missedEnd ? 1 : 0 };
  const last = rows.find((r) => r.day === today) || rows[rows.length - 1], sum = (f: (r: Row) => number) => rows.reduce((n, r) => n + f(r), 0);
  const prod = { productive: sum((r) => r.productivity.productive), neutral: sum((r) => r.productivity.neutral), unproductive: sum((r) => r.productivity.unproductive), trackedMs: 0, pct: 0 };
  prod.trackedMs = prod.productive + prod.neutral + prod.unproductive; prod.pct = prod.trackedMs ? Math.round((prod.productive / prod.trackedMs) * 1000) / 10 : 0;
  const started = rows.filter((r) => r.startAt);
  return {
    ...last, state: last.day === today ? last.state : last.state, startAt: started[0]?.startAt || null, endAt: null, attendance: started.length ? 'PRESENT' : rows.some((r) => r.attendance === 'ABSENT') ? 'ABSENT' : 'PENDING',
    activeMs: sum((r) => r.activeMs), idleMs: sum((r) => r.idleMs), breakMs: sum((r) => r.breakMs), offlineMs: sum((r) => r.offlineMs), callMs: sum((r) => r.callMs), desktopActiveMs: sum((r) => r.desktopActiveMs), desktopIdleMs: sum((r) => r.desktopIdleMs), mobileActiveMs: sum((r) => r.mobileActiveMs), breaks: sum((r) => r.breaks), idleCount: sum((r) => r.idleCount),
    productivity: prod, calls: sum((r) => r.calls), talkSeconds: sum((r) => r.talkSeconds),
    lateByMin: sum((r) => r.lateByMin), earlyByMin: 0, missedEnd: rows.some((r) => r.missedEnd),
    daysPresent: started.length, daysAbsent: rows.filter((r) => r.attendance === 'ABSENT').length, lateDays: rows.filter((r) => r.lateByMin > 0).length, missedEndDays: rows.filter((r) => r.missedEnd).length,
  };
}

export function applyRowFilters(items: any[], q: any) {
  return items.filter((r) => (!q.state || r.state === q.state || (q.state === 'ENDED' && r.state === 'NOT_ENDED'))
    && (!q.online || r.online === (q.online === 'true'))
    && (!q.attendance || (q.attendance === 'PRESENT' ? r.attendance === 'PRESENT' : q.attendance === 'ABSENT' ? r.attendance === 'ABSENT' : q.attendance === 'LATE' ? r.lateDays > 0 : r.missedEndDays > 0)));
}

export function summaryOf(all: any[], rangeIncludesToday: boolean, perUser: { rows: Row[] }[]) {
  const cnt = (s: string) => (rangeIncludesToday ? all.filter((r) => r.state === s).length : 0);
  const tracked = all.reduce((n, r) => n + r.productivity.trackedMs, 0), productive = all.reduce((n, r) => n + r.productivity.productive, 0);
  const flat = perUser.flatMap((p) => p.rows);
  return {
    total: all.length, present: all.filter((r) => r.daysPresent > 0).length, absent: all.filter((r) => r.daysPresent === 0 && r.daysAbsent > 0).length,
    working: cnt('WORKING'), idle: cnt('IDLE'), onBreak: cnt('ON_BREAK'), offline: cnt('OFFLINE'), notStarted: cnt('NOT_STARTED'),
    late: flat.filter((r) => r.lateByMin > 0).length, missedEnd: flat.filter((r) => r.missedEnd).length,
    activeMs: all.reduce((n, r) => n + r.activeMs, 0), idleMs: all.reduce((n, r) => n + r.idleMs, 0), breakMs: all.reduce((n, r) => n + r.breakMs, 0), callMs: all.reduce((n, r) => n + r.callMs, 0), mobileActiveMs: all.reduce((n, r) => n + r.mobileActiveMs, 0), desktopActiveMs: all.reduce((n, r) => n + r.desktopActiveMs, 0),
    productivityPct: tracked ? Math.round((productive / tracked) * 1000) / 10 : 0,
    byCategory: (['TELECALLING', 'OC', 'BACKEND'] as const).map((c) => ({ category: c, total: all.filter((r) => r.employee.category === c).length, present: all.filter((r) => r.employee.category === c && r.daysPresent > 0).length, working: cnt('WORKING') && all.filter((r) => r.employee.category === c && r.state === 'WORKING').length })),
  };
}

export async function iconsFor(names: string[]) {
  if (!names.length) return {};
  const rows: any[] = await WpIcon.find({ name: { $in: names } }).lean(); return Object.fromEntries(rows.map((r) => [r.name, r.icon]));
}

/** Only a bare domain is kept for websites. Page titles can contain private text, so they are never stored. */
export function cleanSite(name: string): string {
  let n = String(name || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '');
  n = n.split(/[/?#\s]/)[0];
  return /^([a-z0-9-]+\.)+[a-z]{2,}$/.test(n) && n.length <= 80 ? n : 'Other websites';
}


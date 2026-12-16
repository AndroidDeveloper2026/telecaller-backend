import * as XLSX from 'xlsx';
import { z } from 'zod';
import { CallLog, WorkDevice } from '../../models';
import { validate, HttpError } from '../../common/http';
import { TZ } from '../../common/util';
import { aggregate, dayBounds, deviceStatus, filterQ, loadRange, Row } from './workpulse.core';

const M: ['ADMIN', 'COORDINATOR'] = ['ADMIN', 'COORDINATOR'];
type Col = { key: string; label: string; type?: 'text' | 'min' | 'pct' | 'dt' | 'num' };
const min = (ms: number) => Math.round(ms / 6000) / 10; // minutes, one decimal
const safe = (v: any) => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v); // CSV/Excel formula-injection guard
const dt = (d: any) => (d ? new Date(d).toISOString() : '');
const fmtDt = (d: any) => (d ? new Intl.DateTimeFormat('en-CA', { timeZone: TZ(), dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' }).format(new Date(d)).replace(',', '') : '');

export const REPORTS: Record<string, string> = {
  employee: 'Employee-wise performance', department: 'Department-wise performance', calls: 'Calls report', 'desktop-activity': 'Desktop activity report', 'mobile-activity': 'Mobile activity report', telecalling: 'Telecalling report', oc: 'OC report', backend: 'Backend report', 'backend-department': 'Backend department report',
  attendance: 'Attendance report', 'working-hours': 'Working-hours report', idle: 'Idle-time report', break: 'Break-time report', applications: 'Application usage report', websites: 'Website usage report',
  'missed-end-day': 'Missed End Day report', 'offline-devices': 'Offline device report',
};
const who: Col[] = [{ key: 'employee', label: 'Employee' }, { key: 'code', label: 'Employee ID' }, { key: 'category', label: 'Category' }, { key: 'department', label: 'Department' }, { key: 'coordinator', label: 'Coordinator' }];
const base = (e: any) => ({ employee: e.name, code: e.code, category: e.category, department: e.department, coordinator: e.coordinator?.name || '' });
const TIME: Col[] = [
  // (working = desktop + mobile counted once; call time is part of working time)
{ key: 'active', label: 'Active (min)', type: 'min' }, { key: 'idle', label: 'Idle (min)', type: 'min' }, { key: 'break', label: 'Break (min)', type: 'min' }];

async function build(type: string, L: Awaited<ReturnType<typeof loadRange>>): Promise<{ columns: Col[]; rows: any[] }> {
  const flat: Row[] = L.perUser.flatMap((p) => p.rows), agg = L.perUser.map((p) => aggregate(p.rows, L.today));
  const empCols: Col[] = [...who, { key: 'present', label: 'Days present', type: 'num' }, { key: 'absent', label: 'Days absent', type: 'num' }, { key: 'late', label: 'Late days', type: 'num' }, { key: 'missed', label: 'Missed End Day', type: 'num' }, ...TIME, { key: 'offline', label: 'Offline (min)', type: 'min' }, { key: 'prod', label: 'Productivity %', type: 'pct' }, { key: 'calls', label: 'Calls', type: 'num' }, { key: 'callMin', label: 'Call time (min, within work)', type: 'min' }, { key: 'desk', label: 'Desktop active (min)', type: 'min' }, { key: 'mob', label: 'Mobile active (min)', type: 'min' }];
  const empRow = (a: any) => ({ ...base(a.employee), present: a.daysPresent, absent: a.daysAbsent, late: a.lateDays, missed: a.missedEndDays, active: min(a.activeMs), idle: min(a.idleMs), break: min(a.breakMs), offline: min(a.offlineMs), prod: a.productivity.pct, calls: a.calls, callMin: min(a.callMs), desk: min(a.desktopActiveMs), mob: min(a.mobileActiveMs) });
  switch (type) {
    case 'employee': return { columns: empCols, rows: agg.map(empRow) };
    case 'telecalling': return { columns: empCols, rows: agg.filter((a) => a.employee.category === 'TELECALLING').map(empRow) };
    case 'oc': return { columns: empCols, rows: agg.filter((a) => a.employee.category === 'OC').map(empRow) };
    case 'backend': return { columns: empCols, rows: agg.filter((a) => a.employee.category === 'BACKEND').map(empRow) };
    case 'department': case 'backend-department': {
      const g = new Map<string, any>();
      for (const a of agg) { if (type === 'backend-department' && a.employee.category !== 'BACKEND') continue; const key = `${a.employee.category}|${a.employee.department}`; const x = g.get(key) || { category: a.employee.category, department: a.employee.department, employees: 0, present: 0, absent: 0, late: 0, missed: 0, active: 0, idle: 0, brk: 0, tracked: 0, productive: 0 }; g.set(key, x);
        x.employees++; x.present += a.daysPresent; x.absent += a.daysAbsent; x.late += a.lateDays; x.missed += a.missedEndDays; x.active += a.activeMs; x.idle += a.idleMs; x.brk += a.breakMs; x.tracked += a.productivity.trackedMs; x.productive += a.productivity.productive; }
      return { columns: [{ key: 'category', label: 'Category' }, { key: 'department', label: 'Department' }, { key: 'employees', label: 'Employees', type: 'num' }, { key: 'present', label: 'Present days', type: 'num' }, { key: 'absent', label: 'Absent days', type: 'num' }, { key: 'late', label: 'Late days', type: 'num' }, { key: 'missed', label: 'Missed End Day', type: 'num' }, ...TIME, { key: 'prod', label: 'Productivity %', type: 'pct' }],
        rows: [...g.values()].map((x) => ({ category: x.category, department: x.department, employees: x.employees, present: x.present, absent: x.absent, late: x.late, missed: x.missed, active: min(x.active), idle: min(x.idle), break: min(x.brk), prod: x.tracked ? Math.round((x.productive / x.tracked) * 1000) / 10 : 0 })) };
    }
    case 'attendance': return { columns: [{ key: 'date', label: 'Date' }, ...who, { key: 'attendance', label: 'Attendance' }, { key: 'start', label: 'Check-in', type: 'dt' }, { key: 'end', label: 'Check-out', type: 'dt' }, { key: 'late', label: 'Late (min)', type: 'num' }, { key: 'missed', label: 'Missed End Day' }, { key: 'state', label: 'Status' }],
      rows: flat.map((x) => ({ date: x.day, ...base(x.employee), attendance: x.attendance, start: dt(x.startAt), end: dt(x.endAt), late: x.lateByMin, missed: x.missedEnd ? 'Yes' : '', state: x.state })) };
    case 'working-hours': return { columns: [{ key: 'date', label: 'Date' }, ...who, { key: 'start', label: 'Check-in', type: 'dt' }, { key: 'end', label: 'Check-out', type: 'dt' }, ...TIME, { key: 'offline', label: 'Offline (min)', type: 'min' }],
      rows: flat.filter((x) => x.startAt).map((x) => ({ date: x.day, ...base(x.employee), start: dt(x.startAt), end: dt(x.endAt), active: min(x.activeMs), idle: min(x.idleMs), break: min(x.breakMs), offline: min(x.offlineMs) })) };
    case 'idle': case 'break': {
      const kind = type === 'idle' ? 'idle' : 'break';
      return { columns: [{ key: 'date', label: 'Date' }, ...who, { key: 'from', label: kind === 'idle' ? 'Idle from' : 'Break from', type: 'dt' }, { key: 'to', label: 'To', type: 'dt' }, { key: 'dur', label: 'Duration (min)', type: 'min' }],
        rows: flat.flatMap((x) => x._intervals.filter((i) => i.kind === kind).map((i) => ({ date: x.day, ...base(x.employee), from: new Date(i.from).toISOString(), to: new Date(i.to).toISOString(), dur: min(i.to - i.from) }))) };
    }
    case 'applications': case 'websites': {
      const app = type === 'applications', g = new Map<string, any>();
      for (const p of L.perUser) { let total = 0; const mine = new Map<string, any>();
        for (const d of L.days) { const u: any = L.ctx.um.get(`${p.u._id}|${d}`); for (const a of (app ? u?.apps : u?.sites) || []) { total += a.ms; const x = mine.get(a.name) || { name: a.name, ms: 0, last: null, cat: L.ctx.cls(app ? 'app' : 'site', a.name, a.category) }; x.ms += a.ms; if (a.lastAt && (!x.last || a.lastAt > x.last)) x.last = a.lastAt; mine.set(a.name, x); } }
        for (const x of mine.values()) g.set(`${p.u._id}|${x.name}`, { ...base(p.rows[0].employee), name: x.name, category: x.cat, ms: x.ms, pct: total ? Math.round((x.ms / total) * 1000) / 10 : 0, last: x.last }); }
      return { columns: [...who, { key: 'name', label: app ? 'Application' : 'Website' }, { key: 'category', label: 'Productivity' }, { key: 'time', label: 'Time (min)', type: 'min' }, { key: 'pct', label: '% of usage', type: 'pct' }, { key: 'last', label: 'Last active', type: 'dt' }],
        rows: [...g.values()].sort((a, b) => a.employee.localeCompare(b.employee) || b.ms - a.ms).map((x) => ({ ...x, time: min(x.ms), last: dt(x.last) })) };
    }
    case 'calls': {
      const f = dayBounds(L.from).from, t = dayBounds(L.to).to, who2 = new Map(L.users.map((u) => [String(u._id), L.perUser.find((p) => String(p.u._id) === String(u._id))!.rows[0].employee]));
      const logs: any[] = await CallLog.find({ employee: { $in: L.users.map((u) => u._id) }, startTime: { $gte: f, $lt: t } }).sort({ startTime: 1 }).select('employee startTime endTime duration callStatus disposition durationSource').lean();
      return { columns: [...who, { key: 'start', label: 'Call start', type: 'dt' }, { key: 'end', label: 'Call end', type: 'dt' }, { key: 'dur', label: 'Duration (min)', type: 'min' }, { key: 'status', label: 'Status' }, { key: 'disp', label: 'Disposition' }, { key: 'ver', label: 'Duration source' }],
        rows: logs.map((c) => ({ ...base(who2.get(String(c.employee))!), start: dt(c.startTime), end: dt(c.endTime || new Date(new Date(c.startTime).getTime() + c.duration * 1000)), dur: min(c.duration * 1000), status: c.callStatus, disp: c.disposition, ver: c.durationSource === 'DEVICE' ? 'Device call log (verified)' : 'App timer' })) };
    }
    case 'desktop-activity': return { columns: [{ key: 'date', label: 'Date' }, ...who, { key: 'active', label: 'Desktop active (min)', type: 'min' }, { key: 'idle', label: 'Desktop idle (min)', type: 'min' }, { key: 'offline', label: 'Offline (min)', type: 'min' }, { key: 'top', label: 'Top application' }, { key: 'prod', label: 'Productivity %', type: 'pct' }],
      rows: flat.filter((x) => x.desktopDay && x.startAt).map((x) => ({ date: x.day, ...base(x.employee), active: min(x.desktopActiveMs), idle: min(x.desktopIdleMs), offline: min(x.offlineMs), top: x.topApp?.name || '', prod: x.productivity.pct })) };
    case 'mobile-activity': return { columns: [{ key: 'date', label: 'Date' }, ...who, { key: 'active', label: 'Mobile active (min)', type: 'min' }, { key: 'call', label: 'Call time (min)', type: 'min' }, { key: 'calls', label: 'Calls', type: 'num' }, { key: 'sessions', label: 'App sessions', type: 'num' }],
      rows: flat.filter((x) => x.mobileActiveMs > 0 || x.calls > 0).map((x) => ({ date: x.day, ...base(x.employee), active: min(x.mobileActiveMs), call: min(x.callMs), calls: x.calls, sessions: (L.ctx.mm.get(`${x.employee._id}|${x.day}`) || []).filter((e: any) => e.type === 'APP_FOREGROUND').length })) };
    case 'missed-end-day': return { columns: [{ key: 'date', label: 'Date' }, ...who, { key: 'end', label: 'Recorded end', type: 'dt' }, { key: 'closed', label: 'Closed by system at', type: 'dt' }, { key: 'reason', label: 'Reason' }, ...TIME],
      rows: flat.filter((x) => x.missedEnd).map((x) => ({ date: x.day, ...base(x.employee), end: dt(x.endAt), closed: dt(x.closedAt), reason: x.endReason === 'AUTO_NEW_DAY' ? 'Not ended before next day' : x.endReason === 'AUTO_CUTOFF' ? 'Closed at cutoff time' : x.open ? 'Never ended' : x.endReason || '', active: min(x.activeMs), idle: min(x.idleMs), break: min(x.breakMs) })) };
    case 'offline-devices': {
      const devs: any[] = await WorkDevice.find({ employee: { $in: L.users.map((u) => u._id) } }).lean(), now = Date.now(), by = new Map(L.perUser.map((p) => [String(p.u._id), p.rows[p.rows.length - 1]]));
      const rows: any[] = []; for (const p of L.perUser) { const mine = devs.filter((d) => String(d.employee) === String(p.u._id)), last = p.rows[p.rows.length - 1];
        if (!mine.length) rows.push({ ...base(last.employee), type: '', device: 'No device registered', os: '', version: '', seen: '', off: '', state: last.state });
        for (const d of mine) { const st = deviceStatus(d, now, L.policy); if (st !== 'OFFLINE') continue; rows.push({ ...base(by.get(String(d.employee))!.employee), type: d.type, device: d.hostname || d.type, os: d.platform || '', version: d.version || '', seen: dt(d.lastSeenAt), off: d.lastSeenAt ? Math.round((now - new Date(d.lastSeenAt).getTime()) / 60000) : '', state: last.state }); } }
      return { columns: [...who, { key: 'type', label: 'Device type' }, { key: 'device', label: 'Device' }, { key: 'os', label: 'OS' }, { key: 'version', label: 'App version' }, { key: 'seen', label: 'Last heartbeat', type: 'dt' }, { key: 'off', label: 'Offline for (min)', type: 'num' }, { key: 'state', label: 'Today' }], rows };
    }
    default: throw new HttpError(404, 'Unknown report');
  }
}

export function registerReports(r: any) {
  r('get', '/reports', M, 'Available reports', () => ({ items: Object.entries(REPORTS).map(([key, label]) => ({ key, label })) }));
  r('get', '/reports/:type', M, 'Run a report (json | csv | xlsx) for a day/range, scoped to the caller', validate({ query: filterQ.extend({ format: z.enum(['json', 'csv', 'xlsx']).default('json') }) }), async (req: any, res: any) => {
    const type = String(req.params.type); if (!REPORTS[type]) throw new HttpError(404, 'Unknown report');
    const q = { ...req.q }; if (type === 'telecalling') q.category = 'TELECALLING'; if (type === 'oc') q.category = 'OC'; if (type === 'backend' || type === 'backend-department') q.category = 'BACKEND';
    const L = await loadRange(req, q), out = await build(type, L), title = `${REPORTS[type]} (${L.from === L.to ? L.from : `${L.from} to ${L.to}`})`;
    if (req.q.format === 'json') return { type, title, from: L.from, to: L.to, ...out };
    const rows = out.rows.map((x) => Object.fromEntries(out.columns.map((c) => [c.label, c.type === 'dt' ? fmtDt(x[c.key]) : safe(x[c.key])])));
    const ws = XLSX.utils.json_to_sheet(rows, { header: out.columns.map((c) => c.label) }), name = `workpulse-${type}-${L.from}${L.from === L.to ? '' : `_${L.to}`}`;
    if (req.q.format === 'csv') { res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}.csv"` }); return void res.send(Buffer.from('\ufeff' + XLSX.utils.sheet_to_csv(ws))); }
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, REPORTS[type].slice(0, 31));
    res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${name}.xlsx"` }); res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  });
}

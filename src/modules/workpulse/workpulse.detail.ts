import { CallLog, WorkDay, WorkMobileEvent, WorkUsage, WorkDevice } from '../../models';
import { dayStr } from '../../common/util';
import { dayBounds, deviceStatus, iconsFor, loadCtx, present, shiftDay } from './workpulse.core';

type Src = 'DESKTOP' | 'MOBILE' | 'SYSTEM';
export interface TimelineEntry { id: string; ts: string; kind: 'ATTENDANCE' | 'DESKTOP' | 'MOBILE' | 'CALL' | 'BREAK' | 'IDLE' | 'OFFLINE'; label: string; source: Src; detail?: string }
const iso = (n: number) => new Date(n).toISOString();
const mins = (ms: number) => { const m = Math.round(ms / 60000); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`; };

/** Full unified monitoring profile of one employee for one day (used by the admin/team-lead view and by the employee's own dashboard). */
export async function buildDetail(u: any, day: string, historyDays = 7) {
  const range = Array.from({ length: historyDays }, (_, i) => shiftDay(day, -i)).reverse();
  const days = range.includes(day) ? range : [...range, day].sort();
  const { ctx, policy } = await loadCtx([u], days);
  const rows = days.map((d) => present(u, d, ctx)), row = rows.find((x) => x.day === day)!, { from, to } = dayBounds(day);
  const [wd, usage, devs, mob, calls] = await Promise.all([
    WorkDay.findOne({ employee: u._id, day }).lean() as any, WorkUsage.findOne({ employee: u._id, day }).lean() as any, WorkDevice.find({ employee: u._id }).lean() as any,
    WorkMobileEvent.find({ employee: u._id, day }).sort({ ts: 1 }).select('type ts screen').lean() as any,
    CallLog.find({ employee: u._id, startTime: { $gte: from, $lt: to } }).sort({ startTime: 1 }).select('startTime endTime duration callStatus disposition durationSource').lean() as any,
  ]);
  const now = ctx.now, asOf = row._asOf, live = day === ctx.today && row.online;
  const uni = row._unified, cls = ctx.cls;
  const tot = Math.max((usage?.apps || []).reduce((n: number, a: any) => n + a.ms, 0), 1), tots = Math.max((usage?.sites || []).reduce((n: number, a: any) => n + a.ms, 0), 1);
  const icons = await iconsFor((usage?.apps || []).map((a: any) => a.name));
  const apps = [...(usage?.apps || [])].sort((a: any, b: any) => b.ms - a.ms).map((a: any) => ({ name: a.name, ms: a.ms, category: cls('app', a.name, a.category), pct: Math.round((a.ms / tot) * 1000) / 10, lastAt: a.lastAt || null, icon: icons[a.name] || null }));
  const sites = [...(usage?.sites || [])].sort((a: any, b: any) => b.ms - a.ms).slice(0, 100).map((a: any) => ({ name: a.name, ms: a.ms, category: cls('site', a.name), pct: Math.round((a.ms / tots) * 1000) / 10, lastAt: a.lastAt || null }));
  const dev = (devs as any[]).map((d) => ({ _id: String(d._id), type: d.type, name: d.hostname || (d.type === 'MOBILE' ? 'Mobile phone' : 'Desktop'), os: d.platform || null, model: d.model || null, version: d.version || null, appState: d.appState || null, status: deviceStatus(d, now, ctx.policy), lastSeenAt: d.lastSeenAt || null, lastSyncAt: d.lastSyncAt || null, firstSeenAt: d.firstSeenAt || null })).sort((a, b) => a.type.localeCompare(b.type));
  const byType = (t: string) => { const l = dev.filter((d) => d.type === t); const st = l.some((d) => d.status === 'ONLINE') ? 'ONLINE' : l.some((d) => d.status === 'BACKGROUND') ? 'BACKGROUND' : l.length ? 'OFFLINE' : 'NONE'; const seen = l.map((d) => (d.lastSeenAt ? new Date(d.lastSeenAt).getTime() : 0)).sort((a, b) => b - a)[0]; return { status: st, lastHeartbeat: seen ? new Date(seen) : null }; };

  /* ---- unified timeline: every entry carries its source device ---- */
  const tl: TimelineEntry[] = [];
  const ATT: Record<string, [TimelineEntry['kind'], string]> = { START_DAY: ['ATTENDANCE', 'Start Day'], END_DAY: ['ATTENDANCE', 'End Day'], TAKE_BREAK: ['BREAK', 'Break started'], END_BREAK: ['BREAK', 'Break ended'], OFFLINE_START: ['OFFLINE', 'Desktop went offline (app/PC off)'], OFFLINE_END: ['OFFLINE', 'Desktop back online'] };
  for (const e of (wd?.events || []) as any[]) { if (!ATT[e.type]) continue; const auto = String(e.reason || '').startsWith('AUTO'); tl.push({ id: e.id, ts: iso(new Date(e.ts).getTime()), kind: ATT[e.type][0], label: auto && e.type === 'END_DAY' ? 'End Day (closed automatically)' : ATT[e.type][1], source: auto ? 'SYSTEM' : (e.source || 'DESKTOP') }); }
  for (const s of row._segments.filter((x) => x.kind === 'IDLE')) {
    const src: Src = row.desktopDay ? 'DESKTOP' : 'MOBILE'; tl.push({ id: `idle-${s.from}`, ts: iso(s.from), kind: 'IDLE', label: 'Idle started', source: src, detail: `inactive since this time (${mins(s.to - s.from)} so far)` });
    if (!(live && s.to >= asOf - 1000) && !(row.status !== 'DayEnded' && s.to >= asOf - 1000 && day === ctx.today)) tl.push({ id: `idle-end-${s.to}`, ts: iso(s.to), kind: 'IDLE', label: 'Idle ended', source: src, detail: `idle for ${mins(s.to - s.from)}` });
  }
  for (const [a, b] of uni.mobile.sessions.slice(0, 80)) { if (b - a < 1000) continue; tl.push({ id: `m-${a}`, ts: iso(a), kind: 'MOBILE', label: 'Mobile app active', source: 'MOBILE', detail: `session ${mins(b - a)}` }); tl.push({ id: `m-end-${b}`, ts: iso(b), kind: 'MOBILE', label: 'Mobile app session ended', source: 'MOBILE' }); }
  for (const [a, b] of uni.callIv) { tl.push({ id: `c-${a}`, ts: iso(a), kind: 'CALL', label: 'Customer call started', source: 'MOBILE' }); if (!(live && b >= asOf - 1000 && (mob as any[]).some((m) => m.type === 'CALL_START'))) tl.push({ id: `c-end-${b}`, ts: iso(b), kind: 'CALL', label: 'Customer call ended', source: 'MOBILE', detail: `${mins(b - a)} call` }); }
  tl.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || a.id.localeCompare(b.id));

  /* ---- current activity (live only) ---- */
  const current: { name: string; device: 'DESKTOP' | 'MOBILE'; status: string; since: string | null; durationMs: number; icon: string | null }[] = [];
  if (live) {
    const lastCall = uni.callIv[uni.callIv.length - 1], openCall = (mob as any[]).filter((m) => m.type === 'CALL_START' || m.type === 'CALL_END').pop();
    if (lastCall && lastCall[1] >= asOf - 1000 && openCall?.type === 'CALL_START') current.push({ name: 'Customer Call', device: 'MOBILE', status: 'On Call', since: iso(lastCall[0]), durationMs: asOf - lastCall[0], icon: null });
    const dd = (devs as any[]).find((d) => d.type === 'DESKTOP' && deviceStatus(d, now, ctx.policy) === 'ONLINE' && d.current?.name && now - new Date(d.current.at).getTime() < 60000);
    if (dd) current.push({ name: dd.current.name, device: 'DESKTOP', status: row.state === 'IDLE' && row.desktopDay && !uni.mobileIv.length ? 'Desktop Idle' : 'Desktop Active', since: dd.current.since ? new Date(dd.current.since).toISOString() : null, durationMs: dd.current.since ? now - new Date(dd.current.since).getTime() : 0, icon: icons[dd.current.name] || null });
    const lm = uni.mobileIv[uni.mobileIv.length - 1];
    if (lm && lm[1] >= asOf - 1000 && !current.some((c) => c.device === 'MOBILE')) current.push({ name: 'RADNUS Mobile App', device: 'MOBILE', status: 'Mobile Active', since: iso(lm[0]), durationMs: asOf - lm[0], icon: null });
  }

  const { _segments, _unified, _intervals, _asOf, ...flat } = row;
  const attendanceMs = row.startAt ? Math.max(0, (row.endAt ? new Date(row.endAt).getTime() : asOf) - new Date(row.startAt).getTime()) : 0;
  const dayRows = rows.filter((x) => range.includes(x.day));
  return {
    ...flat, policy, attendanceMs, devices: dev,
    unified: {
      workMs: uni.workMs, callMs: uni.callMs, breakMs: uni.breakMs, idleMs: uni.idleMs, offlineMs: uni.offlineMs, attendanceMs,
      desktop: { ...uni.desktop, ...byType('DESKTOP'), used: row.desktopDay },
      mobile: { activeMs: uni.mobile.activeMs, callMs: uni.mobile.callMs, ...byType('MOBILE'), sessions: uni.mobile.sessions.map(([a, b]) => ({ from: iso(a), to: iso(b), ms: b - a })), screens: uni.mobile.screens.map(([name, ms]) => ({ name, ms })) },
    },
    segments: _segments.map((x) => ({ kind: x.kind, from: iso(x.from), to: iso(x.to) })), timeline: tl.slice(-600), current,
    events: ((wd?.events || []) as any[]).map((e) => ({ id: e.id, type: e.type, ts: e.ts, reason: e.reason, source: e.source || 'DESKTOP' })).sort((a, b) => +new Date(a.ts) - +new Date(b.ts)),
    apps, sites, mobileUsage: { sessions: uni.mobile.sessions.map(([a, b]) => ({ from: iso(a), to: iso(b), ms: b - a })), screens: uni.mobile.screens.map(([name, ms]) => ({ name, ms })), activeMs: uni.mobile.activeMs },
    callsList: (calls as any[]).map((c) => ({ id: String(c._id), startedAt: c.startTime, endedAt: c.endTime || new Date(new Date(c.startTime).getTime() + c.duration * 1000), durationSec: c.duration, status: c.callStatus, disposition: c.disposition, verified: c.durationSource === 'DEVICE' })),
    history: dayRows.map((x) => ({ day: x.day, state: x.state, attendance: x.attendance, startAt: x.startAt, endAt: x.endAt, activeMs: x.activeMs, breakMs: x.breakMs, idleMs: x.idleMs, callMs: x.callMs, desktopActiveMs: x.desktopActiveMs, mobileActiveMs: x.mobileActiveMs, lateByMin: x.lateByMin, missedEnd: x.missedEnd, productivityPct: x.productivity.pct })),
  };
}
void dayStr;

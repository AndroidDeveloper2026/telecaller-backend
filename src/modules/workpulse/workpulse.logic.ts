import { TZ } from '../../common/util';

export type WpStatus = 'NotStarted' | 'Working' | 'OnBreak' | 'Idle' | 'DayEnded';
export interface WpEvent { id: string; type: string; ts: Date | string; reason?: string }
export interface WpPolicy { start: string; end: string; lunchStart: string; lunchEnd: string; lateGraceMin: number }
export const DEFAULT_POLICY: WpPolicy = { start: '10:00', end: '19:00', lunchStart: '13:30', lunchEnd: '14:30', lateGraceMin: 10 };

/** An employee whose desktop app has not reported for this long is shown as offline. The desktop syncs every 15 s. */
export const ONLINE_WINDOW_MS = 90 * 1000;

const time = (v: Date | string) => new Date(v).getTime();

/** Is `type` a legal next event while in `status`? Same rules as the desktop app, enforced again on the server. */
export function allowed(status: WpStatus, type: string): boolean {
  const active = status === 'Working' || status === 'Idle';
  switch (type) {
    case 'START_DAY': return status === 'NotStarted';
    case 'TAKE_BREAK': case 'END_DAY': return active;
    case 'END_BREAK': return status === 'OnBreak';
    case 'IDLE_START': return status === 'Working';
    case 'IDLE_END': return status === 'Idle';
    default: return false;
  }
}

export function next(status: WpStatus, type: string): WpStatus {
  if (type === 'START_DAY' || type === 'END_BREAK' || type === 'IDLE_END') return 'Working';
  if (type === 'TAKE_BREAK') return 'OnBreak';
  if (type === 'END_DAY') return 'DayEnded';
  if (type === 'IDLE_START') return 'Idle';
  return status;
}

export interface Summary {
  status: WpStatus; startAt: Date | null; endAt: Date | null;
  /** Time at work excluding idle (the figure that matters for attendance). */
  activeMs: number; breakMs: number; idleMs: number; breaks: number;
}

/** Walks the events in time order and totals each state. While the day is open, the current state keeps accruing up to `now`. */
export function summarize(events: WpEvent[], now = Date.now()): Summary {
  const evs = [...events].sort((a, b) => time(a.ts) - time(b.ts));
  let status: WpStatus = 'NotStarted', work = 0, brk = 0, idle = 0, breaks = 0, last: number | null = null;
  const acc = (t: number) => {
    if (last === null) return; const d = Math.max(0, t - last);
    if (status === 'Working') work += d; else if (status === 'OnBreak') brk += d; else if (status === 'Idle') { work += d; idle += d; }
  };
  for (const e of evs) {
    const t = time(e.ts); acc(t); last = t;
    if (e.type === 'TAKE_BREAK') breaks++;
    status = next(status, e.type);
  }
  if (status !== 'DayEnded') acc(now);
  const start = evs.find((e) => e.type === 'START_DAY'), end = [...evs].reverse().find((e) => e.type === 'END_DAY');
  return { status, startAt: start ? new Date(start.ts) : null, endAt: end ? new Date(end.ts) : null, activeMs: Math.max(0, work - idle), breakMs: brk, idleMs: idle, breaks };
}

/** Minutes after midnight, in the business timezone. */
export function minutesOfDay(d: Date): number {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: TZ(), hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(d);
  return Number(p.find((x) => x.type === 'hour')!.value) * 60 + Number(p.find((x) => x.type === 'minute')!.value);
}
export const hhmm = (s: string) => { const m = /^(\d{1,2}):(\d{2})$/.exec(s); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };

/** Minutes late (0 when on time or not started). */
export function lateByMin(startAt: Date | null, policy: WpPolicy): number {
  const s = hhmm(policy.start); if (!startAt || s === null) return 0;
  return Math.max(0, minutesOfDay(startAt) - s - policy.lateGraceMin);
}
/** Minutes the day ended before the policy end time (0 when not ended or on time). */
export function earlyByMin(endAt: Date | null, policy: WpPolicy): number {
  const e = hhmm(policy.end); if (!endAt || e === null) return 0;
  return Math.max(0, e - minutesOfDay(endAt));
}

export interface Usage { apps: { name: string; category: string; ms: number }[]; sites: { name: string; ms: number }[] }
export function productivity(u?: Usage | null) {
  const t = { productive: 0, neutral: 0, unproductive: 0 };
  for (const a of u?.apps || []) if (a.category in t) (t as any)[a.category] += a.ms || 0;
  const sum = t.productive + t.neutral + t.unproductive;
  return { ...t, trackedMs: sum, pct: sum ? Math.round((t.productive / sum) * 1000) / 10 : 0 };
}

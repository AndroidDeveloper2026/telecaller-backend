import { TZ } from '../../common/util';

export type WpStatus = 'NotStarted' | 'Working' | 'OnBreak' | 'Idle' | 'Offline' | 'DayEnded';
export interface WpEvent { id: string; type: string; ts: Date | string; reason?: string; source?: string }
export interface WpPolicy {
  start: string; end: string; lunchStart: string; lunchEnd: string; lateGraceMin: number;
  /** Time after which an unclosed day is closed automatically (HH:MM, business timezone). */
  cutoff: string;
  /** Desktop reminds the employee this many minutes before `end`. */
  reminderMin: number;
  /** Inactivity grace period. A longer inactivity is idle for its WHOLE length; a shorter one is not idle at all. */
  idleThresholdMin: number;
  /** A desktop that has not sent a heartbeat for this long is shown as offline. */
  offlineAfterSec: number;
  /** A phone whose app is in the background stays 'online (background)' for this long after its last heartbeat. */
  mobileBackgroundMin: number;
}
export const DEFAULT_POLICY: WpPolicy = { start: '10:00', end: '19:00', lunchStart: '13:30', lunchEnd: '14:30', lateGraceMin: 10, cutoff: '21:00', reminderMin: 15, idleThresholdMin: 5, offlineAfterSec: 90, mobileBackgroundMin: 30 };

const time = (v: Date | string) => new Date(v).getTime();
const active = (s: WpStatus) => s === 'Working' || s === 'Idle';

/** Is `type` a legal next event while in `status`? Same rules as the desktop app, enforced again on the server. */
export function allowed(status: WpStatus, type: string): boolean {
  switch (type) {
    case 'START_DAY': return status === 'NotStarted';
    case 'TAKE_BREAK': case 'END_DAY': return active(status);
    case 'END_BREAK': return status === 'OnBreak';
    case 'IDLE_START': return status === 'Working';
    case 'IDLE_END': return status === 'Idle';
    case 'OFFLINE_START': return active(status); // the PC/app went away while the day was open
    case 'OFFLINE_END': return status === 'Offline';
    default: return false;
  }
}
export function next(status: WpStatus, type: string): WpStatus {
  if (type === 'START_DAY' || type === 'END_BREAK' || type === 'IDLE_END' || type === 'OFFLINE_END') return 'Working';
  if (type === 'TAKE_BREAK') return 'OnBreak';
  if (type === 'END_DAY') return 'DayEnded';
  if (type === 'IDLE_START') return 'Idle';
  if (type === 'OFFLINE_START') return 'Offline';
  return status;
}

export interface Interval { kind: 'work' | 'idle' | 'break' | 'offline'; from: number; to: number }
export interface Summary {
  status: WpStatus; startAt: Date | null; endAt: Date | null; endReason: string | null;
  /** Time at work excluding idle (the figure that matters for attendance). */
  activeMs: number; breakMs: number; idleMs: number; offlineMs: number; breaks: number; idleCount: number; intervals: Interval[];
}

/**
 * Walks the events in time order and totals each state.
 *
 * Idle rule (the grace period is NOT a deduction): an idle interval runs from the moment inactivity began
 * (IDLE_START carries that original timestamp) to the moment activity resumed. If it lasted LONGER than the threshold,
 * the whole interval is idle; if it lasted the threshold or less, it is not idle at all and counts as working time.
 */
export function summarize(events: WpEvent[], now = Date.now(), idleThresholdMs = DEFAULT_POLICY.idleThresholdMin * 60000): Summary {
  const evs = [...events].sort((a, b) => time(a.ts) - time(b.ts));
  let status: WpStatus = 'NotStarted', last: number | null = null, breaks = 0;
  const raw: Interval[] = [];
  const close = (t: number) => {
    if (last === null || t <= last) return;
    const kind = status === 'Working' ? 'work' : status === 'Idle' ? 'idle' : status === 'OnBreak' ? 'break' : status === 'Offline' ? 'offline' : null;
    if (kind) raw.push({ kind, from: last, to: t });
  };
  for (const e of evs) { const t = time(e.ts); close(t); last = t; if (e.type === 'TAKE_BREAK') breaks++; status = next(status, e.type); }
  if (status !== 'DayEnded') close(Math.max(now, last ?? 0));
  let work = 0, idle = 0, brk = 0, off = 0, idleCount = 0;
  const intervals: Interval[] = [];
  for (const iv of raw) {
    const d = iv.to - iv.from;
    if (iv.kind === 'idle' && d <= idleThresholdMs) { work += d; intervals.push({ ...iv, kind: 'work' }); continue; } // within the grace period: not idle
    if (iv.kind === 'idle') { idle += d; idleCount++; } else if (iv.kind === 'work') work += d; else if (iv.kind === 'break') brk += d; else off += d;
    intervals.push(iv);
  }
  const start = evs.find((e) => e.type === 'START_DAY'), end = [...evs].reverse().find((e) => e.type === 'END_DAY');
  return { status, startAt: start ? new Date(start.ts) : null, endAt: end ? new Date(end.ts) : null, endReason: end?.reason || null, activeMs: work, breakMs: brk, idleMs: idle, offlineMs: off, breaks, idleCount, intervals };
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
/** Minutes the day ended before the policy end time (0 when not ended, on time, or closed automatically). */
export function earlyByMin(endAt: Date | null, policy: WpPolicy, auto = false): number {
  const e = hhmm(policy.end); if (!endAt || e === null || auto) return 0;
  return Math.max(0, e - minutesOfDay(endAt));
}

export interface Usage { apps: { name: string; category: string; ms: number; lastAt?: Date | string }[]; sites: { name: string; ms: number; lastAt?: Date | string }[] }
export type Classifier = (kind: 'app' | 'site', name: string, stored?: string) => string;
export const noClassifier: Classifier = (_k, _n, stored) => stored || 'neutral';
export function productivity(u?: Usage | null, cls: Classifier = noClassifier) {
  const t = { productive: 0, neutral: 0, unproductive: 0 };
  for (const a of u?.apps || []) { const c = cls('app', a.name, a.category); if (c in t) (t as any)[c] += a.ms || 0; }
  const sum = t.productive + t.neutral + t.unproductive;
  return { ...t, trackedMs: sum, pct: sum ? Math.round((t.productive / sum) * 1000) / 10 : 0 };
}

/** The monitoring category follows the role: telecallers, Operations Coordinators, and everyone else (Backend). */
export const categoryOf = (role: string): 'TELECALLING' | 'OC' | 'BACKEND' => (role === 'EMPLOYEE' ? 'TELECALLING' : role === 'COORDINATOR' ? 'OC' : 'BACKEND');
export const MONITORED_ROLES = ['EMPLOYEE', 'COORDINATOR', 'STAFF'];

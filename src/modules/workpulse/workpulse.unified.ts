import { DEFAULT_POLICY, Summary, WpEvent, summarize } from './workpulse.logic';

/**
 * Unified activity engine: ONE timeline from desktop events, mobile events and verified calls.
 *
 * Rules
 *  1. Verified mobile work (app activity, calls) prevents overlapping desktop-idle classification.
 *  2. Verified calls are working activity (MOBILE_CALL). Call time is a breakdown of work time, never extra.
 *  3. Segments are disjoint, so overlapping desktop + mobile work is counted once.
 *  4. Break stays break (mobile activity during a break does not turn it into work).
 *  5. Idle = inactivity on ALL devices: a stretch counts only if it lasts MORE than the threshold, and then in full.
 *  6. Everything is derived from server-side timestamps, so delayed sync simply re-derives the same answer.
 */
export type Iv = [number, number];
export type SegKind = 'DESKTOP_ACTIVE' | 'MOBILE_APP' | 'MOBILE_CALL' | 'IDLE' | 'BREAK' | 'OFFLINE';
export interface Seg { kind: SegKind; from: number; to: number }
export interface MobileEv { id?: string; type: string; ts: Date | string; screen?: string }
export interface UEvent extends WpEvent { source?: string }

const T = (v: Date | string | number) => new Date(v).getTime();
export const PULSE_WINDOW_MS = 2 * 60 * 1000; // an interaction keeps the mobile app "active" for 2 minutes
const MAX_CALL_OPEN_MS = 3 * 3600 * 1000;

export const merge = (a: Iv[]): Iv[] => { const s = a.filter((x) => x[1] > x[0]).sort((x, y) => x[0] - y[0]); const o: Iv[] = []; for (const x of s) { const l = o[o.length - 1]; if (l && x[0] <= l[1]) l[1] = Math.max(l[1], x[1]); else o.push([x[0], x[1]]); } return o; };
export const inter = (a: Iv[], b: Iv[]): Iv[] => { const o: Iv[] = []; let i = 0, j = 0; while (i < a.length && j < b.length) { const lo = Math.max(a[i][0], b[j][0]), hi = Math.min(a[i][1], b[j][1]); if (hi > lo) o.push([lo, hi]); if (a[i][1] < b[j][1]) i++; else j++; } return o; };
export const minus = (a: Iv[], b: Iv[]): Iv[] => { const o: Iv[] = []; for (const x of a) { let cur = x[0]; for (const y of b) { if (y[1] <= cur) continue; if (y[0] >= x[1]) break; if (y[0] > cur) o.push([cur, y[0]]); cur = Math.max(cur, y[1]); } if (cur < x[1]) o.push([cur, x[1]]); } return o; };
export const len = (a: Iv[]) => a.reduce((n, x) => n + (x[1] - x[0]), 0);

/** Mobile app activity: foreground sessions, kept alive by interaction pulses (each pulse = 2 min of activity, never beyond the session). */
export function mobileActivity(mobile: MobileEv[], pulses: number[], asOf: number): { app: Iv[]; sessions: Iv[]; screens: Map<string, number> } {
  const evs = mobile.map((e) => ({ type: e.type, ts: T(e.ts), screen: e.screen })).filter((e) => e.ts <= asOf).sort((a, b) => a.ts - b.ts);
  const sessions: Iv[] = [], all: { p: number; end: number; screen?: string }[] = [];
  let fg: number | null = null, lastPulse = 0, cur: { p: number; screen?: string }[] = [];
  const closeSession = (end: number) => { if (fg === null) return; const e = Math.min(end, Math.max(fg, lastPulse + PULSE_WINDOW_MS)); sessions.push([fg, Math.max(e, fg)]); for (const x of cur) all.push({ p: x.p, end: Math.min(x.p + PULSE_WINDOW_MS, end), screen: x.screen }); fg = null; cur = []; };
  for (const e of evs) {
    if (e.type === 'APP_FOREGROUND') { if (fg !== null) closeSession(e.ts); fg = e.ts; lastPulse = e.ts; cur.push({ p: e.ts }); }
    else if (e.type === 'ACTIVITY') { if (fg === null) { fg = e.ts; } lastPulse = e.ts; cur.push({ p: e.ts, screen: e.screen }); }
    else if (e.type === 'APP_BACKGROUND') closeSession(e.ts);
  }
  if (fg !== null) closeSession(asOf);
  // attendance taps made on the phone are interactions too (they carry no session)
  for (const p of pulses) if (p <= asOf) all.push({ p, end: p + PULSE_WINDOW_MS });
  const app = merge(all.map((x): Iv => [x.p, Math.min(x.end, asOf)]));
  // screen time: each pulse owns the time until the next pulse, capped by the pulse window
  const screens = new Map<string, number>(); const sp = all.filter((x) => x.screen).sort((a, b) => a.p - b.p);
  sp.forEach((x, i) => { const nxt = sp[i + 1] ? sp[i + 1].p : Infinity; const d = Math.max(0, Math.min(PULSE_WINDOW_MS, nxt - x.p, x.end - x.p)); screens.set(x.screen!, (screens.get(x.screen!) || 0) + d); });
  return { app, sessions: merge(sessions), screens };
}

/** Call intervals from server call logs, plus mobile CALL_START/CALL_END events (an unfinished call counts only while it plausibly runs). */
export function callIntervals(logs: Iv[], mobile: MobileEv[], asOf: number): Iv[] {
  const out: Iv[] = [...logs]; const evs = mobile.filter((e) => e.type === 'CALL_START' || e.type === 'CALL_END').map((e) => ({ type: e.type, ts: T(e.ts) })).sort((a, b) => a.ts - b.ts);
  let open: number | null = null;
  for (const e of evs) { if (e.type === 'CALL_START') open = e.ts; else if (open !== null) { out.push([open, e.ts]); open = null; } }
  if (open !== null && asOf - open < MAX_CALL_OPEN_MS) out.push([open, asOf]);
  return merge(out.map((x): Iv => [x[0], Math.min(x[1], asOf)]));
}

export interface UnifiedIn { events: UEvent[]; mobile: MobileEv[]; calls: Iv[]; asOf: number; thrMs?: number; desktopDay: boolean }
export interface UnifiedOut extends Omit<Summary, 'intervals'> {
  segments: Seg[]; workMs: number; callMs: number; idleCount: number;
  desktop: { activeMs: number; idleMs: number; offlineMs: number };
  mobile: { activeMs: number; callMs: number; sessions: Iv[]; screens: [string, number][] };
  callIv: Iv[]; mobileIv: Iv[];
}

export function unify(inp: UnifiedIn): UnifiedOut {
  const thr = inp.thrMs ?? DEFAULT_POLICY.idleThresholdMin * 60000;
  const s = summarize(inp.events, inp.asOf, thr);
  const pulses = inp.events.filter((e) => e.source === 'MOBILE').map((e) => T(e.ts));
  const ma = mobileActivity(inp.mobile, pulses, inp.asOf), C = callIntervals(inp.calls, inp.mobile, inp.asOf);
  const A = minus(ma.app, C); // app activity that is not a call
  const segs: Seg[] = [];
  const emit = (kind: SegKind, ivs: Iv[]) => { for (const [a, b] of ivs) { const l = segs[segs.length - 1]; if (l && l.kind === kind && l.to === a) l.to = b; else segs.push({ kind, from: a, to: b }); } };
  const ordered = (parts: { kind: SegKind; ivs: Iv[] }[]) => parts.flatMap((p) => p.ivs.map((iv) => ({ kind: p.kind, iv }))).sort((x, y) => x.iv[0] - y.iv[0]).forEach((x) => emit(x.kind, [x.iv]));
  for (const b of s.intervals) {
    const base: Iv[] = [[b.from, b.to]];
    if (b.kind === 'break') { emit('BREAK', base); continue; }
    const call = inter(base, C), app = inter(base, A), rest = minus(minus(base, C), A);
    if (b.kind === 'work') {
      if (inp.desktopDay) ordered([{ kind: 'MOBILE_CALL', ivs: call }, { kind: 'DESKTOP_ACTIVE', ivs: minus(base, C) }]);
      else ordered([{ kind: 'MOBILE_CALL', ivs: call }, { kind: 'MOBILE_APP', ivs: app }, { kind: 'IDLE', ivs: rest.filter((x) => x[1] - x[0] > thr) }, { kind: 'MOBILE_APP', ivs: rest.filter((x) => x[1] - x[0] <= thr) }]); // no desktop that day: inactivity on the phone is the only signal
    } else if (b.kind === 'idle') {
      ordered([{ kind: 'MOBILE_CALL', ivs: call }, { kind: 'MOBILE_APP', ivs: app }, { kind: 'IDLE', ivs: rest.filter((x) => x[1] - x[0] > thr) }, { kind: 'DESKTOP_ACTIVE', ivs: rest.filter((x) => x[1] - x[0] <= thr) }]);
    } else ordered([{ kind: 'MOBILE_CALL', ivs: call }, { kind: 'MOBILE_APP', ivs: app }, { kind: 'OFFLINE', ivs: rest }]);
  }
  const sum = (k: SegKind[]) => segs.filter((x) => k.includes(x.kind)).reduce((n, x) => n + (x.to - x.from), 0);
  const callMs = sum(['MOBILE_CALL']), workMs = sum(['DESKTOP_ACTIVE', 'MOBILE_APP', 'MOBILE_CALL']);
  const nonBreak = merge(segs.filter((x) => x.kind !== 'BREAK').map((x): Iv => [x.from, x.to]));
  return {
    status: s.status, startAt: s.startAt, endAt: s.endAt, endReason: s.endReason, breaks: s.breaks, segments: segs, workMs, callMs,
    activeMs: workMs, breakMs: sum(['BREAK']), idleMs: sum(['IDLE']), offlineMs: sum(['OFFLINE']), idleCount: segs.filter((x) => x.kind === 'IDLE').length,
    desktop: { activeMs: inp.desktopDay ? s.activeMs : 0, idleMs: inp.desktopDay ? s.idleMs : 0, offlineMs: inp.desktopDay ? s.offlineMs : 0 },
    mobile: { activeMs: len(inter(merge([...ma.app, ...C]), nonBreak)), callMs, sessions: ma.sessions, screens: [...ma.screens.entries()].sort((a, b) => b[1] - a[1]) },
    callIv: C, mobileIv: ma.app,
  };
}

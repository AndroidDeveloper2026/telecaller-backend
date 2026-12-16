import crypto from 'crypto';
import { Setting, User, WorkDay, WorkDevice, WorkMobileEvent, WorkUsage } from '../../models';
import { dayStr } from '../../common/util';
import { toAdmins } from '../../common/socket';
import { hhmm, summarize } from './workpulse.logic';
import { audit, cleanSite, dayBounds, ensureEmployeeCode, getPolicy, shiftDay } from './workpulse.core';

/**
 * Closes workdays the employee forgot to end. The closing timestamp is the last moment the employee was actually observed
 * (never later than the cutoff), so unobserved time is not counted as work. The day stays Present and is flagged "missed End Day".
 */
export async function autoCloseOpenDays(now = Date.now()) {
  const policy = await getPolicy(), today = dayStr(new Date(now)), cut = hhmm(policy.cutoff) ?? 21 * 60;
  const days: any[] = await WorkDay.find({ day: { $gte: shiftDay(today, -3), $lte: today }, $and: [{ 'events.type': 'START_DAY' }, { 'events.type': { $ne: 'END_DAY' } }] }).lean();
  let closed = 0;
  for (const d of days) {
    const past = d.day < today, cutoffTs = dayBounds(d.day).from.getTime() + cut * 60000;
    if (!past && now < cutoffTs) continue;
    const lastEv = Math.max(...d.events.map((e: any) => new Date(e.ts).getTime()));
    const devs: any[] = past ? [] : await WorkDevice.find({ employee: d.employee }).select('lastSeenAt').lean(); // any device (desktop or phone) counts as "seen"
    const seen = Math.max(0, ...devs.map((x) => (x.lastSeenAt ? new Date(x.lastSeenAt).getTime() : 0)));
    const lm: any = await WorkMobileEvent.findOne({ employee: d.employee, day: d.day }).sort({ ts: -1 }).select('ts').lean();
    const observed = Math.max(lastEv, lm ? new Date(lm.ts).getTime() : 0, past ? 0 : Math.min(seen, now));
    const closeTs = Math.max(lastEv, Math.min(cutoffTs, observed)), reason = past ? 'AUTO_NEW_DAY' : 'AUTO_CUTOFF';
    const res = await WorkDay.updateOne({ _id: d._id, 'events.type': { $ne: 'END_DAY' } }, { $push: { events: { id: crypto.randomUUID(), type: 'END_DAY', ts: new Date(closeTs), reason } }, $set: { autoClosed: true, closedAt: new Date(now), closeReason: reason } });
    if (res.modifiedCount) { closed++; const s = summarize(d.events, closeTs); void s; audit(undefined, 'workpulse.auto_close', 'WorkDay', String(d._id), { employee: String(d.employee), day: d.day, reason, recordedEnd: new Date(closeTs).toISOString() }); toAdmins('workpulse.updated', { employeeId: String(d.employee) }); }
  }
  return { checked: days.length, closed };
}

/** Idempotent data migration: gives every monitored person an Employee ID. Safe to run on every start. */
export async function migrateWorkpulse() {
  // Devices: one row per device now (desktop + phone). Drop the old one-device-per-employee unique index and label legacy rows as desktops.
  try { await WorkDevice.collection.dropIndex('employee_1'); console.log('[migrate] WorkPulse: dropped old single-device index'); } catch { /* already gone */ }
  const legacy = await WorkDevice.updateMany({ deviceKey: { $exists: false } }, [{ $set: { deviceKey: { $concat: ['desktop:', { $ifNull: ['$hostname', 'legacy'] }] }, type: 'DESKTOP' } }]);
  if (legacy.modifiedCount) console.log(`[migrate] WorkPulse: legacy desktop devices upgraded: ${legacy.modifiedCount}`);
  await WorkDevice.createIndexes().catch(() => {}); await WorkMobileEvent.createIndexes().catch(() => {});
  const users: any[] = await User.find({ role: { $in: ['EMPLOYEE', 'COORDINATOR', 'STAFF'] }, $or: [{ employeeCode: { $exists: false } }, { employeeCode: null }] }).sort({ createdAt: 1 }).select('_id').lean();
  for (const u of users) await ensureEmployeeCode(u);
  if (users.length) console.log(`[migrate] WorkPulse employee IDs assigned: ${users.length}`);
  // Privacy: earlier versions stored browser page titles as "sites". Reduce them to bare domains and merge duplicates.
  let scrubbed = 0;
  const docs: any[] = await WorkUsage.find({ 'sites.0': { $exists: true } }).select('sites').lean();
  for (const d of docs) {
    const m = new Map<string, any>(); let changed = false;
    for (const s of d.sites) { const n = cleanSite(s.name); if (n !== s.name) changed = true; const p = m.get(n); m.set(n, p ? { ...p, ms: p.ms + s.ms } : { ...s, name: n }); }
    if (changed) { await WorkUsage.updateOne({ _id: d._id }, { $set: { sites: [...m.values()] } }); scrubbed++; }
  }
  if (scrubbed) console.log(`[migrate] WorkPulse website records reduced to domains: ${scrubbed}`);
  await Setting.updateOne({ key: 'workpulseMigratedAt' }, { value: new Date().toISOString() }, { upsert: true });
  return { employeeCodes: users.length, sitesScrubbed: scrubbed, devicesUpgraded: legacy.modifiedCount };
}

let timer: NodeJS.Timeout | null = null;
export function startWorkpulseJobs() {
  if (timer) return; timer = setInterval(() => autoCloseOpenDays().catch((e) => console.error('[workpulse] auto-close failed', e?.message)), 60 * 1000); timer.unref?.();
}

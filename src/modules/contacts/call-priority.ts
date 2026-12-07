import { Contact } from '../../models';
import { oid } from '../../common/util';

/**
 * Calling priority for a telecaller:
 *   1. PENDING - follow-ups whose time has come (or passed). Must be attended first.
 *   2. FRESH   - assigned but never called.
 *   3. OTHER   - retries, future follow-ups, completed.
 * While any PENDING call exists, only PENDING contacts may be called.
 */
export type CallType = 'PENDING' | 'FRESH' | 'OTHER';
export const CALL_TYPES: CallType[] = ['PENDING', 'FRESH', 'OTHER'];

export const pendingFilter = (userId: string, now = new Date()) => ({ assignedTo: oid(userId), status: 'FOLLOW_UP', followUpAt: { $lte: now } });
export const freshFilter = (userId: string) => ({ assignedTo: oid(userId), status: 'ASSIGNED' });

export const callTypeOf = (c: any, now = new Date()): CallType =>
  c.status === 'FOLLOW_UP' && c.followUpAt && new Date(c.followUpAt) <= now ? 'PENDING' : c.status === 'ASSIGNED' ? 'FRESH' : 'OTHER';

/** Counts that drive the popup: pending first, then fresh once pending is cleared. */
export async function callAlerts(userId: string, now = new Date()) {
  const [pending, fresh, due] = await Promise.all([
    Contact.countDocuments(pendingFilter(userId, now)),
    Contact.countDocuments(freshFilter(userId)),
    Contact.findOne({ assignedTo: oid(userId), status: 'FOLLOW_UP', followUpAt: { $gt: now } }).sort({ followUpAt: 1 }).select('followUpAt').lean(),
  ]);
  const mode: 'PENDING' | 'FRESH' | 'NONE' = pending ? 'PENDING' : fresh ? 'FRESH' : 'NONE';
  const first: any = mode === 'PENDING' ? await Contact.findOne(pendingFilter(userId, now)).sort({ priority: 1, followUpAt: 1 }).select('name phone followUpAt').lean()
    : mode === 'FRESH' ? await Contact.findOne(freshFilter(userId)).sort({ priority: 1, createdAt: 1 }).select('name phone').lean() : null;
  return { pending, fresh, mode, next: first ? { _id: first._id, name: first.name, phone: first.phone } : null, nextFollowUpAt: (due as any)?.followUpAt || null, serverTime: now };
}

/** May this contact be called right now? Anything but a due follow-up is blocked while follow-ups are pending. */
export async function canCall(userId: string, contact: any, now = new Date()) {
  const callType = callTypeOf(contact, now); const pending = await Contact.countDocuments(pendingFilter(userId, now));
  if (callType === 'PENDING' || !pending) return { allowed: true, callType, pending };
  return { allowed: false, callType, pending, reason: `Attend your ${pending} pending follow-up call${pending === 1 ? '' : 's'} first` };
}

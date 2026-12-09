import { Contact } from '../../models';
import { oid, startOfDay, startOfNextDay } from '../../common/util';

/**
 * Calling priority for a telecaller, based on WHEN the customer was imported and HOW they were called before.
 * "Today" is the business day (TIMEZONE); a customer's arrival is the day of the import that first listed them.
 *
 *   PENDING  - not completed and carried over:
 *                FOLLOW_UP     a promised follow-up whose time has come
 *                RETRY         called before today without a final outcome (no answer / busy ...)
 *                CARRIED_OVER  assigned from an EARLIER import and never called
 *   FRESH    - assigned today (new customer in today's import) and never called
 *   OTHER    - everything else (retried today, future follow-ups, completed)
 *
 * While any PENDING call exists only PENDING contacts may be called. Customers re-listed in a later import keep
 * their original arrival date, so they never "reset" to fresh.
 */
export type CallType = 'PENDING' | 'FRESH' | 'OTHER';
export const CALL_TYPES: CallType[] = ['PENDING', 'FRESH', 'OTHER'];
export type PendingReason = 'FOLLOW_UP' | 'RETRY' | 'CARRIED_OVER';
export const PENDING_REASONS: PendingReason[] = ['FOLLOW_UP', 'RETRY', 'CARRIED_OVER'];

const arrivedBefore = (d: Date) => [{ importedAt: { $lt: d } }, { importedAt: { $exists: false }, createdAt: { $lt: d } }];
const arrivedOnOrAfter = (d: Date) => [{ importedAt: { $gte: d } }, { importedAt: { $exists: false }, createdAt: { $gte: d } }];

export const pendingFilter = (userId: string, now = new Date()) => {
  const day = startOfDay(now);
  return { assignedTo: oid(userId), $or: [
    { status: 'FOLLOW_UP', followUpAt: { $lte: now } },
    { status: 'IN_PROGRESS', lastCalledAt: { $lt: day } },
    { status: 'ASSIGNED', $or: arrivedBefore(day) },
  ] };
};
export const freshFilter = (userId: string, now = new Date()) => ({ assignedTo: oid(userId), status: 'ASSIGNED', $or: arrivedOnOrAfter(startOfDay(now)) });

/** Same rules as the filters, for a single loaded contact. */
export function pendingReasonOf(c: any, now = new Date()): PendingReason | null {
  const day = startOfDay(now); const arrived = new Date(c.importedAt || c.createdAt || now);
  if (c.status === 'FOLLOW_UP' && c.followUpAt && new Date(c.followUpAt) <= now) return 'FOLLOW_UP';
  if (c.status === 'IN_PROGRESS' && c.lastCalledAt && new Date(c.lastCalledAt) < day) return 'RETRY';
  if (c.status === 'ASSIGNED' && arrived < day) return 'CARRIED_OVER';
  return null;
}
export const callTypeOf = (c: any, now = new Date()): CallType => pendingReasonOf(c, now) ? 'PENDING' : c.status === 'ASSIGNED' ? 'FRESH' : 'OTHER';

/** Aggregation stages: my open work tagged with tier (0 pending, 1 fresh, 2 other) and sub (why it is pending), sorted for calling. */
export const queueStages = (userId: string, now = new Date()): any[] => {
  const day = startOfDay(now); const arrived = { $ifNull: ['$importedAt', '$createdAt'] };
  const follow = { $and: [{ $eq: ['$status', 'FOLLOW_UP'] }, { $eq: [{ $type: '$followUpAt' }, 'date'] }, { $lte: ['$followUpAt', now] }] };
  const retry = { $and: [{ $eq: ['$status', 'IN_PROGRESS'] }, { $eq: [{ $type: '$lastCalledAt' }, 'date'] }, { $lt: ['$lastCalledAt', day] }] };
  const carried = { $and: [{ $eq: ['$status', 'ASSIGNED'] }, { $lt: [arrived, day] }] };
  return [
    { $match: { assignedTo: oid(userId), status: { $in: ['ASSIGNED', 'IN_PROGRESS', 'FOLLOW_UP'] } } },
    { $addFields: {
      tier: { $switch: { branches: [{ case: { $or: [follow, retry, carried] }, then: 0 }, { case: { $eq: ['$status', 'ASSIGNED'] }, then: 1 }], default: 2 } },
      sub: { $switch: { branches: [{ case: follow, then: 0 }, { case: retry, then: 1 }, { case: carried, then: 2 }], default: 3 } },
    } },
    { $sort: { tier: 1, sub: 1, priority: 1, followUpAt: 1, importedAt: 1, createdAt: 1 } },
  ];
};

/** Counts that drive the popup: pending first, then fresh once pending is cleared. */
export async function callAlerts(userId: string, now = new Date()) {
  const [pending, fresh, due, why] = await Promise.all([
    Contact.countDocuments(pendingFilter(userId, now)),
    Contact.countDocuments(freshFilter(userId, now)),
    Contact.findOne({ assignedTo: oid(userId), status: 'FOLLOW_UP', followUpAt: { $gt: now } }).sort({ followUpAt: 1 }).select('followUpAt').lean(),
    Contact.aggregate([...queueStages(userId, now), { $match: { tier: 0 } }, { $group: { _id: '$sub', n: { $sum: 1 } } }]),
  ]);
  const mode: 'PENDING' | 'FRESH' | 'NONE' = pending ? 'PENDING' : fresh ? 'FRESH' : 'NONE';
  const [first]: any[] = mode === 'NONE' ? [] : await Contact.aggregate([...queueStages(userId, now), { $match: { tier: mode === 'PENDING' ? 0 : 1 } }, { $limit: 1 }, { $project: { name: 1, phone: 1, sub: 1 } }]);
  const by = (k: number) => why.find((x: any) => x._id === k)?.n || 0;
  const dayEndsAt = startOfNextDay(now); const nextFollowUpAt = (due as any)?.followUpAt || null;
  return {
    pending, fresh, mode, pendingBy: { followUp: by(0), retry: by(1), carriedOver: by(2) },
    next: first ? { _id: first._id, name: first.name, phone: first.phone, ...(mode === 'PENDING' ? { reason: PENDING_REASONS[first.sub] } : {}) } : null,
    nextFollowUpAt, dayEndsAt, nextChangeAt: nextFollowUpAt && new Date(nextFollowUpAt) < dayEndsAt ? nextFollowUpAt : dayEndsAt, serverTime: now,
  };
}

/** May this contact be called right now? Anything but a pending call is blocked while pending calls exist. */
export async function canCall(userId: string, contact: any, now = new Date()) {
  const callType = callTypeOf(contact, now); const pending = await Contact.countDocuments(pendingFilter(userId, now));
  if (callType === 'PENDING' || !pending) return { allowed: true, callType, pending };
  return { allowed: false, callType, pending, reason: `Attend your ${pending} pending call${pending === 1 ? '' : 's'} first` };
}

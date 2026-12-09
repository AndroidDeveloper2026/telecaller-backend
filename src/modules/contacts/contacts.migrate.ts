import { Contact } from '../../models';
import { phoneKey } from '../../common/util';

/**
 * One-time, idempotent backfill for customers created before import dates / phone keys existed:
 *  - phoneKey   <- last 10 digits of the phone (the identity used to compare imports)
 *  - importedAt <- createdAt (so older customers count as "from a previous import")
 */
export async function migrateContactImports() {
  let n = 0; let ops: any[] = [];
  const flush = async () => { if (ops.length) { await Contact.bulkWrite(ops, { ordered: false }); n += ops.length; ops = []; } };
  const cur = Contact.find({ $or: [{ phoneKey: { $exists: false } }, { importedAt: { $exists: false } }] }).select('phone createdAt phoneKey importedAt').lean().cursor();
  for await (const c of cur as any) {
    const set: any = {}; if (!c.phoneKey) set.phoneKey = phoneKey(c.phone) || String(c.phone); if (!c.importedAt) set.importedAt = c.createdAt || new Date();
    ops.push({ updateOne: { filter: { _id: c._id }, update: { $set: set } } }); if (ops.length >= 500) await flush();
  }
  await flush();
  const dup = await Contact.aggregate([{ $group: { _id: '$phoneKey', n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }, { $count: 'groups' }]);
  if (n) console.log(`[migrate] contacts: ${n} backfilled (phone key + import date)`);
  if (dup[0]?.groups) console.warn(`[migrate] ${dup[0].groups} mobile number(s) exist in more than one record (different formats). Merge them manually - new imports will match the first one found.`);
}

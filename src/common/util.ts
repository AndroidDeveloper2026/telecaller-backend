import { Types } from 'mongoose';
import { z } from 'zod';

export const oid = (id: string) => new Types.ObjectId(id);
export const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
export const pageQuery = z.object({
  page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(20),
  sort: z.string().optional(), order: z.enum(['asc', 'desc']).default('desc'), search: z.string().optional(),
});
export const paging = (q: { page: number; limit: number; sort?: string; order: string }, allowed: string[], fallback = 'createdAt') => {
  const field = q.sort && allowed.includes(q.sort) ? q.sort : fallback;
  return { page: q.page, limit: q.limit, skip: (q.page - 1) * q.limit, sort: { [field]: q.order === 'asc' ? 1 : -1 } as any };
};
export const pageOf = <T>(items: T[], total: number, page: number, limit: number) => ({ items, total, page, limit, pages: Math.ceil(total / limit) || 1 });
export const normalizePhone = (p: unknown): string | null => {
  const raw = String(p ?? '').trim(); const digits = raw.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return (raw.startsWith('+') ? '+' : '') + digits;
};
export const TZ = () => process.env.TIMEZONE || 'Asia/Kolkata';
/** Customers are matched by mobile number. Comparing the last 10 digits makes +91 98765 43210, 098765 43210 and 9876543210 one customer. */
export const phoneKey = (p: unknown): string | null => { const d = String(p ?? '').replace(/\D/g, ''); if (d.length < 7 || d.length > 15) return null; return d.length > 10 ? d.slice(-10) : d; };
export const dayStr = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ() }).format(d);
/** Start (00:00 in the business timezone) of the calendar day containing `d`. Fresh / pending calls roll over at this boundary. */
export function startOfDay(d = new Date()): Date {
  const guess = Date.parse(`${dayStr(d)}T00:00:00Z`);
  const off = (t: number) => { const p = new Intl.DateTimeFormat('en-US', { timeZone: TZ(), hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t)); const g = (k: string) => +p.find((x) => x.type === k)!.value; return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - t; };
  let t = guess - off(guess); t = guess - off(t); return new Date(t);
}
export const startOfNextDay = (d = new Date()): Date => startOfDay(new Date(startOfDay(d).getTime() + 36 * 3600000));

//------- 12.11.2026 -------------
// import { Types } from 'mongoose';
// import { z } from 'zod';

// export const oid = (id: string) => new Types.ObjectId(id);
// export const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// export const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
// export const pageQuery = z.object({
//   page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(20),
//   sort: z.string().optional(), order: z.enum(['asc', 'desc']).default('desc'), search: z.string().optional(),
// });
// export const paging = (q: { page: number; limit: number; sort?: string; order: string }, allowed: string[], fallback = 'createdAt') => {
//   const field = q.sort && allowed.includes(q.sort) ? q.sort : fallback;
//   return { page: q.page, limit: q.limit, skip: (q.page - 1) * q.limit, sort: { [field]: q.order === 'asc' ? 1 : -1 } as any };
// };
// export const pageOf = <T>(items: T[], total: number, page: number, limit: number) => ({ items, total, page, limit, pages: Math.ceil(total / limit) || 1 });
// export const normalizePhone = (p: unknown): string | null => {
//   const raw = String(p ?? '').trim(); const digits = raw.replace(/\D/g, '');
//   if (digits.length < 7 || digits.length > 15) return null;
//   return (raw.startsWith('+') ? '+' : '') + digits;
// };
// export const TZ = () => process.env.TIMEZONE || 'Asia/Kolkata';
// export const dayStr = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ() }).format(d);

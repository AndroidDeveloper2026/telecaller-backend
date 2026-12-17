import { Schema, model } from 'mongoose';
const ObjectId = Schema.Types.ObjectId;

export const PRESENCE = ['AVAILABLE', 'ON_CALL', 'BREAK', 'OFFLINE'];
export const CONTACT_STATUS = ['NEW', 'ASSIGNED', 'IN_PROGRESS', 'FOLLOW_UP', 'COMPLETED'];
export const CALL_STATUS = ['CONNECTED', 'NO_ANSWER', 'BUSY', 'NOT_REACHABLE', 'WRONG_NUMBER'];
/** Business verticals. A telecaller works in exactly one; coordinators and admins cover both. */
/** Department codes and labels: an in-memory copy of the LeadDepartment collection, refreshed in place. */
export const DEPARTMENTS: string[] = ['ADMISSION', 'LOAN'];
export const DEPT_LABEL: Record<string, string> = { ADMISSION: 'Admission', LOAN: 'Loan' };
const isDept = { validator: (v: string) => !v || DEPARTMENTS.includes(v), message: 'Unknown department' };

const user = new Schema({
  name: { type: String, required: true, trim: true }, email: { type: String, required: true, unique: true, lowercase: true, trim: true }, phone: { type: String, trim: true },
  passwordHash: { type: String, required: true, select: false }, role: { type: String, enum: ['ADMIN', 'COORDINATOR', 'EMPLOYEE', 'STAFF'], default: 'EMPLOYEE', index: true }, teamLead: { type: ObjectId, ref: 'User', default: null, index: true },
  departments: { type: [{ type: String, validate: isDept }], default: [], index: true },
  /** Backend staff (role STAFF) belong to a dynamic Department; telecallers/OCs keep `departments`. */
  employeeCode: { type: String, unique: true, sparse: true }, // RAD-0001, shown in WorkPulse (generated lazily / by the migration)
  workDepartment: { type: ObjectId, ref: 'Department', default: null, index: true },
  /** Coordinator who monitors this person in WorkPulse (OC and Backend staff; telecallers also use teamLead). */
  wpCoordinator: { type: ObjectId, ref: 'User', default: null, index: true },
  status: { type: String, enum: ['ACTIVE', 'INACTIVE'], default: 'ACTIVE', index: true }, presence: { type: String, enum: PRESENCE, default: 'OFFLINE' },
  refreshTokenHash: { type: String, select: false },
  refreshSessions: { type: [{ _id: false, h: String, prev: String, prevAt: Number, at: Number }], select: false, default: undefined },
}, { timestamps: true });

const contact = new Schema({
  name: { type: String, required: true, trim: true }, phone: { type: String, required: true, unique: true, trim: true }, email: { type: String, trim: true, lowercase: true },
  company: { type: String, trim: true }, city: { type: String, trim: true }, loanAmount: { type: Number }, leadDate: { type: Date }, extra: { type: Schema.Types.Mixed },
  department: { type: String, validate: isDept, index: true },
  // matching key = last 10 digits of the mobile number; import dates drive Fresh vs Pending calls
  phoneKey: { type: String, index: true }, importedAt: { type: Date, default: Date.now, index: true }, lastImportedAt: Date, importCount: { type: Number, default: 0 },
  status: { type: String, enum: CONTACT_STATUS, default: 'NEW', index: true }, priority: { type: Number, enum: [1, 2, 3], default: 2 }, // 1 high, 2 medium, 3 low
  assignedTo: { type: ObjectId, ref: 'User', index: true, default: null }, assignedAt: Date, callCount: { type: Number, default: 0 },
  lastCalledAt: Date, lastDisposition: String, lastNote: String, followUpAt: { type: Date, index: true }, createdBy: { type: ObjectId, ref: 'User' },
}, { timestamps: true });
contact.index({ assignedTo: 1, status: 1, priority: 1 });
contact.index({ department: 1, assignedTo: 1 });
contact.pre('validate', function (next) { // keep the matching key in step with the phone on every create/save
  if (this.phone && (this.isNew || this.isModified('phone'))) { const d = String(this.phone).replace(/\D/g, ''); this.phoneKey = d.length > 10 ? d.slice(-10) : d; }
  next();
});

const assignment = new Schema({
  contact: { type: ObjectId, ref: 'Contact', required: true, index: true }, employee: { type: ObjectId, ref: 'User', required: true, index: true },
  assignedBy: { type: ObjectId, ref: 'User', required: true }, status: { type: String, enum: ['ACTIVE', 'COMPLETED', 'REASSIGNED'], default: 'ACTIVE', index: true },
}, { timestamps: { createdAt: 'assignedAt', updatedAt: true } });

const callLog = new Schema({
  contact: { type: ObjectId, ref: 'Contact', required: true, index: true }, employee: { type: ObjectId, ref: 'User', required: true, index: true },
  startTime: { type: Date, required: true, index: true }, endTime: Date, duration: { type: Number, default: 0, min: 0 },
  callStatus: { type: String, enum: CALL_STATUS, default: 'CONNECTED', index: true }, disposition: { type: String, required: true, index: true },
  notes: { type: String, trim: true, maxlength: 2000 }, followUpAt: Date, durationSource: { type: String, enum: ['MANUAL', 'DEVICE'], default: 'MANUAL' },
  clientId: { type: String, unique: true, sparse: true }, // offline idempotency key
}, { timestamps: true });
callLog.index({ employee: 1, startTime: -1 });

const setting = new Schema({ key: { type: String, required: true, unique: true }, value: Schema.Types.Mixed }, { timestamps: true });
const notification = new Schema({ user: { type: ObjectId, ref: 'User', required: true, index: true }, title: { type: String, required: true }, message: String, type: { type: String, default: 'INFO' }, read: { type: Boolean, default: false, index: true } }, { timestamps: { createdAt: true, updatedAt: false } });
const audit = new Schema({ actor: { type: ObjectId, ref: 'User', index: true }, action: { type: String, required: true }, entity: String, entityId: String, meta: Schema.Types.Mixed }, { timestamps: { createdAt: true, updatedAt: false } });

// ---- WorkPulse (desktop work monitoring) ----
export const WP_EVENTS = ['START_DAY', 'TAKE_BREAK', 'END_BREAK', 'END_DAY', 'IDLE_START', 'IDLE_END', 'OFFLINE_START', 'OFFLINE_END'];
export const WP_CATEGORIES = ['productive', 'neutral', 'unproductive'];
/** One document per employee per day. Raw events are the source of truth; durations are derived on read. */
const workDay = new Schema({
  employee: { type: ObjectId, ref: 'User', required: true, index: true }, day: { type: String, required: true }, // YYYY-MM-DD in the business timezone
  events: { type: [{ _id: false, id: { type: String, required: true }, type: { type: String, enum: WP_EVENTS, required: true }, ts: { type: Date, required: true }, reason: String, source: { type: String, enum: ['DESKTOP', 'MOBILE'], default: 'DESKTOP' }, deviceKey: String }], default: [] },
  autoClosed: { type: Boolean, default: false }, closedAt: Date, closeReason: String, // set when the system (not the employee) ended the day
}, { timestamps: true });
workDay.index({ employee: 1, day: 1 }, { unique: true });
workDay.index({ day: 1 });
/** Cumulative application / website usage reported by the desktop app for one employee-day. */
const workUsage = new Schema({
  employee: { type: ObjectId, ref: 'User', required: true }, day: { type: String, required: true },
  apps: { type: [{ _id: false, name: String, category: { type: String, enum: WP_CATEGORIES, default: 'neutral' }, ms: { type: Number, default: 0 }, lastAt: Date }], default: [] },
  sites: { type: [{ _id: false, name: String, ms: { type: Number, default: 0 }, lastAt: Date }], default: [] },
}, { timestamps: true });
workUsage.index({ employee: 1, day: 1 }, { unique: true });
workUsage.index({ day: 1 });
/** One row per registered device (desktop PC or phone) of an employee. lastSeenAt is the heartbeat, lastSyncAt the last successful data upload. */
const workDevice = new Schema({
  employee: { type: ObjectId, ref: 'User', required: true, index: true }, deviceKey: { type: String, required: true }, type: { type: String, enum: ['DESKTOP', 'MOBILE'], default: 'DESKTOP' },
  hostname: String, platform: String, version: String, model: String, lastSeenAt: { type: Date, index: true }, lastSyncAt: Date, firstSeenAt: Date, lastIp: String,
  appState: { type: String, enum: ['FOREGROUND', 'BACKGROUND'], default: undefined }, current: { name: String, since: Date, at: Date },
}, { timestamps: true });
workDevice.index({ employee: 1, deviceKey: 1 }, { unique: true });
/** Mobile app activity: foreground/background, interaction pulses (screen name only) and call markers. No call audio, numbers or messages. */
const workMobileEvent = new Schema({
  employee: { type: ObjectId, ref: 'User', required: true }, id: { type: String, required: true }, day: { type: String, required: true }, deviceKey: String,
  type: { type: String, enum: ['APP_FOREGROUND', 'APP_BACKGROUND', 'ACTIVITY', 'CALL_START', 'CALL_END'], required: true }, ts: { type: Date, required: true }, screen: { type: String, maxlength: 40 },
}, { timestamps: { createdAt: true, updatedAt: false } });
workMobileEvent.index({ employee: 1, id: 1 }, { unique: true }); workMobileEvent.index({ employee: 1, day: 1, ts: 1 });

/** Dynamic backend departments (Loan, Admission, HR, Accounts, ...). Created by admins, never hardcoded. */
const department = new Schema({
  name: { type: String, required: true, trim: true, maxlength: 60 }, key: { type: String, required: true, unique: true }, // key = lower-cased name, enforces unique names
  active: { type: Boolean, default: true, index: true }, coordinators: { type: [{ type: ObjectId, ref: 'User' }], default: [] }, createdBy: { type: ObjectId, ref: 'User' },
}, { timestamps: true });
/** Admin overrides for how an application / website is classified. Applied at read time so history is re-classified consistently. */
const wpRule = new Schema({
  kind: { type: String, enum: ['app', 'site'], required: true }, match: { type: String, required: true, lowercase: true, trim: true, maxlength: 160 },
  category: { type: String, enum: WP_CATEGORIES, required: true }, createdBy: { type: ObjectId, ref: 'User' },
}, { timestamps: true });
wpRule.index({ kind: 1, match: 1 }, { unique: true });
/** Small application icons uploaded by desktops, shared by app name. */
const wpIcon = new Schema({ name: { type: String, required: true, unique: true }, icon: { type: String, required: true, maxlength: 20000 } }, { timestamps: true });
const leadDepartment = new Schema({ code: { type: String, required: true, unique: true }, name: { type: String, required: true, trim: true, maxlength: 40 }, active: { type: Boolean, default: true }, createdBy: { type: ObjectId, ref: 'User' } }, { timestamps: true });
export const LeadDepartment = model<any>('LeadDepartment', leadDepartment);
export const User = model<any>('User', user);
export const Contact = model<any>('Contact', contact);
export const Assignment = model<any>('Assignment', assignment);
export const CallLog = model<any>('CallLog', callLog);
export const Setting = model<any>('Setting', setting);
export const Notification = model<any>('Notification', notification);
export const AuditLog = model<any>('AuditLog', audit);
export const WorkDay = model<any>('WorkDay', workDay);
export const WorkUsage = model<any>('WorkUsage', workUsage);
export const WorkDevice = model<any>('WorkDevice', workDevice);
export const Department = model<any>('Department', department);
export const WpRule = model<any>('WpRule', wpRule);
export const WpIcon = model<any>('WpIcon', wpIcon);
export const WorkMobileEvent = model<any>('WorkMobileEvent', workMobileEvent);


//------ 19-11-2026 ------------------
// import { Schema, model } from 'mongoose';
// const ObjectId = Schema.Types.ObjectId;

// export const PRESENCE = ['AVAILABLE', 'ON_CALL', 'BREAK', 'OFFLINE'];
// export const CONTACT_STATUS = ['NEW', 'ASSIGNED', 'IN_PROGRESS', 'FOLLOW_UP', 'COMPLETED'];
// export const CALL_STATUS = ['CONNECTED', 'NO_ANSWER', 'BUSY', 'NOT_REACHABLE', 'WRONG_NUMBER'];

// const user = new Schema({
//   name: { type: String, required: true, trim: true }, email: { type: String, required: true, unique: true, lowercase: true, trim: true }, phone: { type: String, trim: true },
//   passwordHash: { type: String, required: true, select: false }, role: { type: String, enum: ['ADMIN', 'COORDINATOR', 'EMPLOYEE'], default: 'EMPLOYEE', index: true }, teamLead: { type: ObjectId, ref: 'User', default: null, index: true },
//   status: { type: String, enum: ['ACTIVE', 'INACTIVE'], default: 'ACTIVE', index: true }, presence: { type: String, enum: PRESENCE, default: 'OFFLINE' },
//   refreshTokenHash: { type: String, select: false },
// }, { timestamps: true });

// const contact = new Schema({
//   name: { type: String, required: true, trim: true }, phone: { type: String, required: true, unique: true, trim: true }, email: { type: String, trim: true, lowercase: true },
//   company: { type: String, trim: true }, city: { type: String, trim: true }, extra: { type: Schema.Types.Mixed },
//   status: { type: String, enum: CONTACT_STATUS, default: 'NEW', index: true }, priority: { type: Number, enum: [1, 2, 3], default: 2 }, // 1 high, 2 medium, 3 low
//   assignedTo: { type: ObjectId, ref: 'User', index: true, default: null }, assignedAt: Date, callCount: { type: Number, default: 0 },
//   lastCalledAt: Date, lastDisposition: String, lastNote: String, followUpAt: { type: Date, index: true }, createdBy: { type: ObjectId, ref: 'User' },
// }, { timestamps: true });
// contact.index({ assignedTo: 1, status: 1, priority: 1 });

// const assignment = new Schema({
//   contact: { type: ObjectId, ref: 'Contact', required: true, index: true }, employee: { type: ObjectId, ref: 'User', required: true, index: true },
//   assignedBy: { type: ObjectId, ref: 'User', required: true }, status: { type: String, enum: ['ACTIVE', 'COMPLETED', 'REASSIGNED'], default: 'ACTIVE', index: true },
// }, { timestamps: { createdAt: 'assignedAt', updatedAt: true } });

// const callLog = new Schema({
//   contact: { type: ObjectId, ref: 'Contact', required: true, index: true }, employee: { type: ObjectId, ref: 'User', required: true, index: true },
//   startTime: { type: Date, required: true, index: true }, endTime: Date, duration: { type: Number, default: 0, min: 0 },
//   callStatus: { type: String, enum: CALL_STATUS, default: 'CONNECTED', index: true }, disposition: { type: String, required: true, index: true },
//   notes: { type: String, trim: true, maxlength: 2000 }, followUpAt: Date, durationSource: { type: String, enum: ['MANUAL', 'DEVICE'], default: 'MANUAL' },
//   clientId: { type: String, unique: true, sparse: true }, // offline idempotency key
// }, { timestamps: true });
// callLog.index({ employee: 1, startTime: -1 });

// const setting = new Schema({ key: { type: String, required: true, unique: true }, value: Schema.Types.Mixed }, { timestamps: true });
// const notification = new Schema({ user: { type: ObjectId, ref: 'User', required: true, index: true }, title: { type: String, required: true }, message: String, type: { type: String, default: 'INFO' }, read: { type: Boolean, default: false, index: true } }, { timestamps: { createdAt: true, updatedAt: false } });
// const audit = new Schema({ actor: { type: ObjectId, ref: 'User', index: true }, action: { type: String, required: true }, entity: String, entityId: String, meta: Schema.Types.Mixed }, { timestamps: { createdAt: true, updatedAt: false } });

// export const User = model<any>('User', user);
// export const Contact = model<any>('Contact', contact);
// export const Assignment = model<any>('Assignment', assignment);
// export const CallLog = model<any>('CallLog', callLog);
// export const Setting = model<any>('Setting', setting);
// export const Notification = model<any>('Notification', notification);
// export const AuditLog = model<any>('AuditLog', audit);


import PluginNotificationManagerServer from '@nocobase/plugin-notification-manager';
import type { Application } from '@nocobase/server';
import {
  CONSENT_KEYS,
  ConsentKey,
  Enums,
  bookingPrice,
  consentChanges,
  generateCode,
  generateReference,
  generateToken,
  hashSecret,
  isValidEmail,
  isValidIdempotencyKey,
  isWellFormedToken,
  normalizeEmail,
  onlineAvailability,
  parseCustomerInput,
  phoneKey,
  priceSummary,
  profileUpdates,
  sameHash,
  technicianName,
  sealSecret,
  openSecret,
  totalCents,
} from './core';
import { LOOKUP_REPLY, contactMatches, normalizeReference, parseContact } from './lookup';
import { BookingMailer } from './mailer';

/**
 * Public online booking (customers have no CRM account). Every action here is reached through the dedicated
 * `publicBooking` resource only; nothing opens the CRM collections to anonymous users. Inputs are re-validated
 * on the server: prices, durations, technician eligibility and availability are always recomputed.
 */

export class BookingError extends Error {
  constructor(public code: string, message: string, public status = 400, public fields?: Record<string, string>) {
    super(message);
    this.name = 'BookingError';
  }
}

export const IN_APP_CHANNEL = 'online-booking-in-app';
const CONSENT_TEXT_VERSION = 'online-booking-2026-11';
const CODE_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;
const NOT_AVAILABLE = "We couldn't complete this booking online. Please call us and we'll be happy to help.";
const SKIN_CATEGORY = /(facial|face|skin|wax|brow|lash|make ?up|peel|body|sculpt|derma|microneedl|hydra)/i;

type Session = { customerId: string };
type OnlineOptions = {
  businessName: string;
  businessPhone: string;
  businessEmail: string;
  businessAddress: string;
  policyText: string;
  sendConfirmationEmail: boolean;
  appointmentLink: string; // e.g. /admin/<page>/view/<popup>/filterbytk/{id}
};

const plain = (row: any) => (row?.get ? row.get({ plain: true }) : row);
const money = (n: number) => `$${n.toFixed(2)}`;
const escapeHtml = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

export class BookingService {
  readonly mailer: BookingMailer;

  constructor(private readonly app: Application) {
    this.mailer = new BookingMailer(app);
  }

  private get db(): any {
    return this.app.db;
  }

  private repo(name: string) {
    return this.db.getRepository(name);
  }

  private get secret() {
    return process.env.APP_KEY || undefined;
  }

  /** The CRM's payment service (plugin-crm), or null when payments aren't available. */
  private payments(): any {
    return (this.app as any).bwPayments || null;
  }

  /** Payment options for a selection, computed on the server from the catalog prices. */
  private async paymentQuote(selection: any) {
    const svc = this.payments();
    const cents = totalCents(selection.lines);
    if (!svc) return { online: false, options: [{ key: 'studio', label: cents === 0 ? 'Nothing to pay' : 'Pay at the studio', dueTodayCents: 0, remainingCents: cents ?? 0 }], policyText: '', currency: 'usd', priceUnknown: cents === null };
    return svc.quote(cents);
  }

  private availability(transaction?: any): any {
    const engine = (this.app as any).appointmentAvailability;
    if (!engine?.service) throw new BookingError('unavailable', 'Online booking is temporarily unavailable. Please try again later.', 503);
    return engine.service(transaction);
  }

  baseUrl(): string {
    const port = process.env.APP_PORT || 13000;
    return (process.env.BOOKING_PUBLIC_BASE_URL || process.env.APP_PUBLIC_URL || `http://localhost:${port}`).trim().replace(/\/+$/, '');
  }

  // ------------------------------------------------------------------ configuration

  private async settingsRow() {
    return plain(await this.repo('onlineBookingSettings').findOne({ sort: ['id'] })) || {};
  }

  async onlineOptions(): Promise<OnlineOptions> {
    const o = await this.settingsRow();
    const text = (v: unknown, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    return {
      businessName: text(o.businessName, 120) || 'BeautyWithin',
      businessPhone: text(o.businessPhone, 40),
      businessEmail: text(o.businessEmail, 120),
      businessAddress: text(o.businessAddress, 300),
      policyText: text(o.policyText, 4000),
      sendConfirmationEmail: o.sendConfirmationEmail !== false,
      appointmentLink: text(o.appointmentLink, 300) || '/admin',
    };
  }

  /** The Customers collection's own option lists: the form accepts exactly these values. */
  enums(): Enums {
    const values = (field: string) => {
      const f = this.db.getCollection('customers')?.getField(field);
      const list = f?.options?.uiSchema?.enum;
      return Array.isArray(list) ? list.map((e: any) => String(e.value)) : [];
    };
    return { referralSource: values('referralSource'), skinProfile: values('skinProfile'), skinSensitivities: values('skinSensitivities') };
  }

  private enumLabels(field: string) {
    const list = this.db.getCollection('customers')?.getField(field)?.options?.uiSchema?.enum;
    return Array.isArray(list) ? list.map((e: any) => ({ value: String(e.value), label: String(e.label ?? e.value) })) : [];
  }

  /** Opaque technician id for the public page (internal staff ids are not exposed). */
  private techKey(staffId: unknown) {
    return `t_${hashSecret(`staff:${staffId}`, this.secret).slice(0, 20)}`;
  }

  /** Business hours from System settings (shared with the CRM) + the online-booking limits from the settings row. */
  async rules() {
    const engine = (this.app as any).appointmentAvailability;
    const [system, row] = await Promise.all([this.repo('systemSettings').findOne({}), this.settingsRow()]);
    const hours = (plain(system)?.options || {}).bwBusinessHours || {};
    const online: any = {};
    for (const key of ['minNoticeMinutes', 'maxAdvanceDays', 'bufferMinutes', 'intervalMinutes']) if (row[key] !== null && row[key] !== undefined) online[key] = row[key];
    if (!engine?.readBookingRules) throw new BookingError('unavailable', 'Online booking is temporarily unavailable. Please try again later.', 503);
    return engine.readBookingRules({ bwBusinessHours: hours, bwOnlineBooking: online });
  }

  private async businessToday() {
    const rules = await this.rules();
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: rules.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    return { rules, today: parts };
  }

  // ------------------------------------------------------------------ verified sessions

  async session(token: unknown): Promise<Session | null> {
    if (!isWellFormedToken(token)) return null;
    const row = await this.repo('onlineBookingVerifications').findOne({ filter: { sessionHash: hashSecret(token, this.secret) } });
    const v = plain(row);
    if (!v || !v.customerId || !v.sessionExpiresAt || new Date(v.sessionExpiresAt).getTime() < Date.now()) return null;
    return { customerId: String(v.customerId) };
  }

  private async requireSession(token: unknown): Promise<Session | null> {
    if (token === undefined || token === null || token === '') return null;
    const session = await this.session(token);
    if (!session) throw new BookingError('session_expired', 'Your verification has expired. Please verify your email again, or continue as a new customer.', 401);
    return session;
  }

  /** Services included in the customer's active memberships (membershipBenefits). */
  private async membershipServiceIds(customerId?: string | null): Promise<Set<string>> {
    if (!customerId) return new Set();
    const today = new Date().toISOString().slice(0, 10);
    const memberships = (await this.repo('customerMemberships').find({ filter: { customerId, status: 'active' }, fields: ['membershipId', 'startDate', 'endDate'] })).map(plain)
      .filter((m: any) => (!m.startDate || String(m.startDate).slice(0, 10) <= today) && (!m.endDate || String(m.endDate).slice(0, 10) >= today));
    if (!memberships.length) return new Set();
    const benefits = await this.repo('membershipBenefits').find({ filter: { membershipId: { $in: memberships.map((m: any) => m.membershipId) } }, fields: ['serviceId'] });
    return new Set(benefits.map((b: any) => String(plain(b).serviceId)).filter((id: string) => id && id !== 'null'));
  }

  // ------------------------------------------------------------------ catalog

  async catalog(sessionToken?: unknown) {
    const session = await this.requireSession(sessionToken);
    const [{ rules }, options, eligible] = await Promise.all([this.businessToday(), this.onlineOptions(), this.membershipServiceIds(session?.customerId)]);
    const categories = (await this.repo('serviceCategories').find({ sort: ['name'] })).map(plain).filter((c: any) => c.active !== false);
    const categoryName = new Map(categories.map((c: any) => [String(c.id), c.name]));
    const services = (await this.repo('services').find({
      filter: { active: true },
      fields: ['id', 'name', 'description', 'price', 'packagePrice', 'packageSessions', 'durationMinutes', 'serviceType', 'serviceCategoryId', 'availableDays', 'availableFrom', 'availableUntil', 'active'],
      appends: ['listedInCategories'],
      sort: ['name'],
    })).map(plain);
    const performed = await this.performedServiceIds();
    const list: any[] = [];
    for (const s of services) {
      let mode = onlineAvailability(s, eligible);
      if ((mode === 'bookable' || mode === 'membership') && !performed.has(String(s.id))) mode = 'call';
      if (mode === 'hidden') continue;
      const categoryIds = [s.serviceCategoryId, ...((s.listedInCategories || []).map((c: any) => c.id))].filter((id) => id != null).map(String);
      const names = categoryIds.map((id) => categoryName.get(id) || '').join(' ');
      list.push({
        id: String(s.id),
        name: s.name,
        description: s.description || '',
        categoryId: s.serviceCategoryId != null ? String(s.serviceCategoryId) : null,
        categoryIds: [...new Set(categoryIds)],
        durationMinutes: Number(s.durationMinutes) || null,
        price: mode === 'membership' ? null : (s.price === null || s.price === undefined ? null : Number(s.price)),
        // Display only: shown when there is no regular price (packages). Booking always uses the regular price.
        packagePrice: s.packagePrice === null || s.packagePrice === undefined || s.packagePrice === '' ? null : Number(s.packagePrice),
        packageSessions: s.packageSessions ? Number(s.packageSessions) : null,
        serviceType: s.serviceType || 'service',
        mode, // bookable | membership | call
        skinRelevant: SKIN_CATEGORY.test(`${names} ${s.name}`),
        promo: s.serviceType === 'promotion' || (s.availableDays || []).length || s.availableFrom || s.availableUntil
          ? { days: s.availableDays || [], from: s.availableFrom ? String(s.availableFrom).slice(0, 10) : null, until: s.availableUntil ? String(s.availableUntil).slice(0, 10) : null }
          : null,
      });
    }
    const used = new Set(list.flatMap((s) => s.categoryIds));
    return {
      business: {
        name: options.businessName, phone: options.businessPhone, email: options.businessEmail, address: options.businessAddress,
        timeZone: rules.timeZone, open: rules.open, close: rules.close, intervalMinutes: rules.intervalMinutes,
        minNoticeMinutes: rules.minNoticeMinutes, maxAdvanceDays: rules.maxAdvanceDays,
        policyText: options.policyText, policyRequiresAck: !!options.policyText,
      },
      fieldOptions: { referralSource: this.enumLabels('referralSource'), skinProfile: this.enumLabels('skinProfile'), skinSensitivities: this.enumLabels('skinSensitivities') },
      categories: categories.filter((c: any) => used.has(String(c.id))).map((c: any) => ({ id: String(c.id), name: c.name })),
      services: list,
      verified: !!session,
    };
  }

  /** Services at least one active technician performs (staff ↔ services). Others can't be booked online. */
  private async performedServiceIds(): Promise<Set<string>> {
    const active = (await this.repo('staff').find({ fields: ['id', 'active'] })).map(plain).filter((s: any) => ['active', true].includes(s.active)).map((s: any) => s.id);
    if (!active.length) return new Set();
    const links = await this.repo('staffServices').find({ filter: { staffId: { $in: active } }, fields: ['serviceId'] });
    return new Set(links.map((l: any) => String(plain(l).serviceId)));
  }

  /** The selected services, re-read from the database. Refuses anything that cannot be booked online. */
  private async selectedServices(serviceIds: unknown, customerId?: string | null) {
    if (!Array.isArray(serviceIds) || !serviceIds.length || serviceIds.length > 10) throw new BookingError('services', 'Choose between 1 and 10 services.');
    const ids = [...new Set(serviceIds.map(String))];
    if (ids.some((id) => !/^\d{1,20}$/.test(id))) throw new BookingError('services', 'Choose services from the list.');
    const eligible = await this.membershipServiceIds(customerId);
    const rows = (await this.repo('services').find({ filter: { id: { $in: ids } }, fields: ['id', 'name', 'price', 'packagePrice', 'packageSessions', 'durationMinutes', 'serviceType', 'active', 'availableDays', 'availableFrom', 'availableUntil'] })).map(plain);
    if (rows.length !== ids.length) throw new BookingError('services', 'A selected service is no longer available. Please review your selection.', 409);
    const services = ids.map((id) => rows.find((r: any) => String(r.id) === id));
    const performed = await this.performedServiceIds();
    for (const s of services) {
      const mode = performed.has(String(s.id)) ? onlineAvailability(s, eligible) : 'call';
      if (mode !== 'bookable' && mode !== 'membership') throw new BookingError('services', `${s.name} can't be booked online. Please call us to book it.`, 409);
      s.mode = mode;
    }
    const durationMinutes = services.reduce((sum: number, s: any) => sum + Number(s.durationMinutes), 0);
    // A package is booked as its first session, at the package price (a package total, not a per-session price).
    const lines = services.map((s: any) => ({
      id: String(s.id), name: s.name, durationMinutes: Number(s.durationMinutes),
      price: s.mode === 'membership' ? null : bookingPrice(s), included: s.mode === 'membership',
      packageSessions: s.serviceType === 'package' && s.packageSessions ? Number(s.packageSessions) : null,
    }));
    return { ids, services, durationMinutes, lines, ...priceSummary(lines) };
  }

  // ------------------------------------------------------------------ technicians and availability

  async options(input: { serviceIds: unknown; sessionToken?: unknown }) {
    const session = await this.requireSession(input.sessionToken);
    const selection = await this.selectedServices(input.serviceIds, session?.customerId);
    const engine = this.availability();
    const staff = await engine.qualifiedStaff(selection.ids);
    let blocking: string[] = [];
    if (!staff.length && selection.ids.length > 1) {
      // Which services cannot be combined: find a service no technician who does the first one also performs.
      const perService = await Promise.all(selection.ids.map(async (id: string) => (await engine.qualifiedStaff([id])).map((s: any) => String(s.id))));
      const none = selection.services.filter((_: any, i: number) => !perService[i].length).map((s: any) => s.name);
      blocking = none.length ? none : selection.services.map((s: any) => s.name);
    } else if (!staff.length) {
      blocking = selection.services.map((s: any) => s.name);
    }
    return {
      services: selection.lines,
      durationMinutes: selection.durationMinutes,
      estimatedTotal: selection.total,
      includedCount: selection.includedCount,
      technicians: staff.map((s: any) => ({ id: this.techKey(s.id), name: technicianName(s) })),
      combinable: staff.length > 0,
      payment: await this.paymentQuote(selection),
      message: staff.length
        ? null
        : selection.ids.length > 1
          ? `No single technician performs all of these services together (${blocking.join(', ')}). Please book them as separate appointments, or remove a service.`
          : `${blocking.join(', ')} can't be booked online right now. Please call us to book.`,
    };
  }

  private async staffFor(selectionIds: string[], technicianId: unknown) {
    const staff = await this.availability().qualifiedStaff(selectionIds);
    if (technicianId === undefined || technicianId === null || technicianId === '' || technicianId === 'any') return staff;
    const match = staff.find((s: any) => this.techKey(s.id) === String(technicianId));
    if (!match) throw new BookingError('technician', 'The selected technician is not available for these services. Please choose another technician.', 409);
    return [match];
  }

  async dates(input: { serviceIds: unknown; technicianId?: unknown; month?: unknown; sessionToken?: unknown }) {
    const session = await this.requireSession(input.sessionToken);
    const selection = await this.selectedServices(input.serviceIds, session?.customerId);
    const staff = await this.staffFor(selection.ids, input.technicianId);
    const { rules } = await this.businessToday();
    const month = typeof input.month === 'string' && /^\d{4}-\d{2}$/.test(input.month) ? input.month : new Date().toISOString().slice(0, 7);
    const [y, m] = month.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const availability = staff.length
      ? await this.availability().bookingAvailability({ serviceIds: selection.ids, staffIds: staff.map((s: any) => s.id), durationMinutes: selection.durationMinutes, from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}`, rules })
      : {};
    return { month, timeZone: rules.timeZone, dates: Object.keys(availability).sort() };
  }

  async slots(input: { serviceIds: unknown; technicianId?: unknown; date?: unknown; sessionToken?: unknown }) {
    const session = await this.requireSession(input.sessionToken);
    if (typeof input.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new BookingError('date', 'Choose a date.');
    const selection = await this.selectedServices(input.serviceIds, session?.customerId);
    const staff = await this.staffFor(selection.ids, input.technicianId);
    const { rules } = await this.businessToday();
    const availability = staff.length
      ? await this.availability().bookingAvailability({ serviceIds: selection.ids, staffIds: staff.map((s: any) => s.id), durationMinutes: selection.durationMinutes, from: input.date, to: input.date, rules })
      : {};
    // Which technicians are free is not disclosed: only the start and end of each bookable time.
    return { date: input.date, timeZone: rules.timeZone, slots: (availability[input.date] || []).map((s: any) => ({ startTime: s.startTime, endTime: s.endTime })) };
  }

  // ------------------------------------------------------------------ returning customers

  private emailHash(email: string) {
    return hashSecret(`email:${email}`, this.secret);
  }

  /** Customers whose email equals `email` after normalisation (stored emails are normalised by a CRM workflow). */
  private async customersByEmail(email: string) {
    const rows = (await this.repo('customers').find({ filter: { email: { $includes: email } }, limit: 20 })).map(plain);
    return rows.filter((c: any) => normalizeEmail(c.email) === email);
  }

  /** Always answers the same way, whether or not the email belongs to a customer (no enumeration). */
  async sendCode(rawEmail: unknown) {
    const email = normalizeEmail(rawEmail);
    if (!isValidEmail(email)) throw new BookingError('email', 'Enter a valid email address.', 400, { email: 'Enter a valid email address.' });
    const generic = { sent: true, message: 'If this email belongs to a BeautyWithin customer, we sent a 6-digit code to it. The code is valid for 10 minutes.' };
    const matches = await this.customersByEmail(email as string);
    if (matches.length !== 1 || matches[0].status === 'blocked') return generic;
    const code = generateCode();
    const verifications = this.repo('onlineBookingVerifications');
    await verifications.create({ values: { emailHash: this.emailHash(email as string), customerId: matches[0].id, codeHash: hashSecret(`code:${code}`, this.secret), expiresAt: new Date(Date.now() + CODE_TTL_MS), attempts: 0 } });
    const options = await this.onlineOptions();
    const name = escapeHtml(matches[0].firstName || 'there');
    try {
      await this.mailer.send({
        to: email as string,
        subject: `Your ${options.businessName} verification code`,
        text: `Hi ${matches[0].firstName || 'there'},\n\nYour verification code is ${code}. It is valid for 10 minutes.\n\nIf you did not request it, you can ignore this email.\n\n${options.businessName}`,
        html: `<p>Hi ${name},</p><p>Your verification code is <strong style="font-size:20px;letter-spacing:3px">${code}</strong>. It is valid for 10 minutes.</p><p>If you did not request it, you can ignore this email.</p><p>${escapeHtml(options.businessName)}</p>`,
        messageId: `<verify-${Date.now()}-${Math.random().toString(36).slice(2)}@online-booking>`,
        entityRef: `verify-${Date.now()}`,
      });
    } catch (error) {
      this.app.logger.warn('online-booking: verification email failed', { error: error instanceof Error ? error.message : 'unknown error' });
    }
    return generic;
  }

  async verifyCode(rawEmail: unknown, rawCode: unknown) {
    const email = normalizeEmail(rawEmail);
    const code = String(rawCode ?? '').trim();
    const invalid = new BookingError('code', 'That code is not valid or has expired. Check the latest email or request a new code.', 400, { code: 'Invalid or expired code.' });
    if (!isValidEmail(email) || !/^\d{6}$/.test(code)) throw invalid;
    const repo = this.repo('onlineBookingVerifications');
    const row = await repo.findOne({ filter: { emailHash: this.emailHash(email as string), verifiedAt: null, expiresAt: { $gt: new Date() } }, sort: ['-createdAt'] });
    const v = plain(row);
    if (!v || Number(v.attempts) >= MAX_CODE_ATTEMPTS) throw invalid;
    if (!sameHash(v.codeHash, hashSecret(`code:${code}`, this.secret))) {
      await repo.update({ filterByTk: v.id, values: { attempts: Number(v.attempts || 0) + 1 } });
      throw invalid;
    }
    const customer = plain(await this.repo('customers').findOne({ filterByTk: v.customerId }));
    if (!customer || customer.status === 'blocked' || normalizeEmail(customer.email) !== email) throw invalid;
    const token = generateToken();
    await repo.update({ filterByTk: v.id, values: { verifiedAt: new Date(), codeHash: null, sessionHash: hashSecret(token, this.secret), sessionExpiresAt: new Date(Date.now() + SESSION_TTL_MS) } });
    return { sessionToken: token, expiresInMinutes: SESSION_TTL_MS / 60000, profile: this.profileOf(customer) };
  }

  private profileOf(c: any) {
    const consents: Record<string, boolean> = {};
    for (const key of CONSENT_KEYS) consents[key] = c[key] === true;
    return {
      firstName: c.firstName || '', lastName: c.lastName || '', email: c.email || '', phone: c.phone || '', address: c.address || '',
      dateOfBirth: c.dateOfBirth ? String(c.dateOfBirth).slice(0, 10) : '',
      referralSource: c.referralSource || '', skinProfile: c.skinProfile || '', skinProfileOther: c.skinProfileOther || '',
      skinSensitivities: Array.isArray(c.skinSensitivities) ? c.skinSensitivities : [], skinSensitivitiesOther: c.skinSensitivitiesOther || '',
      consents, referralLocked: !!c.referralSource,
    };
  }

  // ------------------------------------------------------------------ booking

  async book(payload: any) {
    const p = payload && typeof payload === 'object' ? payload : {};
    if (!isValidIdempotencyKey(p.idempotencyKey)) throw new BookingError('request', 'Please reload the page and try again.');
    // Bots: a hidden field people never fill in.
    if (p.website) throw new BookingError('request', NOT_AVAILABLE, 400);
    const existing = plain(await this.repo('onlineBookings').findOne({ filter: { idempotencyKey: p.idempotencyKey } }));
    if (existing) return this.replay(existing);

    const session = await this.requireSession(p.sessionToken);
    const { rules, today } = await this.businessToday();
    const parsed = parseCustomerInput(p.customer, this.enums(), today);
    if (Object.keys(parsed.errors).length) throw new BookingError('validation', 'Please check the highlighted fields.', 400, parsed.errors);
    const options = await this.onlineOptions();
    if (options.policyText && p.policyAccepted !== true) throw new BookingError('policy', 'Please confirm that you have read the booking policy.', 400, { policy: 'Required.' });
    const notes = typeof p.notes === 'string' ? p.notes.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, 1000) : '';

    // Who is booking: a verified session decides; otherwise the email (unique per customer in this CRM).
    let customer: any = null;
    let match: 'new' | 'verified' | 'email_match' | 'possible_duplicate' = 'new';
    if (session) {
      customer = plain(await this.repo('customers').findOne({ filterByTk: session.customerId }));
      if (!customer) throw new BookingError('session_expired', 'Your verification has expired. Please verify again.', 401);
      match = 'verified';
    } else {
      const byEmail = await this.customersByEmail(parsed.values.email);
      if (byEmail.length === 1) {
        customer = byEmail[0];
        match = 'email_match';
      } else if (byEmail.length === 0) {
        const key = phoneKey(parsed.values.phone);
        const samePhone = key.length === 10
          ? (await this.repo('customers').find({ filter: { phone: { $includes: key.slice(-4) } }, fields: ['id', 'phone'], limit: 50 })).map(plain).filter((c: any) => phoneKey(c.phone) === key)
          : [];
        if (samePhone.length) match = 'possible_duplicate';
      } else {
        match = 'possible_duplicate';
      }
    }
    if (customer?.status === 'blocked') throw new BookingError('unavailable', NOT_AVAILABLE, 409);

    const selection = await this.selectedServices(p.serviceIds, match === 'verified' ? String(customer.id) : null);
    // Payment choice: only an option the current policy offers for this (server-computed) total.
    const paymentOption = ['full', 'deposit', 'studio'].includes(p.paymentOption) ? p.paymentOption : 'studio';
    const quote = await this.paymentQuote(selection);
    const chosen = quote.options.find((o: any) => o.key === paymentOption);
    if (!chosen) throw new BookingError('payment_option', 'That payment option is not available. Please choose another.', 409);
    const payOnline = paymentOption !== 'studio' && chosen.dueTodayCents > 0;
    const startTime = new Date(String(p.startTime || ''));
    if (Number.isNaN(startTime.getTime())) throw new BookingError('time', 'Choose an appointment time.');
    let candidates = await this.staffFor(selection.ids, p.technicianId);
    if (!candidates.length) throw new BookingError('technician', 'No technician can perform all of these services together. Please book them separately.', 409);
    if (candidates.length > 1) {
      // "Any available technician": only those free at this time, the least busy that day first.
      const date = new Intl.DateTimeFormat('en-CA', { timeZone: rules.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(startTime);
      const day = await this.availability().bookingAvailability({ serviceIds: selection.ids, staffIds: candidates.map((s: any) => s.id), durationMinutes: selection.durationMinutes, from: date, to: date, rules });
      const free = new Set(((day[date] || []).find((s: any) => new Date(s.startTime).getTime() === startTime.getTime())?.staffIds || []).map(String));
      candidates = candidates.filter((s: any) => free.has(String(s.id)));
      const load = await Promise.all(candidates.map((s: any) => this.repo('appointments').count({ filter: { staffId: s.id, appointmentDate: date, status: { $notIn: ['cancelled', 'noShow'] } } })));
      candidates = candidates.map((s: any, i: number) => ({ s, n: load[i] })).sort((a: any, b: any) => a.n - b.n).map((x: any) => x.s);
      if (!candidates.length) throw new BookingError('slot_taken', 'Sorry, this time was just booked. Please choose another time.', 409);
    }

    let lastError: unknown = null;
    for (const staff of candidates) {
      try {
        const result = await this.createBooking({ p, parsed, session, customer, match, selection, staff, startTime, notes, rules, payOnline });
        if (payOnline) {
          // The appointment is held for the customer while they pay; confirmation and reminders follow the payment.
          const payment = await this.startBookingCheckout(result.bookingId, paymentOption, p.idempotencyKey);
          return { ...result.response, awaitingPayment: true, payment };
        }
        this.afterBooking(result.bookingId, result.manageToken).catch((error) => this.app.logger.warn('online-booking: follow-up failed', { error: error instanceof Error ? error.message : 'unknown error' }));
        return result.response;
      } catch (error: any) {
        if (error?.name === 'SequelizeUniqueConstraintError') {
          const again = plain(await this.repo('onlineBookings').findOne({ filter: { idempotencyKey: p.idempotencyKey } }));
          if (again) return this.confirmation(again, null, true);
        }
        if (error?.name === 'AvailabilityError') {
          lastError = error;
          continue;
        }
        throw error;
      }
    }
    this.app.logger.info('online-booking: slot no longer available', { reason: lastError instanceof Error ? lastError.message : 'unknown' });
    throw new BookingError('slot_taken', 'Sorry, this time is no longer available. Please choose another time.', 409);
  }

  private async createBooking(ctx: any) {
    const { p, parsed, customer, match, selection, staff, startTime, notes, rules, payOnline } = ctx;
    const reference = await this.uniqueReference();
    const manageToken = generateToken();
    const transaction = await this.db.sequelize.transaction();
    try {
      const engine = this.availability(transaction);
      // Serialise every booking for this technician (same lock order as the CRM's own scheduling checks).
      await engine.lockStaff([staff.id]);
      const slot = await engine.assertBookingSlot({ staffId: staff.id, startTime, durationMinutes: selection.durationMinutes, serviceIds: selection.ids, rules });

      // Customer
      let customerId: any;
      let consentTarget: any = null;
      let submittedDetails: any = null;
      if (match === 'verified') {
        customerId = customer.id;
        const updates = profileUpdates(customer, parsed.values);
        if (updates.email) {
          const taken = (await this.customersByEmail(updates.email)).some((c: any) => String(c.id) !== String(customerId));
          if (taken) throw new BookingError('validation', 'Please check the highlighted fields.', 400, { email: 'This email is already used by another customer record. Please call us to update it.' });
        }
        if (Object.keys(updates).length) await this.repo('customers').update({ filterByTk: customerId, values: updates, transaction });
        consentTarget = { ...customer, ...updates };
      } else if (match === 'email_match') {
        // Not verified: book for the existing customer but change nothing on their record.
        customerId = customer.id;
        submittedDetails = { ...parsed.values, consents: parsed.consents };
      } else {
        const created = await this.repo('customers').create({
          values: { ...parsed.values, status: 'active' }, // same default as customers added at the front desk
          transaction,
        });
        customerId = created.get('id');
        consentTarget = { ...parsed.values, id: customerId };
      }

      // Appointment and its service lines (with price and duration snapshots)
      const appointment = await this.repo('appointments').create({
        values: {
          customerId, staffId: staff.id, startTime: slot.startTime, endTime: slot.endTime, status: 'scheduled', category: 'session',
          notes: notes || null, externalSource: 'online-booking', externalId: reference,
        },
        transaction,
      });
      const appointmentId = appointment.get('id');
      for (const line of selection.lines) {
        await this.repo('appointmentServices').create({
          values: { appointmentId, serviceId: line.id, priceAtBooking: line.price, durationAtBooking: line.durationMinutes },
          transaction,
        });
      }

      const booking = await this.repo('onlineBookings').create({
        values: {
          reference, idempotencyKey: p.idempotencyKey, appointmentId, customerId, staffId: staff.id, customerMatch: match,
          submittedDetails, manageTokenHash: hashSecret(manageToken, this.secret),
          manageTokenExpiresAt: new Date(slot.endTime.getTime() + 30 * 24 * 3600 * 1000),
          status: payOnline ? 'awaiting_payment' : 'booked', policyAcknowledged: p.policyAccepted === true,
          // Pay-online bookings: the management token is kept encrypted until the confirmation email is sent.
          pendingManageToken: payOnline ? sealSecret(manageToken, this.secret) : null,
        },
        transaction,
      });

      // Consent: through the CRM's consent history (the "apply to customer" workflow sets the flags and times).
      if (consentTarget) await this.recordConsent(consentTarget, parsed.consents, reference, transaction);

      // Appointment reminders: the CRM's own reminder rows, sent by the "Process appointment reminders" workflow.
      // Email reminders only for customers who agreed to reminder emails (as recorded or as just chosen).
      const wantsReminders = match === 'email_match'
        ? customer.emailTransactionalOptIn === true
        : parsed.consents.emailTransactionalOptIn !== undefined ? parsed.consents.emailTransactionalOptIn === true : (consentTarget || {}).emailTransactionalOptIn === true;
      if (wantsReminders && !payOnline) await this.scheduleReminders(appointmentId, customerId, slot.startTime, transaction);

      await transaction.commit();
      // An unverified visitor who typed an existing customer's email sees only what they typed, and gets no
      // management link on screen (the link goes to the customer's own inbox).
      const response = await this.confirmation(plain(booking), match === 'email_match' ? null : manageToken);
      return { bookingId: booking.get('id'), manageToken, response };
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  /** One pending reminder per enabled interval that is still in the future (never in the past, never twice). */
  private async scheduleReminders(appointmentId: any, customerId: any, start: Date, transaction: any) {
    const settings = plain(await this.repo('appointmentReminderSettings').findOne({ sort: ['id'], transaction }));
    if (!settings || settings.enabled === false) return;
    const intervals: string[] = Array.isArray(settings.enabledIntervals) ? settings.enabledIntervals : [];
    const existing = new Set((await this.repo('appointmentReminders').find({ filter: { appointmentId }, fields: ['intervalKey'], transaction })).map((r: any) => plain(r).intervalKey));
    for (const key of intervals) {
      const hours = Number(String(key).replace(/h$/, ''));
      if (!Number.isFinite(hours) || hours <= 0 || existing.has(key)) continue;
      const when = new Date(start.getTime() - hours * 3600 * 1000);
      if (when.getTime() <= Date.now() + 60 * 1000) continue;
      await this.repo('appointmentReminders').create({ values: { appointmentId, customerId, intervalKey: key, scheduledFor: when, status: 'pending' }, transaction });
    }
  }

  // ------------------------------------------------------------------ online payment (plugin-crm payment service)

  private async replay(existing: any) {
    const base = await this.confirmation(existing, null, true);
    if (existing.status !== 'awaiting_payment') return base;
    const attempt = plain(await this.repo('paymentAttempts').findOne({ filter: { onlineBookingId: existing.id, status: 'open' }, sort: ['-createdAt'] }));
    return { ...base, awaitingPayment: true, payment: attempt ? { checkoutUrl: attempt.checkoutUrl, amountCents: Number(attempt.amountCents), expiresAt: attempt.expiresAt } : null };
  }

  /** Starts Stripe Checkout for a held booking; on failure the hold is released and nothing is booked. */
  private async startBookingCheckout(bookingId: any, option: 'full' | 'deposit', idempotencyKey: string) {
    const svc = this.payments();
    const booking = plain(await this.repo('onlineBookings').findOne({ filterByTk: bookingId }));
    try {
      if (!svc) throw new BookingError('payment_unavailable', 'Online payment is not available right now. Please choose to pay at the studio.', 409);
      // Recomputed from the appointment's own price snapshots (the authoritative total).
      const total = await svc.appointmentTotalCents(booking.appointmentId);
      const quote = await svc.quote(total);
      const chosen = quote.options.find((o: any) => o.key === option);
      if (!chosen || chosen.dueTodayCents <= 0) throw new BookingError('payment_option', 'That payment option is not available. Please choose another.', 409);
      const customer = plain(await this.repo('customers').findOne({ filterByTk: booking.customerId, fields: ['email'] }));
      const checkout = await svc.startCheckout({
        appointmentId: booking.appointmentId, customerId: booking.customerId, onlineBookingId: booking.id,
        purpose: option === 'full' ? 'appointment_full' : 'appointment_deposit', source: 'online_booking', amountCents: chosen.dueTodayCents, holdsAppointment: true,
        description: `${option === 'deposit' ? 'Deposit – ' : ''}BeautyWithin appointment ${booking.reference}`, customerEmail: customer?.email || null,
        successPath: `/booking/paid?ref=${encodeURIComponent(booking.reference)}`, cancelPath: `/booking/paid?ref=${encodeURIComponent(booking.reference)}&cancelled=1`,
        idempotencyKey: `booking-${idempotencyKey}`,
      });
      return { checkoutUrl: checkout.url, amountCents: chosen.dueTodayCents, remainingCents: chosen.remainingCents, expiresAt: checkout.expiresAt, option };
    } catch (error: any) {
      // Release the hold: the time is not booked without payment.
      const transaction: any = await this.db.sequelize.transaction();
      try {
        transaction.__bwAppointmentChange = { source: 'online_payment', actorLabel: 'Online payment', reason: 'Online payment could not be started' };
        await this.repo('appointments').update({ filterByTk: booking.appointmentId, values: { status: 'cancelled' }, transaction });
        await this.db.getModel('onlineBookings').update({ status: 'payment_failed' }, { where: { id: booking.id }, transaction });
        await transaction.commit();
      } catch {
        await transaction.rollback();
      }
      throw error instanceof BookingError ? error : new BookingError('payment_unavailable', error?.message || 'We could not start the online payment. Your time was not booked; please try again or choose to pay at the studio.', 502);
    }
  }

  /** Payment confirmed (verified by the payment service): reminders, confirmation email and staff notices. */
  async onPaymentConfirmed(onlineBookingId: any) {
    const booking = plain(await this.repo('onlineBookings').findOne({ filterByTk: onlineBookingId }));
    if (!booking) return;
    const token = openSecret(booking.pendingManageToken, this.secret);
    const appointment = plain(await this.repo('appointments').findOne({ filterByTk: booking.appointmentId, fields: ['id', 'startTime', 'status'] }));
    const customer = plain(await this.repo('customers').findOne({ filterByTk: booking.customerId, fields: ['id', 'emailTransactionalOptIn'] }));
    if (appointment && appointment.status !== 'cancelled' && customer?.emailTransactionalOptIn === true) {
      await this.scheduleReminders(appointment.id, customer.id, new Date(appointment.startTime), undefined);
    }
    await this.afterBooking(booking.id, token || '');
    await this.db.getModel('onlineBookings').update({ pendingManageToken: null }, { where: { id: booking.id } });
  }

  /** What the customer may see about their booking's payments (their own booking only). */
  private async publicPayment(booking: any) {
    const svc = this.payments();
    if (!svc || !booking.appointmentId) return null;
    try {
      const { summary, rows, totalKnown } = await svc.appointmentSummary(booking.appointmentId);
      const attempt = plain(await this.repo('paymentAttempts').findOne({ filter: { onlineBookingId: booking.id }, sort: ['-createdAt'] }));
      return {
        totalKnown, ...summary,
        payments: rows.filter((r: any) => r.status === 'paid' || r.status === 'refunded').map((r: any) => ({
          amount: Number(r.amount), status: r.status, at: r.paymentDate || r.createdAt, method: r.paymentMethod === 'onlineCard' ? 'Card (online)' : r.paymentMethod === 'cash' ? 'Cash' : 'Payment', receiptUrl: r.receiptUrl || null,
        })),
        attempt: attempt ? { status: attempt.status, amountCents: Number(attempt.amountCents), expiresAt: attempt.expiresAt, exception: attempt.status === 'exception' } : null,
      };
    } catch {
      return null;
    }
  }

  /** Booking-page payment status (after returning from Stripe, or on the manage page). Read only. */
  async paymentStatus(token: unknown) {
    const booking = await this.bookingByToken(token);
    const detail = await this.bookingDetail(booking);
    return { reference: booking.reference, bookingStatus: booking.status, appointmentStatus: detail.status, startTime: detail.startTime, timeZone: detail.timeZone, payment: await this.publicPayment(booking) };
  }

  /** Back to the open Stripe page while the hold is still valid. */
  async retryPayment(token: unknown) {
    const booking = await this.bookingByToken(token);
    if (booking.status !== 'awaiting_payment') throw new BookingError('not_awaiting', 'This booking is not waiting for a payment.', 409);
    const attempt = plain(await this.repo('paymentAttempts').findOne({ filter: { onlineBookingId: booking.id, status: 'open' }, sort: ['-createdAt'] }));
    if (!attempt?.checkoutUrl || new Date(attempt.expiresAt).getTime() <= Date.now()) {
      throw new BookingError('expired', 'The time held for your payment has ended. Please book again.', 409);
    }
    return { checkoutUrl: attempt.checkoutUrl, expiresAt: attempt.expiresAt };
  }

  /** Switch a held booking to "pay at the studio" (when the policy allows it). */
  async payAtStudio(token: unknown) {
    const booking = await this.bookingByToken(token);
    if (booking.status !== 'awaiting_payment') return this.paymentStatus(token);
    const svc = this.payments();
    const settings = svc ? await svc.settings() : null;
    if (!settings?.allowPayAtStudio) throw new BookingError('payment_option', 'Paying at the studio is not available for this booking.', 409);
    const attempts = (await this.repo('paymentAttempts').find({ filter: { onlineBookingId: booking.id, status: { $in: ['created', 'open'] } } })).map(plain);
    for (const a of attempts) await svc.cancelAttempt(a, 'customer chose to pay at the studio');
    const fresh = plain(await this.repo('onlineBookings').findOne({ filterByTk: booking.id }));
    const appointment = plain(await this.repo('appointments').findOne({ filterByTk: booking.appointmentId, fields: ['status'] }));
    if (fresh.status === 'awaiting_payment') {
      if (!appointment || appointment.status === 'cancelled') throw new BookingError('expired', 'The time held for your booking has ended. Please book again.', 409);
      const [won] = await this.db.getModel('onlineBookings').update({ status: 'booked' }, { where: { id: booking.id, status: 'awaiting_payment' } });
      if (won) await this.onPaymentConfirmed(booking.id);
    }
    return this.paymentStatus(token);
  }

  private async uniqueReference() {
    for (let i = 0; i < 8; i += 1) {
      const ref = generateReference();
      if (!(await this.repo('onlineBookings').findOne({ filter: { reference: ref }, fields: ['id'] }))) return ref;
    }
    throw new BookingError('unavailable', 'Please try again.', 503);
  }

  private async recordConsent(customer: any, requested: Partial<Record<ConsentKey, boolean>>, reference: string, transaction: any) {
    const changes = consentChanges(customer, requested);
    if (!changes.length) return;
    const suppressions = (await this.repo('communication_suppressions').find({ filter: { customerId: customer.id, active: { $ne: false } }, transaction })).map(plain);
    for (const change of changes) {
      if (change.action === 'granted') {
        // Same rules as the "Consent history: validate new events" workflow.
        if (change.channel === 'email' && !isValidEmail(normalizeEmail(customer.email))) continue;
        if (change.channel === 'sms' && String(customer.phone || '').replace(/\D/g, '').length < 7) continue;
        if (suppressions.some((s: any) => (s.channel === change.channel || s.channel === 'all') && (s.purpose === change.purpose || s.purpose === 'all'))) continue;
      }
      await this.repo('communication_consent_events').create({
        values: {
          customerId: customer.id, channel: change.channel, purpose: change.purpose, action: change.action,
          consentSource: 'form', consentTextVersion: CONSENT_TEXT_VERSION, evidenceReference: `online-booking:${reference}`,
          recordedByLabel: 'Online booking page', notes: 'Recorded from the public booking page.',
        },
        transaction,
      });
    }
  }

  /** Sanitised confirmation: no internal ids; the management token only in the first response. */
  private async confirmation(booking: any, manageToken: string | null, replay = false) {
    const detail = await this.bookingDetail(booking);
    if (booking.customerMatch === 'email_match') {
      const typed = booking.submittedDetails || {};
      detail.customerName = [typed.firstName, typed.lastName].filter(Boolean).join(' ');
    }
    return { ...detail, manageUrl: manageToken ? `${this.baseUrl()}/booking/manage#t=${manageToken}` : null, alreadyBooked: replay };
  }

  private async bookingDetail(booking: any) {
    const [appointment, lines, { rules }, options] = await Promise.all([
      this.repo('appointments').findOne({ filterByTk: booking.appointmentId, fields: ['id', 'startTime', 'endTime', 'status', 'staffId', 'customerId'] }),
      this.repo('appointmentServices').find({ filter: { appointmentId: booking.appointmentId }, appends: ['service'] }),
      this.businessToday(),
      this.onlineOptions(),
    ]);
    const a = plain(appointment) || {};
    const [staff, customer] = await Promise.all([
      a.staffId ? this.repo('staff').findOne({ filterByTk: a.staffId, fields: ['firstName', 'lastName'] }) : null,
      a.customerId ? this.repo('customers').findOne({ filterByTk: a.customerId, fields: ['firstName', 'lastName'] }) : null,
    ]);
    const services = lines.map(plain).map((l: any) => ({
      name: l.service?.name || 'Service',
      durationMinutes: Number(l.durationAtBooking) || Number(l.service?.durationMinutes) || null,
      price: l.priceAtBooking === null || l.priceAtBooking === undefined ? null : Number(l.priceAtBooking),
      included: (l.service?.serviceType || '') === 'membership',
      packageSessions: (l.service?.serviceType || '') === 'package' && l.service?.packageSessions ? Number(l.service.packageSessions) : null,
    }));
    const totals = priceSummary(services);
    const c = plain(customer) || {};
    return {
      reference: booking.reference,
      status: a.status || 'scheduled',
      startTime: a.startTime ? new Date(a.startTime).toISOString() : null,
      endTime: a.endTime ? new Date(a.endTime).toISOString() : null,
      timeZone: rules.timeZone,
      durationMinutes: services.reduce((s: number, l: any) => s + (l.durationMinutes || 0), 0),
      services,
      estimatedTotal: totals.total,
      includedCount: totals.includedCount,
      technician: staff ? technicianName(plain(staff)) : null,
      customerName: [c.firstName, c.lastName].filter(Boolean).join(' '),
      business: { name: options.businessName, phone: options.businessPhone, email: options.businessEmail, address: options.businessAddress },
      changeRequested: booking.status === 'changeRequested',
    };
  }

  // ------------------------------------------------------------------ after booking: notifications and email

  private formatWhen(iso: string | null, timeZone: string) {
    if (!iso) return '';
    return new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(iso));
  }

  private async ensureInAppChannel(): Promise<string | null> {
    const repo = this.repo('notificationChannels');
    if (!repo) return null;
    const existing = await repo.findOne({ filter: { notificationType: 'in-app-message' }, sort: ['createdAt'] });
    if (existing) return String(existing.get('name'));
    await repo.create({ values: { name: IN_APP_CHANNEL, title: 'In-app messages', notificationType: 'in-app-message', options: {}, description: 'CRM notifications' } });
    return IN_APP_CHANNEL;
  }

  /** Admin, Manager and Receptionist users (never Staff or Member). */
  private async frontDeskUserIds(): Promise<number[]> {
    const rows = await this.repo('rolesUsers').find({ filter: { roleName: { $in: ['admin', 'manager', 'receptionist'] } } });
    const ids: number[] = rows.map((r: any) => Number(r.get('userId'))).filter((id: number) => Number.isFinite(id));
    return [...new Set(ids)];
  }

  private async notify(userIds: number[], title: string, content: string, url: string, key: string) {
    if (!userIds.length) return;
    const channelName = await this.ensureInAppChannel();
    const manager: any = this.app.pm.get(PluginNotificationManagerServer as any);
    if (!channelName || !manager?.send) return;
    await manager.send({ channelName, triggerFrom: 'online-booking', message: { title, content, options: { url, bookingKey: key } }, receivers: { type: 'userId', value: userIds } });
  }

  /** Internal notifications and the confirmation email; each happens once per booking (compare-and-set). */
  async afterBooking(bookingId: any, manageToken: string) {
    const model = this.db.getModel('onlineBookings');
    const booking = plain(await this.repo('onlineBookings').findOne({ filterByTk: bookingId }));
    if (!booking) return;
    const detail = await this.bookingDetail(booking);
    const options = await this.onlineOptions();
    const url = options.appointmentLink.replace('{id}', encodeURIComponent(String(booking.appointmentId)));
    const when = this.formatWhen(detail.startTime, detail.timeZone);
    const serviceNames = detail.services.map((s: any) => s.name).join(', ');

    const [won] = await model.update({ notifiedAt: new Date() }, { where: { id: booking.id, notifiedAt: null } });
    if (won) {
      const flag = booking.customerMatch === 'email_match'
        ? ' Booked without email verification for an existing customer: the details typed on the form are saved with the online booking and were not applied to the customer record.'
        : booking.customerMatch === 'possible_duplicate' ? ' Possible duplicate customer (same phone number or email as another record): please review.' : '';
      await this.notify(
        await this.frontDeskUserIds(),
        'New Online Appointment',
        `A customer has booked a new appointment through the BeautyWithin booking page. ${detail.customerName} · ${serviceNames} · ${when} · Technician: ${detail.technician || 'Unassigned'} · Ref ${detail.reference}.${flag}`,
        url,
        `booking:${booking.id}`,
      );
      // The technician, when they have a CRM account: no prices, revenue or payment details.
      const staff = booking.staffId ? plain(await this.repo('staff').findOne({ filterByTk: booking.staffId, fields: ['userId'] })) : null;
      if (staff?.userId) {
        await this.notify([Number(staff.userId)], 'New appointment booked online', `${detail.customerName} booked ${serviceNames} with you on ${when}. Ref ${detail.reference}.`, url, `booking-staff:${booking.id}`);
      }
    }

    if (!options.sendConfirmationEmail) return;
    const customer = plain(await this.repo('customers').findOne({ filterByTk: booking.customerId, fields: ['id', 'email', 'firstName'] }));
    const to = normalizeEmail(customer?.email);
    if (!isValidEmail(to)) return;
    const suppressed = await this.repo('communication_suppressions').findOne({ filter: { customerId: customer.id, active: { $ne: false }, channel: { $in: ['email', 'all'] }, purpose: { $in: ['transactional', 'all'] } } });
    if (suppressed) return;
    const [claimed] = await model.update({ confirmationSentAt: new Date() }, { where: { id: booking.id, confirmationSentAt: null } });
    if (!claimed) return;
    try {
      // The same management link as on the confirmation screen (the token is only held in memory; the database has its hash).
      const manageUrl = `${this.baseUrl()}/booking/manage#t=${manageToken}`;
      const mail = this.confirmationEmail(detail, customer.firstName, manageUrl, options, when, await this.publicPayment(booking));
      await this.mailer.send({ to: to as string, ...mail, messageId: `<${detail.reference}@online-booking>`, entityRef: detail.reference, attachments: [{ filename: 'appointment.ics', content: this.ics(detail, options), contentType: 'text/calendar' }] });
    } catch (error) {
      await model.update({ confirmationError: error instanceof Error ? error.message.slice(0, 500) : 'Email failed' }, { where: { id: booking.id } });
    }
  }

  private confirmationEmail(detail: any, firstName: string, manageUrl: string, options: OnlineOptions, when: string, pay?: any) {
    const payNote = pay && pay.netCents > 0
      ? `Paid online: ${money(pay.netCents / 100)}. ${pay.outstandingCents > 0 ? `Remaining balance, payable at the salon: ${money(pay.outstandingCents / 100)}.` : 'Paid in full.'}`
      : 'Prices are estimates; payment is taken at the salon.';
    const rows = detail.services.map((s: any) => `${s.name} — ${s.durationMinutes} min — ${s.included ? 'Included in membership' : s.price === null ? 'Price on request' : money(s.price)}${s.packageSessions ? ` (package of ${s.packageSessions} sessions; this is session 1)` : ''}`);
    const total = `${money(detail.estimatedTotal)}${detail.includedCount ? ` + ${detail.includedCount} membership-included service(s)` : ''}`;
    const contact = [options.businessPhone, options.businessEmail, options.businessAddress].filter(Boolean).join(' · ');
    const text = [
      `Hi ${firstName || 'there'},`, '', `Your appointment is booked. Reference: ${detail.reference}`, '',
      `When: ${when}`, `Technician: ${detail.technician || 'To be assigned'}`, `Duration: ${detail.durationMinutes} minutes`, '', ...rows, `Estimated total: ${total}`, '',
      payNote, '', `View your booking or ask to cancel or reschedule: ${manageUrl}`,
      ...(options.policyText ? ['', options.policyText] : []), ...(contact ? ['', contact] : []), '', options.businessName,
    ].join('\n');
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#2b1d1a;max-width:560px">
<p>Hi ${escapeHtml(firstName || 'there')},</p><p>Your appointment is booked. Reference: <strong>${escapeHtml(detail.reference)}</strong></p>
<p><strong>When:</strong> ${escapeHtml(when)}<br><strong>Technician:</strong> ${escapeHtml(detail.technician || 'To be assigned')}<br><strong>Duration:</strong> ${detail.durationMinutes} minutes</p>
<ul>${rows.map((r: string) => `<li>${escapeHtml(r)}</li>`).join('')}</ul><p><strong>Estimated total:</strong> ${escapeHtml(total)}<br><small>${escapeHtml(payNote)}</small></p>
<p><a href="${escapeHtml(manageUrl)}" style="background:#8a4b3c;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">View your booking</a></p>
${options.policyText ? `<p style="font-size:13px;color:#5c4a45">${escapeHtml(options.policyText)}</p>` : ''}${contact ? `<p style="font-size:13px">${escapeHtml(contact)}</p>` : ''}<p>${escapeHtml(options.businessName)}</p></div>`;
    return { subject: `Your ${options.businessName} appointment is booked (${detail.reference})`, text, html };
  }

  ics(detail: any, options: OnlineOptions) {
    const stamp = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const esc = (s: string) => s.replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\n/g, '\\n');
    return [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//BeautyWithin//Online booking//EN', 'METHOD:PUBLISH', 'BEGIN:VEVENT',
      `UID:${detail.reference}@beautywithin`, `DTSTAMP:${stamp(new Date().toISOString())}`, `DTSTART:${stamp(detail.startTime)}`, `DTEND:${stamp(detail.endTime)}`,
      `SUMMARY:${esc(`${options.businessName}: ${detail.services.map((s: any) => s.name).join(', ')}`)}`,
      `DESCRIPTION:${esc(`Booking reference ${detail.reference}${detail.technician ? ` with ${detail.technician}` : ''}`)}`,
      ...(options.businessAddress ? [`LOCATION:${esc(options.businessAddress)}`] : []), 'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n');
  }

  // ------------------------------------------------------------------ booking management link

  private async bookingByToken(token: unknown) {
    const invalid = new BookingError('invalid_link', 'This link is not valid or has expired. Please contact us for help with your booking.', 404);
    if (!isWellFormedToken(token)) throw invalid;
    const row = plain(await this.repo('onlineBookings').findOne({ filter: { manageTokenHash: hashSecret(token, this.secret) } }));
    if (!row || !row.manageTokenExpiresAt || new Date(row.manageTokenExpiresAt).getTime() < Date.now()) throw invalid;
    return row;
  }

  /** Hours before the start after which customers must call instead of changing online (default 24). */
  private async cutoffHours() {
    const n = Number((await this.settingsRow()).changeCutoffHours);
    return Number.isInteger(n) && n >= 0 ? n : 24;
  }

  private async changeWindow(detail: any) {
    const cutoff = await this.cutoffHours();
    const start = detail.startTime ? new Date(detail.startTime).getTime() : 0;
    const active = ['scheduled', 'confirmed'].includes(detail.status);
    const upcoming = start > Date.now();
    return { cutoff, active, upcoming, open: active && start - Date.now() >= cutoff * 3600 * 1000 };
  }

  private closedError(cutoff: number, phone: string) {
    return new BookingError('closed', `Online changes close ${cutoff} hours before the appointment. Please call us${phone ? ` at ${phone}` : ''} to cancel or reschedule.`, 409);
  }

  /**
   * "Manage My Appointment" on the welcome page. The customer gives the booking reference and the email or phone
   * used for the booking. The reply is always the same (nothing about the booking is revealed, and it doesn't say
   * whether anything matched). When reference and contact match an online booking that can still be managed, a new
   * management link is emailed to the address on the customer record, never to an address typed in the form.
   * The new link replaces the previous one (only one link hash is stored per booking).
   */
  async requestManageLink(input: { reference?: unknown; contact?: unknown }) {
    const reference = normalizeReference(input?.reference);
    const contact = parseContact(input?.contact);
    if (!reference || !contact) {
      throw new BookingError('invalid', 'Enter your booking reference (for example BW-7KQ4MZ) and the email or phone number you booked with.', 422, {
        ...(reference ? {} : { reference: 'Enter the reference from your confirmation, e.g. BW-7KQ4MZ.' }),
        ...(contact ? {} : { contact: 'Enter the email address or phone number you booked with.' }),
      });
    }
    // Done after replying, so the response time doesn't reveal whether anything matched.
    setTimeout(() => {
      this.sendManageLink(reference, contact).catch((error) => this.app.logger.warn('online-booking: manage-link request failed', { error: error instanceof Error ? error.message : 'unknown error' }));
    }, 0);
    return LOOKUP_REPLY;
  }

  private async sendManageLink(reference: string, contact: ReturnType<typeof parseContact> & object) {
    const booking = plain(await this.repo('onlineBookings').findOne({ filter: { reference } }));
    if (!booking?.appointmentId) return;
    const customer = plain(await this.repo('customers').findOne({ filterByTk: booking.customerId, fields: ['id', 'email', 'phone', 'firstName', 'status'] }));
    if (!customer || customer.status === 'blocked' || !contactMatches(contact, customer)) return;
    const to = normalizeEmail(customer.email);
    if (!isValidEmail(to)) return;
    const appointment = plain(await this.repo('appointments').findOne({ filterByTk: booking.appointmentId, fields: ['id', 'endTime', 'status'] }));
    if (!appointment || new Date(appointment.endTime).getTime() < Date.now() - 24 * 3600 * 1000) return;
    const suppressed = await this.repo('communication_suppressions').findOne({ filter: { customerId: customer.id, active: { $ne: false }, channel: { $in: ['email', 'all'] }, purpose: { $in: ['transactional', 'all'] } } });
    if (suppressed) return;
    const token = generateToken();
    const options = await this.onlineOptions();
    const detail = await this.bookingDetail(booking);
    const when = detail.startTime ? this.formatWhen(detail.startTime, detail.timeZone) : '';
    const manageUrl = `${this.baseUrl()}/booking/manage#t=${token}`;
    const first = customer.firstName || 'there';
    const lines = [
      `Hi ${first},`, '', `Here is a new link to view, reschedule or cancel your appointment ${reference}${when ? ` on ${when}` : ''}:`, manageUrl, '',
      'Links sent earlier for this booking no longer work.', "If you didn't ask for this, you can ignore this email.",
    ];
    const contactLine = [options.businessPhone, options.businessEmail, options.businessAddress].filter(Boolean).join(' · ');
    const text = [...lines, ...(contactLine ? ['', contactLine] : []), '', options.businessName].join('\n');
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#2b1d1a;max-width:560px"><p>Hi ${escapeHtml(first)},</p><p>Here is a new link to view, reschedule or cancel your appointment <strong>${escapeHtml(reference)}</strong>${when ? ` on ${escapeHtml(when)}` : ''}.</p>
<p><a href="${escapeHtml(manageUrl)}" style="background:#8a4b3c;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">Manage my appointment</a></p>
<p style="font-size:13px;color:#5c4a45">Links sent earlier for this booking no longer work. If you didn't ask for this, you can ignore this email.</p>${contactLine ? `<p style="font-size:13px">${escapeHtml(contactLine)}</p>` : ''}<p>${escapeHtml(options.businessName)}</p></div>`;
    // Email first, then switch the stored hash: a failed email never leaves the customer without a working link.
    await this.mailer.send({ to: to as string, subject: `Manage your ${options.businessName} appointment (${reference})`, text, html, messageId: `<${reference}.${Date.now()}@online-booking>`, entityRef: reference });
    const expires = new Date(Math.max(new Date(appointment.endTime).getTime() + 30 * 24 * 3600 * 1000, Date.now() + 24 * 3600 * 1000));
    await this.db.getModel('onlineBookings').update({ manageTokenHash: hashSecret(token, this.secret), manageTokenExpiresAt: expires }, { where: { id: booking.id } });
  }

  async manage(token: unknown) {
    const booking = await this.bookingByToken(token);
    const detail = await this.bookingDetail(booking);
    const w = await this.changeWindow(detail);
    return { ...detail, canCancel: w.open, canReschedule: w.open, cutoffHours: w.cutoff, mustCall: w.active && w.upcoming && !w.open, bookingStatus: booking.status, payment: await this.publicPayment(booking) };
  }

  /** Cancel from the management link. Idempotent: a second request for a cancelled appointment changes nothing. */
  async cancel(token: unknown, reason: unknown) {
    const booking = await this.bookingByToken(token);
    const text = typeof reason === 'string' ? reason.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, 500) : '';
    const before = await this.bookingDetail(booking);
    if (before.status === 'cancelled') return { ...before, cancelled: true, alreadyCancelled: true };
    const w = await this.changeWindow(before);
    if (!w.open) throw this.closedError(w.cutoff, before.business.phone);
    const transaction: any = await this.db.sequelize.transaction();
    let already = false;
    try {
      transaction.__bwAppointmentChange = { source: 'customer_booking_page', actorLabel: 'Customer (online booking page)', reason: text || null };
      const appointment = await this.db.getModel('appointments').findByPk(booking.appointmentId, { transaction });
      if (!appointment) throw new BookingError('invalid_link', 'This booking could not be found. Please contact us.', 404);
      await this.availability(transaction).lockStaff([appointment.get('staffId')]);
      await appointment.reload({ transaction });
      if (appointment.get('status') === 'cancelled') already = true;
      else {
        if (!['scheduled', 'confirmed'].includes(appointment.get('status'))) throw this.closedError(w.cutoff, before.business.phone);
        // Only the status changes: customer, technician, services, payments and memberships stay linked.
        await appointment.update({ status: 'cancelled' }, { transaction });
        await this.db.getModel('onlineBookings').update({ status: 'cancelled' }, { where: { id: booking.id }, transaction });
      }
      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
    if (!already) this.afterChange(booking, 'cancelled').catch((error) => this.app.logger.warn('online-booking: cancellation follow-up failed', { error: error instanceof Error ? error.message : 'unknown error' }));
    const after = await this.bookingDetail({ ...booking, status: 'cancelled' });
    return { ...after, cancelled: true, alreadyCancelled: already };
  }

  private async rescheduleContext(token: unknown) {
    const booking = await this.bookingByToken(token);
    const detail = await this.bookingDetail(booking);
    const w = await this.changeWindow(detail);
    if (!w.open) throw this.closedError(w.cutoff, detail.business.phone);
    const appointment = plain(await this.repo('appointments').findOne({ filterByTk: booking.appointmentId, fields: ['id', 'staffId', 'startTime', 'endTime', 'status'] }));
    const engine = this.availability();
    const serviceIds = (await engine.appointmentServiceIds(booking.appointmentId)).map(String);
    const durationMinutes = Math.round((new Date(appointment.endTime).getTime() - new Date(appointment.startTime).getTime()) / 60000);
    if (!appointment.staffId || !(durationMinutes > 0)) throw new BookingError('closed', 'This appointment can only be changed by phone. Please call us.', 409);
    return { booking, detail, appointment, serviceIds, durationMinutes };
  }

  /** Dates (month) or times (date) the appointment can move to: same technician, same services, same length. */
  async rescheduleOptions(token: unknown, input: { month?: unknown; date?: unknown }) {
    const { appointment, serviceIds, durationMinutes } = await this.rescheduleContext(token);
    const { rules } = await this.businessToday();
    const common = { serviceIds, staffIds: [appointment.staffId], durationMinutes, rules, excludeAppointmentId: appointment.id };
    if (typeof input.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.date)) {
      const day = await this.availability().bookingAvailability({ ...common, from: input.date, to: input.date });
      return { date: input.date, timeZone: rules.timeZone, slots: (day[input.date] || []).map((s: any) => ({ startTime: s.startTime, endTime: s.endTime })) };
    }
    const month = typeof input.month === 'string' && /^\d{4}-\d{2}$/.test(input.month) ? input.month : new Date().toISOString().slice(0, 7);
    const [y, m] = month.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const days = await this.availability().bookingAvailability({ ...common, from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` });
    return { month, timeZone: rules.timeZone, dates: Object.keys(days).sort() };
  }

  /** Move the appointment (same record) to a new time with the same technician. Idempotent for the same time. */
  async reschedule(token: unknown, startTime: unknown) {
    const { booking, appointment, serviceIds, durationMinutes } = await this.rescheduleContext(token);
    const start = new Date(String(startTime || ''));
    if (Number.isNaN(start.getTime())) throw new BookingError('time', 'Choose a new time.');
    if (start.getTime() === new Date(appointment.startTime).getTime()) return { ...(await this.bookingDetail(booking)), rescheduled: true, unchanged: true };
    const { rules } = await this.businessToday();
    const transaction: any = await this.db.sequelize.transaction();
    try {
      transaction.__bwAppointmentChange = { source: 'customer_booking_page', actorLabel: 'Customer (online booking page)', reason: null };
      const engine = this.availability(transaction);
      await engine.lockStaff([appointment.staffId]);
      const slot = await engine.assertBookingSlot({ staffId: appointment.staffId, startTime: start, durationMinutes, serviceIds, excludeAppointmentId: appointment.id, rules });
      const model = await this.db.getModel('appointments').findByPk(appointment.id, { transaction });
      if (!model || !['scheduled', 'confirmed'].includes(model.get('status'))) throw new BookingError('closed', 'This appointment can no longer be changed online. Please call us.', 409);
      await model.update({ startTime: slot.startTime, endTime: slot.endTime }, { transaction });
      await this.db.getModel('onlineBookings').update({ status: 'booked', manageTokenExpiresAt: new Date(slot.endTime.getTime() + 30 * 24 * 3600 * 1000) }, { where: { id: booking.id }, transaction });
      await transaction.commit();
    } catch (error: any) {
      await transaction.rollback();
      if (error?.name === 'AvailabilityError') throw new BookingError('slot_taken', 'Sorry, this time is no longer available. Please choose another time.', 409);
      throw error;
    }
    this.afterChange(booking, 'rescheduled').catch((error) => this.app.logger.warn('online-booking: reschedule follow-up failed', { error: error instanceof Error ? error.message : 'unknown error' }));
    return { ...(await this.bookingDetail(booking)), rescheduled: true };
  }

  /** E.164 for SMS (the CRM's SMS delivery expects it): US numbers get +1. */
  private e164(phone: unknown): string | null {
    const raw = String(phone || '').trim();
    const digits = raw.replace(/\D/g, '');
    if (raw.startsWith('+') && digits.length >= 8 && digits.length <= 15) return `+${digits}`;
    if (digits.length === 10) return `+1${digits}`;
    if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
    return null;
  }

  /**
   * After a committed cancellation or reschedule: once per change (compare-and-set on the history row), notify the
   * front desk and the technician in the CRM, and send the customer a confirmation through the CRM's own message
   * delivery (customerMessages → "Deliver customer messages" workflow), only on the channels they agreed to for
   * appointment messages. A delivery failure is recorded on the message row; the change itself stands.
   */
  async afterChange(booking: any, action: 'cancelled' | 'rescheduled') {
    const events = this.db.getModel('appointmentChangeEvents');
    if (!events) return;
    const event = await events.findOne({ where: { appointmentId: booking.appointmentId, action, notifiedAt: null }, order: [['createdAt', 'DESC']] });
    if (!event) return;
    const [won] = await events.update({ notifiedAt: new Date() }, { where: { id: event.get('id'), notifiedAt: null } });
    if (!won) return;
    const e = event.get({ plain: true });
    const detail = await this.bookingDetail(booking);
    const options = await this.onlineOptions();
    const url = options.appointmentLink.replace('{id}', encodeURIComponent(String(booking.appointmentId)));
    const services = detail.services.map((s: any) => s.name).join(', ');
    const oldWhen = this.formatWhen(e.previousStartTime ? new Date(e.previousStartTime).toISOString() : detail.startTime, detail.timeZone);
    const newWhen = this.formatWhen(detail.startTime, detail.timeZone);
    const reason = e.reason ? ` Reason: ${e.reason}` : '';
    const source = 'Source: customer, online booking page.';
    const tech = detail.technician || 'Unassigned';

    const title = action === 'cancelled' ? 'Online appointment cancelled' : 'Online appointment rescheduled';
    const desk = action === 'cancelled'
      ? `${detail.customerName} cancelled ${services} on ${oldWhen} with ${tech} (Ref ${detail.reference}). ${source}${reason}`
      : `${detail.customerName} moved ${services} with ${tech} from ${oldWhen} to ${newWhen} (Ref ${detail.reference}). ${source}`;
    await this.notify(await this.frontDeskUserIds(), title, desk, url, `booking-${action}:${e.id}`);
    const staff = booking.staffId ? plain(await this.repo('staff').findOne({ filterByTk: booking.staffId, fields: ['userId'] })) : null;
    if (staff?.userId) {
      const own = action === 'cancelled'
        ? `${detail.customerName} cancelled ${services} on ${oldWhen}. The time is free again. Ref ${detail.reference}.`
        : `${detail.customerName} moved ${services} from ${oldWhen} to ${newWhen}. Ref ${detail.reference}.`;
      await this.notify([Number(staff.userId)], title, own, url, `booking-${action}-staff:${e.id}`);
    }

    const customer = plain(await this.repo('customers').findOne({ filterByTk: booking.customerId, fields: ['id', 'firstName', 'email', 'phone', 'emailTransactionalOptIn', 'smsTransactionalOptIn'] }));
    if (!customer) return;
    const first = customer.firstName || 'there';
    const bookUrl = `${this.baseUrl()}/booking`;
    const contact = [options.businessPhone, options.businessEmail, options.businessAddress].filter(Boolean).join(' · ');
    const subject = action === 'cancelled'
      ? `Your ${options.businessName} appointment is cancelled (${detail.reference})`
      : `Your ${options.businessName} appointment has moved (${detail.reference})`;
    const lines = action === 'cancelled'
      ? [`Hi ${first},`, '', `Your appointment ${detail.reference} on ${oldWhen} (${services}) is cancelled.`, '', `Book another appointment: ${bookUrl}`]
      : [`Hi ${first},`, '', `Your appointment ${detail.reference} (${services}) has moved to ${newWhen}, with ${tech}.`, `It was ${oldWhen}.`, '', 'You can manage it with the link in your original confirmation email.'];
    const body = [...lines, ...(contact ? ['', contact] : []), '', options.businessName].join('\n');
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#2b1d1a;max-width:560px">${lines.map((l) => (l ? `<p>${escapeHtml(l).replace(/(https?:\/\/\S+)/g, '<a href="$1">$1</a>')}</p>` : '')).join('')}${contact ? `<p style="font-size:13px">${escapeHtml(contact)}</p>` : ''}<p>${escapeHtml(options.businessName)}</p></div>`;
    const sms = action === 'cancelled'
      ? `${options.businessName}: your appointment ${detail.reference} on ${oldWhen} is cancelled. Book again: ${bookUrl}`
      : `${options.businessName}: your appointment ${detail.reference} has moved to ${newWhen}.`;
    const messages = this.repo('customerMessages');
    const email = normalizeEmail(customer.email);
    if (customer.emailTransactionalOptIn === true && isValidEmail(email)) {
      await messages.create({ values: { channel: 'email', recipient: email, subject, body, bodyHtml: html, status: 'queued', customerId: customer.id, batchKey: `booking-${action}:${e.id}` } });
    }
    const phone = this.e164(customer.phone);
    if (customer.smsTransactionalOptIn === true && phone) {
      await messages.create({ values: { channel: 'sms', recipient: phone, body: sms.slice(0, 320), status: 'queued', customerId: customer.id, batchKey: `booking-${action}:${e.id}` } });
    }
  }
}

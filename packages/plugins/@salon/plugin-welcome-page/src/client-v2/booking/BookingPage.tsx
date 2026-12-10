import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError, SESSION_HEADER, addDaysYmd, createBookingApi, fmtDateLong, fmtTime, fmtYmd, googleCalendarUrl, hourIn, icsFile,
  minutes, money, newIdempotencyKey, todayIn, zoneLabel, PAY_STORAGE, isStripeCheckoutUrl,
} from './api';
import { bookingStyles } from './styles';

/**
 * Public online booking page (/booking). Customers need no account.
 * Steps: services → technician → date & time → your details → review → confirmation.
 * The page only talks to the dedicated `publicBooking` API; everything it shows (prices, durations, technicians,
 * times) comes from the CRM and is checked again by the server when the booking is confirmed.
 */

type Service = {
  id: string; name: string; description: string; categoryId: string | null; categoryIds: string[]; durationMinutes: number | null;
  price: number | null; packagePrice: number | null; packageSessions: number | null; serviceType: string; mode: 'bookable' | 'membership' | 'call'; skinRelevant: boolean;
  promo: { days: string[]; from: string | null; until: string | null } | null;
};
type Option = { value: string; label: string };
type Catalog = {
  business: { name: string; phone: string; email: string; address: string; timeZone: string; open: string; close: string; minNoticeMinutes: number; maxAdvanceDays: number; policyText: string; policyRequiresAck: boolean };
  fieldOptions: { referralSource: Option[]; skinProfile: Option[]; skinSensitivities: Option[] };
  categories: Array<{ id: string; name: string }>;
  services: Service[];
  verified: boolean;
};
type PayOption = { key: 'full' | 'deposit' | 'studio'; label: string; dueTodayCents: number; remainingCents: number };
type PaymentQuote = { online: boolean; options: PayOption[]; policyText: string; currency: string; priceUnknown?: boolean };
type Options = { services: Array<{ id: string; name: string; durationMinutes: number; price: number | null; included: boolean }>; durationMinutes: number; estimatedTotal: number; includedCount: number; technicians: Array<{ id: string; name: string }>; combinable: boolean; message: string | null; payment?: PaymentQuote };
const PAY_HELP: Record<string, string> = {
  full: 'Pay the whole amount now on Stripe’s secure page.',
  deposit: 'Pay part now on Stripe’s secure page; the rest is paid at the salon.',
  studio: 'Nothing is charged online; pay at the salon after your appointment.',
};

type Slot = { startTime: string; endTime: string };
type Step = 'services' | 'technician' | 'datetime' | 'details' | 'review' | 'done';
const STEPS: Array<{ key: Step; label: string }> = [
  { key: 'services', label: 'Services' }, { key: 'technician', label: 'Technician' }, { key: 'datetime', label: 'Date & time' },
  { key: 'details', label: 'Your details' }, { key: 'review', label: 'Review' }, { key: 'done', label: 'Confirmed' },
];
const CONSENTS: Array<{ key: string; label: string; group: 'appt' | 'mkt' }> = [
  { key: 'emailTransactionalOptIn', label: 'Email reminders and service updates', group: 'appt' },
  { key: 'smsTransactionalOptIn', label: 'SMS (text) reminders and service updates', group: 'appt' },
  { key: 'emailMarketingOptIn', label: 'Email promotions and special offers, including birthday offers', group: 'mkt' },
  { key: 'smsMarketingOptIn', label: 'SMS (text) promotions and special offers, including birthday offers', group: 'mkt' },
];
const DAY_NAMES: Record<string, string> = { sun: 'Sun', mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat' };

type Form = {
  firstName: string; lastName: string; email: string; phone: string; dateOfBirth: string; address: string; referralSource: string;
  skinProfile: string; skinProfileOther: string; skinSensitivities: string[]; skinSensitivitiesOther: string; consents: Record<string, boolean>;
};
const EMPTY_FORM: Form = {
  firstName: '', lastName: '', email: '', phone: '', dateOfBirth: '', address: '', referralSource: '', skinProfile: '', skinProfileOther: '',
  skinSensitivities: [], skinSensitivitiesOther: '', consents: { emailTransactionalOptIn: false, smsTransactionalOptIn: false, emailMarketingOptIn: false, smsMarketingOptIn: false },
};

function usePageHead(title: string) {
  useEffect(() => {
    const previous = document.title;
    document.title = title;
    const metas = [['referrer', 'no-referrer'], ['viewport', 'width=device-width, initial-scale=1']].map(([name, content]) => {
      const meta = document.createElement('meta');
      meta.name = name;
      meta.content = content;
      document.head.appendChild(meta);
      return meta;
    });
    return () => {
      document.title = previous;
      metas.forEach((m) => m.remove());
    };
  }, [title]);
}

/** Price shown and totalled for a service: regular price, or a package's price when it has none. */
function priceOf(s: Service): number | null {
  if (s.price !== null && s.price !== undefined) return s.price;
  return s.serviceType === 'package' ? s.packagePrice : null;
}
function priceLabel(s: Service) {
  if (s.mode === 'membership') return 'Included';
  const p = priceOf(s);
  if (p === null) return '';
  return `${money(p)}${s.serviceType === 'package' && s.packageSessions ? ` · ${s.packageSessions} sessions` : ''}`;
}

function promoText(p: Service['promo']) {
  if (!p) return '';
  const parts: string[] = [];
  if (p.days?.length) parts.push(`${p.days.map((d) => DAY_NAMES[d] || d).join(', ')} only`);
  if (p.from && p.until) parts.push(`${p.from} – ${p.until}`);
  else if (p.until) parts.push(`until ${p.until}`);
  else if (p.from) parts.push(`from ${p.from}`);
  return parts.join(' · ');
}

export function BookingPage({ apiBase }: { apiBase: string }) {
  usePageHead('Book an appointment · BeautyWithin');
  const call = useMemo(() => createBookingApi(apiBase), [apiBase]);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [step, setStep] = useState<Step>('services');
  const [selected, setSelected] = useState<string[]>([]);
  const [category, setCategory] = useState<string>('all');
  const [search, setSearch] = useState('');
  const [options, setOptions] = useState<Options | null>(null);
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [technicianId, setTechnicianId] = useState<string>('any');
  const [month, setMonth] = useState<string>('');
  const [dates, setDates] = useState<string[]>([]);
  const [datesLoading, setDatesLoading] = useState(false);
  const [date, setDate] = useState<string>('');
  const [slots, setSlots] = useState<Slot[]>([]);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [slot, setSlot] = useState<Slot | null>(null);
  const [form, setForm] = useState<Form>(EMPTY_FORM);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState('');
  const [session, setSession] = useState<string | null>(null);
  const [referralLocked, setReferralLocked] = useState(false);
  const [verify, setVerify] = useState<{ open: boolean; email: string; code: string; sent: boolean; busy: boolean; message: string | null; error: string | null }>({ open: false, email: '', code: '', sent: false, busy: false, message: null, error: null });
  const [policyAccepted, setPolicyAccepted] = useState(false);
  const [paymentOption, setPaymentOption] = useState<PayOption['key']>('studio');
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'err' | 'info' | 'ok'; text: string } | null>(null);
  const [result, setResult] = useState<any>(null);
  const idempotencyKey = useRef(newIdempotencyKey());
  const honeypot = useRef<HTMLInputElement>(null);
  const live = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  const headers = useMemo<Record<string, string>>(() => (session ? { [SESSION_HEADER]: session } : ({} as Record<string, string>)), [session]);
  const tz = catalog?.business.timeZone || 'America/Chicago';

  // ---------------------------------------------------------------- loading

  const loadCatalog = useCallback(async (sessionToken: string | null) => {
    try {
      const data = await call<Catalog>('catalog', {}, sessionToken ? { [SESSION_HEADER]: sessionToken } : {});
      setCatalog(data);
      setLoadError(null);
    } catch (e: any) {
      if (e?.code === 'session_expired') {
        setSession(null);
        return loadCatalog(null);
      }
      setLoadError(e?.message || 'The booking page could not be loaded.');
    }
  }, [call]);

  useEffect(() => {
    loadCatalog(null);
  }, [loadCatalog]);

  useEffect(() => {
    heading.current?.focus();
    window.scrollTo?.({ top: 0, behavior: 'smooth' });
  }, [step]);

  const servicesById = useMemo(() => new Map((catalog?.services || []).map((s) => [s.id, s])), [catalog]);
  const selectedServices = selected.map((id) => servicesById.get(id)).filter(Boolean) as Service[];
  const skinRelevant = selectedServices.some((s) => s.skinRelevant);

  // A changed selection invalidates the technician, time and idempotency key.
  const resetFrom = (level: 'technician' | 'time') => {
    if (level === 'technician') {
      setTechnicianId('any');
      setOptions(null);
    }
    setDates([]);
    setDate('');
    setSlots([]);
    setSlot(null);
    idempotencyKey.current = newIdempotencyKey();
  };

  const toggleService = (id: string) => {
    setSelected((list) => (list.includes(id) ? list.filter((x) => x !== id) : list.length >= 10 ? list : [...list, id]));
    resetFrom('technician');
    setNotice(null);
  };

  useEffect(() => {
    if (!selected.length) {
      setOptions(null);
      return;
    }
    let active = true;
    setOptionsLoading(true);
    call<Options>('options', { serviceIds: selected }, headers)
      .then((data) => active && setOptions(data))
      .catch((e: ApiError) => active && setNotice({ kind: 'err', text: e.message }))
      .finally(() => active && setOptionsLoading(false));
    return () => {
      active = false;
    };
  }, [selected, headers, call]);

  // Dates for the visible month
  useEffect(() => {
    if (step !== 'datetime' || !selected.length || !month) return;
    let active = true;
    setDatesLoading(true);
    call<{ dates: string[] }>('dates', { serviceIds: selected, technicianId, month }, headers)
      .then((data) => active && setDates(data.dates || []))
      .catch((e: ApiError) => active && setNotice({ kind: 'err', text: e.message }))
      .finally(() => active && setDatesLoading(false));
    return () => {
      active = false;
    };
  }, [step, selected, technicianId, month, headers, call]);

  const loadSlots = useCallback((day: string) => {
    if (!day) return;
    setSlotsLoading(true);
    setSlots([]);
    call<{ slots: Slot[] }>('slots', { serviceIds: selected, technicianId, date: day }, headers)
      .then((data) => setSlots(data.slots || []))
      .catch((e: ApiError) => setNotice({ kind: 'err', text: e.message }))
      .finally(() => setSlotsLoading(false));
  }, [selected, technicianId, headers, call]);

  useEffect(() => {
    if (step === 'datetime' && date) loadSlots(date);
  }, [step, date, loadSlots]);

  // ---------------------------------------------------------------- navigation

  const payOptions: PayOption[] = options?.payment?.options || [{ key: 'studio', label: 'Pay at the studio', dueTodayCents: 0, remainingCents: 0 }];
  useEffect(() => {
    if (!payOptions.some((o) => o.key === paymentOption)) setPaymentOption(payOptions[0].key);
  }, [options]); // eslint-disable-line react-hooks/exhaustive-deps
  const chosenPay = payOptions.find((o) => o.key === paymentOption) || payOptions[0];
  const paysOnline = chosenPay.key !== 'studio' && chosenPay.dueTodayCents > 0;

  const goto = (next: Step) => {
    setNotice(null);
    if (next === 'datetime' && !month) setMonth(todayIn(tz).slice(0, 7));
    setStep(next);
  };

  const canContinue = (() => {
    if (step === 'services') return selected.length > 0 && !!options?.combinable && !optionsLoading;
    if (step === 'technician') return !!options?.combinable;
    if (step === 'datetime') return !!slot;
    return true;
  })();

  const next = () => {
    if (step === 'services') goto('technician');
    else if (step === 'technician') goto('datetime');
    else if (step === 'datetime') goto('details');
    else if (step === 'details') {
      const problems = validateForm();
      setErrors(problems);
      if (Object.keys(problems).length) {
        setNotice({ kind: 'err', text: 'Please check the highlighted fields.' });
        return;
      }
      goto('review');
    }
  };
  const back = () => {
    const order: Step[] = ['services', 'technician', 'datetime', 'details', 'review'];
    const i = order.indexOf(step);
    if (i > 0) goto(order[i - 1]);
  };

  // ---------------------------------------------------------------- details form

  const setField = (key: keyof Form, value: any) => {
    setForm((f) => ({ ...f, [key]: value }));
    setErrors((e) => {
      const { [key as string]: _, ...rest } = e;
      return rest;
    });
  };

  function validateForm() {
    const e: Record<string, string> = {};
    if (!form.firstName.trim()) e.firstName = 'Enter your first name.';
    if (!form.lastName.trim()) e.lastName = 'Enter your last name.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim())) e.email = 'Enter a valid email address.';
    const digits = form.phone.replace(/\D/g, '');
    if (!(digits.length === 10 || (digits.length === 11 && digits.startsWith('1')) || (form.phone.trim().startsWith('+') && digits.length >= 8 && digits.length <= 15))) e.phone = 'Enter a valid phone number, for example (312) 555-0123.';
    if (form.dateOfBirth && form.dateOfBirth > todayIn(tz)) e.dateOfBirth = 'Date of birth cannot be in the future.';
    return e;
  }

  const customerPayload = () => {
    const out: any = { firstName: form.firstName, lastName: form.lastName, email: form.email, phone: form.phone, consents: form.consents };
    // A verified customer saw their saved details: an emptied field is an intentional clear. For everyone else
    // an empty optional field is simply "not provided".
    const optional: Array<keyof Form> = ['dateOfBirth', 'address', 'referralSource'];
    if (skinRelevant || session) optional.push('skinProfile', 'skinProfileOther', 'skinSensitivities', 'skinSensitivitiesOther');
    for (const key of optional) {
      const value: any = form[key];
      const empty = value === '' || (Array.isArray(value) && !value.length);
      if (key === 'referralSource' && referralLocked) continue;
      if (session || !empty) out[key] = value;
    }
    return out;
  };

  const sendCode = async () => {
    setVerify((v) => ({ ...v, busy: true, error: null, message: null }));
    try {
      const r = await call<{ message: string }>('sendCode', { email: verify.email });
      setVerify((v) => ({ ...v, busy: false, sent: true, message: r.message }));
    } catch (e: any) {
      setVerify((v) => ({ ...v, busy: false, error: e.message }));
    }
  };

  const checkCode = async () => {
    setVerify((v) => ({ ...v, busy: true, error: null }));
    try {
      const r = await call<{ sessionToken: string; profile: any }>('verifyCode', { email: verify.email, code: verify.code });
      const p = r.profile;
      setSession(r.sessionToken);
      setReferralLocked(!!p.referralLocked);
      setForm({
        firstName: p.firstName, lastName: p.lastName, email: p.email, phone: p.phone, dateOfBirth: p.dateOfBirth, address: p.address,
        referralSource: p.referralSource, skinProfile: p.skinProfile, skinProfileOther: p.skinProfileOther, skinSensitivities: p.skinSensitivities || [],
        skinSensitivitiesOther: p.skinSensitivitiesOther, consents: { ...EMPTY_FORM.consents, ...p.consents },
      });
      setErrors({});
      setVerify({ open: false, email: '', code: '', sent: false, busy: false, message: null, error: null });
      setNotice({ kind: 'ok', text: 'Thanks, you are verified. We filled in your saved details: check them and change anything that is out of date.' });
      loadCatalog(r.sessionToken);
    } catch (e: any) {
      setVerify((v) => ({ ...v, busy: false, error: e.message }));
    }
  };

  // ---------------------------------------------------------------- confirm

  const confirm = async () => {
    if (!slot || submitting) return;
    if (catalog?.business.policyRequiresAck && !policyAccepted) {
      setNotice({ kind: 'err', text: 'Please confirm that you have read the booking policy.' });
      return;
    }
    setSubmitting(true);
    setNotice(null);
    try {
      const data = await call('book', {
        idempotencyKey: idempotencyKey.current, serviceIds: selected, technicianId, startTime: slot.startTime,
        customer: customerPayload(), notes, policyAccepted, website: honeypot.current?.value || '', paymentOption: chosenPay.key,
      }, headers);
      if (data.awaitingPayment) {
        // The time is held while the customer pays on Stripe's page. The management link stays in this tab only.
        if (!data.payment?.checkoutUrl || !isStripeCheckoutUrl(data.payment.checkoutUrl)) {
          setNotice({ kind: 'err', text: 'The payment page could not be opened. Please try again.' });
          return;
        }
        try {
          sessionStorage.setItem(PAY_STORAGE(data.reference), JSON.stringify({ manageUrl: data.manageUrl || null, at: Date.now() }));
        } catch {
          /* storage unavailable: the return page falls back to the confirmation email */
        }
        window.location.assign(data.payment.checkoutUrl);
        return;
      }
      setResult(data);
      setStep('done');
    } catch (e: any) {
      if (e.code === 'slot_taken' || e.code === 'unavailable' || e.status === 409) {
        idempotencyKey.current = newIdempotencyKey();
        setSlot(null);
        setStep('datetime');
        setNotice({ kind: 'err', text: e.message });
        if (date) loadSlots(date);
      } else if (e.code === 'validation') {
        setErrors(e.fields || {});
        setStep('details');
        setNotice({ kind: 'err', text: e.message });
      } else if (e.code === 'payment_option' || e.code === 'payment_unavailable' || e.code === 'online_unavailable') {
        idempotencyKey.current = newIdempotencyKey();
        setNotice({ kind: 'err', text: e.message });
      } else if (e.code === 'session_expired') {
        setSession(null);
        setNotice({ kind: 'err', text: e.message });
      } else {
        setNotice({ kind: 'err', text: e.message });
      }
    } finally {
      setSubmitting(false);
    }
  };

  useEffect(() => {
    if (notice && live.current) live.current.textContent = notice.text;
  }, [notice]);

  // ---------------------------------------------------------------- render helpers

  if (loadError) {
    return (
      <div className="bwb">
        <style>{bookingStyles}</style>
        <Header name="BeautyWithin" tz={tz} />
        <main className="bwb-layout" style={{ gridTemplateColumns: '1fr' }}>
          <div className="bwb-card" role="alert">
            <h1>Online booking is unavailable</h1>
            <p className="bwb-lead">{loadError}</p>
            <button className="bwb-btn" onClick={() => loadCatalog(session)}>Try again</button>
          </div>
        </main>
      </div>
    );
  }
  if (!catalog) {
    return (
      <div className="bwb" aria-busy="true">
        <style>{bookingStyles}</style>
        <Header name="BeautyWithin" tz={tz} />
        <main className="bwb-layout">
          <div className="bwb-card"><span className="bwb-sr">Loading services…</span>{[80, 60, 90, 70, 50].map((w, i) => <div key={i} className="bwb-skel" style={{ width: `${w}%` }} />)}</div>
        </main>
      </div>
    );
  }

  const b = catalog.business;
  const stepIndex = STEPS.findIndex((s) => s.key === step);
  const techName = technicianId === 'any' ? 'Any available technician' : options?.technicians.find((t) => t.id === technicianId)?.name || '';
  const duration = options?.durationMinutes ?? selectedServices.reduce((s, x) => s + (x.durationMinutes || 0), 0);
  const total = options?.estimatedTotal ?? selectedServices.reduce((s, x) => s + (x.mode === 'membership' ? 0 : priceOf(x) || 0), 0);
  const includedCount = selectedServices.filter((s) => s.mode === 'membership').length;

  const summary = (
    <div className="bwb-card bwb-summary" aria-label="Booking summary">
      <h2>Your booking</h2>
      {!selectedServices.length ? <p className="bwb-empty">No services selected yet.</p> : (
        <ul className="bwb-sum-list">
          {selectedServices.map((s) => (
            <li key={s.id}>
              <span>{s.name}<br /><span className="bwb-help">{minutes(s.durationMinutes)}</span></span>
              <span style={{ whiteSpace: 'nowrap' }}>
                {priceLabel(s)}
                {step !== 'done' && step !== 'review' && <button type="button" className="bwb-remove" aria-label={`Remove ${s.name}`} onClick={() => toggleService(s.id)}>×</button>}
              </span>
            </li>
          ))}
        </ul>
      )}
      {selectedServices.length > 0 && (
        <>
          <div className="bwb-sum-row"><span>Total time</span><span>{minutes(duration)}</span></div>
          <div className="bwb-sum-row bwb-sum-total"><span>Estimated total</span><span>{money(total)}{includedCount ? ' + membership' : ''}</span></div>
        </>
      )}
      {stepIndex >= 2 && <div className="bwb-sum-row"><span>Technician</span><span>{techName}</span></div>}
      {slot && <div className="bwb-sum-row"><span>When</span><span style={{ textAlign: 'right' }}>{fmtDateLong(slot.startTime, tz)}<br />{fmtTime(slot.startTime, tz)} – {fmtTime(slot.endTime, tz)}</span></div>}
      <p className="bwb-help" style={{ marginTop: 12 }}>Prices are estimates. Payment is taken at the salon; nothing is charged online.</p>
    </div>
  );

  return (
    <div className="bwb">
      <style>{bookingStyles}</style>
      <div ref={live} className="bwb-sr" role="status" aria-live="polite" />
      <Header name={b.name} tz={tz} />
      {step !== 'done' && (
        <ol className="bwb-steps" aria-label="Booking steps">
          {STEPS.slice(0, 5).map((s, i) => (
            <li key={s.key} data-state={i < stepIndex ? 'done' : i === stepIndex ? 'current' : 'todo'} aria-current={i === stepIndex ? 'step' : undefined}>
              {i + 1}. {s.label}
            </li>
          ))}
        </ol>
      )}
      <main className="bwb-layout" style={step === 'done' ? { gridTemplateColumns: 'minmax(0, 760px)', justifyContent: 'center' } : undefined}>
        <div className="bwb-main">
          {notice && <div className={`bwb-alert ${notice.kind}`} role={notice.kind === 'err' ? 'alert' : undefined}>{notice.text}</div>}

          {step === 'services' && (
            <section className="bwb-card" aria-labelledby="bwb-h">
              <h1 id="bwb-h" ref={heading} tabIndex={-1}>Choose your services</h1>
              <p className="bwb-lead">Select one or more services. You can remove them at any time.</p>
              <div className="bwb-toolbar">
                <div className="bwb-search">
                  <label className="bwb-sr" htmlFor="bwb-search">Search services</label>
                  <input id="bwb-search" type="search" placeholder="Search services" value={search} onChange={(e) => setSearch(e.target.value)} />
                </div>
              </div>
              <div className="bwb-tabs" role="group" aria-label="Categories">
                <button type="button" className="bwb-tab" aria-pressed={category === 'all'} onClick={() => setCategory('all')}>All</button>
                {catalog.categories.map((c) => (
                  <button key={c.id} type="button" className="bwb-tab" aria-pressed={category === c.id} onClick={() => setCategory(c.id)}>{c.name}</button>
                ))}
              </div>
              <ServiceGrid services={catalog.services} category={category} search={search} selected={selected} onToggle={toggleService} phone={b.phone} />
              {optionsLoading && <p className="bwb-help">Checking technicians…</p>}
              {options && !options.combinable && <div className="bwb-alert err" role="alert">{options.message}</div>}
            </section>
          )}

          {step === 'technician' && options && (
            <section className="bwb-card" aria-labelledby="bwb-h">
              <h1 id="bwb-h" ref={heading} tabIndex={-1}>Choose a technician</h1>
              <p className="bwb-lead">Only technicians who perform {selectedServices.length > 1 ? 'all of your selected services' : 'this service'} are listed.</p>
              <div className="bwb-techs" role="group" aria-label="Technicians">
                <button type="button" className="bwb-tech" aria-pressed={technicianId === 'any'} onClick={() => { setTechnicianId('any'); resetFrom('time'); }}>
                  <span className="bwb-avatar" aria-hidden="true">★</span><span><strong>Any available</strong><br /><span className="bwb-help">Most available times</span></span>
                </button>
                {options.technicians.map((t) => (
                  <button key={t.id} type="button" className="bwb-tech" aria-pressed={technicianId === t.id} onClick={() => { setTechnicianId(t.id); resetFrom('time'); }}>
                    <span className="bwb-avatar" aria-hidden="true">{t.name.charAt(0)}</span><span><strong>{t.name}</strong></span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {step === 'datetime' && (
            <section className="bwb-card" aria-labelledby="bwb-h">
              <h1 id="bwb-h" ref={heading} tabIndex={-1}>Pick a date and time</h1>
              <p className="bwb-lead">Times are shown in {zoneLabel(tz)}. Your appointment needs {minutes(duration)}.</p>
              <div className="bwb-dt">
                <Calendar
                  month={month || todayIn(tz).slice(0, 7)} today={todayIn(tz)} lastDate={addDaysYmd(todayIn(tz), b.maxAdvanceDays)}
                  available={dates} loading={datesLoading} selected={date}
                  onMonth={(m) => { setMonth(m); setDate(''); setSlots([]); setSlot(null); }}
                  onSelect={(d) => { setDate(d); setSlot(null); }}
                />
                <div className="bwb-slots" aria-live="polite">
                  {!date ? <p className="bwb-empty">{datesLoading ? 'Finding available days…' : dates.length ? 'Choose a highlighted day to see available times.' : 'No available days this month. Try the next month.'}</p>
                    : slotsLoading ? <>{[70, 90, 60].map((w, i) => <div key={i} className="bwb-skel" style={{ width: `${w}%` }} />)}<span className="bwb-sr">Loading times…</span></>
                      : !slots.length ? <p className="bwb-empty">No times left on {fmtYmd(date)}. Please choose another day.</p>
                        : <SlotGroups slots={slots} tz={tz} selected={slot} onSelect={(s) => setSlot(s)} dateLabel={fmtYmd(date)} />}
                </div>
              </div>
              <p className="bwb-help" style={{ marginTop: 12 }}>A time is held only once you confirm your booking.</p>
            </section>
          )}

          {step === 'details' && (
            <section className="bwb-card" aria-labelledby="bwb-h">
              <h1 id="bwb-h" ref={heading} tabIndex={-1}>Your details</h1>
              {!session ? (
                <div className="bwb-verify">
                  {!verify.open ? (
                    <p style={{ margin: 0 }}><strong>Been to BeautyWithin before?</strong> <button type="button" className="bwb-btn link" onClick={() => setVerify((v) => ({ ...v, open: true, email: form.email }))}>Verify your email to fill in your saved details</button></p>
                  ) : (
                    <div>
                      <p style={{ marginTop: 0 }}>We will email you a 6-digit code. Your saved details are shown only after you enter it.</p>
                      <div className="bwb-row">
                        <div className="bwb-field"><label htmlFor="bwb-v-email">Email</label><input id="bwb-v-email" type="email" autoComplete="email" value={verify.email} onChange={(e) => setVerify((v) => ({ ...v, email: e.target.value }))} /></div>
                        <button type="button" className="bwb-btn ghost" disabled={verify.busy || !verify.email} onClick={sendCode}>{verify.sent ? 'Send a new code' : 'Send code'}</button>
                      </div>
                      {verify.message && <p className="bwb-help">{verify.message}</p>}
                      {verify.sent && (
                        <div className="bwb-row" style={{ marginTop: 10 }}>
                          <div className="bwb-field"><label htmlFor="bwb-v-code">6-digit code</label><input id="bwb-v-code" type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={verify.code} onChange={(e) => setVerify((v) => ({ ...v, code: e.target.value.replace(/\D/g, '') }))} /></div>
                          <button type="button" className="bwb-btn" disabled={verify.busy || verify.code.length !== 6} onClick={checkCode}>Verify</button>
                        </div>
                      )}
                      {verify.error && <p className="bwb-error" role="alert">{verify.error}</p>}
                      <button type="button" className="bwb-btn link" onClick={() => setVerify((v) => ({ ...v, open: false }))}>Continue without verifying</button>
                    </div>
                  )}
                </div>
              ) : (
                <div className="bwb-alert ok">You are verified as a returning customer. Changes you make here update your profile.</div>
              )}

              <h2>Personal information</h2>
              <p className="bwb-help">Fields marked <span className="bwb-req">*</span> are required.</p>
              <div className="bwb-grid2">
                <TextField id="firstName" label="First name" required value={form.firstName} error={errors.firstName} onChange={(v) => setField('firstName', v)} autoComplete="given-name" />
                <TextField id="lastName" label="Last name" required value={form.lastName} error={errors.lastName} onChange={(v) => setField('lastName', v)} autoComplete="family-name" />
                <TextField id="email" label="Email address" type="email" required value={form.email} error={errors.email} onChange={(v) => setField('email', v)} autoComplete="email" />
                <TextField id="phone" label="Phone number" type="tel" required value={form.phone} error={errors.phone} onChange={(v) => setField('phone', v)} autoComplete="tel" />
                <div className="bwb-field">
                  <label htmlFor="bwb-dob">Date of birth <span className="bwb-opt">(optional)</span></label>
                  <input id="bwb-dob" type="date" max={todayIn(tz)} min="1900-01-01" value={form.dateOfBirth} aria-invalid={!!errors.dateOfBirth} aria-describedby="bwb-dob-help" onChange={(e) => setField('dateOfBirth', e.target.value)} autoComplete="bday" />
                  <span id="bwb-dob-help" className="bwb-help">Used for birthday offers if you agree to promotions below.</span>
                  {errors.dateOfBirth && <span className="bwb-error">{errors.dateOfBirth}</span>}
                </div>
                <div className="bwb-field">
                  <label htmlFor="bwb-ref">How did you hear about us? <span className="bwb-opt">(optional)</span></label>
                  <select id="bwb-ref" value={form.referralSource} disabled={referralLocked} onChange={(e) => setField('referralSource', e.target.value)}>
                    <option value="">Choose…</option>
                    {catalog.fieldOptions.referralSource.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                  {errors.referralSource && <span className="bwb-error">{errors.referralSource}</span>}
                </div>
              </div>
              <div className="bwb-field" style={{ marginTop: 14 }}>
                <label htmlFor="bwb-address">Address <span className="bwb-opt">(optional)</span></label>
                <textarea id="bwb-address" rows={2} value={form.address} onChange={(e) => setField('address', e.target.value)} autoComplete="street-address" />
              </div>

              {(skinRelevant || session) && (
                <div className="bwb-section">
                  <h2>Skin profile <span className="bwb-opt">(optional)</span></h2>
                  <p className="bwb-help">Helps your technician prepare. It is not a medical assessment.</p>
                  <fieldset>
                    <legend className="bwb-legend">Skin type</legend>
                    <div className="bwb-checks" role="radiogroup">
                      {catalog.fieldOptions.skinProfile.map((o) => (
                        <label key={o.value} className="bwb-checkline">
                          <input type="radio" name="bwb-skin" value={o.value} checked={form.skinProfile === o.value} onChange={() => setField('skinProfile', o.value)} />{o.label}
                        </label>
                      ))}
                    </div>
                    {form.skinProfile && <button type="button" className="bwb-btn link" onClick={() => { setField('skinProfile', ''); setField('skinProfileOther', ''); }}>Clear skin type</button>}
                  </fieldset>
                  {form.skinProfile === 'other' && <div className="bwb-field" style={{ marginTop: 10 }}><label htmlFor="bwb-skin-other">Describe your skin type</label><input id="bwb-skin-other" type="text" maxLength={300} value={form.skinProfileOther} onChange={(e) => setField('skinProfileOther', e.target.value)} /></div>}

                  <fieldset style={{ marginTop: 16 }}>
                    <legend className="bwb-legend">Skin sensitivities <span className="bwb-opt">(choose any that apply)</span></legend>
                    <div className="bwb-checks">
                      {catalog.fieldOptions.skinSensitivities.map((o) => (
                        <label key={o.value} className="bwb-checkline">
                          <input type="checkbox" checked={form.skinSensitivities.includes(o.value)} onChange={(e) => setField('skinSensitivities', e.target.checked ? [...new Set([...form.skinSensitivities, o.value])] : form.skinSensitivities.filter((x) => x !== o.value))} />{o.label}
                        </label>
                      ))}
                    </div>
                    {errors.skinSensitivities && <span className="bwb-error">{errors.skinSensitivities}</span>}
                  </fieldset>
                  {form.skinSensitivities.includes('other') && <div className="bwb-field" style={{ marginTop: 10 }}><label htmlFor="bwb-sens-other">Other sensitivities</label><input id="bwb-sens-other" type="text" maxLength={300} value={form.skinSensitivitiesOther} onChange={(e) => setField('skinSensitivitiesOther', e.target.value)} /></div>}
                </div>
              )}

              <div className="bwb-section">
                <h2>Communication preferences</h2>
                <p className="bwb-help">All optional. You can book without agreeing to any of these, and change your mind at any time.</p>
                <fieldset>
                  <legend className="bwb-legend">Appointment messages</legend>
                  <div className="bwb-checks">{CONSENTS.filter((c) => c.group === 'appt').map((c) => <Consent key={c.key} c={c} form={form} setField={setField} />)}</div>
                </fieldset>
                <fieldset style={{ marginTop: 12 }}>
                  <legend className="bwb-legend">Promotions</legend>
                  <div className="bwb-checks">{CONSENTS.filter((c) => c.group === 'mkt').map((c) => <Consent key={c.key} c={c} form={form} setField={setField} />)}</div>
                </fieldset>
                <p className="bwb-help">Message and data rates may apply to texts.</p>
              </div>

              <div className="bwb-section">
                <h2>Notes for your appointment <span className="bwb-opt">(optional)</span></h2>
                <div className="bwb-field">
                  <label htmlFor="bwb-notes" className="bwb-sr">Notes for your appointment</label>
                  <textarea id="bwb-notes" maxLength={1000} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Anything your technician should know for this visit" />
                </div>
              </div>
              <div aria-hidden="true" style={{ position: 'absolute', left: '-10000px', width: 1, height: 1, overflow: 'hidden' }}>
                <label>Website<input ref={honeypot} type="text" name="website" tabIndex={-1} autoComplete="off" /></label>
              </div>
            </section>
          )}

          {step === 'review' && slot && (
            <section className="bwb-card" aria-labelledby="bwb-h">
              <h1 id="bwb-h" ref={heading} tabIndex={-1}>Review and confirm</h1>
              <dl className="bwb-dl">
                <dt>Date</dt><dd>{fmtDateLong(slot.startTime, tz)}</dd>
                <dt>Time</dt><dd>{fmtTime(slot.startTime, tz)} – {fmtTime(slot.endTime, tz)} <span className="bwb-help">({zoneLabel(tz)})</span></dd>
                <dt>Technician</dt><dd>{techName}{technicianId === 'any' ? <span className="bwb-help"> — assigned when you confirm</span> : null}</dd>
                <dt>Duration</dt><dd>{minutes(duration)}</dd>
              </dl>
              <h3>Services</h3>
              <ul className="bwb-sum-list">
                {selectedServices.map((s) => <li key={s.id}><span>{s.name} <span className="bwb-help">· {minutes(s.durationMinutes)}</span></span><span>{s.mode === 'membership' ? 'Included in membership' : priceLabel(s)}</span></li>)}
              </ul>
              {selectedServices.some((s) => s.serviceType === 'package') && <p className="bwb-help">Packages: this appointment is your first session. Book the remaining sessions with the salon.</p>}
              <div className="bwb-sum-row bwb-sum-total"><span>Estimated total</span><span>{money(total)}{includedCount ? ` + ${includedCount} included` : ''}</span></div>
              <h3>Contact</h3>
              <dl className="bwb-dl">
                <dt>Name</dt><dd>{form.firstName} {form.lastName}</dd>
                <dt>Email</dt><dd>{form.email}</dd>
                <dt>Phone</dt><dd>{form.phone}</dd>
              </dl>
              {notes && <><h3>Notes</h3><p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{notes}</p></>}
              {b.policyText ? (
                <div className="bwb-section">
                  <h3 style={{ marginTop: 0 }}>Booking policy</h3>
                  <p style={{ whiteSpace: 'pre-wrap' }}>{b.policyText}</p>
                  <label className="bwb-checkline"><input type="checkbox" checked={policyAccepted} onChange={(e) => setPolicyAccepted(e.target.checked)} />I have read and accept the booking policy.</label>
                </div>
              ) : (
                <p className="bwb-help" style={{ marginTop: 16 }}>Need to change or cancel later? Use the link in your confirmation{b.phone ? ` or call ${b.phone}` : ''}.</p>
              )}
              <fieldset className="bwb-section" aria-describedby="bwb-pay-help">
                <legend className="bwb-legend" style={{ marginBottom: 8 }}><h3 style={{ margin: 0 }}>Payment</h3></legend>
                {options?.payment?.priceUnknown && <p className="bwb-help">Some services have no fixed price, so payment is taken at the salon.</p>}
                <div className="bwb-checks" role="radiogroup" aria-label="How would you like to pay?" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}>
                  {payOptions.map((o) => (
                    <label key={o.key} className="bwb-checkline bwb-payopt" data-checked={chosenPay.key === o.key}>
                      <input type="radio" name="bwb-pay" value={o.key} checked={chosenPay.key === o.key} onChange={() => setPaymentOption(o.key)} />
                      <span>
                        <strong>{o.label}</strong>{o.dueTodayCents > 0 ? ` — ${money(o.dueTodayCents / 100)} today` : ''}
                        <br /><span className="bwb-help">{o.key === 'deposit' ? `${PAY_HELP.deposit} Remaining: ${money(o.remainingCents / 100)}.` : PAY_HELP[o.key] || ''}</span>
                      </span>
                    </label>
                  ))}
                </div>
                <div className="bwb-sum-row"><span>Amount due today</span><strong>{money(chosenPay.dueTodayCents / 100)}</strong></div>
                {chosenPay.remainingCents > 0 && <div className="bwb-sum-row"><span>Remaining balance (at the salon)</span><span>{money(chosenPay.remainingCents / 100)}</span></div>}
                <p id="bwb-pay-help" className="bwb-help">
                  {paysOnline
                    ? 'Your time is held while you pay on Stripe’s secure page. It is confirmed only when the payment is received. Card details never reach BeautyWithin.'
                    : 'Nothing is charged online.'}
                </p>
                {options?.payment?.policyText && <p className="bwb-help" style={{ whiteSpace: 'pre-wrap' }}>{options.payment.policyText}</p>}
              </fieldset>
            </section>
          )}

          {step === 'done' && result && <Confirmation result={result} tz={tz} business={b} heading={heading} />}

          {step !== 'done' && (
            <div className="bwb-nav">
              {step !== 'services' ? <button type="button" className="bwb-btn ghost" onClick={back} disabled={submitting}>Back</button> : <span />}
              {step === 'review'
                ? <button type="button" className="bwb-btn" onClick={confirm} disabled={submitting || (b.policyRequiresAck && !policyAccepted)}>{submitting ? <><span className="bwb-spinner" aria-hidden="true" />{paysOnline ? 'Opening payment…' : 'Booking…'}</> : paysOnline ? `Continue to payment (${money(chosenPay.dueTodayCents / 100)})` : 'Confirm booking'}</button>
                : <button type="button" className="bwb-btn" onClick={next} disabled={!canContinue}>Continue</button>}
            </div>
          )}
        </div>
        {step !== 'done' && <aside className="bwb-aside">{summary}</aside>}
      </main>
      {step !== 'done' && selected.length > 0 && (
        <div className="bwb-mobilebar">
          <div className="bwb-mobilebar-info"><strong>{selected.length} service{selected.length > 1 ? 's' : ''} · {minutes(duration)}</strong>{money(total)}{includedCount ? ' + membership' : ''}{slot ? ` · ${fmtTime(slot.startTime, tz)}` : ''}</div>
          {step === 'review'
            ? <button type="button" className="bwb-btn" onClick={confirm} disabled={submitting || (b.policyRequiresAck && !policyAccepted)}>{submitting ? (paysOnline ? 'Opening…' : 'Booking…') : paysOnline ? 'Pay' : 'Confirm'}</button>
            : <button type="button" className="bwb-btn" onClick={next} disabled={!canContinue}>Continue</button>}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ pieces

function Header({ name, tz }: { name: string; tz: string }) {
  return (
    <header className="bwb-header">
      <a className="bwb-brand" href="https://www.beautywithinchicago.com/">{name}<small>Online booking</small></a>
      <div className="bwb-zone">Times in {zoneLabel(tz)}</div>
    </header>
  );
}

function ServiceGrid({ services, category, search, selected, onToggle, phone }: { services: Service[]; category: string; search: string; selected: string[]; onToggle: (id: string) => void; phone: string }) {
  const q = search.trim().toLowerCase();
  // Bookable services first; "call to book" ones after them, each group alphabetical (the server sorts by name).
  const list = services
    .filter((s) => (category === 'all' || s.categoryIds.includes(category)) && (!q || s.name.toLowerCase().includes(q)))
    .sort((a, b) => Number(a.mode === 'call') - Number(b.mode === 'call'));
  if (!list.length) return <p className="bwb-empty">No services match{q ? ` "${search}"` : ''}.</p>;
  return (
    <div className="bwb-services">
      {list.map((s) => {
        const callOnly = s.mode === 'call';
        const on = selected.includes(s.id);
        return (
          <button key={s.id} type="button" className="bwb-service" aria-pressed={callOnly ? undefined : on} disabled={callOnly} onClick={() => onToggle(s.id)}>
            {!callOnly && <span className="bwb-check" aria-hidden="true">{on ? '✓' : ''}</span>}
            <span className="bwb-service-name">{s.name}</span>
            {s.promo && <span><span className="bwb-badge">{s.serviceType === 'promotion' ? 'Promotion' : 'Limited'}{promoText(s.promo) ? ` · ${promoText(s.promo)}` : ''}</span></span>}
            {s.mode === 'membership' && <span><span className="bwb-badge">Included in your membership</span></span>}
            {s.description && <span className="bwb-service-desc">{s.description}</span>}
            <span className="bwb-service-meta">
              <span>{minutes(s.durationMinutes)}</span>
              <span className="bwb-price">{priceLabel(s)}</span>
            </span>
            {callOnly && <span><span className="bwb-badge call">{phone ? `Call ${phone} to book` : 'Call to book'}</span></span>}
          </button>
        );
      })}
    </div>
  );
}

export function Calendar({ month, today, lastDate, available, loading, selected, onMonth, onSelect }: { month: string; today: string; lastDate: string; available: string[]; loading: boolean; selected: string; onMonth: (m: string) => void; onSelect: (d: string) => void }) {
  const [y, m] = month.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1, 1));
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const lead = first.getUTCDay();
  const shift = (delta: number) => {
    const d = new Date(Date.UTC(y, m - 1 + delta, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  };
  const title = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(first);
  const set = new Set(available);
  return (
    <div>
      <div className="bwb-cal-head">
        <button type="button" className="bwb-icon-btn" aria-label="Previous month" disabled={month <= today.slice(0, 7)} onClick={() => onMonth(shift(-1))}>‹</button>
        <strong aria-live="polite">{title}{loading ? '…' : ''}</strong>
        <button type="button" className="bwb-icon-btn" aria-label="Next month" disabled={month >= lastDate.slice(0, 7)} onClick={() => onMonth(shift(1))}>›</button>
      </div>
      <div className="bwb-cal" role="grid" aria-label={`Available days in ${title}`}>
        {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((d, i) => <div key={i} className="dow" aria-hidden="true">{d}</div>)}
        {Array.from({ length: lead }).map((_, i) => <div key={`b${i}`} className="bwb-day blank" />)}
        {Array.from({ length: days }).map((_, i) => {
          const day = `${month}-${String(i + 1).padStart(2, '0')}`;
          const open = set.has(day);
          return (
            <button key={day} type="button" className="bwb-day" disabled={!open} aria-pressed={selected === day} aria-label={`${new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(`${day}T12:00:00Z`))}${open ? ', available' : ', unavailable'}`} onClick={() => onSelect(day)}>
              {i + 1}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function SlotGroups({ slots, tz, selected, onSelect, dateLabel }: { slots: Slot[]; tz: string; selected: Slot | null; onSelect: (s: Slot) => void; dateLabel: string }) {
  const groups: Array<{ label: string; items: Slot[] }> = [
    { label: 'Morning', items: slots.filter((s) => hourIn(s.startTime, tz) < 12) },
    { label: 'Afternoon', items: slots.filter((s) => hourIn(s.startTime, tz) >= 12 && hourIn(s.startTime, tz) < 17) },
    { label: 'Evening', items: slots.filter((s) => hourIn(s.startTime, tz) >= 17) },
  ].filter((g) => g.items.length);
  return (
    <div>
      <p style={{ marginTop: 0 }}><strong>{dateLabel}</strong></p>
      {groups.map((g) => (
        <div key={g.label}>
          <h3>{g.label}</h3>
          <div className="bwb-slot-group" role="group" aria-label={`${g.label} times`}>
            {g.items.map((s) => (
              <button key={s.startTime} type="button" className="bwb-slot" aria-pressed={selected?.startTime === s.startTime} onClick={() => onSelect(s)}>{fmtTime(s.startTime, tz)}</button>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function TextField({ id, label, value, onChange, error, required, type = 'text', autoComplete }: { id: string; label: string; value: string; onChange: (v: string) => void; error?: string; required?: boolean; type?: string; autoComplete?: string }) {
  return (
    <div className="bwb-field">
      <label htmlFor={`bwb-${id}`}>{label} {required && <span className="bwb-req" aria-hidden="true">*</span>}</label>
      <input id={`bwb-${id}`} type={type} value={value} required={required} aria-required={required} aria-invalid={!!error} aria-describedby={error ? `bwb-${id}-err` : undefined} autoComplete={autoComplete} onChange={(e) => onChange(e.target.value)} />
      {error && <span id={`bwb-${id}-err`} className="bwb-error">{error}</span>}
    </div>
  );
}

function Consent({ c, form, setField }: { c: { key: string; label: string }; form: Form; setField: (k: keyof Form, v: any) => void }) {
  return (
    <label className="bwb-checkline">
      <input type="checkbox" checked={!!form.consents[c.key]} onChange={(e) => setField('consents', { ...form.consents, [c.key]: e.target.checked })} />
      {c.label}
    </label>
  );
}

function Confirmation({ result, tz, business, heading }: { result: any; tz: string; business: Catalog['business']; heading: React.RefObject<HTMLHeadingElement> }) {
  const title = `${business.name}: ${result.services.map((s: any) => s.name).join(', ')}`;
  const description = `Booking reference ${result.reference}${result.technician ? ` with ${result.technician}` : ''}`;
  const download = () => {
    const blob = new Blob([icsFile({ reference: result.reference, title, startTime: result.startTime, endTime: result.endTime, description, location: business.address })], { type: 'text/calendar' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `beautywithin-${result.reference}.ics`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <section className="bwb-card" aria-labelledby="bwb-h">
      <h1 id="bwb-h" ref={heading} tabIndex={-1}>You're booked{result.customerName ? `, ${String(result.customerName).split(' ')[0]}` : ''}!</h1>
      <p className="bwb-lead">{result.alreadyBooked ? 'This booking was already confirmed. Here are the details.' : 'We have your appointment. A confirmation email is on its way.'}</p>
      <p style={{ margin: '0 0 12px' }}>Booking reference<br /><span className="bwb-ref">{result.reference}</span></p>
      <dl className="bwb-dl">
        <dt>Date</dt><dd>{fmtDateLong(result.startTime, tz)}</dd>
        <dt>Time</dt><dd>{fmtTime(result.startTime, tz)} – {fmtTime(result.endTime, tz)} ({zoneLabel(tz)})</dd>
        <dt>Technician</dt><dd>{result.technician || 'To be assigned'}</dd>
        <dt>Duration</dt><dd>{minutes(result.durationMinutes)}</dd>
      </dl>
      <h3>Services</h3>
      <ul className="bwb-sum-list">
        {result.services.map((s: any, i: number) => <li key={i}><span>{s.name}{s.packageSessions ? <span className="bwb-help"> · package of {s.packageSessions} sessions (session 1)</span> : null}</span><span>{s.included ? 'Included in membership' : money(s.price)}</span></li>)}
      </ul>
      <div className="bwb-sum-row bwb-sum-total"><span>Estimated total</span><span>{money(result.estimatedTotal)}{result.includedCount ? ` + ${result.includedCount} included` : ''}</span></div>
      <p className="bwb-help">Payment is taken at the salon.</p>
      <div className="bwb-nav" style={{ justifyContent: 'flex-start' }}>
        <button type="button" className="bwb-btn ghost" onClick={download}>Add to calendar (.ics)</button>
        <a className="bwb-btn ghost" href={googleCalendarUrl({ title, startTime: result.startTime, endTime: result.endTime, description, location: business.address })} target="_blank" rel="noopener noreferrer">Add to Google Calendar</a>
        {result.manageUrl && <a className="bwb-btn ghost" href={result.manageUrl}>View or change booking</a>}
      </div>
      {(business.phone || business.email || business.address) && (
        <p className="bwb-help" style={{ marginTop: 16 }}>Questions? {[business.phone, business.email, business.address].filter(Boolean).join(' · ')}</p>
      )}
    </section>
  );
}

export default BookingPage;

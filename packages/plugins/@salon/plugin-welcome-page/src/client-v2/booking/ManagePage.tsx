import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TOKEN_HEADER, addDaysYmd, createBookingApi, fmtDateLong, fmtTime, fmtYmd, minutes, money, todayIn, zoneLabel, isStripeCheckoutUrl } from './api';
import { Calendar, SlotGroups } from './BookingPage';
import { bookingStyles, dialogStyles } from './styles';

/**
 * Without a token (e.g. "Manage My Appointment" on the welcome page) the page asks for the booking reference and the
 * email or phone used to book, and a fresh management link is emailed to the address on the booking. Nothing about
 * the booking is shown until the customer opens that link.
 *
 * Booking management page (/booking/manage#t=<token>). The token is in the URL fragment, which browsers never send
 * to a server or in a Referer header; it reaches the API only in a request header.
 * Customers can view their appointment, cancel it, or move it to another time with the same technician, until
 * the online cutoff (Online booking settings, 24 hours by default). After that they are asked to call.
 */
function readToken(hash: string) {
  return new URLSearchParams(String(hash || '').replace(/^#/, '')).get('t') || '';
}

const STATUS: Record<string, string> = { scheduled: 'Booked', confirmed: 'Confirmed', inProgress: 'In progress', completed: 'Completed', cancelled: 'Cancelled', noShow: 'Missed' };
type Slot = { startTime: string; endTime: string };

function LookupForm({ call }: { call: ReturnType<typeof createBookingApi> }) {
  const [reference, setReference] = useState('');
  const [contact, setContact] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [result, setResult] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const local: Record<string, string> = {};
    if (!reference.trim()) local.reference = 'Enter the reference from your confirmation, e.g. BW-7KQ4MZ.';
    if (!contact.trim()) local.contact = 'Enter the email address or phone number you booked with.';
    setErrors(local);
    if (Object.keys(local).length) return;
    setBusy(true);
    setResult(null);
    try {
      const reply = await call<{ message: string }>('requestManageLink', { reference, contact });
      setResult({ kind: 'ok', text: reply.message });
    } catch (err: any) {
      if (err?.fields) setErrors(err.fields);
      setResult({ kind: 'err', text: err?.message || 'Something went wrong. Please try again.' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="bwb-card" aria-labelledby="bwb-lookup-h">
      <h1 id="bwb-lookup-h">Manage my appointment</h1>
      <p className="bwb-lead">
        Use the link in your confirmation email to view, reschedule or cancel. Can't find it? Enter your booking reference and the email or phone
        number you booked with, and we'll email you a new link.
      </p>
      {result && <div className={`bwb-alert ${result.kind}`} role={result.kind === 'err' ? 'alert' : 'status'}>{result.text}</div>}
      {result?.kind !== 'ok' && (
        <form onSubmit={submit} noValidate style={{ display: 'grid', gap: 14, marginTop: 8 }}>
          <div className="bwb-field">
            <label htmlFor="bwb-ref">Booking reference <span className="bwb-req" aria-hidden="true">*</span></label>
            <input id="bwb-ref" type="text" value={reference} onChange={(e) => setReference(e.target.value)} autoComplete="off" autoCapitalize="characters" spellCheck={false}
              placeholder="BW-7KQ4MZ" aria-required="true" aria-invalid={!!errors.reference} aria-describedby={errors.reference ? 'bwb-ref-err' : 'bwb-ref-help'} />
            {errors.reference ? <span id="bwb-ref-err" className="bwb-error">{errors.reference}</span> : <span id="bwb-ref-help" className="bwb-help">It's in your confirmation email and on the booking confirmation screen.</span>}
          </div>
          <div className="bwb-field">
            <label htmlFor="bwb-contact">Email or phone number <span className="bwb-req" aria-hidden="true">*</span></label>
            <input id="bwb-contact" type="text" inputMode="email" value={contact} onChange={(e) => setContact(e.target.value)} autoComplete="email"
              aria-required="true" aria-invalid={!!errors.contact} aria-describedby={errors.contact ? 'bwb-contact-err' : undefined} />
            {errors.contact && <span id="bwb-contact-err" className="bwb-error">{errors.contact}</span>}
          </div>
          <div className="bwb-nav" style={{ justifyContent: 'flex-start' }}>
            <button type="submit" className="bwb-btn" disabled={busy}>{busy ? 'Sending…' : 'Email me a link'}</button>
            <a className="bwb-btn ghost" href="/booking">Book an appointment</a>
          </div>
        </form>
      )}
      {result?.kind === 'ok' && (
        <div className="bwb-nav" style={{ justifyContent: 'flex-start' }}>
          <a className="bwb-btn ghost" href="/">Back to home</a>
          <button type="button" className="bwb-btn link" onClick={() => setResult(null)}>Try different details</button>
        </div>
      )}
    </section>
  );
}

/** The customer's own payments for this booking (from the server; read only, plus "complete payment" while held). */
function PaymentBlock({ booking, call, headers }: { booking: any; call: ReturnType<typeof createBookingApi>; headers: Record<string, string> }) {
  const p = booking.payment;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!p) return null;
  const awaiting = booking.bookingStatus === 'awaiting_payment';
  if (!awaiting && p.paidCents === 0 && p.refundedCents === 0) return null;
  const resume = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await call<{ checkoutUrl: string }>('retryPayment', {}, headers);
      if (!isStripeCheckoutUrl(r.checkoutUrl)) throw new Error('The payment page could not be opened.');
      window.location.assign(r.checkoutUrl);
    } catch (e: any) {
      setError(e.message);
      setBusy(false);
    }
  };
  return (
    <div className="bwb-section">
      <h2>Payment</h2>
      {error && <div className="bwb-alert err" role="alert">{error}</div>}
      {awaiting && (
        <>
          <p className="bwb-help">Waiting for your online payment. The appointment is confirmed once it is received.</p>
          <button type="button" className="bwb-btn" onClick={resume} disabled={busy}>Complete payment</button>
        </>
      )}
      {p.paidCents > 0 && <div className="bwb-sum-row"><span>Paid</span><strong>{money(p.paidCents / 100)}</strong></div>}
      {p.refundedCents > 0 && <div className="bwb-sum-row"><span>Refunded</span><span>{money(p.refundedCents / 100)}</span></div>}
      {p.totalKnown && p.outstandingCents > 0 && booking.status !== 'cancelled' && <div className="bwb-sum-row"><span>Remaining (at the salon)</span><span>{money(p.outstandingCents / 100)}</span></div>}
      {p.payments.filter((x: any) => x.receiptUrl).map((x: any, i: number) => (
        <a key={i} className="bwb-btn link" href={x.receiptUrl} target="_blank" rel="noopener noreferrer">Receipt ({money(x.amount)})</a>
      ))}
      {booking.status === 'cancelled' && p.paidCents > p.refundedCents && <p className="bwb-help">Your appointment is cancelled. Our team reviews refunds for cancelled paid appointments and will contact you.</p>}
    </div>
  );
}

export function ManagePage({ apiBase }: { apiBase: string }) {
  const call = useMemo(() => createBookingApi(apiBase), [apiBase]);
  const token = useRef(readToken(typeof window !== 'undefined' ? window.location.hash : ''));
  const headers = useMemo(() => ({ [TOKEN_HEADER]: token.current }), []);
  const [state, setState] = useState<{ kind: 'loading' } | { kind: 'lookup' } | { kind: 'error'; message: string } | { kind: 'ready'; booking: any }>(
    token.current ? { kind: 'loading' } : { kind: 'lookup' },
  );
  const [mode, setMode] = useState<'view' | 'cancel' | 'reschedule'>('view');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [month, setMonth] = useState('');
  const [dates, setDates] = useState<string[]>([]);
  const [datesLoading, setDatesLoading] = useState(false);
  const [date, setDate] = useState('');
  const [slots, setSlots] = useState<Slot[]>([]);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [slot, setSlot] = useState<Slot | null>(null);

  useEffect(() => {
    const previous = document.title;
    document.title = 'Your BeautyWithin booking';
    const meta = document.createElement('meta');
    meta.name = 'referrer';
    meta.content = 'no-referrer';
    document.head.appendChild(meta);
    return () => {
      document.title = previous;
      meta.remove();
    };
  }, []);

  const load = useCallback(() => {
    if (!token.current) return; // no link: the lookup form is shown
    call('manage', {}, headers)
      .then((booking) => setState({ kind: 'ready', booking }))
      .catch((e) => setState({ kind: 'error', message: e.message }));
  }, [call, headers]);
  useEffect(load, [load]);

  const booking = state.kind === 'ready' ? state.booking : null;
  const tz = booking?.timeZone || 'America/Chicago';

  // Reschedule: available days of the visible month, then times of the chosen day
  useEffect(() => {
    if (mode !== 'reschedule' || !month) return;
    let active = true;
    setDatesLoading(true);
    call<{ dates: string[] }>('rescheduleOptions', { month }, headers)
      .then((d) => active && setDates(d.dates || []))
      .catch((e) => active && setNotice({ kind: 'err', text: e.message }))
      .finally(() => active && setDatesLoading(false));
    return () => {
      active = false;
    };
  }, [mode, month, call, headers]);
  useEffect(() => {
    if (mode !== 'reschedule' || !date) return;
    let active = true;
    setSlotsLoading(true);
    setSlots([]);
    call<{ slots: Slot[] }>('rescheduleOptions', { date }, headers)
      .then((d) => active && setSlots((d.slots || []).filter((s) => s.startTime !== booking?.startTime)))
      .catch((e) => active && setNotice({ kind: 'err', text: e.message }))
      .finally(() => active && setSlotsLoading(false));
    return () => {
      active = false;
    };
  }, [mode, date, call, headers, booking?.startTime]);

  const startReschedule = () => {
    setNotice(null);
    setMonth(todayIn(tz).slice(0, 7));
    setDate('');
    setSlot(null);
    setMode('reschedule');
  };

  const confirmCancel = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await call('cancel', { reason }, headers);
      setState({ kind: 'ready', booking: { ...result, canCancel: false, canReschedule: false } });
      setMode('view');
      setNotice({ kind: 'ok', text: result.alreadyCancelled ? 'This appointment was already cancelled.' : 'Your appointment is cancelled. The time has been released.' });
    } catch (e: any) {
      setNotice({ kind: 'err', text: e.message });
      setMode('view');
      load();
    } finally {
      setBusy(false);
    }
  };

  const confirmReschedule = async () => {
    if (!slot) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await call('reschedule', { startTime: slot.startTime }, headers);
      setMode('view');
      setNotice({ kind: 'ok', text: `Done. Your appointment is now ${fmtDateLong(result.startTime, tz)} at ${fmtTime(result.startTime, tz)}.` });
      load();
    } catch (e: any) {
      setNotice({ kind: 'err', text: e.message });
      if (e.code === 'slot_taken' && date) {
        setSlot(null);
        setDate((d) => d);
        setSlotsLoading(true);
        call<{ slots: Slot[] }>('rescheduleOptions', { date }, headers).then((d) => setSlots(d.slots || [])).finally(() => setSlotsLoading(false));
      } else if (e.code === 'closed') {
        setMode('view');
        load();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bwb">
      <style>{bookingStyles + dialogStyles}</style>
      <header className="bwb-header"><a className="bwb-brand" href="/booking">BeautyWithin<small>Your booking</small></a></header>
      <main className="bwb-layout" style={{ gridTemplateColumns: 'minmax(0, 760px)', justifyContent: 'center' }}>
        <div className="bwb-main">
          {state.kind === 'loading' && <div className="bwb-card" aria-busy="true"><span className="bwb-sr">Loading your booking…</span>{[70, 90, 50].map((w, i) => <div key={i} className="bwb-skel" style={{ width: `${w}%` }} />)}</div>}
          {state.kind === 'lookup' && <LookupForm call={call} />}
          {state.kind === 'error' && (
            <div className="bwb-card" role="alert">
              <h1>We couldn't open this booking</h1>
              <p className="bwb-lead">{state.message}</p>
              <div className="bwb-nav" style={{ justifyContent: 'flex-start' }}>
                <a className="bwb-btn" href="/booking/manage" onClick={(e) => { e.preventDefault(); window.history.replaceState(null, '', '/booking/manage'); token.current = ''; setState({ kind: 'lookup' }); }}>Get a new link</a>
                <a className="bwb-btn ghost" href="/booking">Book an appointment</a>
              </div>
            </div>
          )}
          {notice && <div className={`bwb-alert ${notice.kind}`} role={notice.kind === 'err' ? 'alert' : 'status'}>{notice.text}</div>}
          {booking && (
            <section className="bwb-card" aria-labelledby="bwb-h">
              <h1 id="bwb-h">Your appointment</h1>
              <p style={{ margin: '0 0 12px' }}>Booking reference<br /><span className="bwb-ref">{booking.reference}</span></p>
              <Details booking={booking} tz={tz} />
              <PaymentBlock booking={booking} call={call} headers={headers} />

              {booking.status === 'cancelled' && (
                <div className="bwb-section">
                  <p style={{ marginTop: 0 }}>This appointment is cancelled.</p>
                  <a className="bwb-btn" href="/booking">Book another appointment</a>
                </div>
              )}

              {mode === 'view' && (booking.canCancel || booking.canReschedule) && (
                <div className="bwb-section">
                  <h2>Need to make a change?</h2>
                  <p className="bwb-help">You can change or cancel online until {booking.cutoffHours} hours before your appointment.</p>
                  <div className="bwb-nav" style={{ justifyContent: 'flex-start', marginTop: 8 }}>
                    {booking.canReschedule && <button type="button" className="bwb-btn ghost" onClick={startReschedule}>Reschedule</button>}
                    {booking.canCancel && <button type="button" className="bwb-btn ghost" onClick={() => { setNotice(null); setReason(''); setMode('cancel'); }}>Cancel appointment</button>}
                  </div>
                </div>
              )}
              {mode === 'view' && booking.mustCall && (
                <p className="bwb-help" style={{ marginTop: 16 }}>Online changes close {booking.cutoffHours} hours before the appointment. To cancel or reschedule now, please call us{booking.business?.phone ? ` at ${booking.business.phone}` : ''}.</p>
              )}

              {mode === 'reschedule' && (
                <div className="bwb-section">
                  <h2>Choose a new time</h2>
                  <p className="bwb-help">Same services and technician ({booking.technician}). Times are in {zoneLabel(tz)}. Your current time stays booked until you confirm a new one.</p>
                  <div className="bwb-dt">
                    <Calendar
                      month={month || todayIn(tz).slice(0, 7)} today={todayIn(tz)} lastDate={addDaysYmd(todayIn(tz), 366)}
                      available={dates} loading={datesLoading} selected={date}
                      onMonth={(m) => { setMonth(m); setDate(''); setSlot(null); }}
                      onSelect={(d) => { setDate(d); setSlot(null); }}
                    />
                    <div className="bwb-slots" aria-live="polite">
                      {!date ? <p className="bwb-empty">{datesLoading ? 'Finding available days…' : dates.length ? 'Choose a highlighted day.' : 'No available days this month. Try the next month.'}</p>
                        : slotsLoading ? <div className="bwb-skel" style={{ width: '80%' }} />
                          : !slots.length ? <p className="bwb-empty">No times left on {fmtYmd(date)}.</p>
                            : <SlotGroups slots={slots} tz={tz} selected={slot} onSelect={setSlot} dateLabel={fmtYmd(date)} />}
                    </div>
                  </div>
                  <div className="bwb-nav">
                    <button type="button" className="bwb-btn ghost" disabled={busy} onClick={() => setMode('view')}>Keep my current time</button>
                    <button type="button" className="bwb-btn" disabled={!slot || busy} onClick={confirmReschedule}>
                      {busy ? 'Saving…' : slot ? `Move to ${fmtTime(slot.startTime, tz)}, ${fmtYmd(date)}` : 'Choose a time'}
                    </button>
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      </main>

      {booking && mode === 'cancel' && (
        <div className="bwb-backdrop" role="presentation" onClick={(e) => { if (e.target === e.currentTarget && !busy) setMode('view'); }}>
          <div className="bwb-dialog" role="dialog" aria-modal="true" aria-labelledby="bwb-cancel-h">
            <h2 id="bwb-cancel-h">Cancel this appointment?</h2>
            <Details booking={booking} tz={tz} />
            <div className="bwb-field" style={{ marginTop: 14 }}>
              <label htmlFor="bwb-reason">Reason <span className="bwb-opt">(optional)</span></label>
              <textarea id="bwb-reason" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
            </div>
            <div className="bwb-nav">
              <button type="button" className="bwb-btn ghost" disabled={busy} onClick={() => setMode('view')} autoFocus>Keep appointment</button>
              <button type="button" className="bwb-btn" disabled={busy} onClick={confirmCancel}>{busy ? 'Cancelling…' : 'Yes, cancel it'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function Details({ booking: b, tz }: { booking: any; tz: string }) {
  return (
    <>
      <dl className="bwb-dl">
        <dt>Status</dt><dd>{STATUS[b.status] || b.status}</dd>
        {b.startTime && <><dt>Date</dt><dd>{fmtDateLong(b.startTime, tz)}</dd><dt>Time</dt><dd>{fmtTime(b.startTime, tz)} – {fmtTime(b.endTime, tz)} ({zoneLabel(tz)})</dd></>}
        <dt>Technician</dt><dd>{b.technician || 'To be assigned'}</dd>
        <dt>Duration</dt><dd>{minutes(b.durationMinutes)}</dd>
      </dl>
      <h3>Services</h3>
      <ul className="bwb-sum-list">{b.services.map((s: any, i: number) => <li key={i}><span>{s.name}</span><span>{s.included ? 'Included in membership' : money(s.price)}</span></li>)}</ul>
      <div className="bwb-sum-row bwb-sum-total"><span>Estimated total</span><span>{money(b.estimatedTotal)}</span></div>
    </>
  );
}

export default ManagePage;

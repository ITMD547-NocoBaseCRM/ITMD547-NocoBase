import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TOKEN_HEADER, addDaysYmd, createBookingApi, fmtDateLong, fmtTime, fmtYmd, minutes, money, todayIn, zoneLabel } from './api';
import { Calendar, SlotGroups } from './BookingPage';
import { bookingStyles, dialogStyles } from './styles';

/**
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

export function ManagePage({ apiBase }: { apiBase: string }) {
  const call = useMemo(() => createBookingApi(apiBase), [apiBase]);
  const token = useRef(readToken(typeof window !== 'undefined' ? window.location.hash : ''));
  const headers = useMemo(() => ({ [TOKEN_HEADER]: token.current }), []);
  const [state, setState] = useState<{ kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready'; booking: any }>({ kind: 'loading' });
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
    if (!token.current) {
      setState({ kind: 'error', message: 'This link is incomplete. Please open the full link from your confirmation email.' });
      return;
    }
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
          {state.kind === 'error' && <div className="bwb-card" role="alert"><h1>We couldn't open this booking</h1><p className="bwb-lead">{state.message}</p><a className="bwb-btn ghost" href="/booking">Book an appointment</a></div>}
          {notice && <div className={`bwb-alert ${notice.kind}`} role={notice.kind === 'err' ? 'alert' : 'status'}>{notice.text}</div>}
          {booking && (
            <section className="bwb-card" aria-labelledby="bwb-h">
              <h1 id="bwb-h">Your appointment</h1>
              <p style={{ margin: '0 0 12px' }}>Booking reference<br /><span className="bwb-ref">{booking.reference}</span></p>
              <Details booking={booking} tz={tz} />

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

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { TOKEN_HEADER, createBookingApi, fmtDateLong, fmtTime, minutes, money, zoneLabel } from './api';
import { bookingStyles } from './styles';

/**
 * Booking management page (/booking/manage#t=<token>). The token is in the URL fragment, which browsers never send
 * to a server or in a Referer header; it reaches the API only in a request header. Customers can view their booking
 * and ask the salon to cancel or reschedule it (the front desk is notified and makes the change).
 */
function readToken(hash: string) {
  return new URLSearchParams(String(hash || '').replace(/^#/, '')).get('t') || '';
}

const STATUS: Record<string, string> = { scheduled: 'Booked', confirmed: 'Confirmed', inProgress: 'In progress', completed: 'Completed', cancelled: 'Cancelled', noShow: 'Missed' };

export function ManagePage({ apiBase }: { apiBase: string }) {
  const call = useMemo(() => createBookingApi(apiBase), [apiBase]);
  const token = useRef(readToken(typeof window !== 'undefined' ? window.location.hash : ''));
  const [state, setState] = useState<{ kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready'; booking: any }>({ kind: 'loading' });
  const [kind, setKind] = useState<'cancel' | 'reschedule' | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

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

  useEffect(() => {
    if (!token.current) {
      setState({ kind: 'error', message: 'This link is incomplete. Please open the full link from your confirmation email.' });
      return;
    }
    call('manage', {}, { [TOKEN_HEADER]: token.current })
      .then((booking) => setState({ kind: 'ready', booking }))
      .catch((e) => setState({ kind: 'error', message: e.message }));
  }, [call]);

  const submit = async () => {
    if (!kind) return;
    setBusy(true);
    setError(null);
    try {
      await call('requestChange', { kind, message }, { [TOKEN_HEADER]: token.current });
      setSent(kind);
      setKind(null);
      setMessage('');
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bwb">
      <style>{bookingStyles}</style>
      <header className="bwb-header"><a className="bwb-brand" href="https://www.beautywithinchicago.com/">BeautyWithin<small>Your booking</small></a></header>
      <main className="bwb-layout" style={{ gridTemplateColumns: 'minmax(0, 720px)', justifyContent: 'center' }}>
        <div className="bwb-main">
          {state.kind === 'loading' && <div className="bwb-card" aria-busy="true"><span className="bwb-sr">Loading your booking…</span>{[70, 90, 50].map((w, i) => <div key={i} className="bwb-skel" style={{ width: `${w}%` }} />)}</div>}
          {state.kind === 'error' && <div className="bwb-card" role="alert"><h1>We couldn't open this booking</h1><p className="bwb-lead">{state.message}</p><a className="bwb-btn ghost" href="/booking">Book an appointment</a></div>}
          {state.kind === 'ready' && (() => {
            const b = state.booking;
            const tz = b.timeZone;
            return (
              <section className="bwb-card" aria-labelledby="bwb-h">
                <h1 id="bwb-h">Your appointment</h1>
                <p style={{ margin: '0 0 12px' }}>Booking reference<br /><span className="bwb-ref">{b.reference}</span></p>
                <dl className="bwb-dl">
                  <dt>Status</dt><dd>{STATUS[b.status] || b.status}{b.changeRequested && !sent ? ' · change requested' : ''}</dd>
                  {b.startTime && <><dt>Date</dt><dd>{fmtDateLong(b.startTime, tz)}</dd><dt>Time</dt><dd>{fmtTime(b.startTime, tz)} – {fmtTime(b.endTime, tz)} ({zoneLabel(tz)})</dd></>}
                  <dt>Technician</dt><dd>{b.technician || 'To be assigned'}</dd>
                  <dt>Duration</dt><dd>{minutes(b.durationMinutes)}</dd>
                </dl>
                <h3>Services</h3>
                <ul className="bwb-sum-list">{b.services.map((s: any, i: number) => <li key={i}><span>{s.name}</span><span>{s.included ? 'Included in membership' : money(s.price)}</span></li>)}</ul>
                <div className="bwb-sum-row bwb-sum-total"><span>Estimated total</span><span>{money(b.estimatedTotal)}</span></div>

                {sent && <div className="bwb-alert ok" role="status">Thanks, we received your {sent === 'cancel' ? 'cancellation' : 'reschedule'} request. Our front desk will contact you to confirm. Your appointment stays booked until they do.</div>}
                {b.canRequestChange ? (
                  <div className="bwb-section">
                    <h2>Need to make a change?</h2>
                    <p className="bwb-help">Send a request and our front desk will confirm it with you{b.business?.phone ? `, or call ${b.business.phone}` : ''}.</p>
                    <div className="bwb-nav" style={{ justifyContent: 'flex-start', marginTop: 8 }}>
                      <button type="button" className="bwb-btn ghost" aria-pressed={kind === 'reschedule'} onClick={() => setKind('reschedule')}>Request to reschedule</button>
                      <button type="button" className="bwb-btn ghost" aria-pressed={kind === 'cancel'} onClick={() => setKind('cancel')}>Request to cancel</button>
                    </div>
                    {kind && (
                      <div style={{ marginTop: 14 }}>
                        <div className="bwb-field">
                          <label htmlFor="bwb-msg">{kind === 'reschedule' ? 'Which days or times would work for you?' : 'Anything we should know? (optional)'}</label>
                          <textarea id="bwb-msg" maxLength={1000} value={message} onChange={(e) => setMessage(e.target.value)} />
                        </div>
                        {error && <p className="bwb-error" role="alert">{error}</p>}
                        <div className="bwb-nav" style={{ justifyContent: 'flex-start' }}>
                          <button type="button" className="bwb-btn" disabled={busy} onClick={submit}>{busy ? 'Sending…' : 'Send request'}</button>
                          <button type="button" className="bwb-btn link" onClick={() => setKind(null)}>Never mind</button>
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  !sent && <p className="bwb-help" style={{ marginTop: 16 }}>This appointment can no longer be changed online.{b.business?.phone ? ` Please call ${b.business.phone}.` : ''}</p>
                )}
              </section>
            );
          })()}
        </div>
      </main>
    </div>
  );
}

export default ManagePage;

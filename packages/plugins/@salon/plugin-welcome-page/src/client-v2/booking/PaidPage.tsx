import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PAY_STORAGE, TOKEN_HEADER, createBookingApi, fmtDateLong, fmtTime, isStripeCheckoutUrl, money } from './api';
import { bookingStyles } from './styles';

/**
 * Return page after Stripe Checkout (/booking/paid?ref=…[&cancelled=1]).
 *
 * The page never decides that a payment succeeded: it asks the server, which only reports a payment once a
 * verified Stripe event (or a server-side check with Stripe) has recorded it. While that hasn't happened yet it
 * shows "confirming". The booking is read with the management token kept in this browser tab when the customer
 * left for Stripe; nothing sensitive is passed through Stripe's URLs. Payment links sent by the salon (no token)
 * get a simple thank-you: the payment shows on the appointment once Stripe confirms it (the CRM sends no email
 * for link payments; Stripe sends its own receipt if receipt emails are enabled in the Stripe account).
 */

type Status = {
  reference: string; bookingStatus: string; appointmentStatus: string; startTime: string; timeZone: string;
  payment: null | { netCents: number; outstandingCents: number; paymentStatus: string; payments: Array<{ amount: number; status: string; method: string; receiptUrl: string | null }>; attempt: null | { status: string; amountCents: number; expiresAt: string } };
};

const POLL_MS = 2500;
const POLL_LIMIT_MS = 60_000;

function readToken(ref: string): { token: string | null; manageUrl: string | null } {
  try {
    const saved = JSON.parse(sessionStorage.getItem(PAY_STORAGE(ref)) || 'null');
    const manageUrl: string | null = saved?.manageUrl || null;
    const token = manageUrl ? new URL(manageUrl).hash.replace(/^#t=/, '') : null;
    return { token: token && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null, manageUrl };
  } catch {
    return { token: null, manageUrl: null };
  }
}

export function PaidPage({ apiBase }: { apiBase: string }) {
  const call = useMemo(() => createBookingApi(apiBase), [apiBase]);
  const params = new URLSearchParams(window.location.search);
  const ref = (params.get('ref') || '').toUpperCase().slice(0, 12);
  const cancelled = params.get('cancelled') === '1';
  const membership = params.get('membership') === '1';
  const portal = params.get('portal') === '1';
  const { token, manageUrl } = useMemo(() => readToken(ref), [ref]);
  const headers = useMemo(() => (token ? { [TOKEN_HEADER]: token } : ({} as Record<string, string>)), [token]);
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const started = useRef(Date.now());
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    document.title = 'Your booking payment · BeautyWithin';
  }, []);

  const load = useCallback(async () => {
    if (!token) return null;
    try {
      const s = await call<Status>('paymentStatus', {}, headers);
      setStatus(s);
      return s;
    } catch (e: any) {
      setError(e.message);
      return null;
    }
  }, [call, headers, token]);

  // Poll while the payment is being confirmed (webhooks can take a few seconds).
  useEffect(() => {
    let timer: any;
    const tick = async () => {
      const s = await load();
      const waiting = s && s.bookingStatus === 'awaiting_payment' && !cancelled;
      if (waiting && Date.now() - started.current < POLL_LIMIT_MS) timer = setTimeout(tick, POLL_MS);
      else if (waiting) setTimedOut(true);
    };
    tick();
    return () => clearTimeout(timer);
  }, [load, cancelled]);

  useEffect(() => {
    heading.current?.focus();
  }, [status?.bookingStatus]);

  const retry = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await call<{ checkoutUrl: string }>('retryPayment', {}, headers);
      if (!isStripeCheckoutUrl(r.checkoutUrl)) throw new Error('The payment page could not be opened.');
      window.location.assign(r.checkoutUrl);
    } catch (e: any) {
      setError(e.message);
      load();
      setBusy(false);
    }
  };

  const payAtStudio = async () => {
    setBusy(true);
    setError(null);
    try {
      setStatus(await call<Status>('payAtStudio', {}, headers));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const tz = status?.timeZone || 'America/Chicago';
  const when = status?.startTime ? `${fmtDateLong(status.startTime, tz)} at ${fmtTime(status.startTime, tz)}` : '';
  const p = status?.payment;
  const receipt = p?.payments.find((x) => x.status === 'paid' && x.receiptUrl)?.receiptUrl || null;

  let body: React.ReactNode;
  if (!token && portal) {
    // Back from Stripe's customer portal (link sent by the salon).
    body = <><h1 ref={heading} tabIndex={-1}>All set</h1><p className="bwb-lead">Any changes you made to your membership are saved with Stripe, and the salon sees them within a minute. To make more changes, open the link you received again while it is still valid.</p></>;
  } else if (!token && membership) {
    // Membership sign-up links sent by the salon (Stripe subscription Checkout).
    body = cancelled ? (
      <><h1 ref={heading} tabIndex={-1}>Membership not set up</h1><p className="bwb-lead">Nothing was charged. You can go back to the link you received to try again.</p></>
    ) : (
      <><h1 ref={heading} tabIndex={-1}>Thank you!</h1><p className="bwb-lead">Your membership is being set up. The salon sees it as soon as Stripe confirms it, usually within a minute. Stripe charges the card every month until you cancel; ask the salon to cancel at any time.</p></>
    );
  } else if (!token) {
    body = cancelled ? (
      <><h1 ref={heading} tabIndex={-1}>Payment not completed</h1><p className="bwb-lead">Nothing was charged. You can go back to the payment link you received to try again.</p></>
    ) : (
      <><h1 ref={heading} tabIndex={-1}>Thank you!</h1><p className="bwb-lead">Your payment was submitted. The salon sees it as soon as Stripe confirms it, usually within a minute. You don't need to do anything else.</p></>
    );
  } else if (!status && !error) {
    body = <div aria-busy="true"><span className="bwb-sr">Loading…</span><div className="bwb-skel" style={{ width: '70%' }} /><div className="bwb-skel" style={{ width: '50%' }} /></div>;
  } else if (status?.bookingStatus === 'booked' && p && p.netCents > 0) {
    body = (
      <>
        <h1 ref={heading} tabIndex={-1}>You're booked and paid</h1>
        <p className="bwb-lead">We received your payment of <strong>{money(p.netCents / 100)}</strong>. A confirmation email is on its way.</p>
        <p style={{ margin: '0 0 12px' }}>Booking reference<br /><span className="bwb-ref">{status.reference}</span></p>
        {when && <p>{when}</p>}
        {p.outstandingCents > 0 ? <p>Remaining balance, paid at the salon: <strong>{money(p.outstandingCents / 100)}</strong></p> : <p>Paid in full.</p>}
        <div className="bwb-nav" style={{ justifyContent: 'flex-start' }}>
          {receipt && <a className="bwb-btn ghost" href={receipt} target="_blank" rel="noopener noreferrer">View receipt</a>}
          {manageUrl && <a className="bwb-btn ghost" href={manageUrl}>View or change booking</a>}
        </div>
      </>
    );
  } else if (status?.bookingStatus === 'booked') {
    body = (
      <>
        <h1 ref={heading} tabIndex={-1}>You're booked</h1>
        <p className="bwb-lead">Your appointment is confirmed{when ? ` for ${when}` : ''}. You'll pay at the salon. A confirmation email is on its way.</p>
        {manageUrl && <a className="bwb-btn ghost" href={manageUrl}>View or change booking</a>}
      </>
    );
  } else if (status?.bookingStatus === 'awaiting_payment' && cancelled) {
    const until = p?.attempt?.expiresAt ? fmtTime(p.attempt.expiresAt, tz) : null;
    body = (
      <>
        <h1 ref={heading} tabIndex={-1}>Payment not completed</h1>
        <p className="bwb-lead">Nothing was charged. {until ? `Your time is held until ${until}.` : 'Your time is held for a short while.'} It is booked only once the payment is received.</p>
        <div className="bwb-nav" style={{ justifyContent: 'flex-start' }}>
          <button type="button" className="bwb-btn" onClick={retry} disabled={busy}>Return to payment</button>
          <button type="button" className="bwb-btn ghost" onClick={payAtStudio} disabled={busy}>Pay at the salon instead</button>
          {manageUrl && <a className="bwb-btn link" href={manageUrl}>Cancel or change</a>}
        </div>
      </>
    );
  } else if (status?.bookingStatus === 'awaiting_payment') {
    body = timedOut ? (
      <><h1 ref={heading} tabIndex={-1}>Still confirming your payment</h1><p className="bwb-lead">This is taking longer than usual. You don't need to pay again: we'll email your confirmation as soon as the payment is confirmed.</p></>
    ) : (
      <div aria-live="polite"><h1 ref={heading} tabIndex={-1}><span className="bwb-spinner" aria-hidden="true" /> Confirming your payment…</h1><p className="bwb-lead">This usually takes a few seconds. Please keep this page open.</p></div>
    );
  } else if (status?.bookingStatus === 'payment_expired' || status?.bookingStatus === 'payment_failed') {
    body = (
      <><h1 ref={heading} tabIndex={-1}>This booking was not completed</h1><p className="bwb-lead">The time held for your payment ended and nothing was charged. Please book again.</p><a className="bwb-btn" href="/booking">Book an appointment</a></>
    );
  } else if (status?.bookingStatus === 'payment_exception') {
    body = (
      <><h1 ref={heading} tabIndex={-1}>We received your payment</h1><p className="bwb-lead">Your payment came through, but we couldn't confirm the time you chose. Our team has been notified and will contact you shortly to rebook or refund. You don't need to pay again.</p></>
    );
  } else {
    body = <><h1 ref={heading} tabIndex={-1}>Your booking</h1><p className="bwb-lead">{status ? `Reference ${status.reference}.` : ''} Use the link in your confirmation email to see the details.</p></>;
  }

  return (
    <div className="bwb">
      <style>{bookingStyles}</style>
      <header className="bwb-header"><a className="bwb-brand" href="/">BeautyWithin<small>Your booking</small></a></header>
      <main className="bwb-layout" style={{ gridTemplateColumns: 'minmax(0, 640px)', justifyContent: 'center' }}>
        <div className="bwb-main">
          <section className="bwb-card" aria-live="polite">
            {error && <div className="bwb-alert err" role="alert">{error}</div>}
            {body}
          </section>
        </div>
      </main>
    </div>
  );
}

export default PaidPage;

import { QRCode } from 'antd';
import React, { useCallback, useEffect, useRef, useState } from 'react';

/**
 * /attendance-kiosk – the studio tablet. Shows a rotating QR code that employees scan from My Attendance.
 * The tablet needs no NocoBase sign-in: it is enrolled once with a one-time code from Attendance Settings and then
 * identified by an HttpOnly cookie the page itself can't read. Requests are plain fetch without any user token,
 * so a staff member signed in on the same browser doesn't change what the kiosk can do.
 */

type Status = {
  serverNow: string; registered: boolean; brand: { title: string; timeZone: string };
  kiosk?: { id: string; name: string; status: string }; location?: { name: string; timeZone: string; address: string } | null;
  qrEnabled?: boolean; networkEnabled?: boolean; networkApproved?: boolean; ttlSeconds?: number;
};
type Token = { qrEnabled: boolean; qr?: string; serverNow: string; expiresAt?: string; rotateAt?: string; ttlSeconds?: number };
type ApiError = { code: string; message: string; status: number };

async function call<T>(base: string, action: string, body: any = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${base.replace(/\/?$/, '/')}attendanceKiosk:${action}`, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch {
    throw { code: 'offline', message: 'No connection to the server.', status: 0 } as ApiError;
  }
  const json: any = await res.json().catch(() => null);
  if (!res.ok) throw { code: json?.errors?.[0]?.code || 'server', message: json?.errors?.[0]?.message || 'The kiosk service is unavailable.', status: res.status } as ApiError;
  return (json && 'data' in json ? json.data : json) as T;
}

const fmt = (ms: number, tz: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { timeZone: tz, ...o }).format(new Date(ms));

export function KioskPage({ apiBase }: { apiBase: string }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [token, setToken] = useState<Token | null>(null);
  const [problem, setProblem] = useState<ApiError | null>(null);
  const [online, setOnline] = useState(true);
  const [offset, setOffset] = useState(0); // server clock − device clock
  const [, tick] = useState(0);
  const [code, setCode] = useState('');
  const [enrolling, setEnrolling] = useState(false);
  const [enrollError, setEnrollError] = useState<string | null>(null);
  const timer = useRef<any>(null);
  const now = () => Date.now() + offset;

  const sync = (serverNow: string) => setOffset(new Date(serverNow).getTime() - Date.now());

  const loadStatus = useCallback(async () => {
    try {
      const s = await call<Status>(apiBase, 'status');
      sync(s.serverNow);
      setStatus(s);
      setOnline(true);
      return s;
    } catch (e: any) {
      setOnline(e?.code !== 'offline' ? true : false);
      if (e?.code !== 'offline') setProblem(e);
      return null;
    }
  }, [apiBase]);

  const refresh = useCallback(async () => {
    clearTimeout(timer.current);
    let wait = 15_000;
    try {
      const t = await call<Token>(apiBase, 'token');
      sync(t.serverNow);
      setOnline(true);
      setProblem(null);
      setToken(t);
      if (t.qrEnabled && t.rotateAt) wait = Math.max(3000, new Date(t.rotateAt).getTime() - new Date(t.serverNow).getTime());
    } catch (e: any) {
      setToken(null);
      if (e?.code === 'offline') setOnline(false);
      else setProblem(e);
      if (e?.code === 'kiosk_unregistered') return loadStatus();
      wait = e?.code === 'offline' ? 5000 : 20_000;
    }
    timer.current = setTimeout(refresh, wait);
  }, [apiBase, loadStatus]);

  useEffect(() => {
    document.title = 'Attendance kiosk';
  }, []);

  useEffect(() => {
    loadStatus().then((s) => {
      if (s?.registered) refresh();
    });
    const clock = setInterval(() => tick((x) => x + 1), 1000);
    const statusTimer = setInterval(loadStatus, 60_000);
    const goOnline = () => refresh();
    window.addEventListener('online', goOnline);
    // Keep the tablet screen on where the browser allows it.
    let lock: any = null;
    const wake = async () => {
      try {
        lock = await (navigator as any).wakeLock?.request('screen');
      } catch {
        lock = null;
      }
    };
    wake();
    const onVisible = () => document.visibilityState === 'visible' && (wake(), refresh());
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearTimeout(timer.current);
      clearInterval(clock);
      clearInterval(statusTimer);
      window.removeEventListener('online', goOnline);
      document.removeEventListener('visibilitychange', onVisible);
      lock?.release?.().catch?.(() => undefined);
    };
  }, [loadStatus, refresh]);

  const enroll = async (e: React.FormEvent) => {
    e.preventDefault();
    setEnrolling(true);
    setEnrollError(null);
    try {
      const s = await call<Status>(apiBase, 'enroll', { code });
      setStatus(s);
      setCode('');
      refresh();
    } catch (err: any) {
      setEnrollError(err?.message || 'Enrollment failed.');
    } finally {
      setEnrolling(false);
    }
  };

  const tz = status?.location?.timeZone || status?.brand.timeZone || 'America/Chicago';
  const page: React.CSSProperties = { minHeight: '100vh', background: '#faf7f5', color: '#2b2321', fontFamily: 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif', display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '24px 16px', boxSizing: 'border-box' };
  const card: React.CSSProperties = { background: '#fff', borderRadius: 20, boxShadow: '0 10px 30px rgba(60,30,20,.08)', padding: 'clamp(16px, 4vw, 32px)', width: 'min(100%, 560px)', textAlign: 'center', boxSizing: 'border-box' };
  const pill = (ok: boolean, text: string) => (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderRadius: 999, fontSize: 13, background: ok ? '#e8f5ec' : '#fdecea', color: ok ? '#1e6b3a' : '#9b2c22' }}>
      <span aria-hidden style={{ width: 8, height: 8, borderRadius: 4, background: ok ? '#2f9e5b' : '#d64535' }} />{text}
    </span>
  );

  const header = (
    <div style={{ textAlign: 'center', marginBottom: 18 }}>
      <div style={{ fontSize: 'clamp(22px, 5vw, 32px)', fontWeight: 700, letterSpacing: 0.3 }}>{status?.brand.title || 'Beauty Within'}</div>
      <div style={{ fontSize: 15, opacity: 0.75 }}>{status?.location?.name ? `${status.location.name} · Attendance` : 'Attendance kiosk'}</div>
      <div style={{ fontSize: 'clamp(28px, 7vw, 44px)', fontWeight: 600, marginTop: 8, fontVariantNumeric: 'tabular-nums' }}>{fmt(now(), tz, { hour: 'numeric', minute: '2-digit', second: '2-digit' })}</div>
      <div style={{ fontSize: 15, opacity: 0.75 }}>{fmt(now(), tz, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}</div>
    </div>
  );

  if (!status) {
    return <main style={page}>{header}<div style={card}>{online ? 'Loading…' : 'No connection to the server. Retrying…'}</div></main>;
  }

  if (!status.registered) {
    return (
      <main style={page}>
        {header}
        <form style={card} onSubmit={enroll}>
          <h1 style={{ fontSize: 22, margin: '0 0 8px' }}>Register this kiosk</h1>
          <p style={{ margin: '0 0 16px', lineHeight: 1.5, opacity: 0.8 }}>An Admin creates a one-time enrollment code under Attendance Settings → Kiosks. Enter it here to make this device the studio's attendance kiosk.</p>
          <label htmlFor="bw-kiosk-code" style={{ display: 'block', textAlign: 'left', fontWeight: 600, marginBottom: 6 }}>Enrollment code</label>
          <input id="bw-kiosk-code" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" autoCapitalize="characters" spellCheck={false} placeholder="XXXXX-XXXXX"
            style={{ width: '100%', boxSizing: 'border-box', fontSize: 24, letterSpacing: 3, textAlign: 'center', padding: '12px 10px', borderRadius: 10, border: '1px solid #d9cfc9' }} />
          {enrollError ? <div role="alert" style={{ color: '#9b2c22', marginTop: 10 }}>{enrollError}</div> : null}
          <button type="submit" disabled={enrolling || code.replace(/[^A-Za-z0-9]/g, '').length !== 10}
            style={{ marginTop: 16, width: '100%', minHeight: 48, borderRadius: 10, border: 0, background: '#8a4b3c', color: '#fff', fontSize: 17, fontWeight: 600, opacity: enrolling ? 0.6 : 1, cursor: 'pointer' }}>
            {enrolling ? 'Registering…' : 'Register kiosk'}
          </button>
        </form>
      </main>
    );
  }

  const remaining = token?.rotateAt ? Math.max(0, Math.ceil((new Date(token.rotateAt).getTime() - now()) / 1000)) : 0;
  const total = token?.rotateAt && token?.serverNow ? Math.max(1, Math.round((new Date(token.rotateAt).getTime() - new Date(token.serverNow).getTime()) / 1000)) : 1;
  let body: React.ReactNode;
  if (!online) body = <p style={{ fontSize: 18 }}>No connection to the server. The code will come back automatically when the connection returns.</p>;
  else if (problem) body = <p role="alert" style={{ fontSize: 18, color: '#9b2c22', lineHeight: 1.5 }}>{problem.message}</p>;
  else if (token && !token.qrEnabled) body = <p style={{ fontSize: 18, lineHeight: 1.5 }}>QR verification is switched off. Employees can clock in from My Attendance without scanning.</p>;
  else if (token?.qr) {
    body = (
      <>
        <div style={{ display: 'flex', justifyContent: 'center' }}>
          <QRCode value={token.qr} size={Math.min(360, Math.max(220, Math.floor(Math.min(window.innerWidth, window.innerHeight) * 0.5)))} errorLevel="M" bordered={false} color="#000" bgColor="#fff" />
        </div>
        <div style={{ fontSize: 20, fontWeight: 600, marginTop: 10 }}>Scan from My Attendance to clock in or out</div>
        <div aria-live="polite" style={{ marginTop: 8, fontSize: 15, opacity: 0.8 }}>New code in {remaining}s</div>
        <div aria-hidden style={{ height: 6, borderRadius: 3, background: '#efe7e2', marginTop: 8, overflow: 'hidden' }}>
          <div style={{ height: '100%', width: `${Math.min(100, (remaining / total) * 100)}%`, background: '#8a4b3c', transition: 'width 1s linear' }} />
        </div>
      </>
    );
  } else body = <p>Loading code…</p>;

  return (
    <main style={page}>
      {header}
      <section style={card} aria-label="Attendance QR code">{body}</section>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'center', marginTop: 16 }}>
        {pill(online, online ? 'Connected' : 'Offline')}
        {pill(status.kiosk?.status === 'active', status.kiosk ? `Kiosk: ${status.kiosk.name}${status.kiosk.status !== 'active' ? ` (${status.kiosk.status})` : ''}` : 'Not registered')}
        {status.networkEnabled ? pill(!!status.networkApproved, status.networkApproved ? 'Studio network' : 'Not on the studio network') : null}
      </div>
    </main>
  );
}

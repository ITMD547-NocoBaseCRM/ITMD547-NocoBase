import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import jsQR from 'jsqr';

/**
 * QR scanner for attendance (opened from the My Attendance block through `window.__bwAttendance.openQrScanner`).
 * Uses the rear camera when there is one, decodes with the browser's BarcodeDetector when available and jsQR
 * otherwise, and always stops the camera when it closes. It only reads the code: the server decides whether it is
 * valid, so nothing here can be used to skip verification.
 */

type Props = { title: string; onResult: (text: string | null) => void };

export function cameraErrorMessage(error: any): string {
  const name = error?.name || '';
  if (typeof window !== 'undefined' && !window.isSecureContext) return 'The camera only works on a secure (HTTPS) connection. Open the app over HTTPS and try again.';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Camera access was blocked. Allow camera access for this site in your browser settings, then try again.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No camera was found on this device. Use a phone or tablet with a camera.';
  if (name === 'NotReadableError' || name === 'AbortError') return 'The camera is being used by another app. Close it and try again.';
  return 'The camera could not be started. Try again, or reload the page.';
}

function Scanner({ title, onResult }: Props) {
  const video = useRef<HTMLVideoElement | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const done = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(true);
  const [attempt, setAttempt] = useState(0);

  const stop = useCallback(() => {
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
    if (video.current) video.current.srcObject = null;
  }, []);

  const finish = useCallback((text: string | null) => {
    if (done.current) return;
    done.current = true;
    stop();
    onResult(text);
  }, [onResult, stop]);

  useEffect(() => {
    let cancelled = false;
    let timer: any = null;
    const Detector = (window as any).BarcodeDetector;
    let detector: any = null;
    setError(null);
    setStarting(true);
    (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('no media devices'), { name: window.isSecureContext ? 'NotFoundError' : 'SecurityError' });
        const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
        if (cancelled) return s.getTracks().forEach((t) => t.stop());
        stream.current = s;
        const v = video.current!;
        v.srcObject = s;
        v.setAttribute('playsinline', 'true');
        await v.play();
        setStarting(false);
        try {
          if (Detector && (await Detector.getSupportedFormats?.())?.includes('qr_code')) detector = new Detector({ formats: ['qr_code'] });
        } catch {
          detector = null;
        }
        const tick = async () => {
          if (cancelled || done.current) return;
          const vv = video.current;
          if (vv && vv.readyState >= 2 && vv.videoWidth) {
            let text: string | null = null;
            if (detector) {
              try {
                const codes = await detector.detect(vv);
                text = codes?.[0]?.rawValue || null;
              } catch {
                detector = null;
              }
            } else {
              const c = canvas.current!;
              const scale = Math.min(1, 640 / vv.videoWidth);
              c.width = Math.round(vv.videoWidth * scale);
              c.height = Math.round(vv.videoHeight * scale);
              const g = c.getContext('2d', { willReadFrequently: true } as any) as CanvasRenderingContext2D;
              g.drawImage(vv, 0, 0, c.width, c.height);
              const img = g.getImageData(0, 0, c.width, c.height);
              text = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })?.data || null;
            }
            if (text) return finish(text);
          }
          timer = setTimeout(tick, 150);
        };
        tick();
      } catch (e) {
        if (!cancelled) {
          setStarting(false);
          setError(cameraErrorMessage(e));
        }
      }
    })();
    // Leaving the tab stops the camera; coming back needs a new scan.
    const onHide = () => document.visibilityState === 'hidden' && finish(null);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onHide);
      stop();
    };
  }, [attempt, finish, stop]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && finish(null);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [finish]);

  const btn: React.CSSProperties = { minHeight: 44, padding: '0 18px', borderRadius: 8, border: '1px solid rgba(255,255,255,.5)', background: 'transparent', color: '#fff', fontSize: 16, cursor: 'pointer' };
  return (
    <div role="dialog" aria-modal="true" aria-label={title} style={{ position: 'fixed', inset: 0, zIndex: 3000, background: 'rgba(0,0,0,.92)', color: '#fff', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 16, gap: 14 }}>
      <div style={{ fontSize: 18, fontWeight: 600, textAlign: 'center' }}>{title}</div>
      <div style={{ fontSize: 14, opacity: 0.8, textAlign: 'center', maxWidth: 360 }}>Point your camera at the QR code on the studio kiosk.</div>
      <div style={{ position: 'relative', width: 'min(86vw, 420px)', aspectRatio: '1 / 1', borderRadius: 16, overflow: 'hidden', background: '#111' }}>
        <video ref={video} muted playsInline style={{ width: '100%', height: '100%', objectFit: 'cover', display: error ? 'none' : 'block' }} />
        {!error ? <div aria-hidden style={{ position: 'absolute', inset: '12%', border: '3px solid rgba(255,255,255,.85)', borderRadius: 12 }} /> : null}
        {starting && !error ? <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center' }}>Starting camera…</div> : null}
        {error ? <div role="alert" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', padding: 20, textAlign: 'center', lineHeight: 1.5 }}>{error}</div> : null}
      </div>
      <canvas ref={canvas} style={{ display: 'none' }} />
      <div style={{ display: 'flex', gap: 10 }}>
        {error ? <button type="button" style={btn} onClick={() => { done.current = false; setAttempt((a) => a + 1); }}>Try again</button> : null}
        <button type="button" style={btn} onClick={() => finish(null)}>Cancel</button>
      </div>
    </div>
  );
}

/** Opens the scanner; resolves with the scanned text, or null when cancelled. One scanner at a time. */
let openPromise: Promise<string | null> | null = null;
export function openQrScanner(options: { title?: string } = {}): Promise<string | null> {
  if (openPromise) return openPromise;
  openPromise = new Promise((resolve) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const onResult = (text: string | null) => {
      setTimeout(() => {
        root.unmount();
        host.remove();
      });
      openPromise = null;
      resolve(text);
    };
    root.render(<Scanner title={options.title || 'Scan the kiosk QR code'} onResult={onResult} />);
  });
  return openPromise;
}

export function installAttendanceGlobals() {
  if (typeof window === 'undefined') return;
  (window as any).__bwAttendance = Object.freeze({ openQrScanner, version: 1 });
}

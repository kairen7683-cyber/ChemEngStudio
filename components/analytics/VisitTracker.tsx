'use client';

import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';

export default function VisitTracker() {
  const pathname = usePathname() || '/';
  const lastSentRef = useRef<string>('');

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (new URLSearchParams(window.location.search).get('embed') === '1') return;
    const key = `${pathname}`;
    if (lastSentRef.current === key) return;
    lastSentRef.current = key;

    const referrer = typeof document !== 'undefined' ? document.referrer || '' : '';
    fetch('/api/analytics/ping', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: pathname, referrer }),
      keepalive: true,
    }).catch(() => {});
  }, [pathname]);

  return null;
}

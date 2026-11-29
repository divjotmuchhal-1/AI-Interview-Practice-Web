'use client';

import Script from 'next/script';
import { useEffect, useState } from 'react';

// Cloudflare Web Analytics: page views, referring sites, countries, devices and
// load times. It sets no cookies, uses no local storage, and is not tied to an
// account, so it answers "how many people visited" without tracking anyone.
// The funnel steps in lib/track.ts cover what happens after sign-in.
//
// The token is public by design (Cloudflare puts it in every page's HTML), so
// it lives here rather than in an environment variable. While it is empty,
// nothing loads.
const TOKEN = 'b549e94671fa4c128329d5b1f0ef9762';

// Only the real site is counted. Local development, Vercel previews and the AWS
// staging stage all run this same code on other hostnames.
const HOST = 'aicodingprep.com';

export default function CloudflareAnalytics() {
  const [live, setLive] = useState(false);
  useEffect(() => {
    setLive(window.location.hostname === HOST);
  }, []);

  if (!TOKEN || !live) return null;
  return (
    <Script
      src="https://static.cloudflareinsights.com/beacon.min.js"
      data-cf-beacon={JSON.stringify({ token: TOKEN })}
      strategy="afterInteractive"
    />
  );
}

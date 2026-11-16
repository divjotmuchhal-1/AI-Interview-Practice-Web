import type { ReactNode } from 'react';

// Render /login on every request instead of prebuilding it. middleware.ts sends
// signed-in visitors on to /practice, but a prebuilt page is marked cacheable
// for a year, and on AWS CloudFront then serves it from its cache without ever
// reaching middleware. A dynamic page is sent with no-store, so the check runs.
//
// This has to be a server component: page.tsx is a client component, and Next
// ignores route segment config exported from one.
export const dynamic = 'force-dynamic';

export default function LoginLayout({ children }: { children: ReactNode }) {
  return children;
}

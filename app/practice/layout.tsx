import type { ReactNode } from 'react';

// Render /practice on every request instead of prebuilding it. The sign-in
// check for this page lives in middleware.ts, but a prebuilt page is marked
// cacheable for a year, and on AWS CloudFront then serves it from its cache
// without ever reaching middleware: a signed-out visitor got the app shell,
// with every API call failing, instead of a redirect to /login. A dynamic page
// is sent with no-store, so every request passes the check.
//
// This has to be a server component: page.tsx is a client component, and Next
// ignores route segment config exported from one.
export const dynamic = 'force-dynamic';

export default function PracticeLayout({ children }: { children: ReactNode }) {
  return children;
}

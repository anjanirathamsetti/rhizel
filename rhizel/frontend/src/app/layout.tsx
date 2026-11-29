import type { Metadata } from 'next';
import { Geist, Geist_Mono, Outfit } from 'next/font/google';
import { Providers } from '@/components/layout/providers';
import '@/app/globals.css';

const sans = Geist({ subsets: ['latin'], variable: '--font-geist-sans' });
const mono = Geist_Mono({ subsets: ['latin'], variable: '--font-geist-mono' });
/** Wordmark only (see components/brand/logo.tsx). */
const brand = Outfit({ subsets: ['latin'], weight: '500', variable: '--font-outfit' });

export const metadata: Metadata = {
  title: { default: 'Rhizel', template: '%s · Rhizel' },
  description: 'Call-tree tracing for Node.js and Python backends – NestJS, Express, FastAPI, Django, Flask and more',
};

/** Shell shared by every page. Signed-in pages add the sidebar in `(app)/layout.tsx`; sign-in pages live in `(auth)`. */
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className={`${sans.variable} ${mono.variable} ${brand.variable} font-sans`}>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}

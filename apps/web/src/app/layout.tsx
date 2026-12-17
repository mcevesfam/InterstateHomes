import type { Metadata, Viewport } from 'next';
import localFont from 'next/font/local';
import './globals.css';
import { RoleProvider } from '@/lib/role-context';
import { PageContextProvider } from '@/lib/page-context';
import { AppShell } from '@/components/AppShell';

const montserrat = localFont({
  src: [
    { path: './fonts/Montserrat-500.ttf', weight: '500', style: 'normal' },
    { path: './fonts/Montserrat-700.ttf', weight: '700', style: 'normal' },
    { path: './fonts/Montserrat-800.ttf', weight: '800', style: 'normal' },
  ],
  variable: '--font-montserrat',
  display: 'swap',
});

const nunitoSans = localFont({
  src: [
    { path: './fonts/NunitoSans-400.ttf', weight: '400', style: 'normal' },
    { path: './fonts/NunitoSans-600.ttf', weight: '600', style: 'normal' },
    { path: './fonts/NunitoSans-700.ttf', weight: '700', style: 'normal' },
  ],
  variable: '--font-nunito-sans',
  display: 'swap',
});

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#0E1320',
};

export const metadata: Metadata = {
  title: 'Interstate Homes · Estimating, Subcontracts & Budgets',
  description:
    'Internal estimating, subcontractor compliance, purchase orders, and live job cost budget platform for Interstate Homes.',
  manifest: '/manifest.webmanifest',
  icons: {
    icon: [
      { url: '/icons/favicon-32.png', sizes: '32x32', type: 'image/png' },
      { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
    ],
    apple: [
      { url: '/icons/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
    ],
  },
  appleWebApp: {
    capable: true,
    title: 'Interstate Homes',
    statusBarStyle: 'black-translucent',
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${montserrat.variable} ${nunitoSans.variable}`}>
      <body>
        <RoleProvider>
          <PageContextProvider>
            <AppShell>{children}</AppShell>
          </PageContextProvider>
        </RoleProvider>
      </body>
    </html>
  );
}

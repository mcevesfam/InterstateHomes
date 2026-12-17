import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Interstate Homes',
    short_name: 'Interstate',
    description:
      'Estimating, subcontractor compliance, purchase orders, and live job cost budgets for Interstate Homes.',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#0E1320',
    theme_color: '#0E1320',
    icons: [
      {
        src: '/icons/icon-192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/icons/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/icons/icon-maskable-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}

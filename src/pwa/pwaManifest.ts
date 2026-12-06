export interface ContinuumManifestIcon {
  src: string;
  sizes: string;
  type: string;
  purpose: 'any' | 'maskable';
}

export interface ContinuumPwaManifest {
  id: string;
  name: string;
  short_name: string;
  description: string;
  theme_color: string;
  background_color: string;
  display: 'standalone';
  start_url: string;
  scope: string;
  orientation: 'any';
  categories: string[];
  icons: ContinuumManifestIcon[];
}

export const CONTINUUM_PWA_MANIFEST: ContinuumPwaManifest = {
  id: '/',
  name: 'CONTINUUM',
  short_name: 'CONTINUUM',
  description:
    'Offline-first, cross-device workspace recovery platform that preserves your workspace data, UI context, navigation, and workflow state.',
  theme_color: '#0f172a',
  background_color: '#f8fafc',
  display: 'standalone',
  start_url: '/',
  scope: '/',
  orientation: 'any',
  categories: ['productivity', 'utilities'],
  icons: [
    {
      src: '/pwa-192x192.png',
      sizes: '192x192',
      type: 'image/png',
      purpose: 'any',
    },
    {
      src: '/pwa-512x512.png',
      sizes: '512x512',
      type: 'image/png',
      purpose: 'any',
    },
    {
      src: '/pwa-maskable-512x512.png',
      sizes: '512x512',
      type: 'image/png',
      purpose: 'maskable',
    },
  ],
};

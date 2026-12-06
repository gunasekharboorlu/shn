import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CONTINUUM_PWA_MANIFEST } from './pwaManifest';
import { getPwaRegistrationState, registerContinuumPwa, requestOptionalBackgroundSync } from './registerPwa';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('PWA Manifest, Icons & Service Worker Configuration', () => {
  it('defines a compliant web app manifest with standalone display and separate any/maskable icons', () => {
    assert.equal(CONTINUUM_PWA_MANIFEST.id, '/');
    assert.equal(CONTINUUM_PWA_MANIFEST.name, 'CONTINUUM');
    assert.ok(
      CONTINUUM_PWA_MANIFEST.short_name.length <= 12,
      'short_name must be <= 12 characters'
    );
    assert.equal(CONTINUUM_PWA_MANIFEST.display, 'standalone');
    assert.equal(CONTINUUM_PWA_MANIFEST.start_url, '/');
    assert.equal(CONTINUUM_PWA_MANIFEST.scope, '/');
    assert.ok(CONTINUUM_PWA_MANIFEST.theme_color.startsWith('#'));
    assert.ok(CONTINUUM_PWA_MANIFEST.background_color.startsWith('#'));

    const icons = CONTINUUM_PWA_MANIFEST.icons;
    assert.ok(icons.some((i) => i.sizes === '192x192' && i.purpose === 'any'));
    assert.ok(icons.some((i) => i.sizes === '512x512' && i.purpose === 'any'));
    assert.ok(icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable'));
    // Separate entries — never combine 'any maskable' on a single icon entry
    for (const icon of icons) {
      assert.notEqual(icon.purpose, 'any maskable');
    }
  });

  it('ships valid binary PNG icon assets and SVG vector icon in public/', () => {
    const publicDir = path.resolve(process.cwd(), 'public');
    const pngFiles = [
      'pwa-192x192.png',
      'pwa-512x512.png',
      'pwa-maskable-512x512.png',
      'apple-touch-icon.png',
    ];

    for (const file of pngFiles) {
      const fullPath = path.join(publicDir, file);
      assert.ok(fs.existsSync(fullPath), `Missing required PNG asset: public/${file}`);
      const bytes = fs.readFileSync(fullPath);
      assert.ok(bytes.length > 100, `PNG asset public/${file} looks unexpectedly empty`);
      assert.deepEqual(
        bytes.subarray(0, 8),
        PNG_SIGNATURE,
        `public/${file} must be a valid PNG binary`
      );
    }

    const svgPath = path.join(publicDir, 'icon.svg');
    assert.ok(fs.existsSync(svgPath), 'Missing public/icon.svg');
    assert.ok(fs.readFileSync(svgPath, 'utf8').includes('<svg'));
  });

  it('configures iOS apple-touch-icon (PNG) and theme metadata in index.html', () => {
    const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
    assert.ok(html.includes('name="theme-color"'));
    assert.ok(html.includes('name="apple-mobile-web-app-capable"'));
    assert.ok(html.includes('rel="apple-touch-icon" href="/apple-touch-icon.png"'));
  });

  it('excludes private /api/ and Supabase endpoints from service worker shared cache in vite.config.ts', () => {
    const viteConfig = fs.readFileSync(path.resolve(process.cwd(), 'vite.config.ts'), 'utf8');
    assert.ok(viteConfig.includes('VitePWA('));
    assert.ok(viteConfig.includes("registerType: 'autoUpdate'"));
    assert.ok(viteConfig.includes('navigateFallbackDenylist'));
    assert.ok(viteConfig.includes('/^\\/api\\//'));
    assert.ok(viteConfig.includes("handler: 'NetworkOnly'"));
    assert.ok(viteConfig.includes('.supabase.co'));
    assert.ok(viteConfig.includes('cleanupOutdatedCaches: true'));
  });

  it('degrades gracefully when registering SW or background sync in non-browser environments', async () => {
    registerContinuumPwa();
    const state = getPwaRegistrationState();
    assert.equal(state.supported, false);
    assert.equal(state.registered, false);
    const bgSync = await requestOptionalBackgroundSync();
    assert.equal(bgSync, false);
  });
});

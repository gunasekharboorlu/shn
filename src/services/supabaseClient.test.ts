import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateSupabaseConfig } from './supabaseClient';

function buildFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.signature_placeholder_value`;
}

describe('supabaseClient configuration validation', () => {
  it('normalizes URLs containing /rest/v1/ or /auth/v1/ down to the clean project origin', () => {
    const res = validateSupabaseConfig({
      url: 'https://pkrxboagavqcgcbohsqp.supabase.co/rest/v1/',
      publishableKey: 'sb_publishable_abcdefghijklmnopqrstuvwxyz1234',
    });
    assert.equal(res.configured, true);
    assert.equal(res.normalizedUrl, 'https://pkrxboagavqcgcbohsqp.supabase.co');
    assert.equal(res.error, null);
  });

  it('rejects sb_secret_ keys and service_role JWTs in browser client', () => {
    const secretRes = validateSupabaseConfig({
      url: 'https://example.supabase.co',
      publishableKey: 'sb_secret_never_allow_in_frontend_1234567890',
    });
    assert.equal(secretRes.configured, false);
    assert.match(secretRes.error ?? '', /secret or service_role/i);

    const jwtRes = validateSupabaseConfig({
      url: 'https://example.supabase.co',
      publishableKey: buildFakeJwt({ role: 'service_role', iss: 'supabase' }),
    });
    assert.equal(jwtRes.configured, false);
    assert.match(jwtRes.error ?? '', /secret or service_role/i);
  });

  it('rejects insecure HTTP URLs except localhost / 127.0.0.1', () => {
    const insecure = validateSupabaseConfig({
      url: 'http://example.supabase.co',
      publishableKey: 'sb_publishable_abcdefghijklmnopqrstuvwxyz1234',
    });
    assert.equal(insecure.configured, false);
    assert.match(insecure.error ?? '', /HTTPS/i);

    const localOk = validateSupabaseConfig({
      url: 'http://127.0.0.1:54321/rest/v1/',
      publishableKey: 'sb_publishable_abcdefghijklmnopqrstuvwxyz1234',
    });
    assert.equal(localOk.configured, true);
    assert.equal(localOk.normalizedUrl, 'http://127.0.0.1:54321');
  });

  it('rejects missing or placeholder environment variables', () => {
    const empty = validateSupabaseConfig({ url: '', publishableKey: '' });
    assert.equal(empty.configured, false);

    const placeholder = validateSupabaseConfig({
      url: 'https://YOUR_PROJECT_REF.supabase.co',
      publishableKey: 'sb_publishable_YOUR_PUBLISHABLE_KEY',
    });
    assert.equal(placeholder.configured, false);
    assert.match(placeholder.error ?? '', /placeholder/i);
  });
});

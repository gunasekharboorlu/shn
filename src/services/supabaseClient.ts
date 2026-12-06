import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export interface SupabaseEnvInput {
  url?: string;
  publishableKey?: string;
}

export interface SupabaseConfigStatus {
  configured: boolean;
  normalizedUrl: string | null;
  error: string | null;
}

/**
 * Reads Supabase configuration strictly from environment variables (Vite client env
 * or Node test process.env). Never hardcodes credentials or reads secret/service-role keys.
 */
function readEnvConfig(): SupabaseEnvInput {
  const viteEnv =
    typeof import.meta !== 'undefined' &&
    typeof (import.meta as { env?: Record<string, string | undefined> }).env === 'object'
      ? (import.meta as { env: Record<string, string | undefined> }).env
      : undefined;

  const nodeEnv =
    typeof process !== 'undefined' && typeof process.env === 'object' ? process.env : undefined;

  return {
    url: viteEnv?.VITE_SUPABASE_URL ?? nodeEnv?.VITE_SUPABASE_URL,
    publishableKey:
      viteEnv?.VITE_SUPABASE_PUBLISHABLE_KEY ?? nodeEnv?.VITE_SUPABASE_PUBLISHABLE_KEY,
  };
}

function isServiceRoleJwt(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json =
      typeof atob === 'function'
        ? atob(base64)
        : Buffer.from(base64, 'base64').toString('utf8');
    const payload = JSON.parse(json) as { role?: string };
    return payload.role === 'service_role';
  } catch {
    return false;
  }
}

/**
 * Validates and normalizes Supabase client configuration.
 * - Normalizes URLs that accidentally include `/rest/v1/` or `/auth/v1/` back to the project origin.
 * - Rejects non-HTTPS URLs (except localhost/127.0.0.1 for local Supabase CLI).
 * - Rejects `sb_secret_` and `service_role` keys so server-only credentials are never used in the browser.
 */
export function validateSupabaseConfig(input?: SupabaseEnvInput): SupabaseConfigStatus {
  const raw = input ?? readEnvConfig();
  const rawUrl = raw.url?.trim() ?? '';
  const rawKey = raw.publishableKey?.trim() ?? '';

  if (!rawUrl && !rawKey) {
    return {
      configured: false,
      normalizedUrl: null,
      error:
        'Supabase environment variables VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY are not configured.',
    };
  }

  if (!rawUrl) {
    return {
      configured: false,
      normalizedUrl: null,
      error: 'Missing VITE_SUPABASE_URL environment variable.',
    };
  }

  if (!rawKey) {
    return {
      configured: false,
      normalizedUrl: null,
      error: 'Missing VITE_SUPABASE_PUBLISHABLE_KEY environment variable.',
    };
  }

  if (
    rawUrl.includes('YOUR_PROJECT_REF') ||
    rawKey.includes('YOUR_PUBLISHABLE_KEY')
  ) {
    return {
      configured: false,
      normalizedUrl: null,
      error: 'Supabase environment variables still contain placeholder values.',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      configured: false,
      normalizedUrl: null,
      error: 'VITE_SUPABASE_URL is not a valid URL.',
    };
  }

  const isLocalhost =
    parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost)) {
    return {
      configured: false,
      normalizedUrl: null,
      error: 'VITE_SUPABASE_URL must use HTTPS (or HTTP only for localhost).',
    };
  }

  if (rawKey.startsWith('sb_secret_') || isServiceRoleJwt(rawKey)) {
    return {
      configured: false,
      normalizedUrl: null,
      error:
        'Refusing to initialize browser client with a secret or service_role key. Use VITE_SUPABASE_PUBLISHABLE_KEY only.',
    };
  }

  if (rawKey.length < 16) {
    return {
      configured: false,
      normalizedUrl: null,
      error: 'VITE_SUPABASE_PUBLISHABLE_KEY appears malformed.',
    };
  }

  return {
    configured: true,
    normalizedUrl: parsed.origin,
    error: null,
  };
}

let cachedClient: SupabaseClient | null = null;
let cachedSignature: string | null = null;

export function getSupabaseConfigStatus(input?: SupabaseEnvInput): SupabaseConfigStatus {
  return validateSupabaseConfig(input);
}

export function isSupabaseConfigured(input?: SupabaseEnvInput): boolean {
  return validateSupabaseConfig(input).configured;
}

/**
 * Returns the singleton browser Supabase client configured via environment variables,
 * or `null` if configuration is missing/invalid.
 */
export function getSupabaseClient(): SupabaseClient | null {
  const raw = readEnvConfig();
  const status = validateSupabaseConfig(raw);
  if (!status.configured || !status.normalizedUrl || !raw.publishableKey) {
    return null;
  }

  const key = raw.publishableKey.trim();
  const signature = `${status.normalizedUrl}::${key.slice(0, 12)}`;
  if (cachedClient && cachedSignature === signature) {
    return cachedClient;
  }

  cachedClient = createClient(status.normalizedUrl, key, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      storageKey: 'continuum.supabase.auth.token',
    },
  });
  cachedSignature = signature;
  return cachedClient;
}

/**
 * Creates an isolated, non-persisting Supabase client for unit/integration tests.
 */
export function createSupabaseClientForTest(
  input: SupabaseEnvInput
): SupabaseClient {
  const status = validateSupabaseConfig(input);
  if (!status.configured || !status.normalizedUrl || !input.publishableKey) {
    throw new Error(status.error ?? 'Invalid Supabase configuration.');
  }

  return createClient(status.normalizedUrl, input.publishableKey.trim(), {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

export function resetSupabaseClientCacheForTest(): void {
  cachedClient = null;
  cachedSignature = null;
}

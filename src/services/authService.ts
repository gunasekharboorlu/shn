import type { AuthChangeEvent, Session, SupabaseClient, User } from '@supabase/supabase-js';
import { DEMO_USER } from '../data/demoSeed';
import type { AuthSession, UserProfile } from '../types/continuum';
import { validateLoginInput, validateRegisterInput } from '../utils/validation';
import { getCurrentLocalDeviceProfile } from './deviceIdentityService';
import { getSupabaseClient, getSupabaseConfigStatus } from './supabaseClient';

export interface AuthActionResult {
  ok: boolean;
  session?: AuthSession;
  requiresEmailConfirmation?: boolean;
  infoMessage?: string;
  errors?: Record<string, string>;
}

interface CloudProfileRow {
  id: string;
  display_name: string | null;
  role: string | null;
  organization: string | null;
  avatar_url: string | null;
  created_at: string | null;
}

function deriveFallbackAvatarUrl(displayName: string): string {
  const safeInitials = encodeURIComponent(
    displayName
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((s) => s[0]?.toUpperCase() ?? 'C')
      .join('') || 'CU'
  );
  // Uses local bundled demo avatar only for demo user; real users get a safe SVG data-free or clean initials fallback
  return DEMO_USER.avatarUrl.startsWith('/') || DEMO_USER.avatarUrl.startsWith('http')
    ? DEMO_USER.avatarUrl
    : `/pwa-192x192.png#${safeInitials}`;
}

function buildUserProfileFromSupabase(
  authUser: User,
  profileRow?: CloudProfileRow | null
): UserProfile {
  const meta = (authUser.user_metadata ?? {}) as Record<string, unknown>;
  const email = authUser.email ?? '';
  const defaultName =
    (typeof meta.full_name === 'string' && meta.full_name.trim()) ||
    (email ? email.split('@')[0].replace(/[._-]+/g, ' ') : 'CONTINUUM User');

  const displayName =
    (profileRow?.display_name && profileRow.display_name.trim()) || defaultName;

  const avatar =
    (profileRow?.avatar_url && profileRow.avatar_url.trim()) ||
    (typeof meta.avatar_url === 'string' && meta.avatar_url.trim()) ||
    deriveFallbackAvatarUrl(displayName);

  return {
    id: authUser.id, // Always the authoritative Supabase Auth UUID
    fullName: displayName,
    email,
    role: (profileRow?.role && profileRow.role.trim()) || 'Workspace Owner',
    organization:
      (profileRow?.organization && profileRow.organization.trim()) ||
      (typeof meta.organization === 'string' ? meta.organization.trim() : '') ||
      'Personal Workspace',
    avatarUrl: avatar,
    createdAt: profileRow?.created_at ?? authUser.created_at ?? new Date().toISOString(),
    isDemoAccount: false,
  };
}

function mapSupabaseAuthError(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes('invalid login credentials')) {
    return 'Incorrect email or password. Please verify your credentials and try again.';
  }
  if (lower.includes('email not confirmed')) {
    return 'Please confirm your email address using the verification link sent to your inbox before signing in.';
  }
  if (lower.includes('user already registered')) {
    return 'An account with this email already exists. Try signing in instead.';
  }
  if (lower.includes('rate limit') || lower.includes('too many requests')) {
    return 'Too many authentication attempts. Please wait a moment and try again.';
  }
  if (lower.includes('unsupported provider') || lower.includes('provider is not enabled')) {
    return 'Google sign-in is not enabled yet in Supabase. Enable the Google provider in your Supabase Dashboard under Authentication → Providers → Google.';
  }
  if (lower.includes('fetch') || lower.includes('network')) {
    return 'Unable to reach Supabase authentication right now. Check your network connection and try again.';
  }
  return message;
}

/**
 * CONTINUUM Authentication Service (Milestone 4)
 *
 * Strictly separates:
 * 1. Real Supabase Auth sessions (`mode: 'supabase'`, `isDemoAccount: false`, real auth.users UUID)
 * 2. Local Demo sessions (`mode: 'demo-local'`, `isDemoAccount: true`, never sent to cloud PostgreSQL)
 */
export const authService = {
  isCloudAuthConfigured(): boolean {
    return getSupabaseConfigStatus().configured;
  },

  getCloudAuthConfigError(): string | null {
    return getSupabaseConfigStatus().error;
  },

  /**
   * Fetches or lazily creates the user's `public.profiles` row in Supabase PostgreSQL.
   * Gracefully degrades to auth metadata if the PostgreSQL schema hasn't been migrated yet.
   */
  async fetchOrCreateProfile(
    authUser: User,
    clientOverride?: SupabaseClient
  ): Promise<{ profile: UserProfile; schemaReady: boolean; error: string | null }> {
    const client = clientOverride ?? getSupabaseClient();
    if (!client) {
      return {
        profile: buildUserProfileFromSupabase(authUser, null),
        schemaReady: false,
        error: 'Supabase client is not configured.',
      };
    }

    try {
      const { data, error } = await client
        .from('profiles')
        .select('id, display_name, role, organization, avatar_url, created_at')
        .eq('id', authUser.id)
        .maybeSingle();

      if (error) {
        const isMissingTable =
          error.code === 'PGRST205' ||
          error.code === '42P01' ||
          error.message.toLowerCase().includes('schema cache');
        return {
          profile: buildUserProfileFromSupabase(authUser, null),
          schemaReady: !isMissingTable,
          error: isMissingTable
            ? 'Supabase PostgreSQL tables are not migrated yet. Apply supabase/migrations/*.sql in your Supabase SQL Editor.'
            : error.message,
        };
      }

      if (data) {
        return {
          profile: buildUserProfileFromSupabase(authUser, data as CloudProfileRow),
          schemaReady: true,
          error: null,
        };
      }

      // Lazily create profile row if trigger hasn't run yet
      const fallback = buildUserProfileFromSupabase(authUser, null);
      const { data: inserted, error: insertError } = await client
        .from('profiles')
        .upsert(
          {
            id: authUser.id,
            display_name: fallback.fullName,
            role: fallback.role,
            organization: fallback.organization,
            avatar_url: fallback.avatarUrl,
          },
          { onConflict: 'id' }
        )
        .select('id, display_name, role, organization, avatar_url, created_at')
        .single();

      if (insertError) {
        return { profile: fallback, schemaReady: true, error: insertError.message };
      }

      return {
        profile: buildUserProfileFromSupabase(authUser, inserted as CloudProfileRow),
        schemaReady: true,
        error: null,
      };
    } catch (err) {
      return {
        profile: buildUserProfileFromSupabase(authUser, null),
        schemaReady: false,
        error: err instanceof Error ? err.message : 'Unable to fetch cloud profile.',
      };
    }
  },

  async updateCloudProfile(
    userId: string,
    updates: Partial<Pick<UserProfile, 'fullName' | 'role' | 'organization'>>,
    clientOverride?: SupabaseClient
  ): Promise<{ ok: boolean; error: string | null }> {
    const client = clientOverride ?? getSupabaseClient();
    if (!client) return { ok: false, error: 'Supabase client is not configured.' };

    const { data: userRes } = await client.auth.getUser();
    if (!userRes.user || userRes.user.id !== userId) {
      return { ok: false, error: 'Authenticated session mismatch.' };
    }

    const patch: Record<string, string> = {};
    if (updates.fullName !== undefined) patch.display_name = updates.fullName.trim();
    if (updates.role !== undefined) patch.role = updates.role.trim();
    if (updates.organization !== undefined) patch.organization = updates.organization.trim();

    const { error } = await client
      .from('profiles')
      .update(patch)
      .eq('id', userRes.user.id);

    if (error) {
      return { ok: false, error: error.message };
    }

    if (updates.fullName !== undefined || updates.organization !== undefined) {
      await client.auth.updateUser({
        data: {
          ...(updates.fullName !== undefined ? { full_name: updates.fullName.trim() } : {}),
          ...(updates.organization !== undefined
            ? { organization: updates.organization.trim() }
            : {}),
        },
      });
    }

    return { ok: true, error: null };
  },

  async registerWithSupabase(
    input: {
      fullName: string;
      email: string;
      organization: string;
      password: string;
      confirmPassword: string;
    },
    clientOverride?: SupabaseClient
  ): Promise<AuthActionResult> {
    const validation = validateRegisterInput(input);
    if (!validation.valid) {
      return { ok: false, errors: validation.errors };
    }

    const client = clientOverride ?? getSupabaseClient();
    if (!client) {
      return {
        ok: false,
        errors: {
          email:
            getSupabaseConfigStatus().error ??
            'Supabase cloud authentication is not configured.',
        },
      };
    }

    const normalizedEmail = input.email.trim().toLowerCase();
    const { data, error } = await client.auth.signUp({
      email: normalizedEmail,
      password: input.password,
      options: {
        data: {
          full_name: input.fullName.trim(),
          organization: input.organization.trim(),
        },
      },
    });

    if (error) {
      return {
        ok: false,
        errors: { email: mapSupabaseAuthError(error.message) },
      };
    }

    if (!data.user) {
      return {
        ok: false,
        errors: { email: 'Registration did not return a user record. Please try again.' },
      };
    }

    // Supabase projects with email confirmation enabled return user without an active session
    if (!data.session) {
      return {
        ok: true,
        requiresEmailConfirmation: true,
        infoMessage: `Account created for ${normalizedEmail}. Check your inbox to confirm your email address, then sign in.`,
      };
    }

    const { profile } = await this.fetchOrCreateProfile(data.user, client);
    const localDevice = getCurrentLocalDeviceProfile();

    return {
      ok: true,
      session: {
        user: profile,
        sessionId: `sb-${data.user.id.slice(0, 8)}-${Date.now().toString(36)}`,
        activeDeviceId: localDevice.id,
        authenticatedAt: new Date().toISOString(),
        mode: 'supabase',
      },
    };
  },

  async loginWithSupabase(
    email: string,
    password: string,
    clientOverride?: SupabaseClient
  ): Promise<AuthActionResult> {
    const validation = validateLoginInput(email, password);
    if (!validation.valid) {
      return { ok: false, errors: validation.errors };
    }

    const client = clientOverride ?? getSupabaseClient();
    if (!client) {
      return {
        ok: false,
        errors: {
          email:
            getSupabaseConfigStatus().error ??
            'Supabase cloud authentication is not configured.',
        },
      };
    }

    const normalizedEmail = email.trim().toLowerCase();
    const { data, error } = await client.auth.signInWithPassword({
      email: normalizedEmail,
      password,
    });

    if (error || !data.user || !data.session) {
      return {
        ok: false,
        errors: {
          email: mapSupabaseAuthError(error?.message ?? 'Unable to sign in with Supabase.'),
        },
      };
    }

    const { profile } = await this.fetchOrCreateProfile(data.user, client);
    const localDevice = getCurrentLocalDeviceProfile();

    return {
      ok: true,
      session: {
        user: profile,
        sessionId: `sb-${data.user.id.slice(0, 8)}-${Date.now().toString(36)}`,
        activeDeviceId: localDevice.id,
        authenticatedAt: new Date().toISOString(),
        mode: 'supabase',
      },
    };
  },

  async requestPasswordReset(
    email: string,
    clientOverride?: SupabaseClient
  ): Promise<{ ok: boolean; message: string }> {
    const trimmed = email.trim().toLowerCase();
    if (!trimmed || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      return { ok: false, message: 'Enter a valid email address first.' };
    }

    const client = clientOverride ?? getSupabaseClient();
    if (!client) {
      return {
        ok: false,
        message:
          getSupabaseConfigStatus().error ??
          'Supabase authentication is not configured.',
      };
    }

    const redirectTo =
      typeof window !== 'undefined' ? `${window.location.origin}/login` : undefined;
    const { error } = await client.auth.resetPasswordForEmail(trimmed, {
      redirectTo,
    });

    if (error) {
      return { ok: false, message: mapSupabaseAuthError(error.message) };
    }

    return {
      ok: true,
      message: `If an account exists for ${trimmed}, a password reset link has been sent.`,
    };
  },

  /**
   * Starts Google OAuth via Supabase Auth.
   * - Inside an iframe (such as embedded previews), skips iframe redirect and returns
   *   the direct OAuth provider URL so the caller can open it in a popup window.
   * - In a top-level browser tab (laptop or mobile), redirects directly to Google Sign-In.
   */
  async signInWithGoogle(
    clientOverride?: SupabaseClient
  ): Promise<{
    ok: boolean;
    url?: string;
    mode?: 'popup' | 'redirect';
    error?: string;
  }> {
    const client = clientOverride ?? getSupabaseClient();
    if (!client) {
      return {
        ok: false,
        error:
          getSupabaseConfigStatus().error ??
          'Cloud authentication is not configured.',
      };
    }

    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const redirectTo = origin ? `${origin}/auth/callback` : undefined;
    const isInIframe =
      typeof window !== 'undefined' &&
      (() => {
        try {
          return window.self !== window.top;
        } catch {
          return true;
        }
      })();

    try {
      const { data, error } = await client.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo,
          skipBrowserRedirect: isInIframe,
          queryParams: {
            prompt: 'select_account',
          },
        },
      });

      if (error) {
        return {
          ok: false,
          error: mapSupabaseAuthError(error.message),
        };
      }

      if (isInIframe) {
        if (!data?.url) {
          return {
            ok: false,
            error: 'Could not start Google sign-in. Please verify Google Auth is enabled in Supabase.',
          };
        }
        return {
          ok: true,
          url: data.url,
          mode: 'popup',
        };
      }

      return {
        ok: true,
        url: data?.url,
        mode: 'redirect',
      };
    } catch (err) {
      return {
        ok: false,
        error: mapSupabaseAuthError(
          err instanceof Error ? err.message : 'Unable to start Google sign-in.'
        ),
      };
    }
  },

  /**
   * Completes a Supabase OAuth callback (PKCE code exchange or implicit hash session)
   * and returns the verified AuthSession with user profile.
   */
  async completeOAuthCallback(
    clientOverride?: SupabaseClient
  ): Promise<AuthActionResult> {
    const client = clientOverride ?? getSupabaseClient();
    if (!client) {
      return {
        ok: false,
        errors: {
          email:
            getSupabaseConfigStatus().error ??
            'Cloud authentication is not configured.',
        },
      };
    }

    try {
      if (typeof window !== 'undefined') {
        const params = new URLSearchParams(window.location.search);
        const oauthError = params.get('error_description') || params.get('error');
        if (oauthError) {
          return {
            ok: false,
            errors: { email: mapSupabaseAuthError(oauthError) },
          };
        }
        const code = params.get('code');
        if (code && typeof client.auth.exchangeCodeForSession === 'function') {
          const { error: exchangeErr } = await client.auth.exchangeCodeForSession(code);
          if (exchangeErr) {
            // If detectSessionInUrl already exchanged the same code, fall through and check getSession()
            const { data: existing } = await client.auth.getSession();
            if (!existing.session?.user) {
              return {
                ok: false,
                errors: { email: mapSupabaseAuthError(exchangeErr.message) },
              };
            }
          }
        }
      }

      const restored = await this.restoreSupabaseSession(client);
      if (!restored) {
        return {
          ok: false,
          errors: {
            email: 'Could not complete sign-in. Please try signing in with Google again.',
          },
        };
      }

      return {
        ok: true,
        session: restored,
      };
    } catch (err) {
      return {
        ok: false,
        errors: {
          email: mapSupabaseAuthError(
            err instanceof Error ? err.message : 'Unable to complete sign-in.'
          ),
        },
      };
    }
  },

  async logoutSupabase(clientOverride?: SupabaseClient): Promise<void> {
    const client = clientOverride ?? getSupabaseClient();
    if (!client) return;
    try {
      await client.auth.signOut();
    } catch {
      // Even if offline during logout, local session state is cleared cleanly by the store
    }
  },

  /**
   * Restores an existing Supabase Auth session on browser refresh.
   * When online, validates the token via `getUser()`; when offline, preserves the
   * cached Supabase session so offline-first usage continues seamlessly.
   */
  async restoreSupabaseSession(
    clientOverride?: SupabaseClient
  ): Promise<AuthSession | null> {
    const client = clientOverride ?? getSupabaseClient();
    if (!client) return null;

    try {
      const { data: sessionData, error } = await client.auth.getSession();
      if (error || !sessionData.session?.user) {
        return null;
      }

      let activeUser: User = sessionData.session.user;
      const isBrowserOnline =
        typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean'
          ? navigator.onLine
          : true;

      if (isBrowserOnline) {
        const { data: verified, error: verifyErr } = await client.auth.getUser();
        if (verifyErr) {
          // Expired / revoked JWT -> sign out cleanly
          if (verifyErr.status === 401 || verifyErr.status === 403) {
            await client.auth.signOut().catch(() => {});
            return null;
          }
        } else if (verified.user) {
          activeUser = verified.user;
        }
      }

      const { profile } = isBrowserOnline
        ? await this.fetchOrCreateProfile(activeUser, client)
        : { profile: buildUserProfileFromSupabase(activeUser, null) };

      const localDevice = getCurrentLocalDeviceProfile();

      return {
        user: profile,
        sessionId: `sb-restored-${activeUser.id.slice(0, 8)}`,
        activeDeviceId: localDevice.id,
        authenticatedAt: sessionData.session.user.last_sign_in_at ?? new Date().toISOString(),
        mode: 'supabase',
      };
    } catch {
      return null;
    }
  },

  onAuthStateChange(
    handler: (event: AuthChangeEvent, session: Session | null) => void,
    clientOverride?: SupabaseClient
  ): () => void {
    const client = clientOverride ?? getSupabaseClient();
    if (!client) return () => {};
    const { data } = client.auth.onAuthStateChange(handler);
    return () => {
      data.subscription.unsubscribe();
    };
  },

  // ---------------------------------------------------------------------------
  // Isolated Local Demo Account Helpers (strictly separate from Supabase Auth)
  // ---------------------------------------------------------------------------
  loginDemo(email: string, password: string): {
    ok: boolean;
    session?: AuthSession;
    errors?: Record<string, string>;
  } {
    const validation = validateLoginInput(email, password);
    if (!validation.valid) {
      return { ok: false, errors: validation.errors };
    }

    const normalizedEmail = email.trim().toLowerCase();
    const isDefaultDemo = normalizedEmail === DEMO_USER.email.toLowerCase();
    const emailSlug = normalizedEmail.replace(/[^a-z0-9]/g, '') || 'user';

    const user: UserProfile = isDefaultDemo
      ? DEMO_USER
      : {
          ...DEMO_USER,
          id: `usr-local-${emailSlug}`,
          email: normalizedEmail,
          fullName: normalizedEmail
            .split('@')[0]
            .replace(/[._-]+/g, ' ')
            .replace(/\b\w/g, (c) => c.toUpperCase()),
          isDemoAccount: true,
        };

    return {
      ok: true,
      session: {
        user,
        sessionId: `sess-demo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        activeDeviceId: 'dev-macbook-pro-16',
        authenticatedAt: new Date().toISOString(),
        mode: 'demo-local',
      },
    };
  },

  registerDemo(input: {
    fullName: string;
    email: string;
    organization: string;
    password: string;
    confirmPassword: string;
  }): {
    ok: boolean;
    session?: AuthSession;
    errors?: Record<string, string>;
  } {
    const validation = validateRegisterInput(input);
    if (!validation.valid) {
      return { ok: false, errors: validation.errors };
    }

    const normalizedEmail = input.email.trim().toLowerCase();
    const emailSlug = normalizedEmail.replace(/[^a-z0-9]/g, '') || 'user';
    const user: UserProfile = {
      id:
        normalizedEmail === DEMO_USER.email.toLowerCase()
          ? DEMO_USER.id
          : `usr-local-${emailSlug}`,
      fullName: input.fullName.trim(),
      email: normalizedEmail,
      role: 'Workspace Owner',
      organization: input.organization.trim(),
      avatarUrl: DEMO_USER.avatarUrl,
      createdAt: new Date().toISOString(),
      isDemoAccount: true,
    };

    return {
      ok: true,
      session: {
        user,
        sessionId: `sess-demo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        activeDeviceId: 'dev-macbook-pro-16',
        authenticatedAt: new Date().toISOString(),
        mode: 'demo-local',
      },
    };
  },

  createAutostartDemoSession(): AuthSession {
    return {
      user: DEMO_USER,
      sessionId: 'sess-demo-autostart',
      activeDeviceId: 'dev-macbook-pro-16',
      authenticatedAt: new Date().toISOString(),
      mode: 'demo-local',
    };
  },
};

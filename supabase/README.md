# CONTINUUM Supabase PostgreSQL Setup (Milestones 4 & 5)

## Applying the Schema, RLS & Bidirectional Sync RPC Migrations

Because CONTINUUM ships only the browser-safe `VITE_SUPABASE_PUBLISHABLE_KEY` (never a database password or service-role key), apply the version-controlled SQL migrations once on your Supabase project:

1. Open your Supabase Dashboard → **SQL Editor**.
2. Execute `supabase/migrations/202611290001_continuum_schema.sql` (Core schema).
3. Execute `supabase/migrations/202611290002_continuum_rls.sql` (Strict per-user RLS & device revocation enforcement).
4. Execute the entire `supabase/migrations/202611290003_continuum_sync_rpc.sql` file in a **single Run** in Supabase SQL Editor (it wraps every lock, backfill, constraint, non-exposed `continuum_internal` schema/helpers, pull receipts, read-only client ACLs on `workspace_operations`/`device_sync_cursors`/`user_sync_sequences`, and replacement RPCs inside one atomic `BEGIN; ... COMMIT;` transaction without deleting any existing records).
5. (Optional) Verify Row Level Security by running `supabase/tests/rls_verification.sql` (wrapped in `BEGIN ... ROLLBACK`, leaving zero test rows behind).

Or via Supabase CLI:

```bash
supabase link --project-ref pkrxboagavqcgcbohsqp
supabase db push
```

## Authentication Settings

- Email + Password sign-up is supported via `supabase.auth.signUp`.
- If **Confirm email** (`mailer_autoconfirm: false`) is enabled in Supabase Auth settings, new users receive a verification email before their first session is issued; CONTINUUM's registration screen handles this cleanly. For rapid two-device hackathon testing, you may optionally toggle **Confirm email** off in Supabase Dashboard → Authentication → Providers → Email.


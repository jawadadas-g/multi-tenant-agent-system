/**
 * Supabase service client (singleton).
 *
 * WHY service_role: the backend is a trusted server-side process; it connects
 * with the service_role key, which bypasses RLS BY DESIGN. The PRIMARY tenant
 * boundary is therefore the application layer — src/db/repos.ts, where every
 * runs/events query REQUIRES a tenantId and filters by it. RLS (enabled +
 * FORCE'd in the migration, with no policies) is defense-in-depth: any future
 * non-service client (anon/authenticated) sees nothing at all.
 *
 * Do not import this from anywhere except src/db/* — all data access goes
 * through the repos module so the tenant filter cannot be skipped.
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { CONFIG } from '../config';

let client: SupabaseClient | null = null;

export function getServiceClient(): SupabaseClient {
  if (!client) {
    if (!CONFIG.supabaseServiceRoleKey) {
      throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set — run `supabase start` and copy it into .env');
    }
    client = createClient(CONFIG.supabaseUrl, CONFIG.supabaseServiceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return client;
}

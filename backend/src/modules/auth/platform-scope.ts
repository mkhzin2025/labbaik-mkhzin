/** Marks a platform-console session (super admin). Tenant routes refuse it; platform routes accept nothing else. */
export const PLATFORM_SCOPE = 'platform';

/** A token that must not open tenant data: a platform session, or a half-finished login (purpose set). */
export const isTenantSession = (payload: { scope?: string; purpose?: string; role?: string } | null | undefined) =>
  !!payload && !payload.purpose && payload.scope !== PLATFORM_SCOPE && payload.role !== 'super_admin';

/**
 * The super admin signs in to the platform console (/platform), never to a tenant dashboard. The flag only routes
 * the browser; the backend refuses a platform token on every tenant route and a tenant token on the console.
 */
const PLATFORM_FLAG = 'platform_session';

export const isPlatformSession = () => localStorage.getItem(PLATFORM_FLAG) === '1';

export function startPlatformSession(token: string, user: unknown) {
  localStorage.removeItem('organization');
  localStorage.removeItem('access');
  localStorage.setItem('access_token', token);
  localStorage.setItem('user', JSON.stringify(user));
  localStorage.setItem(PLATFORM_FLAG, '1');
}

export function clearPlatformSession() {
  for (const key of ['access_token', 'user', 'organization', 'access', PLATFORM_FLAG]) localStorage.removeItem(key);
}

/** A tenant sign-in must not inherit the console flag. */
export const endPlatformFlag = () => localStorage.removeItem(PLATFORM_FLAG);

type ApiError = { response?: { status?: number; data?: { message?: unknown } } };

/** The HTTP status of a failed request (401 ends the console session). */
export const platformStatusOf = (error: unknown) => (error as ApiError)?.response?.status;

export function platformErrorText(error: unknown, fallback: string) {
  const message = (error as ApiError)?.response?.data?.message;
  return Array.isArray(message) ? message.join('، ') : typeof message === 'string' ? message : fallback;
}

/** 1234567 → "1,234,567" in Latin digits, as the rest of the dashboard shows numbers. */
export const platformNum = (value: number) => Number(value || 0).toLocaleString('en-US');

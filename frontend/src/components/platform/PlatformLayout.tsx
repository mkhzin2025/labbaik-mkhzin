import { useEffect, useState } from 'react';
import { NavLink, useNavigate } from 'react-router-dom';
import { Building2, LogOut, Moon, Sun, UserPlus } from 'lucide-react';
import api from '../../api/client';
import { useTheme } from '../../context/ThemeContext';
import { clearPlatformSession } from '../../lib/platform-session';
import { TRIAL_REQUESTS_CHANGED, trialRequestsApi } from '../../lib/trial-requests';
import LogoImage from '../../assets/logos/tael-bot-glyph-white.svg';
import LogoAltImage from '../../assets/logos/tael-bot-glyph-purple.svg';

type NavItem = { to: string; label: string; icon: React.ReactNode; end?: boolean; badge?: number };

/** Shell of the platform console (super admin): its own sidebar, nothing from the tenant dashboard. */
export default function PlatformLayout({ children }: { children: React.ReactNode }) {
  const navigate = useNavigate();
  const { theme, toggleTheme } = useTheme();
  const [me, setMe] = useState<{ fullName: string; email: string } | null>(null);
  const [newRequests, setNewRequests] = useState(0);

  const logout = () => {
    clearPlatformSession();
    navigate('/login', { replace: true });
  };

  useEffect(() => {
    api.get('/organizations/platform/me').then(({ data }) => setMe(data)).catch(() => logout());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // New website requests, for the sidebar badge: every minute, on focus, and right after a status change.
  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      if (document.visibilityState !== 'visible') return;
      trialRequestsApi.newCount().then((count) => { if (!cancelled) setNewRequests(count); }).catch(() => { /* keep the last count */ });
    };
    refresh();
    const id = window.setInterval(refresh, 60_000);
    window.addEventListener(TRIAL_REQUESTS_CHANGED, refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      window.removeEventListener(TRIAL_REQUESTS_CHANGED, refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  const items: NavItem[] = [
    { to: '/platform', label: 'العملاء', icon: <Building2 size={18} />, end: true },
    { to: '/platform/requests', label: 'طلبات الاشتراك', icon: <UserPlus size={18} />, badge: newRequests },
  ];

  const linkClass = ({ isActive }: { isActive: boolean }) =>
    `flex h-11 items-center gap-3 rounded-xl px-3 text-sm transition-colors ${isActive
      ? 'bg-labbaik-blue text-labbaik-on-accent font-bold'
      : 'font-medium text-neutral-700 dark:text-neutral-200 hover:bg-labbaik-blue/10 hover:text-labbaik-blue dark:hover:text-white'}`;

  const badge = (count?: number) => (count ? (
    <span className="ms-auto min-w-6 rounded-full bg-error-500 px-1.5 text-center text-[11px] font-bold leading-5 text-white tabular-nums">{count > 99 ? '99+' : count}</span>
  ) : null);

  return (
    <div dir="rtl" className="flex min-h-screen bg-labbaik-page text-neutral-900 dark:text-white">
      <aside className="sticky top-0 hidden h-screen w-64 shrink-0 flex-col border-l border-labbaik-border bg-labbaik-surface lg:flex" aria-label="قائمة إدارة المنصة">
        <div className="flex h-16 shrink-0 items-center gap-2.5 border-b border-labbaik-border px-4">
          <img src={theme === 'light' ? LogoAltImage : LogoImage} alt="" className="h-9 w-9 object-contain" />
          <span className="flex flex-col leading-none">
            <span className="text-base font-black">تيل بوت</span>
            <span className="mt-1 text-[11px] font-bold text-labbaik-text-muted">إدارة المنصة</span>
          </span>
        </div>

        <nav className="flex-1 space-y-1 overflow-y-auto p-3">
          {items.map((item) => (
            <NavLink key={item.to} to={item.to} end={item.end} className={linkClass}>
              {item.icon}
              <span>{item.label}</span>
              {badge(item.badge)}
            </NavLink>
          ))}
        </nav>

        <div className="space-y-2 border-t border-labbaik-border p-3">
          <div className="px-1">
            <div className="truncate text-sm font-bold">{me?.fullName || '…'}</div>
            <div className="truncate text-xs text-labbaik-text-muted" dir="ltr">{me?.email || ''}</div>
          </div>
          <div className="flex gap-2">
            <button type="button" onClick={toggleTheme} aria-label="تبديل المظهر" className="grid h-10 w-10 place-items-center rounded-lg border border-labbaik-border text-labbaik-text-muted hover:text-labbaik-blue cursor-pointer">
              {theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
            </button>
            <button type="button" onClick={logout} className="flex h-10 flex-1 items-center justify-center gap-2 rounded-lg border border-labbaik-border text-sm font-bold text-neutral-700 hover:border-error-500/40 hover:text-error-600 dark:text-neutral-200 cursor-pointer">
              <LogOut size={16} /> خروج
            </button>
          </div>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Small screens: the same navigation as a top bar. */}
        <header className="sticky top-0 z-30 border-b border-labbaik-border bg-labbaik-surface/95 backdrop-blur lg:hidden">
          <div className="flex items-center justify-between gap-3 px-4 py-2.5">
            <div className="flex items-center gap-2">
              <img src={theme === 'light' ? LogoAltImage : LogoImage} alt="" className="h-8 w-8 object-contain" />
              <span className="text-sm font-black">إدارة المنصة</span>
            </div>
            <div className="flex items-center gap-1.5">
              <button type="button" onClick={toggleTheme} aria-label="تبديل المظهر" className="grid h-9 w-9 place-items-center rounded-lg text-labbaik-text-muted cursor-pointer">{theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}</button>
              <button type="button" onClick={logout} aria-label="خروج" className="grid h-9 w-9 place-items-center rounded-lg text-labbaik-text-muted cursor-pointer"><LogOut size={17} /></button>
            </div>
          </div>
          <nav className="flex gap-1.5 overflow-x-auto px-3 pb-2.5">
            {items.map((item) => (
              <NavLink key={item.to} to={item.to} end={item.end} className={(state) => `${linkClass(state)} h-9 shrink-0`}>
                {item.icon}
                <span>{item.label}</span>
                {badge(item.badge)}
              </NavLink>
            ))}
          </nav>
        </header>

        <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6">{children}</main>
      </div>
    </div>
  );
}

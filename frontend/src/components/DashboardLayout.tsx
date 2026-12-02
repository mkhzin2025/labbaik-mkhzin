import React, { useCallback, useState, useEffect, useRef } from 'react';
import { useNavigate, Link, useLocation, Navigate } from 'react-router-dom';
import { io, Socket } from 'socket.io-client';
import {
  LayoutDashboard,
  MessageSquare,
  Share2,
  Star,
  BarChart3,
  Settings,
  LogOut,
  Menu,
  X,
  ChevronDown,
  PanelRightClose,
  PanelRightOpen,
  Users,
  GitBranch,
  Moon,
  PackageSearch,
  ReceiptText,
  Sun,
  MessageSquareText,
  WalletCards,
  BadgeDollarSign,
  Trash2,
  UserCog,
  Loader2,
  Store,
  UserPlus,
} from 'lucide-react';

import LogoImage from '../assets/logos/tael-bot-glyph-white.svg';
import LogoAltImage from '../assets/logos/tael-bot-glyph-purple.svg';
import NotificationCenter from './NotificationCenter';
import CustomerAvatar from './CustomerAvatar';
import { getApiBaseUrl } from '../api/baseUrl';
import api from '../api/client';
import { useTheme } from '../context/ThemeContext';
import { ALL_SECTIONS, cacheAccess, firstAllowedPath, readCachedAccess, ROLE_LABELS, sectionOf } from '../lib/access';
import type { Access, Section } from '../lib/access';
import UnfinishedConversationsDialog from './UnfinishedConversations';
import { fetchUnfinished, holdsSignOut } from '../lib/unfinished';
import type { UnfinishedConversation } from '../lib/unfinished';
import { STORE_CHAT_CHANGED, storeChatApi } from '../lib/store-chat';
import { TRIAL_REQUESTS_CHANGED, trialRequestsApi } from '../lib/trial-requests';
import ProductSearchDialog from './ProductSearchDialog';
import OrderSearchDialog from './store-chat/OrderSearchDialog';

interface NavItem {
  icon: React.ReactNode;
  label: string;
  path: string;
  /** Hidden from members whose role does not cover it; platform pages have none. */
  section?: Section;
  /** Count shown beside the label (a dot on the icon when the sidebar is collapsed). */
  badge?: number;
}

interface NavGroup {
  label: string;
  items: NavItem[];
}

const COLLAPSED_KEY = 'sidebar_collapsed';

const readCollapsed = () => {
  try { return localStorage.getItem(COLLAPSED_KEY) === '1'; } catch { return false; }
};

// Routes that live outside their section's path but belong to it in the sidebar.
const SECTION_ALIASES: Record<string, string> = { '/dashboard/whatsapp-campaigns': '/dashboard/whatsapp-templates' };

// The dashboard root matches exactly; every other section also owns its sub-routes (e.g. /flows/:id).
const isActivePath = (pathname: string, path: string) => {
  const alias = Object.keys(SECTION_ALIASES).find((prefix) => pathname.startsWith(`${prefix}/`));
  const current = alias ? SECTION_ALIASES[alias] : pathname;
  return path === '/dashboard' ? current === path || current === `${path}/` : current === path || current.startsWith(`${path}/`);
};

const SidebarItem = ({ item, active, isCollapsed, onNavigate }: { item: NavItem; active: boolean; isCollapsed: boolean; onNavigate: () => void }) => (
  <Link
    to={item.path}
    onClick={onNavigate}
    title={isCollapsed ? item.label : undefined}
    aria-current={active ? 'page' : undefined}
    className={`relative flex h-10 items-center gap-3 px-3 rounded-lg text-sm transition-colors ${isCollapsed ? 'lg:justify-center lg:px-0' : ''} ${
      active
        ? 'bg-labbaik-blue text-labbaik-on-accent font-bold'
        : 'font-medium text-neutral-700 dark:text-neutral-200 hover:bg-labbaik-blue/10 hover:text-labbaik-blue dark:hover:text-white'
    }`}
  >
    <span className={`shrink-0 ${active ? '' : 'text-labbaik-blue dark:text-purple-300'}`}>{item.icon}</span>
    {/* truncate clips overflow; the padding keeps Arabic descenders (ر، و، ي) inside the box. */}
    <span className={`truncate py-1 leading-normal ${isCollapsed ? 'lg:sr-only' : ''}`}>{item.label}</span>
    {Boolean(item.badge) && (
      <>
        <span
          aria-label={`${item.badge} تحتاج رداً`}
          className={`ms-auto grid h-5 min-w-5 shrink-0 place-items-center rounded-full px-1.5 text-[11px] font-bold tabular-nums ${isCollapsed ? 'lg:hidden' : ''} ${
            active ? 'bg-white/25 text-labbaik-on-accent' : 'bg-labbaik-blue text-labbaik-on-accent'
          }`}
        >
          {item.badge! > 99 ? '99+' : item.badge}
        </span>
        {isCollapsed && (
          <span aria-hidden className={`hidden lg:block absolute top-1.5 end-2 h-2 w-2 rounded-full ring-2 ring-labbaik-surface ${active ? 'bg-white' : 'bg-labbaik-blue'}`} />
        )}
      </>
    )}
  </Link>
);

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const [isSidebarOpen, setSidebarOpen] = useState(false);
  const [isCollapsed, setCollapsed] = useState(readCollapsed);
  const [isUserMenuOpen, setUserMenuOpen] = useState(false);
  const { theme, toggleTheme } = useTheme();
  const [socket, setSocket] = useState<Socket | null>(null);
  const [isPlatformAdmin, setPlatformAdmin] = useState(false);
  const userMenuRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const location = useLocation();
  const isConversationsPage = location.pathname === '/dashboard/conversations' || location.pathname === '/dashboard/store-chats';
  // Full-bleed workspaces that manage their own scrolling.
  const isFullBleed = isConversationsPage || /^\/dashboard\/flows\/[^/]+$/.test(location.pathname);
  const user = JSON.parse(localStorage.getItem('user') || '{}');
  const sidebarLogo = theme === 'light' ? LogoAltImage : LogoImage;
  const [access, setAccess] = useState<Access | null>(readCachedAccess);
  const roleLabel = access ? ROLE_LABELS[access.role] : '';
  const can = (section?: Section) => !section || Boolean(access?.sections.includes(section));
  const currentSection = sectionOf(location.pathname);

  useEffect(() => {
    try { localStorage.setItem(COLLAPSED_KEY, isCollapsed ? '1' : '0'); } catch { /* storage unavailable */ }
  }, [isCollapsed]);

  useEffect(() => {
    if ('Notification' in window && window.Notification.permission === 'default') {
      window.Notification.requestPermission().catch(() => {});
    }
    const token = localStorage.getItem('access_token');
    if (token) {
      const newSocket = io(getApiBaseUrl(), {
        auth: { token },
        query: { token }
      });
      setSocket(newSocket);
      return () => { newSocket.disconnect(); };
    }
  }, []);

  // The role decides which sections appear; the cached copy renders the sidebar while this refreshes.
  useEffect(() => {
    api.get<Access>('/organizations/me/access')
      .then(({ data }) => { setAccess(data); cacheAccess(data); })
      // Without an answer (e.g. an older backend) show everything; the API still refuses what the role may not do.
      .catch(() => setAccess((current) => current || { organization: { id: '', name: '' }, role: 'admin', sections: ALL_SECTIONS }));
  }, []);

  useEffect(() => {
    api.get('/billing/admin/me').then(() => setPlatformAdmin(true)).catch(() => setPlatformAdmin(false));
  }, []);

  // Store chats appear only for the organizations the backend enables them for.
  const [storeChatEnabled, setStoreChatEnabled] = useState(false);
  const [productSearchEnabled, setProductSearchEnabled] = useState(false);
  const [productSearchOpen, setProductSearchOpen] = useState(false);
  const closeProductSearch = useCallback(() => setProductSearchOpen(false), []);
  const [orderSearchOpen, setOrderSearchOpen] = useState(false);
  const closeOrderSearch = useCallback(() => setOrderSearchOpen(false), []);
  useEffect(() => {
    storeChatApi.status()
      .then((s) => { setStoreChatEnabled(s.enabled); setProductSearchEnabled(s.productSearch); })
      .catch(() => { setStoreChatEnabled(false); setProductSearchEnabled(false); });
  }, [access?.organization.id]);

  // Store chats waiting on a reply, summed over all branches, for the sidebar badge.
  const [storeChatPending, setStoreChatPending] = useState(0);
  useEffect(() => {
    if (!storeChatEnabled) return;
    let cancelled = false;
    const refresh = () => {
      if (document.visibilityState !== 'visible') return;
      storeChatApi.needsReplyCount().then((n) => { if (!cancelled) setStoreChatPending(n); }).catch(() => { /* keep the last count */ });
    };
    refresh();
    const id = window.setInterval(refresh, 30_000);
    window.addEventListener(STORE_CHAT_CHANGED, refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      window.removeEventListener(STORE_CHAT_CHANGED, refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [storeChatEnabled]);

  // Website trial / subscription requests: only the platform owner's organization (شركة مخازن) gets the item.
  const [trialRequests, setTrialRequests] = useState({ enabled: false, newCount: 0 });
  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      if (document.visibilityState !== 'visible') return;
      trialRequestsApi.summary().then((s) => { if (!cancelled) setTrialRequests(s); }).catch(() => { /* keep the last state */ });
    };
    refresh();
    const id = window.setInterval(refresh, 60_000);
    window.addEventListener(TRIAL_REQUESTS_CHANGED, refresh);
    document.addEventListener('visibilitychange', refresh);
    socket?.on('trial_request', refresh);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      window.removeEventListener(TRIAL_REQUESTS_CHANGED, refresh);
      document.removeEventListener('visibilitychange', refresh);
      socket?.off('trial_request', refresh);
    };
  }, [access?.organization.id, socket]);

  // Ctrl/⌘+K opens the product search from any page.
  useEffect(() => {
    if (!productSearchEnabled) return;
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setProductSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [productSearchEnabled]);

  // Close the mobile drawer and the user menu on Escape (links close them on click).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setSidebarOpen(false);
      setUserMenuOpen(false);
    };
    const onClick = (event: MouseEvent) => {
      if (userMenuRef.current && !userMenuRef.current.contains(event.target as Node)) setUserMenuOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onClick);
    };
  }, []);

  const navGroups: NavGroup[] = [
    {
      label: 'التواصل',
      items: [
        { icon: <LayoutDashboard size={18} />, label: 'الرئيسية', path: '/dashboard', section: 'home' },
        { icon: <MessageSquare size={18} />, label: 'المحادثات', path: '/dashboard/conversations', section: 'conversations' },
        ...(storeChatEnabled
          ? [{ icon: <Store size={18} />, label: 'محادثات المتجر', path: '/dashboard/store-chats', section: 'conversations' as Section, badge: storeChatPending }]
          : []),
        ...(trialRequests.enabled
          ? [{ icon: <UserPlus size={18} />, label: 'طلبات الاشتراك', path: '/dashboard/trial-requests', section: 'team' as Section, badge: trialRequests.newCount }]
          : []),
        { icon: <Users size={18} />, label: 'العملاء', path: '/dashboard/customers', section: 'customers' },
        { icon: <Star size={18} />, label: 'التقييمات', path: '/dashboard/reviews', section: 'reviews' },
      ],
    },
    {
      label: 'الأتمتة والقنوات',
      items: [
        { icon: <GitBranch size={18} />, label: 'التدفقات', path: '/dashboard/flows', section: 'flows' },
        { icon: <MessageSquareText size={18} />, label: 'قوالب وحملات واتساب', path: '/dashboard/whatsapp-templates', section: 'whatsapp' },
        { icon: <Share2 size={18} />, label: 'القنوات', path: '/dashboard/channels', section: 'channels' },
      ],
    },
    {
      label: 'الحساب',
      items: [
        { icon: <BarChart3 size={18} />, label: 'التقارير', path: '/dashboard/analytics', section: 'analytics' },
        { icon: <WalletCards size={18} />, label: 'الباقات والفوترة', path: '/dashboard/billing', section: 'billing' },
        { icon: <UserCog size={18} />, label: 'الفريق', path: '/dashboard/team', section: 'team' },
        { icon: <Settings size={18} />, label: 'الإعدادات', path: '/dashboard/settings', section: 'settings' },
      ],
    },
    ...(isPlatformAdmin
      ? [{
          label: 'إدارة المنصة',
          items: [
            { icon: <BadgeDollarSign size={18} />, label: 'إدارة الاشتراكات', path: '/dashboard/billing-admin' },
            { icon: <Trash2 size={18} />, label: 'طلبات حذف الحساب', path: '/dashboard/deletion-requests' },
          ],
        }]
      : []),
  ];

  const visibleGroups = navGroups
    .map((group) => ({ ...group, items: group.items.filter((item) => can(item.section)) }))
    .filter((group) => group.items.length > 0);

  const currentPage = navGroups.flatMap((group) => group.items).find((item) => isActivePath(location.pathname, item.path));

  const [unfinished, setUnfinished] = useState<UnfinishedConversation[] | null>(null);
  const [checkingLogout, setCheckingLogout] = useState(false);

  const signOut = () => {
    localStorage.removeItem('access_token');
    localStorage.removeItem('user');
    localStorage.removeItem('organization');
    cacheAccess(null);
    navigate('/login');
  };

  // A member who still owes customers an answer must reply to or close those conversations first.
  // If the check itself fails (offline, older backend) signing out is not held.
  const handleLogout = async () => {
    if (checkingLogout) return;
    if (!holdsSignOut(access)) { signOut(); return; }
    setCheckingLogout(true);
    const pending = await fetchUnfinished();
    setCheckingLogout(false);
    if (pending && pending.length) {
      setUserMenuOpen(false);
      setSidebarOpen(false);
      setUnfinished(pending);
      return;
    }
    signOut();
  };

  const iconButton = 'grid h-10 w-10 place-items-center rounded-lg border border-labbaik-border text-neutral-600 dark:text-neutral-300 hover:text-labbaik-blue hover:border-labbaik-blue/40 dark:hover:text-white transition-colors cursor-pointer';

  return (
    <div className="h-screen bg-labbaik-page flex text-neutral-900 dark:text-white font-sans overflow-hidden" dir="rtl">
      {isSidebarOpen && (
        <button
          type="button"
          className="fixed inset-0 z-40 bg-black/50 lg:hidden"
          onClick={() => setSidebarOpen(false)}
          aria-label="إغلاق القائمة الجانبية"
        />
      )}

      {/* Sidebar */}
      <aside
        className={`fixed inset-y-0 right-0 z-50 h-screen flex flex-col bg-labbaik-surface border-l border-labbaik-border transition-[transform,width] duration-200 ease-out ${isCollapsed ? 'lg:w-[72px]' : 'lg:w-64'} w-64 ${isSidebarOpen ? 'translate-x-0' : 'translate-x-full'} lg:relative lg:translate-x-0`}
        aria-label="القائمة الجانبية"
      >
        <div className={`h-16 shrink-0 flex items-center border-b border-labbaik-border ${isCollapsed ? 'lg:justify-center px-4 lg:px-0 justify-between' : 'justify-between px-4'}`}>
          <Link to="/dashboard" className={`${isCollapsed ? 'lg:hidden' : ''} flex items-center gap-2.5`} aria-label="تيل بوت - الرئيسية">
            <img src={sidebarLogo} alt="" className="h-9 w-9 object-contain" />
            <span className="flex flex-col leading-none">
              <span className="text-base font-black text-neutral-900 dark:text-white">تيل بوت</span>
              <span className="mt-1 text-[10px] font-bold tracking-wide text-labbaik-text-muted" dir="ltr">Tael Bot</span>
            </span>
          </Link>
          <button
            type="button"
            onClick={() => setCollapsed(!isCollapsed)}
            className="hidden lg:grid h-9 w-9 place-items-center rounded-lg text-labbaik-text-muted hover:text-labbaik-blue hover:bg-labbaik-blue/10 transition-colors cursor-pointer"
            aria-label={isCollapsed ? 'توسيع الشريط الجانبي' : 'طي الشريط الجانبي'}
            aria-expanded={!isCollapsed}
            title={isCollapsed ? 'توسيع الشريط الجانبي' : 'طي الشريط الجانبي'}
          >
            {isCollapsed ? <PanelRightOpen size={18} /> : <PanelRightClose size={18} />}
          </button>
          <button
            type="button"
            onClick={() => setSidebarOpen(false)}
            className="lg:hidden grid h-9 w-9 place-items-center rounded-lg text-labbaik-text-muted hover:text-neutral-900 dark:hover:text-white cursor-pointer"
            aria-label="إغلاق القائمة الجانبية"
          >
            <X size={20} />
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto overflow-x-hidden custom-scrollbar px-3 py-4 space-y-5" aria-label="التنقل الرئيسي">
          {/* Collapsing only applies on desktop (lg:); the mobile drawer always shows labels. */}
          {visibleGroups.map((group, groupIndex) => (
            <div key={group.label}>
              <p className={`px-3 mb-1.5 text-[11px] font-bold text-labbaik-text-muted ${isCollapsed ? 'lg:hidden' : ''}`}>{group.label}</p>
              {isCollapsed && groupIndex > 0 && <div className="hidden lg:block mx-2 mb-3 border-t border-labbaik-border" />}
              <div className="space-y-0.5">
                {group.items.map((item) => (
                  <SidebarItem
                    key={item.path}
                    item={item}
                    active={isActivePath(location.pathname, item.path)}
                    isCollapsed={isCollapsed}
                    onNavigate={() => setSidebarOpen(false)}
                  />
                ))}
              </div>
            </div>
          ))}
        </nav>

        <div className="shrink-0 border-t border-labbaik-border p-3">
          <button
            type="button"
            onClick={() => void handleLogout()}
            disabled={checkingLogout}
            title={isCollapsed ? 'تسجيل الخروج' : undefined}
            className={`w-full flex h-10 items-center rounded-lg text-sm font-medium text-neutral-700 dark:text-neutral-200 hover:text-red-600 hover:bg-red-500/10 dark:hover:text-red-400 transition-colors cursor-pointer ${isCollapsed ? 'lg:justify-center gap-3 px-3 lg:px-0' : 'gap-3 px-3'}`}
          >
            <LogOut size={18} className="shrink-0 -scale-x-100" />
            <span className={isCollapsed ? 'lg:sr-only' : ''}>تسجيل الخروج</span>
          </button>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 h-screen overflow-hidden">
        <header className="h-16 shrink-0 z-30 flex items-center justify-between gap-3 px-4 lg:px-6 bg-labbaik-surface border-b border-labbaik-border">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              className={`lg:hidden ${iconButton}`}
              onClick={() => setSidebarOpen(true)}
              aria-label="فتح القائمة الجانبية"
              aria-expanded={isSidebarOpen}
            >
              <Menu size={20} />
            </button>
            <h1 className="text-lg font-black text-neutral-900 dark:text-white truncate">{currentPage?.label || 'لوحة التحكم'}</h1>
          </div>

          <div className="flex items-center gap-2">
            {storeChatEnabled && (
              <button
                type="button"
                onClick={() => setOrderSearchOpen(true)}
                className={iconButton}
                aria-label="البحث عن طلب"
                title="البحث عن طلب برقمه"
              >
                <ReceiptText size={18} />
              </button>
            )}
            {productSearchEnabled && (
              <button
                type="button"
                onClick={() => setProductSearchOpen(true)}
                className={iconButton}
                aria-label="البحث عن منتج"
                title="البحث عن منتج (Ctrl+K)"
              >
                <PackageSearch size={18} />
              </button>
            )}
            <button
              type="button"
              onClick={toggleTheme}
              className={iconButton}
              aria-label={theme === 'light' ? 'تفعيل الوضع الداكن' : 'تفعيل الوضع الفاتح'}
              title={theme === 'light' ? 'الوضع الداكن' : 'الوضع الفاتح'}
            >
              {theme === 'light' ? <Moon size={18} /> : <Sun size={18} className="text-amber-500" />}
            </button>
            <NotificationCenter socket={socket} />
            <span className="hidden sm:block h-6 w-px bg-labbaik-border mx-1" />
            <div className="relative" ref={userMenuRef}>
              <button
                type="button"
                onClick={() => setUserMenuOpen(!isUserMenuOpen)}
                aria-haspopup="menu"
                aria-expanded={isUserMenuOpen}
                aria-label="قائمة الحساب"
                className="flex items-center gap-2.5 h-10 ps-1 pe-2 rounded-lg hover:bg-labbaik-page transition-colors cursor-pointer"
              >
                <CustomerAvatar name={user.fullName} seed={user.email || user.id} size={32} className="rounded-full" />
                <span className="hidden sm:block text-right leading-tight">
                  <span className="block text-sm font-bold text-neutral-900 dark:text-white max-w-36 truncate">{user.fullName || 'المستخدم'}</span>
                  <span className="block text-[11px] text-labbaik-text-muted">{roleLabel}</span>
                </span>
                <ChevronDown size={14} className={`hidden sm:block text-labbaik-text-muted transition-transform ${isUserMenuOpen ? 'rotate-180' : ''}`} />
              </button>
              {isUserMenuOpen && (
                <div role="menu" className="absolute left-0 mt-2 w-60 rounded-xl border border-labbaik-border bg-labbaik-surface p-1.5 shadow-[0_16px_40px_-12px_rgba(15,10,30,0.35)] z-50 animate-fade-in">
                  <div className="px-3 py-2 border-b border-labbaik-border mb-1">
                    <p className="text-sm font-bold text-neutral-900 dark:text-white truncate">{user.fullName || 'المستخدم'}</p>
                    {user.email && <p className="text-xs text-labbaik-text-muted truncate" dir="ltr" style={{ textAlign: 'right' }}>{user.email}</p>}
                  </div>
                  {can('settings') && <Link role="menuitem" onClick={() => setUserMenuOpen(false)} to="/dashboard/settings" className="flex items-center gap-2.5 h-9 px-3 rounded-lg text-sm text-neutral-700 dark:text-neutral-200 hover:bg-labbaik-page">
                    <Settings size={16} className="text-labbaik-text-muted" /> الإعدادات
                  </Link>}
                  {can('billing') && <Link role="menuitem" onClick={() => setUserMenuOpen(false)} to="/dashboard/billing" className="flex items-center gap-2.5 h-9 px-3 rounded-lg text-sm text-neutral-700 dark:text-neutral-200 hover:bg-labbaik-page">
                    <WalletCards size={16} className="text-labbaik-text-muted" /> الباقات والفوترة
                  </Link>}
                  <button role="menuitem" type="button" onClick={() => void handleLogout()} disabled={checkingLogout} className="w-full flex items-center gap-2.5 h-9 px-3 rounded-lg text-sm text-red-600 dark:text-red-400 hover:bg-red-500/10 cursor-pointer">
                    <LogOut size={16} className="-scale-x-100" /> تسجيل الخروج
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        <main className={`flex-1 ${isFullBleed ? 'min-h-0 overflow-hidden bg-labbaik-surface' : 'overflow-y-auto p-4 sm:p-6 lg:p-8 custom-scrollbar'}`}>
          <div className={isFullBleed ? 'h-full min-h-0 w-full' : 'max-w-7xl mx-auto'}>
            {!access ? (
              <div className="grid h-64 place-items-center"><Loader2 size={28} className="animate-spin text-labbaik-blue" /></div>
            ) : currentSection && !can(currentSection) ? (
              <Navigate to={firstAllowedPath(access)} replace />
            ) : children}
          </div>
        </main>
      </div>
      {productSearchEnabled && <ProductSearchDialog open={productSearchOpen} onClose={closeProductSearch} />}
      {storeChatEnabled && <OrderSearchDialog open={orderSearchOpen} onClose={closeOrderSearch} />}
      {unfinished && (
        <UnfinishedConversationsDialog items={unfinished} onChange={setUnfinished} onClose={() => setUnfinished(null)} onSignOut={signOut} />
      )}
    </div>
  );
}

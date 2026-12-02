import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Building2, CalendarClock, KeyRound, LogOut, MessagesSquare, Moon, Plus, RefreshCcw, Search, ShieldCheck, Sun, Users, Wand2,
} from 'lucide-react';
import api from '../api/client';
import { Button } from '../components/ui/Button';
import { Card } from '../components/ui/Card';
import { Input } from '../components/ui/Input';
import { Select } from '../components/ui/Select';
import { Modal } from '../components/ui/Modal';
import { useToast } from '../components/Toast';
import { useTheme } from '../context/ThemeContext';
import { toEnglishDigits } from '../lib/utils';
import { clearPlatformSession } from '../lib/platform-session';

type Stats = {
  members: number; branches: number; customers: number; conversations: number;
  conversationsLast30Days: number; messages: number; campaigns: number; whatsappNumbers: number;
};
type Subscription = {
  planId: string; planCode: string | null; planName: string | null;
  status: 'trialing' | 'active' | 'past_due' | 'canceled' | 'suspended';
  trialEndsAt: string | null; currentPeriodEnd: string | null;
} | null;
type Tenant = {
  id: string; name: string; slug: string; createdAt: string;
  owner: { fullName: string; email: string } | null;
  subscription: Subscription; stats: Stats;
};
type Overview = { generatedAt: string; totals: Stats & { tenants: number; trialing: number; active: number }; tenants: Tenant[] };
type Plan = { id: string; code: string; nameAr: string; monthlyPriceMinor: number; currency: string; trialDays: number };

const num = (value: number) => toEnglishDigits(Number(value || 0).toLocaleString('en-US'));
const day = (value?: string | null) => (value ? new Date(value).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');
const daysLeft = (value?: string | null) => (value ? Math.ceil((new Date(value).getTime() - Date.now()) / 86_400_000) : null);
type ApiError = { response?: { status?: number; data?: { message?: unknown } } };
const statusOf = (error: unknown) => (error as ApiError)?.response?.status;
const errorText = (error: unknown, fallback: string) => {
  const message = (error as ApiError)?.response?.data?.message;
  return Array.isArray(message) ? message.join('، ') : typeof message === 'string' ? message : fallback;
};

const STATUS: Record<string, { label: string; className: string }> = {
  trialing: { label: 'تجريبي', className: 'bg-amber-500/10 text-amber-700 dark:text-amber-300' },
  active: { label: 'فعّال', className: 'bg-success-500/10 text-success-700 dark:text-success-300' },
  past_due: { label: 'متأخر السداد', className: 'bg-error-500/10 text-error-700 dark:text-error-300' },
  canceled: { label: 'ملغى', className: 'bg-neutral-500/10 text-neutral-600 dark:text-neutral-300' },
  suspended: { label: 'موقوف', className: 'bg-error-500/10 text-error-700 dark:text-error-300' },
};

const emptyTenant = { organizationName: '', branchName: '', ownerFullName: '', ownerEmail: '', ownerPassword: '', ownerPhone: '', planId: '', trialDays: '14' };

function randomPassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint32Array(14));
  return Array.from(bytes, (value) => alphabet[value % alphabet.length]).join('');
}

export default function PlatformConsolePage() {
  const navigate = useNavigate();
  const { showToast } = useToast();
  const { theme, toggleTheme } = useTheme();
  const [me, setMe] = useState<{ fullName: string; email: string } | null>(null);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({ ...emptyTenant });
  const [created, setCreated] = useState<{ name: string; email: string; password: string } | null>(null);
  const [editing, setEditing] = useState<Tenant | null>(null);
  const [subForm, setSubForm] = useState({ planId: '', status: 'trialing', days: '14' });
  const [busy, setBusy] = useState(false);

  const logout = () => {
    clearPlatformSession();
    navigate('/login', { replace: true });
  };

  const load = async () => {
    setLoading(true);
    try {
      const [o, p] = await Promise.all([api.get('/organizations/platform/overview'), api.get('/organizations/platform/plans')]);
      setOverview(o.data);
      setPlans(p.data || []);
    } catch (error: unknown) {
      if (statusOf(error) === 401) return logout();
      showToast(errorText(error, 'تعذر تحميل بيانات المنصة'), 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    api.get('/organizations/platform/me').then(({ data }) => setMe(data)).catch(() => logout());
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const tenants = useMemo(() => {
    const term = query.trim().toLowerCase();
    const list = overview?.tenants || [];
    if (!term) return list;
    return list.filter((tenant) => [tenant.name, tenant.slug, tenant.owner?.fullName, tenant.owner?.email].some((value) => String(value || '').toLowerCase().includes(term)));
  }, [overview, query]);

  const planOptions = plans.map((plan) => ({
    value: plan.id,
    label: `${plan.nameAr} — ${plan.monthlyPriceMinor ? `${num(plan.monthlyPriceMinor / 100)} ${plan.currency}/شهر` : 'مجانية'}`,
  }));

  const openCreate = () => {
    setForm({ ...emptyTenant, ownerPassword: randomPassword(), planId: plans[0]?.id || '' });
    setCreated(null);
    setCreating(true);
  };

  const createTenant = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      await api.post('/organizations/platform/tenants', {
        organizationName: form.organizationName,
        branchName: form.branchName || undefined,
        ownerFullName: form.ownerFullName,
        ownerEmail: form.ownerEmail,
        ownerPassword: form.ownerPassword,
        ownerPhone: form.ownerPhone || undefined,
        planId: form.planId || undefined,
        trialDays: form.planId && form.trialDays ? Number(form.trialDays) : undefined,
      });
      setCreated({ name: form.organizationName, email: form.ownerEmail.trim().toLowerCase(), password: form.ownerPassword });
      await load();
    } catch (error: unknown) {
      showToast(errorText(error, 'تعذر إنشاء العميل'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const openSubscription = (tenant: Tenant) => {
    setSubForm({ planId: tenant.subscription?.planId || plans[0]?.id || '', status: tenant.subscription?.status === 'active' ? 'active' : 'trialing', days: '14' });
    setEditing(tenant);
  };

  const saveSubscription = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editing) return;
    setBusy(true);
    try {
      await api.patch(`/organizations/platform/tenants/${editing.id}/subscription`, {
        planId: subForm.planId,
        status: subForm.status,
        days: subForm.status !== 'suspended' && subForm.days ? Number(subForm.days) : undefined,
      });
      showToast('تم تحديث اشتراك العميل', 'success');
      setEditing(null);
      await load();
    } catch (error: unknown) {
      showToast(errorText(error, 'تعذر تحديث الاشتراك'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const totals = overview?.totals;
  const tiles = [
    { label: 'العملاء (المنظمات)', value: totals?.tenants, icon: Building2 },
    { label: 'في فترة تجريبية', value: totals?.trialing, icon: CalendarClock },
    { label: 'اشتراكات فعّالة', value: totals?.active, icon: ShieldCheck },
    { label: 'محادثات آخر 30 يوم', value: totals?.conversationsLast30Days, icon: MessagesSquare },
    { label: 'إجمالي الرسائل', value: totals?.messages, icon: MessagesSquare },
    { label: 'عملاء نهائيون مسجّلون', value: totals?.customers, icon: Users },
  ];

  return (
    <div dir="rtl" className="min-h-screen bg-labbaik-page text-neutral-900 dark:text-white">
      <header className="sticky top-0 z-30 border-b border-purple-100/60 dark:border-white/10 bg-labbaik-surface/90 backdrop-blur">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary-700 text-white"><KeyRound className="h-5 w-5" /></div>
            <div className="min-w-0">
              <h1 className="text-lg font-bold leading-tight">إدارة منصة تيل بوت</h1>
              <p className="truncate text-xs text-neutral-500 dark:text-neutral-400">{me ? `${me.fullName} · ${me.email}` : '…'}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={toggleTheme} aria-label="تبديل المظهر">{theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}</Button>
            <Button variant="secondary" size="sm" onClick={logout}><LogOut className="h-4 w-4" />خروج</Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6">
        <p className="rounded-xl border border-primary-500/20 bg-primary-500/5 px-4 py-3 text-sm text-neutral-700 dark:text-neutral-300">
          هذه اللوحة تعرض أرقامًا مجمّعة لكل عميل فقط. لا تظهر هنا محتوى الرسائل، ولا بيانات عملاء العميل، ولا أرقام أو إعدادات واتساب والويب هوك، ولا يمكن من هذا الحساب الدخول إلى لوحة أي عميل.
        </p>

        <section className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          {tiles.map(({ label, value, icon: Icon }) => (
            <Card key={label} padding="sm" className="space-y-2">
              <Icon className="h-5 w-5 text-primary-600 dark:text-primary-300" />
              <div className="text-2xl font-bold tabular-nums">{loading && !overview ? '…' : num(value || 0)}</div>
              <div className="text-xs text-neutral-500 dark:text-neutral-400">{label}</div>
            </Card>
          ))}
        </section>

        <Card padding="none" className="overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-purple-100/60 dark:border-white/10 p-4">
            <div>
              <h2 className="font-bold">العملاء</h2>
              <p className="text-xs text-neutral-500 dark:text-neutral-400">
                {overview ? `آخر تحديث ${new Date(overview.generatedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} · الأرقام قد تتأخر دقيقة` : ''}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-56"><Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="بحث بالاسم أو البريد" icon={<Search className="h-4 w-4" />} /></div>
              <Button variant="secondary" size="sm" onClick={load} isLoading={loading}><RefreshCcw className="h-4 w-4" />تحديث</Button>
              <Button size="sm" onClick={openCreate} disabled={!plans.length && loading}><Plus className="h-4 w-4" />إضافة عميل</Button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] text-sm">
              <thead className="bg-neutral-50 text-xs text-neutral-500 dark:bg-white/5 dark:text-neutral-400">
                <tr className="text-right">
                  <th className="px-4 py-3 font-medium">العميل</th>
                  <th className="px-4 py-3 font-medium">الاشتراك</th>
                  <th className="px-3 py-3 font-medium">الفروع</th>
                  <th className="px-3 py-3 font-medium">الفريق</th>
                  <th className="px-3 py-3 font-medium">العملاء</th>
                  <th className="px-3 py-3 font-medium">محادثات (30 يوم)</th>
                  <th className="px-3 py-3 font-medium">الرسائل</th>
                  <th className="px-3 py-3 font-medium">حملات</th>
                  <th className="px-3 py-3 font-medium">أرقام واتساب</th>
                  <th className="px-4 py-3 font-medium" />
                </tr>
              </thead>
              <tbody className="divide-y divide-purple-100/60 dark:divide-white/10">
                {tenants.map((tenant) => {
                  const status = STATUS[tenant.subscription?.status || ''];
                  const left = tenant.subscription?.status === 'trialing' ? daysLeft(tenant.subscription.trialEndsAt) : null;
                  return (
                    <tr key={tenant.id} className="align-top">
                      <td className="px-4 py-3">
                        <div className="font-semibold">{tenant.name}</div>
                        <div className="text-xs text-neutral-500 dark:text-neutral-400">{tenant.owner ? `${tenant.owner.fullName} · ${tenant.owner.email}` : 'بدون مالك'}</div>
                        <div className="text-[11px] text-neutral-400">أُنشئ {day(tenant.createdAt)}</div>
                      </td>
                      <td className="px-4 py-3">
                        {tenant.subscription ? (
                          <div className="space-y-1">
                            <div className="flex items-center gap-2">
                              <span className="font-medium">{tenant.subscription.planName || tenant.subscription.planCode}</span>
                              {status && <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${status.className}`}>{status.label}</span>}
                            </div>
                            <div className="text-xs text-neutral-500 dark:text-neutral-400">
                              {left !== null
                                ? left > 0 ? `تنتهي التجربة بعد ${num(left)} يوم (${day(tenant.subscription.trialEndsAt)})` : `انتهت التجربة ${day(tenant.subscription.trialEndsAt)}`
                                : `حتى ${day(tenant.subscription.currentPeriodEnd)}`}
                            </div>
                          </div>
                        ) : <span className="text-xs text-neutral-400">لا يوجد اشتراك بعد</span>}
                      </td>
                      <td className="px-3 py-3 tabular-nums">{num(tenant.stats.branches)}</td>
                      <td className="px-3 py-3 tabular-nums">{num(tenant.stats.members)}</td>
                      <td className="px-3 py-3 tabular-nums">{num(tenant.stats.customers)}</td>
                      <td className="px-3 py-3 tabular-nums">{num(tenant.stats.conversationsLast30Days)} <span className="text-xs text-neutral-400">/ {num(tenant.stats.conversations)}</span></td>
                      <td className="px-3 py-3 tabular-nums">{num(tenant.stats.messages)}</td>
                      <td className="px-3 py-3 tabular-nums">{num(tenant.stats.campaigns)}</td>
                      <td className="px-3 py-3 tabular-nums">{num(tenant.stats.whatsappNumbers)}</td>
                      <td className="px-4 py-3 text-left"><Button variant="tertiary" size="xs" onClick={() => openSubscription(tenant)}>الاشتراك</Button></td>
                    </tr>
                  );
                })}
                {!tenants.length && (
                  <tr><td colSpan={10} className="px-4 py-10 text-center text-neutral-500">{loading ? 'جارٍ التحميل…' : query ? 'لا نتائج لهذا البحث' : 'لا يوجد عملاء بعد'}</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
      </main>

      <Modal isOpen={creating} onClose={() => !busy && setCreating(false)} title={created ? 'تم إنشاء العميل' : 'إضافة عميل جديد'} size="lg">
        {created ? (
          <div className="space-y-4 p-6">
            <p className="text-sm">أُنشئت مساحة <strong>{created.name}</strong> بفرع رئيسي. أرسل بيانات الدخول للعميل؛ لن تظهر كلمة المرور مرة أخرى.</p>
            <div className="space-y-1 rounded-lg bg-neutral-100 p-4 font-mono text-sm dark:bg-white/5" dir="ltr">
              <div>Email: {created.email}</div>
              <div>Password: {created.password}</div>
              <div>Login: {window.location.origin}/login</div>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => navigator.clipboard?.writeText(`${created.email}\n${created.password}\n${window.location.origin}/login`).then(() => showToast('تم النسخ', 'success'))}>نسخ</Button>
              <Button onClick={() => setCreating(false)}>تم</Button>
            </div>
          </div>
        ) : (
          <form onSubmit={createTenant} className="space-y-4 p-6">
            <div className="grid gap-4 sm:grid-cols-2">
              <Input label="اسم العميل (المنظمة)" required value={form.organizationName} onChange={(e) => setForm({ ...form, organizationName: e.target.value })} />
              <Input label="اسم الفرع الأول" placeholder="الفرع الرئيسي" value={form.branchName} onChange={(e) => setForm({ ...form, branchName: e.target.value })} />
              <Input label="اسم المالك" required value={form.ownerFullName} onChange={(e) => setForm({ ...form, ownerFullName: e.target.value })} />
              <Input label="جوال المالك" placeholder="05XXXXXXXX" dir="ltr" value={form.ownerPhone} onChange={(e) => setForm({ ...form, ownerPhone: e.target.value })} />
              <Input label="بريد الدخول" type="email" required dir="ltr" value={form.ownerEmail} onChange={(e) => setForm({ ...form, ownerEmail: e.target.value })} />
              <div className="flex items-end gap-2">
                <div className="flex-1"><Input label="كلمة المرور" required minLength={8} dir="ltr" value={form.ownerPassword} onChange={(e) => setForm({ ...form, ownerPassword: e.target.value })} /></div>
                <Button type="button" variant="secondary" onClick={() => setForm({ ...form, ownerPassword: randomPassword() })} aria-label="توليد كلمة مرور"><Wand2 className="h-4 w-4" /></Button>
              </div>
              <Select label="الباقة" value={form.planId} onChange={(e) => setForm({ ...form, planId: e.target.value })} options={[{ value: '', label: 'بدون (الباقة المجانية الافتراضية)' }, ...planOptions]} />
              <Input label="مدة التجربة (أيام)" type="number" min={1} max={365} disabled={!form.planId} value={form.trialDays} onChange={(e) => setForm({ ...form, trialDays: e.target.value })} />
            </div>
            <p className="text-xs text-neutral-500 dark:text-neutral-400">العميل الجديد منفصل تمامًا: له فريقه وفروعه ورقم واتساب خاص به يربطه من لوحته، ولا يرى بيانات أي عميل آخر.</p>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setCreating(false)} disabled={busy}>إلغاء</Button>
              <Button type="submit" isLoading={busy}>إنشاء العميل</Button>
            </div>
          </form>
        )}
      </Modal>

      <Modal isOpen={!!editing} onClose={() => !busy && setEditing(null)} title={editing ? `اشتراك ${editing.name}` : ''}>
        <form onSubmit={saveSubscription} className="space-y-4 p-6">
          <Select label="الباقة" value={subForm.planId} onChange={(e) => setSubForm({ ...subForm, planId: e.target.value })} options={planOptions} />
          <Select
            label="الحالة"
            value={subForm.status}
            onChange={(e) => setSubForm({ ...subForm, status: e.target.value })}
            options={[
              { value: 'trialing', label: 'تجريبي (مجاني لعدد أيام ثم يتوقف)' },
              { value: 'active', label: 'فعّال يدويًا (بدون تجديد تلقائي)' },
              { value: 'suspended', label: 'إيقاف' },
            ]}
          />
          {subForm.status !== 'suspended' && (
            <Input label={subForm.status === 'trialing' ? 'مدة التجربة من اليوم (أيام)' : 'مدة الفترة من اليوم (أيام)'} type="number" min={1} max={365} value={subForm.days} onChange={(e) => setSubForm({ ...subForm, days: e.target.value })} />
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setEditing(null)} disabled={busy}>إلغاء</Button>
            <Button type="submit" variant={subForm.status === 'suspended' ? 'danger' : 'primary'} isLoading={busy} disabled={!subForm.planId}>حفظ</Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

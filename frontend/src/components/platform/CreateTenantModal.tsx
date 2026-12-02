import { useEffect, useState } from 'react';
import { Wand2 } from 'lucide-react';
import api from '../../api/client';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';
import { Select } from '../ui/Select';
import { Modal } from '../ui/Modal';
import { useToast } from '../Toast';
import { platformErrorText, platformNum } from '../../lib/platform-session';

type Plan = { id: string; nameAr: string; monthlyPriceMinor: number; currency: string; trialDays: number };

/** Values to start the form with, e.g. from a website trial request. */
export type TenantPrefill = { organizationName?: string; ownerFullName?: string; ownerPhone?: string };

const empty = { organizationName: '', branchName: '', ownerFullName: '', ownerEmail: '', ownerPassword: '', ownerPhone: '', planId: '', trialDays: '14' };

function randomPassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint32Array(14));
  return Array.from(bytes, (value) => alphabet[value % alphabet.length]).join('');
}

/** 966551234567 → 0551234567, the way people type it. */
const localPhone = (phone?: string) => (phone && /^9665\d{8}$/.test(phone) ? `0${phone.slice(3)}` : phone || '');

/** New tenant: owner account, organization, first branch and an optional trial. Shows the login once, after creating. */
export function CreateTenantModal({ isOpen, prefill, onClose, onCreated }: {
  isOpen: boolean;
  prefill?: TenantPrefill;
  onClose: () => void;
  onCreated?: (organizationId: string) => void | Promise<void>;
}) {
  const { showToast } = useToast();
  const [plans, setPlans] = useState<Plan[]>([]);
  const [form, setForm] = useState({ ...empty });
  const [created, setCreated] = useState<{ name: string; email: string; password: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setCreated(null);
    setForm({
      ...empty,
      organizationName: prefill?.organizationName || '',
      ownerFullName: prefill?.ownerFullName || '',
      ownerPhone: localPhone(prefill?.ownerPhone),
      ownerPassword: randomPassword(),
    });
    api.get<Plan[]>('/organizations/platform/plans')
      .then(({ data }) => {
        setPlans(data || []);
        setForm((current) => (current.planId || !data?.length ? current : { ...current, planId: data[0].id }));
      })
      .catch((error) => showToast(platformErrorText(error, 'تعذر تحميل الباقات'), 'error'));
  }, [isOpen, prefill, showToast]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const { data } = await api.post('/organizations/platform/tenants', {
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
      await onCreated?.(data?.organization?.id);
    } catch (error) {
      showToast(platformErrorText(error, 'تعذر إنشاء العميل'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const loginUrl = `${window.location.origin}/login`;
  const planOptions = plans.map((plan) => ({
    value: plan.id,
    label: `${plan.nameAr} — ${plan.monthlyPriceMinor ? `${platformNum(plan.monthlyPriceMinor / 100)} ${plan.currency}/شهر` : 'مجانية'}`,
  }));

  return (
    <Modal isOpen={isOpen} onClose={() => !busy && onClose()} title={created ? 'تم إنشاء العميل' : 'إضافة عميل جديد'} size="lg">
      {created ? (
        <div className="space-y-4 p-6">
          <p className="text-sm">أُنشئت مساحة <strong>{created.name}</strong> بفرع رئيسي. أرسل بيانات الدخول للعميل؛ لن تظهر كلمة المرور مرة أخرى.</p>
          <div className="space-y-1 rounded-lg bg-neutral-100 p-4 font-mono text-sm dark:bg-white/5" dir="ltr">
            <div>Email: {created.email}</div>
            <div>Password: {created.password}</div>
            <div>Login: {loginUrl}</div>
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => navigator.clipboard?.writeText(`${created.email}\n${created.password}\n${loginUrl}`).then(() => showToast('تم النسخ', 'success'))}>نسخ</Button>
            <Button onClick={onClose}>تم</Button>
          </div>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4 p-6">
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
            <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>إلغاء</Button>
            <Button type="submit" isLoading={busy}>إنشاء العميل</Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

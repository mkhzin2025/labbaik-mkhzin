import { useCallback, useEffect, useState } from 'react';
import { format } from 'date-fns';
import { ar } from 'date-fns/locale';
import { AlertTriangle, ExternalLink, Loader2, RotateCcw, Smartphone } from 'lucide-react';
import { formatNumber } from '@/lib/utils';
import { cachedStoreChatStatus, errorMessage, storeChatApi, type AppCustomer, type AppCustomerBranch } from '../../lib/store-chat';
import { Dialog, Row, Section } from './StoreDetailsDialogs';
import { CustomerOrders } from './CustomerOrders';

const money = (value: number) => `${formatNumber(Number(value || 0).toFixed(2))} ر.س`;
const day = (value?: string | null) => {
  const d = value ? new Date(value) : null;
  return d && !Number.isNaN(d.getTime()) ? format(d, 'd MMMM yyyy', { locale: ar }) : null;
};
const fullName = (c: AppCustomer) => [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'بدون اسم';

/**
 * "عميل التطبيق" in a conversation header: finds the WhatsApp number's account in every store branch
 * and opens its page in the store dashboard. Renders nothing for organizations without store chats.
 */
export default function AppCustomerButton({ phone }: { phone: string }) {
  const [enabled, setEnabled] = useState(false);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ phone: string; branches: AppCustomerBranch[] } | null>(null);

  useEffect(() => {
    let alive = true;
    void cachedStoreChatStatus().then((s) => { if (alive) setEnabled(s.enabled); });
    return () => { alive = false; };
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setResult({ phone, branches: await storeChatApi.customerLookup(phone) });
    } catch (e) {
      setError(errorMessage(e, 'تعذر البحث عن العميل في التطبيق.'));
    } finally {
      setLoading(false);
    }
  }, [phone]);

  if (!enabled || !phone) return null;

  const openDialog = () => {
    setOpen(true);
    if (result?.phone !== phone) void load();
  };

  const branches = result?.phone === phone ? result.branches : [];
  const found = branches.flatMap((b) => b.customers.map((c) => ({ branch: b, customer: c })));
  const down = branches.filter((b) => !b.ok);

  return (
    <>
      <button
        type="button"
        onClick={openDialog}
        title="عميل التطبيق: بياناته وطلباته في تطبيق المتجر"
        aria-label="عميل التطبيق"
        className="inline-flex items-center gap-1.5 h-10 px-3 rounded-lg border border-labbaik-border text-xs font-black text-neutral-700 dark:text-neutral-200 hover:border-labbaik-blue/40 hover:text-labbaik-blue transition-colors cursor-pointer"
      >
        <Smartphone size={16} />
        <span className="hidden @5xl:inline">عميل التطبيق</span>
      </button>

      {open && (
        <Dialog title={<>عميل التطبيق · <span dir="ltr" className="tabular-nums">{phone}</span></>} icon={<Smartphone size={18} />} onClose={() => setOpen(false)}>
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-sm font-bold text-labbaik-text-muted">
              <Loader2 size={18} className="animate-spin" /> جارٍ البحث في الفروع…
            </div>
          ) : error ? (
            <div className="space-y-3 py-6 text-center">
              <p className="text-sm font-bold text-red-700 dark:text-red-300">{error}</p>
              <button type="button" onClick={() => void load()} className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg border border-labbaik-border text-xs font-black hover:text-labbaik-blue cursor-pointer">
                <RotateCcw size={14} /> إعادة المحاولة
              </button>
            </div>
          ) : (
            <>
              {found.length === 0 && (
                <p className="py-6 text-center text-sm font-bold text-labbaik-text-muted">
                  {down.length === branches.length && branches.length ? 'تعذر الوصول إلى خوادم الفروع.' : 'لا يوجد حساب في التطبيق بهذا الرقم.'}
                </p>
              )}

              {found.map(({ branch, customer: c }) => (
                <Section key={`${branch.key}:${c.customerId}`} title={`فرع ${branch.label}`}>
                  <Row label="الاسم" value={<>{fullName(c)}{!c.isActive && <span className="mr-2 text-xs text-red-600">(موقوف)</span>}</>} />
                  <Row label="الجوال" value={c.phone} ltr />
                  <Row label="مسجل منذ" value={day(c.createdAt)} />
                  <Row label="عدد الطلبات" value={formatNumber(c.ordersCount)} />
                  <Row label="إجمالي المشتريات" value={money(c.totalSpent)} />
                  <div className="px-3.5 py-2.5">
                    <a
                      href={c.adminUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex w-full items-center justify-center gap-1.5 h-10 rounded-lg bg-labbaik-blue text-sm font-black text-white hover:opacity-90"
                    >
                      <ExternalLink size={16} /> فتح التفاصيل في لوحة التطبيق
                    </a>
                  </div>
                  <div className="p-3 bg-labbaik-page/40">
                    <CustomerOrders branch={branch.key} customerId={c.customerId} />
                  </div>
                </Section>
              ))}

              {down.length > 0 && down.length < branches.length && (
                <p className="flex items-center gap-1.5 text-xs font-bold text-amber-700 dark:text-amber-300">
                  <AlertTriangle size={14} /> تعذر البحث في: {down.map((b) => b.label).join('، ')}
                </p>
              )}
            </>
          )}
        </Dialog>
      )}
    </>
  );
}

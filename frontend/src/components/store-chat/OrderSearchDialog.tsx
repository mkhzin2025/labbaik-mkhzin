import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { format } from 'date-fns';
import { ar } from 'date-fns/locale';
import { AlertTriangle, CalendarClock, Check, ChevronDown, Copy, ExternalLink, Loader2, Phone, ReceiptText, Search, Truck, UserRound, X } from 'lucide-react';
import { formatNumber, toEnglishDigits } from '@/lib/utils';
import {
  errorMessage,
  fulfillmentStage,
  ORDER_STATUS,
  PAYMENT_STATUS_AR,
  scheduleInfo,
  SHIPMENT_STATUS,
  storeChatApi,
  type OrderLookupBranch,
  type StoreOrder,
  type StoreShipment,
} from '../../lib/store-chat';
import { chip, LabeledChip } from './CustomerOrders';
import { ShipmentDetailsDialog } from './StoreDetailsDialogs';

const MIN_LENGTH = 3;
/** Searching starts on its own once a number this long stops changing; Enter searches right away. */
const AUTO_LENGTH = 5;
const muted = 'bg-labbaik-page text-labbaik-text-muted';

const money = (value: number) => `${formatNumber(Number(value || 0).toFixed(2))} ر.س`;
const when = (value?: string | null) => {
  const d = value ? new Date(value) : null;
  return d && !Number.isNaN(d.getTime()) ? format(d, 'd MMMM yyyy · HH:mm', { locale: ar }) : '';
};
const clean = (value: string) => toEnglishDigits(value).trim().replace(/^#/, '').replace(/\s+/g, '');

type Result = { query: string; branches: OrderLookupBranch[] };

/**
 * Order lookup by number in every store branch at once: the order's status, shipping and preparation
 * (the same chips as the store chats page), customer, payment and items, with a link to the store dashboard.
 * Like the product search it stays mounted while hidden, so reopening keeps the last result.
 */
export default function OrderSearchDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [shipment, setShipment] = useState<StoreShipment | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const search = (raw: string) => {
    const q = clean(raw);
    if (q.length < MIN_LENGTH || (result?.query === q && !error)) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError('');
    storeChatApi.orderLookup(q, controller.signal)
      .then((branches) => setResult({ query: q, branches }))
      .catch((err) => { if (!controller.signal.aborted) setError(errorMessage(err, 'تعذر البحث. حاول مرة أخرى.')); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
  };

  // Search once a long enough number stops changing.
  useEffect(() => {
    const q = clean(query);
    if (q.length < AUTO_LENGTH) return;
    const id = window.setTimeout(() => search(q), 600);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    if (!open) return;
    const id = window.setTimeout(() => inputRef.current?.select(), 30);
    // Escape closes the shipment details first, then the search.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || shipment) return;
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => { window.clearTimeout(id); window.removeEventListener('keydown', onKey, true); };
  }, [open, onClose, shipment]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    search(query);
  };

  const found = (result?.branches ?? []).flatMap((b) => b.orders.map((order) => ({ branch: b, order })));
  const down = (result?.branches ?? []).filter((b) => !b.ok);
  const tooShort = clean(query).length > 0 && clean(query).length < MIN_LENGTH;

  return createPortal(
    <div
      className={`fixed inset-0 z-[1200] items-start justify-center bg-neutral-950/50 p-3 pt-[6vh] sm:p-6 sm:pt-[8vh] ${open ? 'flex' : 'hidden'}`}
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
      dir="rtl"
    >
      <section role="dialog" aria-modal="true" aria-labelledby="order-search-title" className="flex max-h-[84vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl bg-labbaik-surface shadow-[0_24px_70px_-24px_rgba(15,10,30,0.55)]">
        <header className="space-y-3 border-b border-labbaik-border px-4 py-4 sm:px-5">
          <div className="flex items-center gap-3">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-labbaik-blue/10 text-labbaik-blue dark:text-purple-300"><ReceiptText size={19} /></span>
            <div className="min-w-0 flex-1">
              <h2 id="order-search-title" className="font-black text-neutral-900 dark:text-white">البحث عن طلب</h2>
              <p className="text-xs text-labbaik-text-muted">برقم الطلب في كل الفروع · حالة الطلب والشحن والتجهيز</p>
            </div>
            <button type="button" onClick={onClose} aria-label="إغلاق البحث" className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-labbaik-text-muted hover:bg-labbaik-page hover:text-labbaik-text cursor-pointer"><X size={18} /></button>
          </div>

          <form onSubmit={submit} className="flex gap-2">
            <label className="relative flex-1">
              <span className="sr-only">رقم الطلب</span>
              <Search size={16} className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-labbaik-text-muted" />
              <input
                ref={inputRef}
                type="search"
                inputMode="text"
                dir="ltr"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="ORD-71770000000"
                className="h-10 w-full rounded-lg border border-labbaik-border bg-labbaik-page pe-3 ps-9 text-left text-sm font-bold tabular-nums text-neutral-900 placeholder:text-labbaik-text-muted placeholder:font-normal focus:border-labbaik-blue focus:outline-none focus:ring-2 focus:ring-labbaik-blue/30 dark:text-white"
                style={{ paddingRight: '2.25rem' }}
              />
            </label>
            <button type="submit" disabled={loading || clean(query).length < MIN_LENGTH} className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-lg bg-labbaik-blue px-4 text-sm font-black text-white hover:opacity-90 disabled:opacity-50 cursor-pointer">
              {loading ? <Loader2 size={16} className="animate-spin" /> : <Search size={16} />} بحث
            </button>
          </form>
        </header>

        <div className={`min-h-[12rem] flex-1 overflow-y-auto bg-labbaik-page/60 px-4 py-3 custom-scrollbar sm:px-5 ${loading && result ? 'opacity-60' : ''}`}>
          {error ? (
            <Empty title="تعذر البحث" text={error} tone="error" />
          ) : loading && !result ? (
            <div className="space-y-2">{Array.from({ length: 2 }).map((_, i) => <div key={i} className="h-40 animate-pulse rounded-xl bg-labbaik-surface" />)}</div>
          ) : !result ? (
            <Empty title="اكتب رقم الطلب" text={tooShort ? `أدخل ${MIN_LENGTH} خانات على الأقل.` : 'بالبادئة أو بدونها، ويُبحث عنه في الفروع الثلاثة معاً.'} />
          ) : found.length === 0 ? (
            <Empty
              title={down.length === result.branches.length ? 'تعذر الوصول إلى الفروع' : 'لا يوجد طلب بهذا الرقم'}
              text={down.length && down.length < result.branches.length ? `لم يُبحث في: ${down.map((b) => b.label).join('، ')}` : `«${result.query}»`}
              tone={down.length === result.branches.length ? 'error' : undefined}
            />
          ) : (
            <>
              <p className="mb-2 px-1 text-xs font-bold text-labbaik-text-muted">
                {found.length === 1 ? 'طلب واحد' : `${formatNumber(found.length)} طلبات`} · «{result.query}»
              </p>
              <ul className="space-y-2">
                {found.map(({ branch, order }) => (
                  <OrderCard key={`${branch.key}:${order.orderId}`} branchLabel={branch.label} order={order} onShipment={setShipment} />
                ))}
              </ul>
              {down.length > 0 && (
                <p className="mt-3 flex items-center gap-1.5 px-1 text-xs font-bold text-amber-700 dark:text-amber-300">
                  <AlertTriangle size={14} /> تعذر البحث في: {down.map((b) => b.label).join('، ')}
                </p>
              )}
            </>
          )}
        </div>
      </section>

      {shipment && <ShipmentDetailsDialog shipment={shipment} onClose={() => setShipment(null)} />}
    </div>,
    document.body,
  );
}

function OrderCard({ branchLabel, order: o, onShipment }: { branchLabel: string; order: StoreOrder; onShipment: (s: StoreShipment) => void }) {
  const [showItems, setShowItems] = useState(false);
  const [copied, setCopied] = useState(false);
  const status = ORDER_STATUS[o.status] || { label: o.status, cls: muted };
  const s = o.shipment;
  const shipping = s ? SHIPMENT_STATUS[s.status] || { label: s.status, cls: muted } : null;
  const stage = s ? fulfillmentStage(s.fulfillment) : null;
  const schedule = s ? scheduleInfo(s) : null;
  const name = [o.customer?.firstName, o.customer?.lastName].filter(Boolean).join(' ').trim();
  const address = s ? [s.address?.city, s.address?.district].filter(Boolean).join('، ') : '';
  const units = o.items.reduce((sum, i) => sum + i.quantity, 0);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(o.orderNumber);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard unavailable */ }
  };

  return (
    <li className="rounded-xl border border-labbaik-border bg-labbaik-surface p-3 space-y-2.5">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-black text-labbaik-blue dark:text-purple-300 tabular-nums" dir="ltr">{o.orderNumber}</span>
            <span className={`${chip} ${muted}`}>فرع {branchLabel}</span>
          </div>
          <p className="text-[11px] font-bold text-labbaik-text-muted tabular-nums">{when(o.placedAt || o.createdAt)}</p>
        </div>
        <button type="button" onClick={() => void copy()} title="نسخ رقم الطلب" aria-label="نسخ رقم الطلب" className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-labbaik-text-muted hover:bg-labbaik-page hover:text-labbaik-blue cursor-pointer">
          {copied ? <Check size={15} className="text-emerald-600" /> : <Copy size={15} />}
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <LabeledChip label="الطلب" text={status.label} cls={status.cls} />
        {shipping && <LabeledChip label="الشحن" text={shipping.label} cls={shipping.cls} />}
        {stage && <LabeledChip label="التجهيز" text={stage.label} cls={stage.cls} />}
        {!s && <span className="text-[11px] font-bold text-labbaik-text-muted">لم تُنشأ شحنة بعد</span>}
        {schedule && (
          <span title={[schedule.fullDate, schedule.timeRange].filter(Boolean).join(' · ') || 'طلب مجدول'} className={`${chip} gap-1 bg-labbaik-blue/12 text-labbaik-blue dark:text-purple-200 ring-1 ring-inset ring-labbaik-blue/25`}>
            <CalendarClock size={12} className="shrink-0" />
            مجدول{schedule.relative ? ` · ${schedule.relative}` : ''}{schedule.timeRange ? ` ${schedule.timeRange}` : ''}
          </span>
        )}
      </div>

      <div className="grid gap-2 sm:grid-cols-2 text-xs font-bold">
        <div className="rounded-lg bg-labbaik-page px-3 py-2 space-y-1">
          <p className="flex items-center gap-1.5 text-neutral-900 dark:text-white"><UserRound size={13} className="shrink-0 text-labbaik-text-muted" />{name || 'عميل بدون اسم'}</p>
          {o.customer?.phone && <p className="flex items-center gap-1.5 text-labbaik-text-muted tabular-nums"><Phone size={12} className="shrink-0" /><span dir="ltr">{o.customer.phone}</span></p>}
          {address && <p className="truncate text-labbaik-text-muted">{address}</p>}
        </div>
        <div className="rounded-lg bg-labbaik-page px-3 py-2 space-y-1">
          <p className="flex items-center justify-between gap-2"><span className="text-labbaik-text-muted">الإجمالي</span><span className="font-black text-labbaik-blue dark:text-purple-300 tabular-nums">{money(o.grandTotal)}</span></p>
          {o.payment && (
            <p className="flex items-center justify-between gap-2"><span className="text-labbaik-text-muted">الدفع</span><span className="text-neutral-900 dark:text-white">{[o.payment.provider, PAYMENT_STATUS_AR[o.payment.status] || o.payment.status].filter(Boolean).join(' · ')}</span></p>
          )}
          {s && (
            <p className="flex items-center justify-between gap-2"><span className="text-labbaik-text-muted">التوصيل</span><span className="truncate text-neutral-900 dark:text-white">{s.deliveryMethodAr || s.deliveryMethod}{s.assigneeName ? ` · ${s.assigneeName}` : ''}</span></p>
          )}
        </div>
      </div>

      {o.notes && <p className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs font-bold text-amber-800 dark:text-amber-300">ملاحظة العميل: {o.notes}</p>}

      {o.items.length > 0 && (
        <div className="rounded-lg border border-labbaik-border">
          <button type="button" onClick={() => setShowItems((v) => !v)} aria-expanded={showItems} className="flex w-full items-center justify-between gap-2 px-3 py-2 text-xs font-black text-neutral-800 dark:text-neutral-100 cursor-pointer">
            <span>المنتجات · {formatNumber(o.items.length)} صنف · {formatNumber(units)} قطعة</span>
            <ChevronDown size={15} className={`text-labbaik-text-muted transition-transform ${showItems ? 'rotate-180' : ''}`} />
          </button>
          {showItems && (
            <ul className="divide-y divide-labbaik-border border-t border-labbaik-border">
              {o.items.map((i, idx) => (
                <li key={`${i.sku}:${idx}`} className="flex items-center gap-3 px-3 py-2 text-xs">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-bold text-neutral-900 dark:text-white">{i.productName}</span>
                    <span className="text-[11px] text-labbaik-text-muted tabular-nums" dir="ltr">#{i.sku}</span>
                  </span>
                  <span className="shrink-0 font-bold text-labbaik-text-muted tabular-nums">×{formatNumber(i.quantity)}{i.returnedQuantity > 0 && <span className="text-red-600"> (مرتجع {formatNumber(i.returnedQuantity)})</span>}</span>
                  <span className="w-20 shrink-0 text-left font-black tabular-nums">{money(i.total)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {s && (
          <button type="button" onClick={() => onShipment(s)} className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-labbaik-border px-3 text-xs font-black text-neutral-800 hover:border-labbaik-blue/40 hover:text-labbaik-blue dark:text-neutral-100 cursor-pointer">
            <Truck size={15} /> تفاصيل الشحن والتجهيز
          </button>
        )}
        <a href={o.adminUrl} target="_blank" rel="noopener noreferrer" className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-labbaik-blue px-3 text-xs font-black text-white hover:opacity-90">
          <ExternalLink size={15} /> فتح في لوحة التطبيق
        </a>
      </div>
    </li>
  );
}

function Empty({ title, text, tone }: { title: string; text: string; tone?: 'error' }) {
  return (
    <div className="flex flex-col items-center gap-1.5 py-12 text-center">
      <ReceiptText size={30} className={tone === 'error' ? 'text-red-500' : 'text-labbaik-text-muted'} />
      <p className={`text-sm font-black ${tone === 'error' ? 'text-red-700 dark:text-red-300' : 'text-neutral-900 dark:text-white'}`}>{title}</p>
      <p className="max-w-xs text-xs leading-relaxed text-labbaik-text-muted">{text}</p>
    </div>
  );
}

import { useState } from 'react';
import { usePaged } from '../../lib/use-paged';
import { format } from 'date-fns';
import { ar } from 'date-fns/locale';
import { CalendarClock, Package, Phone } from 'lucide-react';
import { formatNumber } from '@/lib/utils';
import { fulfillmentStage, scheduleInfo, SHIPMENT_STATUS, storeChatApi, type Paged, type StoreShipment } from '../../lib/store-chat';
import { ShipmentDetailsDialog } from './StoreDetailsDialogs';

/** A customer's store orders with shipping and preparation status, shared by the store chats page and the conversations page. */

export const chip = 'inline-flex items-center h-5 px-1.5 rounded-md text-[11px] font-bold whitespace-nowrap';
export const clickableCard = 'w-full text-right rounded-xl border border-labbaik-border bg-labbaik-surface p-3 space-y-2 transition-colors cursor-pointer hover:border-labbaik-blue/40 hover:bg-labbaik-blue/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-labbaik-blue/40';

const safeDate = (value: string | null | undefined, pattern: string) => {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : format(date, pattern, { locale: ar });
};


export function Pager({ page, totalPages, onChange }: { page: number; totalPages: number; onChange: (page: number) => void }) {
  if (totalPages <= 1) return null;
  const btn = 'h-8 px-3 rounded-lg border border-labbaik-border text-xs font-bold text-neutral-800 dark:text-neutral-100 hover:border-labbaik-blue/40 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer';
  return (
    <div className="flex items-center justify-between pt-2">
      <button type="button" className={btn} disabled={page <= 1} onClick={() => onChange(page - 1)}>السابق</button>
      <span className="text-xs font-bold text-labbaik-text-muted tabular-nums">{formatNumber(page)} / {formatNumber(totalPages)}</span>
      <button type="button" className={btn} disabled={page >= totalPages} onClick={() => onChange(page + 1)}>التالي</button>
    </div>
  );
}

export const PanelSkeleton = () => (
  <div className="space-y-2">
    {Array.from({ length: 3 }).map((_, i) => <div key={i} className="h-24 rounded-xl bg-labbaik-page animate-pulse" />)}
  </div>
);

/** A status chip with its kind written before it, so shipping and preparation are told apart at a glance. */
export const LabeledChip = ({ label, text, cls }: { label: string; text: string; cls: string }) => (
  <span className="inline-flex items-center gap-1">
    <span className="text-[11px] font-bold text-labbaik-text-muted">{label}:</span>
    <span className={`${chip} ${cls}`}>{text}</span>
  </span>
);

export const PanelEmpty = ({ icon: Icon, text }: { icon: typeof Package; text: string }) => (
  <div className="py-10 flex flex-col items-center gap-2 text-labbaik-text-muted">
    <Icon size={30} />
    <p className="text-sm font-bold">{text}</p>
  </div>
);

export function CustomerOrders({ branch, customerId }: { branch: string; customerId: string }) {
  const { page, setPage, data, error, loading } = usePaged<Paged<StoreShipment>>((p) => storeChatApi.shipments(branch, customerId, p), `${branch}:${customerId}`);
  const [opened, setOpened] = useState<StoreShipment | null>(null);

  if (loading && !data) return <PanelSkeleton />;
  if (error) return <p className="py-8 text-center text-sm font-bold text-red-700 dark:text-red-300">تعذر تحميل الطلبات</p>;
  if (!data?.data.length) return <PanelEmpty icon={Package} text="لا توجد طلبات لهذا العميل" />;

  return (
    <div className={`space-y-2 ${loading ? 'opacity-60' : ''}`}>
      <p className="px-1 text-xs font-bold text-labbaik-text-muted">{formatNumber(data.totalDocuments)} طلب</p>
      {data.data.map((s) => {
        const status = SHIPMENT_STATUS[s.status] || { label: s.status, cls: 'bg-labbaik-page text-labbaik-text-muted' };
        const stage = fulfillmentStage(s.fulfillment);
        const schedule = scheduleInfo(s);
        const address = [s.address?.city, s.address?.district].filter(Boolean).join('، ');
        return (
          <button key={s.shipmentId} type="button" onClick={() => setOpened(s)} title="عرض تفاصيل الطلب" className={clickableCard}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-black text-labbaik-blue dark:text-purple-300 tabular-nums" dir="ltr">{s.orderNumber || '—'}</span>
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <LabeledChip label="الشحن" text={status.label} cls={status.cls} />
              <LabeledChip label="التجهيز" text={stage.label} cls={stage.cls} />
              {schedule && (
                <span title={[schedule.fullDate, schedule.timeRange].filter(Boolean).join(' · ') || 'طلب مجدول'} className={`${chip} gap-1 bg-labbaik-blue/12 text-labbaik-blue dark:text-purple-200 ring-1 ring-inset ring-labbaik-blue/25`}>
                  <CalendarClock size={12} className="shrink-0" />
                  مجدول{schedule.relative ? ` · ${schedule.relative}` : ''}{schedule.timeRange ? ` ${schedule.timeRange}` : ''}
                </span>
              )}
            </div>
            <div className="flex items-start justify-between gap-2 text-[11px] font-bold text-labbaik-text-muted">
              <div className="min-w-0">
                <p className="truncate">{s.deliveryMethodAr || s.deliveryMethod}{s.assigneeName ? ` · ${s.assigneeName}` : ''}</p>
                {s.assigneePhone && (
                  <p className="mt-0.5 inline-flex items-center gap-1 tabular-nums" title="جوال المندوب">
                    <Phone size={11} className="shrink-0" />
                    <span dir="ltr">{s.assigneePhone}</span>
                  </p>
                )}
              </div>
              <span className="shrink-0 tabular-nums">{safeDate(s.createdAt, 'dd/MM/yyyy')}</span>
            </div>
            {(address || s.itemsCount > 0) && (
              <p className="text-[11px] text-labbaik-text-muted truncate">
                {s.itemsCount > 0 && `${formatNumber(s.itemsCount)} قطعة`}{address && s.itemsCount > 0 ? ' · ' : ''}{address}
              </p>
            )}
          </button>
        );
      })}
      <Pager page={page} totalPages={data.totalPages} onChange={setPage} />
      {opened && <ShipmentDetailsDialog shipment={opened} onClose={() => setOpened(null)} />}
    </div>
  );
}

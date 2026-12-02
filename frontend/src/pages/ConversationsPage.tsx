import { Fragment, useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { io, Socket } from 'socket.io-client';
import CustomerAvatar from '../components/CustomerAvatar';
import VoiceNotePlayer from '../components/VoiceNotePlayer';
import api from '../api/client';
import { getApiBaseUrl } from '../api/baseUrl';
import CustomerProfile, { type CustomerTransferResult } from '../components/CustomerProfile';
import { useToast } from '../components/Toast';
import {
  Search, 
  CheckCheck,
  MessageCircle,
  ChevronRight,
  Filter,
  Tag,
  Plus,
  X as CloseIcon,
  Hash,
  Layers,
  Check,
  Share2,
  Contact,
  AlertTriangle,
  FileText,
  Image as ImageIcon,
  MapPin,
  Music,
  Video,
  Download,
  Frown,
  Smile,
  Bot,
  Clock,
  Inbox,
  ChevronDown,
  Loader2,
  Building2,
  FolderOpen,
  RotateCcw,
  Ban,
  UserCheck,
  UserRound,
  Reply,
  ChevronLeft
} from 'lucide-react';
import { 
  FaWhatsapp, 
  FaInstagram, 
  FaFacebook, 
  FaMapMarkerAlt 
} from 'react-icons/fa';
import { differenceInCalendarDays, format, isYesterday } from 'date-fns';
import { ar } from 'date-fns/locale';
import { formatNumber, toEnglishDigits } from '@/lib/utils';
import { CountUp } from '@/components/ui';
import { createSyncScheduler, type SyncScheduler } from '@/lib/sync-scheduler';
import Composer from '../components/conversations/Composer';
import AppCustomerButton from '../components/store-chat/AppCustomerButton';
import { currentUser } from '../lib/team';
import { readCachedAccess } from '../lib/access';

interface Message {
  _id?: string;
  from: string;
  text: string;
  type: string;
  // The team member who wrote a manual message.
  agentId?: string;
  agentName?: string;
  attachments?: Attachment[];
  metadata?: Record<string, any>;
  sentiment?: string;
  timestamp: any;
}

interface Attachment {
  id?: string;
  type: string;
  mimeType?: string;
  filename: string;
  originalFilename?: string;
  caption?: string;
  url: string;
  downloadError?: boolean;
}

interface Conversation {
  _id: string;
  customerPhone: string;
  storeId: string;
  platform: string;
  customerId?: string; // Link to Postgres
  customerName?: string | null;
  lastMessage: string;
  lastMessageAt: string;
  // Inbox rows carry only their last message (for the preview); the thread is paged in separately.
  messages?: Message[];
  awaitingReply?: boolean;
  status: ConvStatus | string;
  snoozedUntil?: string | null;
  // CRM labels of the linked customer (from the customers module), distinct from conversation topic tags.
  customerCategories?: CustomerLabel[];
  customerTags?: CustomerLabel[];
  unreadCount?: number;
  aiEnabled?: boolean;
  lastSentiment?: string;
  // The customer's answer to the rating message sent when the conversation was closed.
  rating?: Rating | null;
  // Set while the team has blocked this customer (their messages are dropped).
  blockedAt?: string | null;
  tags?: string[];
  // The team member handling the conversation (took it or replied last), so two people don't answer the same customer.
  agentId?: string | null;
  agentName?: string | null;
  agentAssignedAt?: string | null;
}

type Rating = 'positive' | 'neutral' | 'negative';
const RATINGS: { id: Rating; label: string; emoji: string; cls: string }[] = [
  { id: 'positive', label: 'راضٍ', emoji: '👍', cls: 'bg-emerald-500/15 text-emerald-800 dark:text-emerald-300' },
  { id: 'neutral', label: 'عادي', emoji: '😐', cls: 'bg-labbaik-page text-neutral-700 dark:text-neutral-200' },
  { id: 'negative', label: 'غير راضٍ', emoji: '👎', cls: 'bg-red-500/15 text-red-800 dark:text-red-300' },
];

interface CustomerLabel { id: string; name: string; color: string }

interface InboxCounts { all?: number; active: number; pending?: number; closed: number; mine: number; unread: number; needsReply: number }
interface InboxPage { items: Conversation[]; nextCursor: string | null }
interface MessagesPage { messages: Message[]; total: number; start: number; hasMore: boolean }

const LIST_PAGE_SIZE = 30;
/** WhatsApp allows free-form replies only within 24h of the customer's last message; after that, a template. */
const REPLY_WINDOW_MS = 24 * 3600 * 1000;
const MESSAGES_PAGE_SIZE = 30;
const SEARCH_DEBOUNCE_MS = 350;
/**
 * After realtime events the badge counts refresh this long after the event at the earliest. The server reuses
 * counts for up to 3s (INBOX_COUNTS_TTL_MS in conversations.service.ts); waiting longer means the refresh
 * always includes the event. Keep it above that value.
 */
const COUNTS_EVENT_DELAY_MS = 3_500;
/** However busy the inbox (a campaign sends many messages a second), counts refresh at most this often. */
const COUNTS_MIN_INTERVAL_MS = 5_000;
/** A conversation that is not in the loaded rows is pulled in this soon after its message... */
const HEAD_SYNC_DELAY_MS = 400;
/** ...and the first page is fetched again at most this often during a steady stream. */
const HEAD_SYNC_MIN_INTERVAL_MS = 2_000;
/** Stands in for a badge count while the first counts load (same height as the number, so nothing shifts). */
const CountPlaceholder = () => <span aria-hidden className="my-[3px] block h-3.5 w-10 rounded bg-current opacity-15 animate-pulse" />;

const EMPTY_COUNTS: InboxCounts = { active: 0, mine: 0, closed: 0, unread: 0, needsReply: 0 };

const fetchListPage = (params: Record<string, string | undefined>, cursor?: string) =>
  api.get<InboxPage>('/conversations', { params: { ...params, limit: LIST_PAGE_SIZE, cursor } }).then(({ data }) => data);

// Appends rows not already present; `head` wins when the same conversation is in both.
const mergeUnique = (head: Conversation[], tail: Conversation[]) => {
  const ids = new Set(head.map((c) => c._id));
  return [...head, ...tail.filter((c) => !ids.has(c._id))];
};

// Same visual language as the customers page: categories are squared chips, tags are "#" pills; text stays neutral.
function CustomerLabelChip({ label, kind, size = 'sm' }: { label: CustomerLabel; kind: 'category' | 'tag'; size?: 'sm' | 'md' }) {
  return (
    <span
      title={`${kind === 'category' ? 'فئة العميل' : 'تاق العميل'}: ${label.name}`}
      className={`inline-flex items-center gap-1 shrink-0 border font-bold text-neutral-800 dark:text-neutral-100 whitespace-nowrap ${size === 'md' ? 'h-6 px-2 text-xs' : 'h-5 px-1.5 text-[11px]'} ${kind === 'category' ? 'rounded-md' : 'rounded-full'}`}
      style={{ borderColor: `${label.color}66`, backgroundColor: `${label.color}14` }}
    >
      <span className={`h-1.5 w-1.5 shrink-0 ${kind === 'category' ? 'rounded-[2px]' : 'rounded-full'}`} style={{ backgroundColor: label.color }} />
      {kind === 'tag' && '#'}{label.name}
    </span>
  );
}

type ConvStatus = 'open' | 'pending' | 'snoozed' | 'closed';
// active: open conversations nobody has taken yet; mine: the ones I handle (snoozed included); closed: closed ones I handled.
/** all = active + pending + closed; active is the unassigned queue without the parked (pending) ones. */
type StatusView = 'all' | 'active' | 'pending' | 'closed' | 'mine';

// open/pending stay in the main inbox; snoozed hides until snoozedUntil; closed is done. A new customer message reopens either.
const STATUS_META: Record<ConvStatus, { label: string; dot: string; chip: string; hint: string }> = {
  open: { label: 'مفتوحة', dot: 'bg-emerald-500', chip: 'bg-emerald-500/15 text-emerald-800 dark:text-emerald-300', hint: 'تحتاج متابعة الفريق' },
  pending: { label: 'معلّقة', dot: 'bg-amber-500', chip: 'bg-amber-500/15 text-amber-800 dark:text-amber-300', hint: 'بانتظار العميل أو جهة أخرى' },
  snoozed: { label: 'مؤجلة', dot: 'bg-sky-500', chip: 'bg-sky-500/15 text-sky-800 dark:text-sky-300', hint: 'تختفي حتى الوقت المحدد ثم تعود مفتوحة' },
  closed: { label: 'مغلقة', dot: 'bg-neutral-400', chip: 'bg-neutral-500/15 text-neutral-700 dark:text-neutral-300', hint: 'انتهت؛ تُفتح تلقائيًا إذا راسل العميل' },
};

const normalizeStatus = (c: { status?: string; snoozedUntil?: string | null }, now: number): ConvStatus => {
  if (c.status === 'snoozed' && c.snoozedUntil && new Date(c.snoozedUntil).getTime() <= now) return 'open';
  return c.status === 'pending' || c.status === 'snoozed' || c.status === 'closed' ? c.status : 'open';
};

const snoozeOptions = (now: Date) => {
  const at = (days: number, hour: number) => { const d = new Date(now); d.setDate(d.getDate() + days); d.setHours(hour, 0, 0, 0); return d; };
  const nextSunday = at((7 - now.getDay()) % 7 || 7, 9);
  return [
    { label: 'ساعة', until: new Date(now.getTime() + 3_600_000) },
    { label: '3 ساعات', until: new Date(now.getTime() + 3 * 3_600_000) },
    { label: 'غدًا 9 صباحًا', until: at(1, 9) },
    { label: 'الأحد القادم 9 صباحًا', until: nextSunday },
  ];
};

const formatSnoozeUntil = (iso?: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const sameDay = d.toDateString() === new Date().toDateString();
  return toEnglishDigits(format(d, sameDay ? 'HH:mm' : 'EEEE HH:mm', { locale: ar }));
};

/** Asks before a conversation a teammate is handling moves to the current user (by taking it or replying in it). */
function TakeoverDialog({ mode, agentName, since, now, onAnswer }: { mode: 'take' | 'reply'; agentName: string; since: string | null; now: number; onAnswer: (ok: boolean) => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // The safe choice has the focus: Enter on a stray dialog does not take the conversation.
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onAnswer(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onAnswer]);
  return createPortal(
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onAnswer(false); }}>
      <div role="alertdialog" aria-modal="true" aria-labelledby="takeover-title" aria-describedby="takeover-body" dir="rtl" className="w-full max-w-md rounded-2xl border border-labbaik-border bg-labbaik-surface p-5 shadow-2xl">
        <div className="flex items-start gap-3">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-sky-500/12 text-sky-700 dark:text-sky-300"><UserRound size={20} /></span>
          <div className="min-w-0 space-y-1.5">
            <h2 id="takeover-title" className="text-base font-black text-neutral-900 dark:text-white">تحويل المحادثة إليك؟</h2>
            <p id="takeover-body" className="text-sm leading-relaxed text-labbaik-text-muted">
              يتابع هذه المحادثة <span className="font-black text-neutral-900 dark:text-white">{agentName}</span>
              {since && <> منذ {formatRelativeTime(since, now)}</>}.
              {' '}{mode === 'reply' ? 'إذا أرسلت ردك ستنتقل متابعتها إليك.' : 'إذا استلمتها ستظهر باسمك.'} سيرى الفريق التغيير فورًا.
            </p>
            <p className="text-xs text-labbaik-text-muted">تأكد أولًا أنه لا يرد عليها الآن، حتى لا يصل العميل ردّان.</p>
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button ref={cancelRef} type="button" onClick={() => onAnswer(false)} className="h-10 rounded-lg border border-labbaik-border px-4 text-sm font-bold text-neutral-800 hover:bg-labbaik-page dark:text-neutral-100 cursor-pointer">إلغاء</button>
          <button type="button" onClick={() => onAnswer(true)} className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-labbaik-blue px-4 text-sm font-black text-labbaik-on-accent hover:bg-[#553174] cursor-pointer">
            <UserCheck size={16} /> {mode === 'reply' ? 'نعم، أرسل وحوّلها إليّ' : 'نعم، حوّلها إليّ'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function StatusMenu({ status, snoozedUntil, busy, onChange }: { status: ConvStatus; snoozedUntil?: string | null; busy: boolean; onChange: (status: ConvStatus, until?: Date) => void }) {
  const [open, setOpen] = useState(false);
  const [showSnooze, setShowSnooze] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) { setOpen(false); setShowSnooze(false); } };
    const esc = (event: KeyboardEvent) => { if (event.key === 'Escape') { setOpen(false); setShowSnooze(false); } };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);
  const meta = STATUS_META[status];
  const pick = (next: ConvStatus, until?: Date) => { setOpen(false); setShowSnooze(false); onChange(next, until); };

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        disabled={busy}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`حالة المحادثة: ${meta.label}`}
        className="inline-flex items-center gap-2 h-10 px-3 rounded-lg border border-labbaik-border text-xs font-black text-neutral-800 dark:text-neutral-100 hover:border-labbaik-blue/40 disabled:opacity-60 transition-colors cursor-pointer"
      >
        {busy ? <Loader2 size={12} className="animate-spin" /> : <span className={`h-2 w-2 rounded-full ${meta.dot}`} />}
        <span>{meta.label}</span>
        {status === 'snoozed' && snoozedUntil && <span className="hidden md:inline font-bold text-labbaik-text-muted">حتى {formatSnoozeUntil(snoozedUntil)}</span>}
        <ChevronDown size={14} className={`text-labbaik-text-muted transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div role="menu" className="absolute left-0 mt-1 w-64 rounded-xl border border-labbaik-border bg-labbaik-surface p-1 shadow-[0_16px_40px_-12px_rgba(15,10,30,0.35)] z-50 animate-fade-in">
          {(['open', 'pending', 'snoozed', 'closed'] as const).map((key) => {
            const item = STATUS_META[key];
            const current = key === status;
            if (key === 'snoozed') {
              return (
                <div key={key}>
                  <button
                    type="button"
                    role="menuitem"
                    aria-expanded={showSnooze}
                    onClick={() => setShowSnooze(!showSnooze)}
                    className={`w-full flex items-start gap-2.5 px-2.5 py-2 rounded-lg text-right transition-colors cursor-pointer ${current ? 'bg-labbaik-blue/8' : 'hover:bg-labbaik-page'}`}
                  >
                    <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${item.dot}`} />
                    <span className="flex-1">
                      <span className="block text-sm font-bold text-neutral-900 dark:text-white">{item.label}{current && snoozedUntil ? ` · حتى ${formatSnoozeUntil(snoozedUntil)}` : ''}</span>
                      <span className="block text-[11px] text-labbaik-text-muted">{item.hint}</span>
                    </span>
                    <ChevronDown size={14} className={`mt-1 text-labbaik-text-muted transition-transform ${showSnooze ? 'rotate-180' : ''}`} />
                  </button>
                  {showSnooze && (
                    <div className="grid grid-cols-2 gap-1 px-2 pb-2">
                      {snoozeOptions(new Date()).map((option) => (
                        <button
                          type="button"
                          role="menuitem"
                          key={option.label}
                          onClick={() => pick('snoozed', option.until)}
                          className="h-8 px-2 rounded-md border border-labbaik-border text-xs font-bold text-neutral-800 dark:text-neutral-100 hover:border-sky-500/50 hover:text-sky-700 dark:hover:text-sky-300 cursor-pointer"
                        >
                          {option.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            }
            return (
              <button
                type="button"
                role="menuitemradio"
                aria-checked={current}
                key={key}
                onClick={() => pick(key)}
                className={`w-full flex items-start gap-2.5 px-2.5 py-2 rounded-lg text-right transition-colors cursor-pointer ${current ? 'bg-labbaik-blue/8' : 'hover:bg-labbaik-page'}`}
              >
                <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${item.dot}`} />
                <span className="flex-1">
                  <span className="block text-sm font-bold text-neutral-900 dark:text-white">{item.label}</span>
                  <span className="block text-[11px] text-labbaik-text-muted">{item.hint}</span>
                </span>
                {current && <Check size={15} className="mt-1 text-labbaik-blue dark:text-purple-300" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Arabic counted noun: 1 → singular, 2 → dual, 3–10 → plural, 11+ → singular with the number.
const arabicCount = (n: number, [one, two, few, many]: [string, string, string, string]) => {
  if (n === 1) return one;
  if (n === 2) return two;
  return `${n} ${n <= 10 ? few : many}`;
};
const MINUTES: [string, string, string, string] = ['دقيقة', 'دقيقتين', 'دقائق', 'دقيقة'];
const HOURS: [string, string, string, string] = ['ساعة', 'ساعتين', 'ساعات', 'ساعة'];
const DAYS: [string, string, string, string] = ['يوم', 'يومين', 'أيام', 'يومًا'];

const toTime = (date?: string | number | Date) => {
  if (!date) return NaN;
  return new Date(date).getTime();
};

// "الآن" / "منذ 5 دقائق" / "منذ ساعتين" / "أمس" / "منذ 3 أيام", then a plain date after a week.
const formatRelativeTime = (date: string | number | Date | undefined, now: number) => {
  const time = toTime(date);
  if (isNaN(time)) return '';
  const diff = Math.max(0, now - time);
  if (diff < MINUTE) return 'الآن';
  if (diff < HOUR) return `منذ ${arabicCount(Math.floor(diff / MINUTE), MINUTES)}`;
  if (diff < DAY) return `منذ ${arabicCount(Math.floor(diff / HOUR), HOURS)}`;
  if (isYesterday(time)) return 'أمس';
  if (diff < 7 * DAY) return `منذ ${arabicCount(Math.floor(diff / DAY), DAYS)}`;
  return toEnglishDigits(format(time, 'dd/MM/yy'));
};

// Compact wait duration for the "awaiting reply" chip: 5د · 2س · 3ي.
const formatWait = (date: string | number | Date | undefined, now: number) => {
  const time = toTime(date);
  if (isNaN(time)) return '';
  const diff = Math.max(0, now - time);
  if (diff < HOUR) return `${Math.max(1, Math.floor(diff / MINUTE))}د`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}س`;
  return `${Math.floor(diff / DAY)}ي`;
};

const isCustomerMessage = (msg?: Message) =>
  Boolean(msg) && msg!.from !== 'me' && msg!.from !== 'system' && msg!.type !== 'system_error';

// Mirrors a real conversation row (avatar, name + time, preview + badge) so nothing jumps when data arrives.
function ConversationListSkeleton() {
  const widths = [['w-32', 'w-48'], ['w-24', 'w-40'], ['w-36', 'w-52'], ['w-28', 'w-36'], ['w-32', 'w-44'], ['w-20', 'w-48'], ['w-28', 'w-40'], ['w-36', 'w-32']];
  return (
    <div aria-hidden="true">
      {widths.map(([name, preview], i) => (
        <div key={i} className="flex items-center gap-3 px-4 py-3 border-b border-labbaik-border">
          <div className="h-11 w-11 shrink-0 rounded-full bg-labbaik-page animate-pulse" />
          <div className="flex-1 min-w-0 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className={`h-3.5 ${name} max-w-full rounded bg-labbaik-page animate-pulse`} />
              <div className="h-2.5 w-12 shrink-0 rounded bg-labbaik-page animate-pulse" />
            </div>
            <div className={`h-3 ${preview} max-w-full rounded bg-labbaik-page animate-pulse`} />
          </div>
        </div>
      ))}
      <span className="sr-only">جاري تحميل المحادثات...</span>
    </div>
  );
}

function SecureAttachment({ attachment, mine = false }: { attachment: Attachment; mine?: boolean }) {
  const [objectUrl, setObjectUrl] = useState<string>('');
  const typeIcon = attachment.type === 'image' || attachment.type === 'sticker'
    ? <ImageIcon size={18} />
    : attachment.type === 'video'
      ? <Video size={18} />
      : attachment.type === 'audio'
        ? <Music size={18} />
        : <FileText size={18} />;

  useEffect(() => {
    let active = true;
    let createdUrl = '';

    if (!attachment.url || attachment.downloadError) return;

    api.get(attachment.url, { responseType: 'blob' }).then(({ data }) => {
      if (!active) return;
      createdUrl = URL.createObjectURL(data);
      setObjectUrl(createdUrl);
    }).catch(() => {});

    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [attachment.url, attachment.downloadError]);

  if (attachment.downloadError) {
    return <div className="mt-2 rounded-xl border border-red-500/25 bg-red-500/10 px-3 py-2.5 text-xs font-bold text-red-700 dark:text-red-200">تعذر تنزيل المرفق من واتساب.</div>;
  }

  if (!objectUrl) {
    return <div className="mt-2 flex items-center gap-2.5 rounded-xl border border-current/15 bg-current/5 px-3 py-2.5 text-xs font-bold opacity-80">{typeIcon} جاري تحميل المرفق...</div>;
  }

  if (attachment.type === 'image' || attachment.type === 'sticker') {
    return <ZoomableImage src={objectUrl} alt={attachment.caption || attachment.originalFilename || 'مرفق واتساب'} filename={attachment.originalFilename || attachment.filename} />;
  }

  if (attachment.type === 'video') {
    return <video controls src={objectUrl} className="mt-2 max-h-80 rounded-xl" />;
  }

  if (attachment.type === 'audio') {
    return <VoiceNotePlayer src={objectUrl} mine={mine} />;
  }

  return (
    <a href={objectUrl} download={attachment.originalFilename || attachment.filename} className="mt-2 flex items-center gap-2.5 rounded-xl border border-current/15 bg-current/5 px-3 py-2.5 text-xs font-bold hover:bg-current/10 transition-colors">
      {typeIcon}
      <span className="min-w-0 flex-1 truncate">{attachment.originalFilename || attachment.filename || 'WhatsApp file'}</span>
      <Download size={16} />
    </a>
  );
}

/** A chat image that opens full size over the page; Escape, the backdrop or the close button dismiss it. */
function ZoomableImage({ src, alt, filename }: { src: string; alt: string; filename?: string }) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <>
      <button type="button" onClick={() => setOpen(true)} aria-label="عرض الصورة بحجم أكبر" className="mt-2 block cursor-zoom-in">
        <img src={src} alt={alt} className="max-h-80 rounded-xl object-contain" />
      </button>
      {open && createPortal(
        <div role="dialog" aria-modal="true" aria-label={alt} onClick={() => setOpen(false)} className="fixed inset-0 z-[1000] grid place-items-center bg-black/85 p-4 cursor-zoom-out">
          <img src={src} alt={alt} onClick={(e) => e.stopPropagation()} className="max-h-[92vh] max-w-[92vw] rounded-lg object-contain shadow-2xl cursor-default" />
          <div className="absolute top-4 left-4 flex gap-2" onClick={(e) => e.stopPropagation()}>
            <a href={src} download={filename || 'image'} aria-label="تنزيل الصورة" className="grid h-10 w-10 place-items-center rounded-full bg-white/15 text-white hover:bg-white/25"><Download size={18} /></a>
            <button type="button" onClick={() => setOpen(false)} aria-label="إغلاق" className="grid h-10 w-10 place-items-center rounded-full bg-white/15 text-white hover:bg-white/25 cursor-pointer"><CloseIcon size={18} /></button>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

// Media without a caption arrives with text like "[image]" or "[audio]"; the attachment already shows what it is.
function isAttachmentPlaceholder(msg: Message) {
  return (msg.attachments || []).some((a) => msg.text === `[${a.type}]`);
}

const MEDIA_QUOTE_LABELS: Record<string, string> = { image: '📷 صورة', video: '🎥 فيديو', audio: '🎤 رسالة صوتية', document: '📄 ملف', sticker: 'ملصق' };

/** A quoted message's text as WhatsApp shows it: media without a caption reads as its kind. */
function quoteText(type: string, text: string) {
  const placeholder = /^\[(\w+)\]$/.exec(text.trim())?.[1];
  return placeholder ? MEDIA_QUOTE_LABELS[placeholder] || 'مرفق' : MEDIA_QUOTE_LABELS[type] && !text ? MEDIA_QUOTE_LABELS[type] : text;
}

/** What a reply refers to: the WhatsApp id when there is one (it also links customer replies), else the thread id. */
const messageRef = (msg: Message): string | undefined => msg.metadata?.whatsappMessageId || msg._id;

const dayKey = (value: string | number | Date) => {
  const d = new Date(value);
  return isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
};

const LIST_COLLAPSED_KEY = 'inbox-list-collapsed';

function MessageExtras({ msg }: { msg: Message }) {
  const attachments = msg.attachments || [];
  const location = msg.metadata?.location;
  const contacts = msg.metadata?.contacts;

  return (
    <div className="space-y-2">
      {attachments.map((attachment, index) => (
        <SecureAttachment key={`${attachment.id || attachment.filename}-${index}`} attachment={attachment} mine={msg.from === 'me'} />
      ))}
      {location && (
        <div className="mt-2 rounded-xl border border-current/15 bg-current/5 px-3 py-2.5 text-xs font-bold">
          <div className="mb-1 flex items-center gap-2"><MapPin size={16} /> {location.name || 'موقع واتساب'}</div>
          <div className="opacity-75">{location.address || `${location.latitude}, ${location.longitude}`}</div>
        </div>
      )}
      {Array.isArray(contacts) && contacts.map((contact: any, index: number) => (
        <div key={index} className="mt-2 rounded-xl border border-current/15 bg-current/5 px-3 py-2.5 text-xs font-bold">
          <div>{contact.name?.formatted_name || contact.name?.first_name || 'جهة اتصال'}</div>
          <div className="mt-1 opacity-75" dir="ltr">{contact.phones?.map((phone: any) => phone.phone).join(', ')}</div>
        </div>
      ))}
    </div>
  );
}

export default function ConversationsPage() {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selectedChat, setSelectedChat] = useState<Conversation | null>(null);
  const [loading, setLoading] = useState(true);
  const [showMobileList, setShowMobileList] = useState(true);
  const [showProfile, setShowProfile] = useState(false);
  
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [searchText, setSearchText] = useState('');
  /** Narrows the selected view to unread or needs-reply threads; 'all' is no narrowing. */
  const [listTab, setListTab] = useState<'all' | 'unread' | 'needs_reply'>('all');
  const [statusView, setStatusView] = useState<StatusView>('active');
  const [statusBusy, setStatusBusy] = useState(false);
  // Ticks once a minute so relative times ("منذ 5 دقائق") stay current without a reload.
  const [now, setNow] = useState(() => Date.now());
  const navigate = useNavigate();
  // ?c=<id> (from the "waiting on you" list) opens that conversation.
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('c');
    if (!id) return;
    navigate('/dashboard/conversations', { replace: true });
    api.get<Conversation>(`/conversations/${id}`)
      .then(({ data }) => { setSelectedChat({ ...data, unreadCount: 0 }); setShowMobileList(false); })
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), MINUTE);
    return () => window.clearInterval(timer);
  }, []);
  const [selectedPlatform, setSelectedPlatform] = useState<string | null>(null);
  const [selectedRating, setSelectedRating] = useState<Rating | null>(null);
  const [selectedStoreId, setSelectedStoreId] = useState<string>('all');
  const [stores, setStores] = useState<Array<{ id: string; name: string }>>([]);
  // Owners and admins can look at a teammate's conversations (or everyone's); others always see their own.
  const managesTeam = useMemo(() => Boolean(readCachedAccess()?.sections.includes('team')), []);
  // '' = mine, 'all' = everyone's, or a member id. Owners and admins start on everyone's, to oversee the team.
  const defaultAgentFilter = managesTeam ? 'all' : '';
  const [agentFilter, setAgentFilter] = useState<string>(defaultAgentFilter);
  const [members, setMembers] = useState<Array<{ userId: string; fullName?: string; email?: string }>>([]);
  useEffect(() => {
    if (managesTeam) api.get('/organizations/members').then(({ data }) => setMembers(Array.isArray(data) ? data : [])).catch(() => undefined);
  }, [managesTeam]);

  const [showTagEditor, setShowTagEditor] = useState(false);
  const [showFilterDropdown, setShowFilterDropdown] = useState(false);
  const [newTagInput, setNewTagInput] = useState('');
  const [customTags, setCustomTags] = useState<string[]>([]);
  
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<'first' | 'more' | null>(null);
  const [listReloadKey, setListReloadKey] = useState(0);
  const [counts, setCounts] = useState<InboxCounts>(EMPTY_COUNTS);
  // Until the first counts arrive the badges show a placeholder, not a misleading 0.
  const [countsReady, setCountsReady] = useState(false);
  const [debouncedSearch, setDebouncedSearch] = useState('');

  // The open thread: a window [messagesStart, end) of the stored messages, grown upwards on scroll.
  const [messages, setMessages] = useState<Message[]>([]);
  const [messagesStart, setMessagesStart] = useState(0);
  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [messagesError, setMessagesError] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  // The message the next reply answers (quoted above it, in WhatsApp too).
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [highlightRef, setHighlightRef] = useState<string | null>(null);
  // Desktop: the conversation list can shrink to a strip of avatars to give the thread more room.
  const [listCollapsed, setListCollapsed] = useState(() => { try { return localStorage.getItem(LIST_COLLAPSED_KEY) === '1'; } catch { return false; } });
  useEffect(() => { try { localStorage.setItem(LIST_COLLAPSED_KEY, listCollapsed ? '1' : '0'); } catch { /* storage unavailable */ } }, [listCollapsed]);

  const socketRef = useRef<Socket | null>(null);
  const selectedChatRef = useRef<Conversation | null>(null);
  const filterRef = useRef<HTMLDivElement>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const listSentinelRef = useRef<HTMLDivElement>(null);
  const messagesScrollRef = useRef<HTMLDivElement>(null);
  // Bumped on every new list / thread load so late responses from an older one are dropped.
  const listRequestRef = useRef(0);
  const countsRequestRef = useRef(0);
  const chatRequestRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const scrollIntentRef = useRef<{ kind: 'bottom'; smooth: boolean } | { kind: 'keep'; height: number; top: number } | null>(null);
  const conversationsRef = useRef<Conversation[]>([]);
  conversationsRef.current = conversations;
  const { showToast } = useToast();

  // Everything the server filters on. Changing any of it reloads the list from the first page.
  const listParams = useMemo(() => ({
    scope: 'organization' as const,
    view: statusView,
    tab: listTab,
    platform: selectedPlatform || undefined,
    tag: selectedTag || undefined,
    rating: selectedRating || undefined,
    storeId: selectedStoreId === 'all' ? undefined : selectedStoreId,
    search: debouncedSearch || undefined,
    agent: agentFilter || undefined,
  }), [statusView, listTab, selectedPlatform, selectedTag, selectedRating, selectedStoreId, debouncedSearch, agentFilter]);
  const listParamsRef = useRef(listParams);
  listParamsRef.current = listParams;
  
  const defaultTags = ['طلب_جديد', 'استفسار_سعر', 'شكوى', 'موقع_المحل', 'سؤال_عام'];
  const platforms = [
    { id: 'whatsapp', name: 'واتساب', icon: <FaWhatsapp className="text-green-500" /> },
    { id: 'instagram', name: 'إنستغرام', icon: <FaInstagram className="text-pink-500" /> },
    { id: 'facebook', name: 'فيسبوك', icon: <FaFacebook className="text-blue-600" /> }
  ];

  const safeFormatDate = (date: any, formatStr: string) => {
    try {
      if (!date) return '';
      const d = new Date(date);
      if (isNaN(d.getTime())) return '';
      return toEnglishDigits(format(d, formatStr, { locale: ar }));
    } catch (e) {
      return '';
    }
  };

  useEffect(() => { setReplyTo(null); }, [selectedChat?._id]);

  useEffect(() => {
    selectedChatRef.current = selectedChat;
    if (selectedChat) {
      setShowMobileList(false);
      if (!selectedChat.customerId) {
        api.get(`/conversations/${selectedChat._id}`).then(({ data }) => {
          setSelectedChat(prev => prev && prev._id === data._id ? { ...prev, customerId: data.customerId } : prev);
          setConversations(prev => prev.map(c => c._id === data._id ? { ...c, customerId: data.customerId } : c));
        });
      }
    }
  }, [selectedChat?._id]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (filterRef.current && !filterRef.current.contains(event.target as Node)) {
        setShowFilterDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(searchText.trim()), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [searchText]);

  const loadCounts = useCallback(() => {
    const request = ++countsRequestRef.current;
    // Counts cover every tab of the current status view, so the tab itself is not sent.
    const filters = { ...listParamsRef.current, tab: undefined };
    api.get<InboxCounts>('/conversations/counts', { params: filters })
      .then(({ data }) => { if (request === countsRequestRef.current) { setCounts(data); setCountsReady(true); } })
      .catch(() => { /* badges keep their last values */ });
  }, []);

  useEffect(() => {
    const request = ++listRequestRef.current;
    setLoading(true);
    setListError(null);
    fetchListPage(listParams)
      .then((page) => {
        if (request !== listRequestRef.current) return;
        setConversations(page.items);
        setNextCursor(page.nextCursor);
        listScrollRef.current?.scrollTo({ top: 0 });
      })
      .catch(() => { if (request === listRequestRef.current) setListError('first'); })
      .finally(() => { if (request === listRequestRef.current) setLoading(false); });
    loadCounts();
  }, [listParams, listReloadKey, loadCounts]);

  const loadMore = async () => {
    if (!nextCursor || loadingMoreRef.current) return;
    const request = listRequestRef.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setListError(null);
    try {
      const page = await fetchListPage(listParamsRef.current, nextCursor);
      if (request !== listRequestRef.current) return;
      setConversations((prev) => mergeUnique(prev, page.items));
      setNextCursor(page.nextCursor);
    } catch {
      if (request === listRequestRef.current) setListError('more');
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  };
  const loadMoreRef = useRef(loadMore);
  loadMoreRef.current = loadMore;

  // Infinite scroll: fetch the next page as the end of the list comes into view.
  useEffect(() => {
    const sentinel = listSentinelRef.current;
    if (!sentinel || !nextCursor || loading || listError) return;
    const observer = new IntersectionObserver(
      (entries) => { if (entries.some((entry) => entry.isIntersecting)) void loadMoreRef.current(); },
      { root: listScrollRef.current, rootMargin: '300px 0px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [nextCursor, loading, listError]);

  // Realtime events are coalesced: counts refresh, and an unknown conversation pulls the first page back in.
  // Each has its own pace (see createSyncScheduler); both pause while the tab is hidden.
  const countsSyncRef = useRef<SyncScheduler | null>(null);
  const headSyncRef = useRef<SyncScheduler | null>(null);
  useEffect(() => {
    const counts = createSyncScheduler(loadCounts, COUNTS_EVENT_DELAY_MS, COUNTS_MIN_INTERVAL_MS);
    const head = createSyncScheduler(() => {
      const request = listRequestRef.current;
      fetchListPage(listParamsRef.current)
        .then((page) => { if (request === listRequestRef.current) setConversations((prev) => mergeUnique(page.items, prev)); })
        .catch(() => {});
    }, HEAD_SYNC_DELAY_MS, HEAD_SYNC_MIN_INTERVAL_MS);
    countsSyncRef.current = counts;
    headSyncRef.current = head;
    return () => { counts.dispose(); head.dispose(); };
  }, [loadCounts]);
  const scheduleRealtimeSync = (needsHead: boolean) => {
    countsSyncRef.current?.notify();
    if (needsHead) headSyncRef.current?.notify();
  };

  // Open a conversation → load its latest messages.
  useEffect(() => {
    const id = selectedChat?._id;
    const request = ++chatRequestRef.current;
    setMessages([]);
    setMessagesStart(0);
    setHasOlderMessages(false);
    setMessagesError(false);
    loadingOlderRef.current = false;
    setLoadingOlder(false);
    if (!id || id.startsWith('temp')) { setMessagesLoading(false); return; }
    setMessagesLoading(true);
    api.get<MessagesPage>(`/conversations/${id}/messages`, { params: { limit: MESSAGES_PAGE_SIZE } })
      .then(({ data }) => {
        if (request !== chatRequestRef.current) return;
        scrollIntentRef.current = { kind: 'bottom', smooth: false };
        setMessages(data.messages);
        setMessagesStart(data.start);
        setHasOlderMessages(data.hasMore);
      })
      .catch(() => { if (request === chatRequestRef.current) setMessagesError(true); })
      .finally(() => { if (request === chatRequestRef.current) setMessagesLoading(false); });
  }, [selectedChat?._id]);

  const loadOlderMessages = async () => {
    const id = selectedChatRef.current?._id;
    if (!id || !hasOlderMessages || loadingOlderRef.current) return;
    const request = chatRequestRef.current;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const { data } = await api.get<MessagesPage>(`/conversations/${id}/messages`, { params: { limit: MESSAGES_PAGE_SIZE, before: messagesStart } });
      if (request !== chatRequestRef.current) return;
      const el = messagesScrollRef.current;
      if (el) scrollIntentRef.current = { kind: 'keep', height: el.scrollHeight, top: el.scrollTop };
      setMessages((prev) => [...data.messages, ...prev]);
      setMessagesStart(data.start);
      setHasOlderMessages(data.hasMore);
    } catch {
      if (request === chatRequestRef.current) showToast('تعذر تحميل الرسائل الأقدم.', 'error');
    } finally {
      if (request === chatRequestRef.current) {
        loadingOlderRef.current = false;
        setLoadingOlder(false);
      }
    }
  };
  const loadOlderRef = useRef(loadOlderMessages);
  loadOlderRef.current = loadOlderMessages;

  // Applied before paint: jump to the bottom on open, follow new messages, or keep position when older ones are prepended.
  useLayoutEffect(() => {
    const el = messagesScrollRef.current;
    const intent = scrollIntentRef.current;
    if (!el || !intent) return;
    scrollIntentRef.current = null;
    if (intent.kind === 'keep') el.scrollTop = el.scrollHeight - intent.height + intent.top;
    else el.scrollTo({ top: el.scrollHeight, behavior: intent.smooth ? 'smooth' : 'auto' });
  }, [messages]);

  // A short first page may not overflow, so there is nothing to scroll up from: keep loading until it does.
  useEffect(() => {
    const el = messagesScrollRef.current;
    if (el && hasOlderMessages && !messagesLoading && !loadingOlder && el.scrollHeight <= el.clientHeight + 40) void loadOlderRef.current();
  }, [messages, hasOlderMessages, messagesLoading, loadingOlder]);

  const isNearBottom = () => {
    const el = messagesScrollRef.current;
    return !el || el.scrollHeight - el.scrollTop - el.clientHeight < 150;
  };

  useEffect(() => {
    fetchStores();
    fetchStoreTags();
    setupSocket();
    return () => { if (socketRef.current) socketRef.current.disconnect(); };
  }, []);

  const fetchStores = async () => {
    try {
      const { data } = await api.get('/stores');
      setStores(Array.isArray(data) ? data : (data?.stores || []));
    } catch (e) {
      setStores([]);
    }
  };

  const getStoreName = (storeId?: string) => stores.find((store) => store.id === storeId)?.name || 'فرع غير معروف';

  const fetchStoreTags = async () => {
    try {
      const { data } = await api.get('/stores/me');
      setCustomTags(data.customTags || []);
    } catch (e) {}
  };

  // Socket listeners are bound once; they call through this ref so they always see the current render.
  const socketHandlersRef = useRef<Record<'message' | 'status' | 'convStatus' | 'blocked' | 'agent' | 'handoff' | 'read' | 'reconnect', (payload: unknown) => void>>(null!);

  const setupSocket = () => {
    const token = localStorage.getItem('access_token');
    if (!token) return;
    socketRef.current = io(getApiBaseUrl(), {
      auth: { token },
      query: { token }
    });
    socketRef.current.on('new_message', (payload) => socketHandlersRef.current.message(payload));
    socketRef.current.on('message_status', (payload) => socketHandlersRef.current.status(payload));
    // Another teammate (or another tab) changed a conversation's status.
    socketRef.current.on('conversation_status', (payload) => socketHandlersRef.current.convStatus(payload));
    socketRef.current.on('conversation_blocked', (payload) => socketHandlersRef.current.blocked(payload));
    // A teammate took, released or replied in a conversation.
    socketRef.current.on('conversation_agent', (payload) => socketHandlersRef.current.agent(payload));
    // A flow handed a conversation to the team: it now needs a reply.
    socketRef.current.on('flow_handoff', (payload) => socketHandlersRef.current.handoff(payload));
    // The flow or AI answered the customer: the conversation no longer counts as unread.
    socketRef.current.on('conversation_read', (payload) => socketHandlersRef.current.read(payload));
    // Events sent while the connection was down are not replayed: catch up once it is back (not on the first connect).
    socketRef.current.io.on('reconnect', () => socketHandlersRef.current.reconnect(null));
  };

  const me = useMemo(() => currentUser().id || '', []);
  type AgentPatch = Pick<Conversation, 'agentId' | 'agentName' | 'agentAssignedAt'>;
  const applyAgent = (conversationId: string, patch: AgentPatch) => {
    setConversations((prev) => prev.map((c) => (c._id === conversationId ? { ...c, ...patch } : c)));
    setSelectedChat((prev) => (prev?._id === conversationId ? { ...prev, ...patch } : prev));
  };
  const [agentBusy, setAgentBusy] = useState(false);
  const setAgent = async (take: boolean) => {
    if (!selectedChat) return;
    // Taking a conversation a teammate is handling needs a confirmation: nobody takes over someone else's by a stray click.
    if (take && !(await confirmTakeover('take'))) return;
    setAgentBusy(true);
    try {
      const { data } = await api.patch<AgentPatch & { conversationId: string }>(`/conversations/${selectedChat._id}/agent`, { take });
      applyAgent(selectedChat._id, { agentId: data.agentId, agentName: data.agentName, agentAssignedAt: data.agentAssignedAt });
      showToast(take ? 'استلمت المحادثة: يرى الفريق أنك تتابعها.' : 'تركت المحادثة لأي عضو في الفريق.', 'success');
    } catch (error) {
      const failure = error as { response?: { data?: { message?: string } } };
      showToast(failure.response?.data?.message || 'تعذر تغيير متابع المحادثة.', 'error');
    } finally {
      setAgentBusy(false);
    }
  };
  /**
   * Before taking or answering a conversation a teammate is handling: asks in a dialog, so two people don't reply
   * to the same customer. Resolves true right away when nobody else handles it.
   */
  const [takeover, setTakeover] = useState<{ mode: 'take' | 'reply'; agentName: string; since: string | null; resolve: (ok: boolean) => void } | null>(null);
  const confirmTakeover = (mode: 'take' | 'reply') => {
    const chat = selectedChatRef.current;
    if (!chat?.agentId || chat.agentId === me) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => setTakeover({ mode, agentName: chat.agentName || 'عضو آخر في الفريق', since: chat.agentAssignedAt || null, resolve }));
  };
  const answerTakeover = (ok: boolean) => {
    takeover?.resolve(ok);
    setTakeover(null);
  };

  const applyBlocked = (conversationId: string, blockedAt: string | null) => {
    setConversations((prev) => prev.map((c) => (c._id === conversationId ? { ...c, blockedAt } : c)));
    setSelectedChat((prev) => (prev?._id === conversationId ? { ...prev, blockedAt } : prev));
  };

  const [blockBusy, setBlockBusy] = useState(false);
  const toggleBlock = async () => {
    if (!selectedChat) return;
    const blocking = !selectedChat.blockedAt;
    const name = selectedChat.customerName || selectedChat.customerPhone;
    if (blocking && !window.confirm(`حظر ${name}؟\n\nلن تصلك رسائله ولن يرد عليه البوت، ولن تصله الحملات، وستُغلق محادثته. يمكنك إلغاء الحظر لاحقًا.`)) return;
    setBlockBusy(true);
    try {
      const { data } = await api.post<{ blockedAt: string | null; metaBlocked: boolean; metaError: string | null }>(`/conversations/${selectedChat._id}/block`, { blocked: blocking });
      applyBlocked(selectedChat._id, data.blockedAt);
      if (blocking) {
        showToast(data.metaBlocked
          ? 'حُظر العميل في المنصة وفي واتساب.'
          : `حُظر العميل في المنصة: رسائله تُتجاهل. لم يحظره واتساب نفسه${data.metaError ? ` (${data.metaError})` : ''}؛ Meta تسمح بالحظر خلال 24 ساعة من آخر رسالة للعميل.`, data.metaBlocked ? 'success' : 'info');
      } else {
        showToast('أُلغي حظر العميل.', 'success');
      }
    } catch (error) {
      const failure = error as { response?: { data?: { message?: string } } };
      showToast(failure.response?.data?.message || 'تعذر تنفيذ الحظر.', 'error');
    } finally {
      setBlockBusy(false);
    }
  };

  const handleConversationStatus = (payload: { conversationId?: string; status?: string; snoozedUntil?: string | null } | null) => {
    if (!payload?.conversationId) return;
    const id = payload.conversationId;
    const patch = { status: payload.status || 'open', snoozedUntil: payload.snoozedUntil || null, ...(payload.status === 'closed' ? { awaitingReply: false } : {}) };
    setConversations((prev) => prev.map((c) => (c._id === id ? { ...c, ...patch } : c)));
    setSelectedChat((current) => (current && current._id === id ? { ...current, ...patch } : current));
    scheduleRealtimeSync(false);
  };

  const changeStatus = async (next: ConvStatus, until?: Date) => {
    if (!selectedChat || selectedChat._id.startsWith('temp')) return;
    const id = selectedChat._id;
    setStatusBusy(true);
    try {
      const { data } = await api.patch(`/conversations/${id}/status`, { status: next, snoozedUntil: until?.toISOString() });
      const patch = { status: data.status, snoozedUntil: data.snoozedUntil || null, ...(next === 'closed' ? { unreadCount: 0 } : {}) };
      setConversations((prev) => prev.map((c) => (c._id === id ? { ...c, ...patch } : c)));
      setSelectedChat((current) => (current && current._id === id ? { ...current, ...patch } : current));
      loadCounts();
      const notices: Record<ConvStatus, string> = {
        open: 'أُعيد فتح المحادثة.',
        pending: 'المحادثة معلّقة.',
        snoozed: `أُجّلت المحادثة حتى ${formatSnoozeUntil(data.snoozedUntil)}.`,
        closed: 'أُغلقت المحادثة. ستُفتح تلقائيًا إذا راسل العميل.',
      };
      showToast(notices[next], 'success');
    } catch (error: any) {
      showToast(error?.response?.data?.message || 'تعذر تغيير حالة المحادثة.', 'error');
    } finally {
      setStatusBusy(false);
    }
  };

  const handleMessageStatus = (payload: any) => {
    if (!payload?.whatsappMessageId || !payload?.status) return;
    const updateMessages = (messages: Message[] = []) => messages.map((message) => {
      if (message.metadata?.whatsappMessageId !== payload.whatsappMessageId) return message;
      return {
        ...message,
        metadata: {
          ...(message.metadata || {}),
          status: payload.status,
          statusUpdatedAt: payload.timestamp || Date.now(),
          statusErrors: payload.errors || [],
        },
      };
    });

    // Campaigns bring delivery/read receipts by the thousand; most are for rows not on screen, so leave state as is.
    const matches = (messages: Message[] = []) => messages.some((message) => message.metadata?.whatsappMessageId === payload.whatsappMessageId);
    setConversations((prev) => (prev.some((conversation) => matches(conversation.messages)) ? prev.map((conversation) => ({
      ...conversation,
      messages: updateMessages(conversation.messages || []),
    })) : prev));
    setMessages((prev) => (matches(prev) ? updateMessages(prev) : prev));
  };

  const handleIncomingRealtimeMessage = (payload: any) => {
    if (!payload) return;
    const isOwnOrSystem = payload.from === 'me' || payload.from === 'system';
    const targetPhone = isOwnOrSystem ? payload.customerPhone : payload.from;
    const targetStoreId = payload.storeId as string | undefined;
    if (!targetPhone) return;

    const newMessage: Message = {
      from: payload.from,
      agentId: payload.agentId,
      agentName: payload.agentName,
      text: payload.text || '',
      type: payload.type || 'text',
      attachments: payload.attachments || [],
      metadata: payload.metadata || {},
      sentiment: payload.sentiment,
      timestamp: payload.timestamp || Date.now()
    };

    if (newMessage.type === 'system_error') {
      showToast(newMessage.text || 'حدث خطأ في إرسال الرسالة', 'error');
    }

    const isTarget = (c: Conversation | null) => Boolean(c) && c!.customerPhone === targetPhone && (!targetStoreId || c!.storeId === targetStoreId);
    const isCurrentlyOpen = isTarget(selectedChatRef.current);
    // Mirrors the server: a customer message reopens a snoozed/closed conversation, except a tap on the closing rating message.
    const ratingTap = (payload.metadata?.rating || null) as Rating | null;
    // Like a rating tap, an emoji reaction asks nothing: no reopening, unread count or waiting for a reply.
    const quiet = Boolean(ratingTap) || payload.type === 'reaction';
    const reopen = !isOwnOrSystem && !quiet ? { status: 'open', snoozedUntil: null } : {};

    // Only rows already loaded are patched; a conversation outside the loaded pages comes back
    // through a first-page refetch, so it shows up only if it matches the current filters.
    const known = conversationsRef.current.some(isTarget);
    if (known) {
      setConversations(prev => {
        const idx = prev.findIndex(isTarget);
        if (idx === -1) return prev;
        const current = prev[idx];
        const updatedConv: Conversation = {
          ...current,
          lastMessage: payload.text || `[${payload.type || 'message'}]`,
          lastMessageAt: new Date().toISOString(),
          lastSentiment: payload.sentiment || current.lastSentiment,
          customerId: payload.customerId || current.customerId,
          customerName: current.customerName || payload.customerName,
          tags: Array.from(new Set([...(current.tags || []), ...(payload.tags || [])])),
          messages: [newMessage],
          // Only a team member's typed reply answers a handoff; other messages leave "needs a reply" as it was.
          awaitingReply: payload.from === 'me' && payload.isManual ? false : current.awaitingReply,
          unreadCount: (!isOwnOrSystem && !quiet && !isCurrentlyOpen) ? (current.unreadCount || 0) + 1 : (current.unreadCount || 0),
          ...(ratingTap ? { rating: ratingTap, lastSentiment: ratingTap } : {}),
          ...reopen,
        };
        return [updatedConv, ...prev.slice(0, idx), ...prev.slice(idx + 1)];
      });
    }
    // The socket is in every branch room of the organization, so it also hears branches (and platforms) this
    // view filters out; those change neither the list nor the counts shown here.
    const view = listParamsRef.current;
    const outsideView = (view.storeId && targetStoreId && targetStoreId !== view.storeId)
      || (view.platform && payload.platform && payload.platform !== view.platform);
    if (!outsideView) scheduleRealtimeSync(!known);

    if (isCurrentlyOpen) {
      if (newMessage.from === 'me' || isNearBottom()) scrollIntentRef.current = { kind: 'bottom', smooth: true };
      setMessages(prev => [...prev, newMessage]);
      setSelectedChat(prev => (prev ? { ...prev, ...reopen } : prev));
    }
  };

  socketHandlersRef.current = {
    message: handleIncomingRealtimeMessage,
    status: handleMessageStatus,
    convStatus: (payload) => handleConversationStatus(payload as Parameters<typeof handleConversationStatus>[0]),
    blocked: (payload) => {
      const event = payload as { conversationId?: string; blockedAt?: string | null } | null;
      if (event?.conversationId) applyBlocked(event.conversationId, event.blockedAt || null);
    },
    agent: (payload) => {
      const event = payload as ({ conversationId?: string } & AgentPatch) | null;
      if (!event?.conversationId) return;
      applyAgent(event.conversationId, { agentId: event.agentId || null, agentName: event.agentName || null, agentAssignedAt: event.agentAssignedAt || null });
      // Taking a conversation moves it between open and someone's list: refresh the badges, and pull it in if it is new here.
      scheduleRealtimeSync(!conversationsRef.current.some((c) => c._id === event.conversationId));
    },
    handoff: (payload) => {
      const id = (payload as { conversationId?: string } | null)?.conversationId;
      if (!id) return;
      setConversations((prev) => prev.map((c) => (c._id === id ? { ...c, awaitingReply: true } : c)));
      setSelectedChat((prev) => (prev?._id === id ? { ...prev, awaitingReply: true } : prev));
      scheduleRealtimeSync(!conversationsRef.current.some((c) => c._id === id));
    },
    read: (payload) => {
      const id = (payload as { conversationId?: string } | null)?.conversationId;
      if (!id) return;
      setConversations((prev) => prev.map((c) => (c._id === id ? { ...c, unreadCount: 0 } : c)));
      scheduleRealtimeSync(false);
    },
    reconnect: () => scheduleRealtimeSync(true),
  };

  const selectConversation = async (conv: Conversation) => {
    setSelectedChat({ ...conv, unreadCount: 0 });
    setShowTagEditor(false);
    if (Number(conv.unreadCount) > 0) setCounts(prev => ({ ...prev, unread: Math.max(0, prev.unread - 1) }));
    setConversations(prev => prev.map(c => c._id === conv._id ? { ...c, unreadCount: 0 } : c));
    try { if (conv._id && !conv._id.startsWith('temp')) await api.patch(`/conversations/${conv._id}/read`); } catch (e) {}
  };

  const toggleAi = async () => {
    if (!selectedChat) return;
    const newStatus = !selectedChat.aiEnabled;
    try {
      await api.patch(`/conversations/${selectedChat._id}/toggle-ai`, { enabled: newStatus });
      setSelectedChat({ ...selectedChat, aiEnabled: newStatus });
      setConversations(prev => prev.map(c => c._id === selectedChat._id ? { ...c, aiEnabled: newStatus } : c));
    } catch (error) {}
  };

  const handleToggleTag = async (tag: string) => {
    if (!selectedChat) return;
    const currentTags = selectedChat.tags || [];
    const newTags = currentTags.includes(tag) ? currentTags.filter(t => t !== tag) : [...currentTags, tag];
    
    try {
      await api.patch(`/conversations/${selectedChat._id}/tags`, { tags: newTags });
      setSelectedChat({ ...selectedChat, tags: newTags });
      setConversations(prev => prev.map(c => c._id === selectedChat._id ? { ...c, tags: newTags } : c));
    } catch (e) {}
  };

  const handleAddNewTag = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTagInput.trim() || !selectedChat) return;
    const tag = newTagInput.trim().replace(/\s+/g, '_');
    if (!allTags.includes(tag)) {
      const updatedCustom = [...customTags, tag];
      setCustomTags(updatedCustom);
      await api.patch('/stores/me', { customTags: updatedCustom });
    }
    await handleToggleTag(tag);
    setNewTagInput('');
  };

  // After editing a customer in the profile drawer, pull fresh CRM labels without touching loaded messages.
  const refreshCustomerLabels = async () => {
    const id = selectedChatRef.current?._id;
    if (!id) return;
    try {
      const { data } = await api.get<Conversation>(`/conversations/${id}`);
      const patch = { customerName: data.customerName, customerCategories: data.customerCategories, customerTags: data.customerTags };
      // The same customer can have threads on other channels or branches; refresh them all.
      const sameCustomer = (c: Conversation) => c._id === data._id || (Boolean(data.customerId) && c.customerId === data.customerId);
      setConversations((prev) => prev.map((c) => (sameCustomer(c) ? { ...c, ...patch } : c)));
      setSelectedChat((current) => (current && sameCustomer(current) ? { ...current, ...patch } : current));
    } catch {
      /* labels stay as they were */
    }
  };

  // The open thread follows the customer to the new branch (possibly merged into a thread that already lived there).
  const handleCustomerTransferred = (result: CustomerTransferResult) => {
    const current = selectedChatRef.current;
    const nextId = result.conversations.find((item) => item.from === current?._id)?.to;
    if (current && nextId) setSelectedChat({ ...current, _id: nextId, storeId: result.toStoreId, customerId: result.customer.id });
    setListReloadKey((key) => key + 1);
  };

  // Rethrows on failure so the composer can put the unsent text back.
  const sendText = async (text: string, withReply = true) => {
    if (!selectedChat) return;
    if (!(await confirmTakeover('reply'))) throw new Error('cancelled');
    const quoted = withReply && replyTo ? messageRef(replyTo) : undefined;
    try {
      await api.post(`/conversations/${selectedChat._id}/messages`, { text, ...(quoted ? { replyTo: quoted } : {}) });
      if (quoted) setReplyTo(null);
    } catch (error: any) {
      showToast(error.response?.data?.message || error.message || 'فشل إرسال الرسالة', 'error');
      throw error;
    }
  };

  // Rethrows on failure so the composer keeps the file and caption.
  const sendFile = async (file: File, caption: string) => {
    if (!selectedChat) return;
    if (!(await confirmTakeover('reply'))) throw new Error('cancelled');
    const form = new FormData();
    form.append('file', file);
    if (caption) form.append('caption', caption);
    const quoted = replyTo ? messageRef(replyTo) : undefined;
    if (quoted) form.append('replyTo', quoted);
    try {
      await api.post(`/conversations/${selectedChat._id}/attachments`, form);
      if (quoted) setReplyTo(null);
    } catch (error) {
      const failure = error as { message?: string; response?: { data?: { message?: string } } };
      showToast(failure.response?.data?.message || failure.message || 'فشل إرسال المرفق', 'error');
      throw error;
    }
  };

  const [resendingId, setResendingId] = useState<string | null>(null);
  // A failed agent message can be resent until a later message of ours carries the same text.
  const canResend = (idx: number) => {
    const failedText = messages[idx].metadata?.failedText;
    return !!failedText && !messages.slice(idx + 1).some((m) => m.from === 'me' && m.text === failedText);
  };
  const resendFailed = async (msg: Message, key: string) => {
    setResendingId(key);
    try {
      await sendText(msg.metadata!.failedText, false);
    } catch {
      // sendText already showed the error toast.
    } finally {
      setResendingId(null);
    }
  };

  const getPlatformIcon = (platform: string) => {
    switch (platform) {
      case 'whatsapp': return <FaWhatsapp size={14} className="text-green-500" />;
      case 'instagram': return <FaInstagram size={14} className="text-pink-500" />;
      case 'facebook': return <FaFacebook size={14} className="text-blue-600" />;
      case 'google_maps': return <FaMapMarkerAlt size={14} className="text-red-500" />;
      default: return <MessageCircle size={14} />;
    }
  };

  const getSentimentIcon = (sentiment?: string) => {
    switch (sentiment) {
      case 'positive': return <span title="عميل راضٍ" className="text-emerald-600 dark:text-emerald-400"><Smile size={16} /></span>;
      case 'negative': return <span title="عميل منزعج" className="text-red-600 dark:text-red-400"><Frown size={16} /></span>;
      default: return null;
    }
  };

  const renderMessageStatus = (msg: Message) => {
    if (msg.from !== 'me') return null;
    const status = msg.metadata?.status;
    if (status === 'failed') return <span className="flex items-center gap-1 text-[11px] font-bold text-red-100"><AlertTriangle size={13} /> فشل الإرسال</span>;
    if (status === 'read') return <span className="flex items-center gap-1 text-[11px]"><CheckCheck size={14} className="text-sky-300" /> مقروءة</span>;
    if (status === 'delivered') return <span className="flex items-center gap-1 text-[11px]"><CheckCheck size={14} /> وصلت</span>;
    if (status === 'sent') return <span className="flex items-center gap-1 text-[11px]"><Check size={13} /> أُرسلت</span>;
    return <span className="flex items-center gap-1 text-[11px]"><Check size={13} /> قيد الإرسال</span>;
  };

  const formatTag = (tag: string) => tag.replace(/_/g, ' ');

  const getTagColor = (tag: string) => {
    const map: any = {
      'استفسار_سعر': 'bg-blue-500/10 text-blue-700 dark:text-blue-300 border-blue-500/20',
      'طلب_جديد': 'bg-green-500/10 text-green-700 dark:text-green-300 border-green-500/20',
      'شكوى': 'bg-red-500/10 text-red-700 dark:text-red-300 border-red-500/20',
      'موقع_المحل': 'bg-orange-500/10 text-orange-700 dark:text-orange-300 border-orange-500/20',
      'سؤال_عام': 'bg-neutral-500/10 text-neutral-700 dark:text-neutral-300 border-neutral-500/20',
      'VIP': 'bg-yellow-500/10 text-yellow-800 dark:text-yellow-300 border-yellow-500/25'
    };
    return map[tag] || 'bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border-indigo-500/20';
  };

  // Mirrors the server's views. A search finds a conversation whoever handles it.
  const inView = (c: Conversation) => {
    const s = normalizeStatus(c, now);
    const owner = agentFilter === 'all' ? Boolean(c.agentId) : c.agentId === (agentFilter || me);
    const searching = Boolean(debouncedSearch);
    const active = s === 'open' && (searching || !c.agentId);
    const pending = s === 'pending' && (searching || !c.agentId || agentFilter === 'all' || c.agentId === (agentFilter || me));
    const closed = s === 'closed' && (searching || owner);
    if (statusView === 'all') return active || pending || closed;
    if (statusView === 'active') return active;
    if (statusView === 'pending') return pending;
    if (statusView === 'mine') return s !== 'closed' && (searching || owner);
    return closed;
  };
  // As on the server: a flow handed the conversation to an employee and nobody from the team has replied yet.
  const needsReply = (c: Conversation) => c.awaitingReply === true;
  // The server already filtered every loaded row; this only drops rows that local changes
  // (status change, read, realtime update) moved out of the current view. Search stays server-side.
  const filteredConversations = conversations.filter((c) =>
    inView(c)
    && (!selectedTag || Boolean(c.tags?.includes(selectedTag)))
    && (!selectedPlatform || c.platform === selectedPlatform)
    && (!selectedRating || c.rating === selectedRating)
    && (selectedStoreId === 'all' || c.storeId === selectedStoreId)
    && (listTab !== 'unread' || Number(c.unreadCount) > 0)
    && (listTab !== 'needs_reply' || needsReply(c)));
  const statusCounts: Record<StatusView, number> = {
    all: counts.all ?? counts.active + (counts.pending || 0) + counts.closed,
    active: counts.active,
    pending: counts.pending || 0,
    closed: counts.closed,
    mine: counts.mine,
  };
  const unreadTotal = counts.unread;
  const needsReplyTotal = counts.needsReply;

  const allTags = Array.from(new Set([...defaultTags, ...customTags]));

  const hasActiveFilters = Boolean(selectedTag || selectedPlatform || selectedRating || selectedStoreId !== 'all' || agentFilter !== defaultAgentFilter);
  const aiOn = selectedChat?.aiEnabled !== false;
  // WhatsApp accepts a free-form reply only within 24h of the customer's last message in the loaded thread.
  const lastCustomerAt = messages.reduce((latest, m) => (isCustomerMessage(m) ? Math.max(latest, new Date(m.timestamp || 0).getTime()) : latest), 0);
  const replyWindowClosed = selectedChat?.platform === 'whatsapp' && !messagesLoading && messages.length > 0 && now - lastCustomerAt > REPLY_WINDOW_MS;
  const filterOption = (active: boolean) =>
    `w-full flex items-center justify-between gap-2 h-9 px-3 rounded-lg text-sm font-bold transition-colors cursor-pointer ${active ? 'bg-labbaik-blue text-labbaik-on-accent' : 'text-neutral-700 dark:text-neutral-200 hover:bg-labbaik-blue/10'}`;
  const filterHeading = 'text-xs font-black text-labbaik-text-muted flex items-center gap-2 mb-2';

  // Who wrote a message, as a quote names them.
  const authorOf = (from: string, agentName?: string | null, agentId?: string) =>
    from === 'me' ? (agentId && agentId === me ? 'أنت' : agentName || 'الرد الآلي') : selectedChat?.customerName || 'العميل';
  const byWhatsAppId = useMemo(() => {
    const map = new Map<string, Message>();
    messages.forEach((m) => { if (m.metadata?.whatsappMessageId) map.set(m.metadata.whatsappMessageId, m); });
    return map;
  }, [messages]);
  // Our replies keep a snapshot of what they quote; a customer's reply carries only the quoted WhatsApp id.
  const quoteOf = (msg: Message): { who: string; text: string; ref?: string } | null => {
    const snapshot = msg.metadata?.replyTo;
    if (snapshot) return { who: authorOf(snapshot.from, snapshot.agentName), text: quoteText(snapshot.type, snapshot.text || ''), ref: snapshot.whatsappMessageId || snapshot.messageId };
    const contextId = msg.metadata?.contextId;
    if (!contextId) return null;
    const original = byWhatsAppId.get(contextId);
    return original
      ? { who: authorOf(original.from, original.agentName, original.agentId), text: quoteText(original.type, original.text || ''), ref: contextId }
      : { who: 'رد على رسالة سابقة', text: 'الرسالة خارج ما تم تحميله', ref: contextId };
  };
  const jumpToMessage = (ref?: string) => {
    const el = ref ? messagesScrollRef.current?.querySelector(`[data-msg-ref="${CSS.escape(ref)}"]`) : null;
    if (!el) { showToast('الرسالة الأصلية أقدم من الرسائل المعروضة.', 'info'); return; }
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setHighlightRef(ref!);
    window.setTimeout(() => setHighlightRef((current) => (current === ref ? null : current)), 1600);
  };
  const dayLabel = (value: string | number | Date) => {
    const d = new Date(value);
    const days = differenceInCalendarDays(new Date(now), d);
    if (days === 0) return 'اليوم';
    if (days === 1) return 'أمس';
    if (days > 1 && days < 7) return safeFormatDate(d, 'EEEE');
    return safeFormatDate(d, d.getFullYear() === new Date(now).getFullYear() ? 'EEEE، d MMMM' : 'd MMMM yyyy');
  };

  return (
    <div className="h-full min-h-0 flex bg-labbaik-surface overflow-hidden relative" dir="rtl">

      {/* Conversation list */}
      <div className={`${showMobileList ? 'flex' : 'hidden'} lg:flex w-full ${listCollapsed ? 'lg:w-[76px]' : 'lg:w-[380px]'} shrink-0 border-l border-labbaik-border flex-col relative`}>
        <button
          type="button"
          onClick={() => setListCollapsed((collapsed) => !collapsed)}
          aria-expanded={!listCollapsed}
          aria-label={listCollapsed ? 'توسيع قائمة المحادثات' : 'تصغير قائمة المحادثات'}
          title={listCollapsed ? 'توسيع قائمة المحادثات' : 'تصغير قائمة المحادثات'}
          className="hidden lg:grid absolute top-6 -left-3.5 z-20 h-7 w-7 place-items-center rounded-full border border-labbaik-border bg-labbaik-surface text-labbaik-text-muted shadow-[0_2px_8px_-2px_rgba(15,10,30,0.2)] hover:text-labbaik-blue hover:border-labbaik-blue/40 cursor-pointer"
        >
          {listCollapsed ? <ChevronLeft size={15} /> : <ChevronRight size={15} />}
        </button>
        <div className={`px-4 pt-4 pb-3 border-b border-labbaik-border space-y-3 ${listCollapsed ? 'lg:hidden' : ''}`}>
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-black text-neutral-900 dark:text-white flex items-center gap-2">
              المحادثات
              {unreadTotal > 0 && <span className="text-[11px] font-black px-2 py-0.5 rounded-full bg-labbaik-blue text-labbaik-on-accent tabular-nums">{formatNumber(unreadTotal)} جديدة</span>}
            </h2>
            <div className="relative" ref={filterRef}>
              <button
                type="button"
                onClick={() => setShowFilterDropdown(!showFilterDropdown)}
                aria-label="تصفية المحادثات"
                aria-expanded={showFilterDropdown}
                className={`relative grid h-10 w-10 place-items-center rounded-lg border transition-colors cursor-pointer ${hasActiveFilters ? 'border-labbaik-blue bg-labbaik-blue text-labbaik-on-accent' : 'border-labbaik-border text-neutral-600 dark:text-neutral-300 hover:text-labbaik-blue hover:border-labbaik-blue/40'}`}
              >
                <Filter size={18} />
                {hasActiveFilters && <span className="absolute -top-1 -left-1 h-2.5 w-2.5 rounded-full bg-red-500 ring-2 ring-labbaik-surface" />}
              </button>
              {showFilterDropdown && (
                <div className="absolute left-0 mt-2 w-72 bg-labbaik-surface border border-labbaik-border rounded-xl shadow-[0_16px_40px_-12px_rgba(15,10,30,0.35)] z-[100] overflow-hidden animate-slide-up">
                  <div className="px-4 py-3 border-b border-labbaik-border flex justify-between items-center">
                    <span className="text-sm font-black text-neutral-800 dark:text-neutral-100">تصفية النتائج</span>
                    {hasActiveFilters && (
                      <button type="button" onClick={() => { setSelectedTag(null); setSelectedPlatform(null); setSelectedRating(null); setSelectedStoreId('all'); setAgentFilter(defaultAgentFilter); setShowFilterDropdown(false); }} className="text-xs font-black text-labbaik-blue dark:text-purple-300 hover:underline cursor-pointer">مسح الكل</button>
                    )}
                  </div>
                  <div className="max-h-[400px] overflow-y-auto custom-scrollbar p-3 space-y-4">
                    <div>
                      <span className={filterHeading}><Share2 size={13} /> القنوات</span>
                      <div className="space-y-0.5">
                        {platforms.map(p => (
                          <button type="button" key={p.id} onClick={() => setSelectedPlatform(selectedPlatform === p.id ? null : p.id)} aria-pressed={selectedPlatform === p.id} className={filterOption(selectedPlatform === p.id)}>
                            <span className="flex items-center gap-2">{p.icon} {p.name}</span>
                            {selectedPlatform === p.id && <Check size={14} />}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div>
                      <span className={filterHeading}><Smile size={13} /> تقييم العميل</span>
                      <div className="space-y-0.5">
                        {RATINGS.map(r => (
                          <button type="button" key={r.id} onClick={() => setSelectedRating(selectedRating === r.id ? null : r.id)} aria-pressed={selectedRating === r.id} className={filterOption(selectedRating === r.id)}>
                            <span className="flex items-center gap-2"><span aria-hidden>{r.emoji}</span> {r.label}</span>
                            {selectedRating === r.id && <Check size={14} />}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div>
                      <span className={filterHeading}><Layers size={13} /> الفروع</span>
                      <div className="space-y-0.5">
                        <button type="button" onClick={() => setSelectedStoreId('all')} aria-pressed={selectedStoreId === 'all'} className={filterOption(selectedStoreId === 'all')}>
                          جميع الفروع{selectedStoreId === 'all' && <Check size={14} />}
                        </button>
                        {stores.map(store => (
                          <button type="button" key={store.id} onClick={() => setSelectedStoreId(store.id)} aria-pressed={selectedStoreId === store.id} className={filterOption(selectedStoreId === store.id)}>
                            {store.name}{selectedStoreId === store.id && <Check size={14} />}
                          </button>
                        ))}
                      </div>
                    </div>
                    {managesTeam && (
                      <div>
                        <span className={filterHeading}><UserRound size={13} /> الموظف (محادثاتي والمغلقة)</span>
                        <div className="space-y-0.5">
                          {[{ id: 'all', label: 'كل الموظفين' }, { id: '', label: 'أنا' }, ...members.filter((m) => m.userId !== me).map((m) => ({ id: m.userId, label: m.fullName || m.email || 'عضو' }))].map((option) => (
                            <button type="button" key={option.id || 'me'} onClick={() => setAgentFilter(option.id)} aria-pressed={agentFilter === option.id} className={filterOption(agentFilter === option.id)}>
                              {option.label}{agentFilter === option.id && <Check size={14} />}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    <div>
                      <span className={filterHeading}><Tag size={13} /> الوسوم</span>
                      <div className="space-y-0.5">
                        {allTags.map(tag => (
                          <button type="button" key={tag} onClick={() => setSelectedTag(selectedTag === tag ? null : tag)} aria-pressed={selectedTag === tag} className={filterOption(selectedTag === tag)}>
                            {formatTag(tag)}{selectedTag === tag && <Check size={14} />}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
          <div className="relative group">
            <Search className="absolute right-3.5 top-1/2 -translate-y-1/2 text-labbaik-text-muted group-focus-within:text-labbaik-blue transition-colors" size={16} />
            <input
              type="search"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="ابحث بالاسم أو الرقم أو نص الرسالة..."
              aria-label="بحث في المحادثات"
              className="w-full h-10 bg-labbaik-page border border-labbaik-border rounded-lg pr-10 pl-9 text-sm text-neutral-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-labbaik-blue/30 focus:border-labbaik-blue transition-colors font-medium placeholder:text-labbaik-text-muted"
            />
            {searchText && (
              <button type="button" onClick={() => setSearchText('')} aria-label="مسح البحث" className="absolute left-1 top-1/2 -translate-y-1/2 grid h-8 w-8 place-items-center rounded-md text-labbaik-text-muted hover:text-neutral-900 dark:hover:text-white cursor-pointer">
                <CloseIcon size={14} />
              </button>
            )}
          </div>
          {/* الكل = المفتوحة + معلّقة + المغلقة; محادثاتي is the member's own queue across statuses. */}
          <div className="grid grid-cols-5 gap-0.5 rounded-lg border border-labbaik-border bg-labbaik-page p-0.5" role="tablist" aria-label="حالة المحادثات">
            {([['all', 'الكل'], ['active', 'المفتوحة'], ['pending', 'معلّقة'], ['closed', 'المغلقة'], ['mine', 'محادثاتي']] as const).map(([key, label]) => (
              <button
                type="button"
                role="tab"
                aria-selected={statusView === key}
                key={key}
                onClick={() => setStatusView(key)}
                className={`min-w-0 py-1.5 rounded-md flex flex-col items-center justify-center leading-tight transition-colors cursor-pointer ${statusView === key ? 'bg-labbaik-surface text-labbaik-blue dark:text-purple-200 shadow-sm' : 'text-labbaik-text-muted hover:text-neutral-900 dark:hover:text-white'}`}
              >
                {countsReady ? <CountUp className="tabular-nums text-[13px] font-black" value={statusCounts[key]} /> : <CountPlaceholder />}
                <span className="text-[11px] font-bold whitespace-nowrap">{label}</span>
              </button>
            ))}
          </div>
          {/* Narrow the selected tab; a second click clears the filter. */}
          <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="تصفية المحادثات">
            {([
              ['unread', 'غير مقروءة', unreadTotal],
              ['needs_reply', 'تحتاج رداً', needsReplyTotal],
            ] as const).map(([key, label, count]) => (
              <button
                type="button"
                aria-pressed={listTab === key}
                key={key}
                onClick={() => setListTab(listTab === key ? 'all' : key)}
                className={`py-1.5 px-2 rounded-lg flex items-center justify-center gap-2 leading-tight transition-colors cursor-pointer ${listTab === key ? 'bg-labbaik-blue text-labbaik-on-accent' : 'bg-labbaik-page text-labbaik-text-muted hover:text-labbaik-blue'}`}
              >
                <span className="text-[11px] font-bold whitespace-nowrap">{label}</span>
                {countsReady ? <CountUp className="tabular-nums text-sm font-black" value={count} /> : <CountPlaceholder />}
              </button>
            ))}
          </div>
        </div>
        <div ref={listScrollRef} aria-busy={loading || loadingMore} className={`flex-1 overflow-y-auto custom-scrollbar transition-opacity ${loading && conversations.length > 0 ? 'opacity-60' : ''}`}>
          {loading && conversations.length === 0 ? <ConversationListSkeleton /> : listError === 'first' ? (
            <div className="p-10 text-center space-y-3">
              <AlertTriangle size={28} className="mx-auto text-labbaik-text-muted" />
              <p className="text-labbaik-text-muted font-bold text-sm">تعذر تحميل المحادثات.</p>
              <button type="button" onClick={() => setListReloadKey((k) => k + 1)} className="h-9 px-4 rounded-lg border border-labbaik-border text-sm font-bold text-neutral-800 dark:text-neutral-100 hover:border-labbaik-blue/40 cursor-pointer">إعادة المحاولة</button>
            </div>
          ) : filteredConversations.length === 0 && !nextCursor ? (
            <div className="p-10 text-center space-y-3">
              <MessageCircle size={32} className="mx-auto text-labbaik-text-muted" />
              <p className="text-labbaik-text-muted font-bold text-sm">
                {statusView === 'mine' && listTab === 'all' && !searchText ? (agentFilter && agentFilter !== me ? 'لا توجد محادثات مستلمة.' : 'لا توجد محادثات مستلمة باسمك.') : statusView === 'closed' && listTab === 'all' ? 'لا توجد محادثات مغلقة.' : statusView === 'pending' && listTab === 'all' ? 'لا توجد محادثات معلّقة.' : listTab === 'unread' ? 'لا توجد محادثات غير مقروءة.' : listTab === 'needs_reply' ? 'لا توجد محادثات تنتظر رداً.' : searchText || hasActiveFilters ? 'لا توجد محادثات تطابق البحث أو التصفية.' : 'لا توجد محادثات بعد.'}
              </p>
            </div>
          ) : filteredConversations.map((conv) => {
            const unread = Number(conv.unreadCount) > 0;
            const selected = selectedChat?._id === conv._id;
            const lastMsg = conv.messages?.[conv.messages.length - 1];
            const lastFromMe = lastMsg?.from === 'me';
            const waiting = needsReply(conv);
            return (
              <button
                type="button"
                key={conv._id}
                onClick={() => selectConversation(conv)}
                aria-current={selected ? 'true' : undefined}
                title={listCollapsed ? conv.customerName || conv.customerPhone : undefined}
                className={`w-full flex items-center gap-3 px-4 py-3 text-right transition-colors border-b border-labbaik-border cursor-pointer ${listCollapsed ? 'lg:justify-center lg:px-0' : ''}
                  ${selected ? 'bg-labbaik-blue/12 dark:bg-labbaik-blue/25' : unread ? 'bg-labbaik-blue/5 dark:bg-labbaik-blue/10 hover:bg-labbaik-blue/10' : 'hover:bg-labbaik-page'}`}
              >
                <div className="relative shrink-0">
                  <CustomerAvatar name={conv.customerName} seed={conv.customerPhone} size={44} className="rounded-full" />
                  <span className="absolute -bottom-0.5 -left-0.5 bg-labbaik-surface rounded-full p-[3px] ring-1 ring-labbaik-border">{getPlatformIcon(conv.platform)}</span>
                  {listCollapsed && unread && (
                    <span className="hidden lg:flex absolute -top-1 -right-1 min-w-5 h-5 px-1 rounded-full bg-labbaik-blue text-labbaik-on-accent text-[11px] font-black items-center justify-center tabular-nums ring-2 ring-labbaik-surface">{Number(conv.unreadCount) > 99 ? '99+' : conv.unreadCount}</span>
                  )}
                </div>

                <div className={`flex-1 min-w-0 ${listCollapsed ? 'lg:hidden' : ''}`}>
                  <div className="flex items-center justify-between gap-2">
                    <h4 className={`text-sm truncate ${unread ? 'font-black text-neutral-900 dark:text-white' : 'font-bold text-neutral-800 dark:text-neutral-100'}`}>
                      {conv.customerName || <span dir="ltr" className="tabular-nums">{conv.customerPhone}</span>}
                    </h4>
                    <time
                      dateTime={conv.lastMessageAt}
                      title={safeFormatDate(conv.lastMessageAt, 'dd/MM/yyyy HH:mm')}
                      className={`text-[11px] shrink-0 tabular-nums ${unread ? 'text-labbaik-blue dark:text-purple-300 font-black' : 'text-labbaik-text-muted font-bold'}`}
                    >
                      {formatRelativeTime(conv.lastMessageAt, now)}
                    </time>
                  </div>

                  <div className="flex items-center justify-between gap-2 mt-0.5">
                    <p className={`text-xs truncate flex items-center gap-1 ${unread ? 'text-neutral-800 dark:text-neutral-100 font-bold' : 'text-labbaik-text-muted font-medium'}`}>
                      {lastFromMe && <span className={`shrink-0 ${lastMsg?.metadata?.status === 'read' ? 'text-sky-600 dark:text-sky-400' : lastMsg?.metadata?.status === 'failed' ? 'text-red-600 dark:text-red-400' : ''}`}>{lastMsg?.metadata?.status === 'failed' ? <AlertTriangle size={13} /> : ['delivered', 'read'].includes(lastMsg?.metadata?.status) ? <CheckCheck size={14} /> : <Check size={13} />}</span>}
                      <span className="truncate">{conv.lastMessage || '—'}</span>
                    </p>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {normalizeStatus(conv, now) === 'pending' && <span className={`h-5 px-1.5 rounded-md text-[11px] font-bold leading-5 ${STATUS_META.pending.chip}`}>معلّقة</span>}
                      {normalizeStatus(conv, now) === 'snoozed' && <span title={`مؤجلة حتى ${formatSnoozeUntil(conv.snoozedUntil)}`} className={`inline-flex items-center gap-0.5 h-5 px-1.5 rounded-md text-[11px] font-bold tabular-nums ${STATUS_META.snoozed.chip}`}><Clock size={11} />{formatSnoozeUntil(conv.snoozedUntil)}</span>}
                      {waiting && statusView !== 'closed' && (
                        <span
                          title={`العميل ينتظر الرد ${formatRelativeTime(lastMsg?.timestamp || conv.lastMessageAt, now)}`}
                          className="inline-flex items-center gap-0.5 h-5 px-1.5 rounded-md bg-amber-500/15 text-amber-800 dark:text-amber-300 text-[11px] font-black tabular-nums"
                        >
                          <Clock size={11} />
                          {formatWait(lastMsg?.timestamp || conv.lastMessageAt, now)}
                        </span>
                      )}
                      {conv.agentId && (
                        <span title={conv.agentId === me ? 'أنت تتابع هذه المحادثة' : `يتابعها ${conv.agentName || 'عضو آخر'}`}
                          className={`inline-flex items-center gap-0.5 h-5 max-w-24 px-1.5 rounded-md text-[11px] font-bold ${conv.agentId === me ? 'bg-labbaik-blue/12 text-labbaik-blue dark:text-purple-200' : 'bg-sky-500/12 text-sky-800 dark:text-sky-300'}`}>
                          <UserRound size={11} className="shrink-0" /><span className="truncate">{conv.agentId === me ? 'أنت' : conv.agentName}</span>
                        </span>
                      )}
                      {conv.blockedAt && <span title="العميل محظور" className="inline-flex items-center gap-0.5 h-5 px-1.5 rounded-md bg-red-500/15 text-red-800 dark:text-red-300 text-[11px] font-black"><Ban size={11} /> محظور</span>}
                      {(() => {
                        const r = RATINGS.find((item) => item.id === conv.rating);
                        return r
                          ? <span title={`تقييم العميل: ${r.label}`} className={`inline-flex items-center h-5 px-1.5 rounded-md text-[11px] font-black ${r.cls}`}>{r.emoji} {r.label}</span>
                          : conv.lastSentiment === 'negative' && <span title="عميل منزعج" className="text-red-600 dark:text-red-400"><Frown size={14} /></span>;
                      })()}
                      {conv.aiEnabled === false && <span title="الرد الآلي متوقف" className="text-amber-600 dark:text-amber-400"><Bot size={14} /></span>}
                      {unread && <span className="min-w-5 h-5 px-1.5 rounded-full bg-labbaik-blue text-labbaik-on-accent text-[11px] font-black flex items-center justify-center tabular-nums">{Number(conv.unreadCount) > 99 ? '99+' : conv.unreadCount}</span>}
                    </div>
                  </div>

                  {(() => {
                    // Who the customer is, at a glance: branch → primary category → one tag → "+N" for the rest.
                    const cats = conv.customerCategories || [];
                    const ctags = conv.customerTags || [];
                    const shownCat = cats[0];
                    const shownTag = ctags[0];
                    const hidden = Math.max(0, cats.length - 1) + Math.max(0, ctags.length - 1);
                    const hiddenNames = [...cats.slice(1).map((c) => c.name), ...ctags.slice(1).map((t) => `#${t.name}`)].join('، ');
                    const hasRow = stores.length > 1 || shownCat || shownTag || (conv.tags?.length || 0) > 0;
                    if (!hasRow) return null;
                    return (
                      <div className="flex items-center gap-1 mt-1.5 overflow-hidden">
                        {stores.length > 1 && (
                          <span className="inline-flex items-center gap-1 h-5 px-1.5 rounded bg-labbaik-page text-[11px] font-bold text-labbaik-text-muted shrink-0 max-w-28 truncate" title={`الفرع: ${getStoreName(conv.storeId)}`}>
                            <Building2 size={11} className="shrink-0" /><span className="truncate">{getStoreName(conv.storeId)}</span>
                          </span>
                        )}
                        {shownCat && <CustomerLabelChip label={shownCat} kind="category" />}
                        {shownTag && <CustomerLabelChip label={shownTag} kind="tag" />}
                        {hidden > 0 && <span className="text-[11px] font-bold text-labbaik-text-muted shrink-0" title={hiddenNames}>+{hidden}</span>}
                        {conv.tags?.slice(0, 1).map(tag => <span key={tag} title="وسم المحادثة" className={`h-5 px-1.5 rounded text-[11px] font-bold leading-5 shrink-0 ${getTagColor(tag)}`}>{formatTag(tag)}</span>)}
                      </div>
                    );
                  })()}
                </div>
              </button>
            );
          })}
          {nextCursor && listError !== 'first' && (
            <div ref={listSentinelRef} className="flex flex-col items-center gap-2 px-4 py-4">
              {listError === 'more' ? (
                <>
                  <p className="text-xs font-bold text-labbaik-text-muted">تعذر تحميل المزيد.</p>
                  <button type="button" onClick={() => void loadMore()} className="h-8 px-3 rounded-lg border border-labbaik-border text-xs font-bold text-neutral-800 dark:text-neutral-100 hover:border-labbaik-blue/40 cursor-pointer">إعادة المحاولة</button>
                </>
              ) : loadingMore ? (
                <span className="flex items-center gap-2 text-xs font-bold text-labbaik-text-muted"><Loader2 size={14} className="animate-spin" /> جاري تحميل المزيد...</span>
              ) : (
                <button type="button" onClick={() => void loadMore()} className="h-8 px-3 rounded-lg text-xs font-bold text-labbaik-text-muted hover:text-labbaik-blue hover:bg-labbaik-blue/10 cursor-pointer">تحميل المزيد</button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Chat pane */}
      <div className={`${!showMobileList ? 'flex' : 'hidden'} lg:flex flex-1 min-w-0 flex-col bg-labbaik-chat @container`}>
        {selectedChat ? (
          <>
            <div className="min-h-16 px-4 lg:px-6 py-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-labbaik-border bg-labbaik-surface">
              {/* The name and labels keep a usable width; the actions drop to their own line before squeezing them */}
              <div className="flex items-center gap-3 min-w-0 flex-1 basis-64">
                <button type="button" onClick={() => setShowMobileList(true)} aria-label="العودة إلى المحادثات" className="lg:hidden grid h-10 w-10 place-items-center rounded-lg text-labbaik-text-muted hover:text-neutral-900 dark:hover:text-white cursor-pointer"><ChevronRight size={22} /></button>
                <CustomerAvatar name={selectedChat.customerName} seed={selectedChat.customerPhone} size={42} className="rounded-full" />
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2 min-w-0">
                    <h3 className="font-black text-sm text-neutral-900 dark:text-white truncate">{selectedChat.customerName || <span dir="ltr" className="tabular-nums">{selectedChat.customerPhone}</span>}</h3>
                    {selectedChat.customerName && <span className="hidden sm:inline text-xs font-bold text-labbaik-text-muted tabular-nums" dir="ltr">{selectedChat.customerPhone}</span>}
                  </div>
                  <div className="flex items-center gap-1 flex-wrap">
                    {/* Customer profile: branch, categories, tags. Clicking opens the profile to change them. */}
                    {stores.length > 1 && (
                      <span className="inline-flex items-center gap-1 h-6 px-2 rounded-md bg-labbaik-page text-xs font-bold text-labbaik-text-muted" title="فرع العميل">
                        <Building2 size={12} />{getStoreName(selectedChat.storeId)}
                      </span>
                    )}
                    {selectedChat.customerId ? (
                      <button
                        type="button"
                        onClick={() => setShowProfile(true)}
                        title="فئات العميل وتاقاته، اضغط للتعديل"
                        className="inline-flex items-center gap-1 flex-wrap rounded-md p-0.5 -m-0.5 hover:bg-labbaik-blue/10 transition-colors cursor-pointer"
                      >
                        {(selectedChat.customerCategories || []).map((c) => <CustomerLabelChip key={c.id} label={c} kind="category" size="md" />)}
                        {(selectedChat.customerTags || []).map((t) => <CustomerLabelChip key={t.id} label={t} kind="tag" size="md" />)}
                        {!(selectedChat.customerCategories?.length || selectedChat.customerTags?.length) && (
                          <span className="inline-flex items-center gap-1 h-6 px-1.5 text-xs font-bold text-labbaik-text-muted"><FolderOpen size={12} /> تصنيف العميل</span>
                        )}
                      </button>
                    ) : null}
                    <span className="mx-0.5 h-4 w-px bg-labbaik-border" aria-hidden="true" />
                    {selectedChat.tags?.map(tag => (<span key={tag} title="وسم المحادثة" className={`h-6 px-1.5 rounded text-[11px] font-bold leading-6 ${getTagColor(tag)}`}>{formatTag(tag)}</span>))}
                    <button type="button" onClick={() => setShowTagEditor(true)} aria-label="وسوم المحادثة" title="وسوم المحادثة" className="inline-flex items-center gap-1 h-6 px-1.5 rounded text-[11px] font-bold text-labbaik-text-muted hover:text-labbaik-blue hover:bg-labbaik-blue/10 transition-colors cursor-pointer">
                      <Plus size={12} />{!selectedChat.tags?.length && 'وسم المحادثة'}
                    </button>
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0 ms-auto">
                {selectedChat.agentId === me ? (
                  <button type="button" onClick={() => void setAgent(false)} disabled={agentBusy} title="ترك المحادثة لأي عضو في الفريق"
                    className="inline-flex items-center gap-1.5 h-10 px-3 rounded-lg border border-labbaik-blue/30 bg-labbaik-blue/10 text-xs font-black text-labbaik-blue dark:text-purple-200 hover:bg-labbaik-blue/15 disabled:opacity-50 cursor-pointer">
                    {agentBusy ? <Loader2 size={16} className="animate-spin" /> : <UserCheck size={16} />}
                    <span className="hidden @5xl:inline">تتابعها أنت · ترك</span>
                  </button>
                ) : (
                  <button type="button" onClick={() => void setAgent(true)} disabled={agentBusy}
                    title={selectedChat.agentId ? `يتابعها ${selectedChat.agentName || 'عضو آخر'}. استلمها لتتابعها أنت.` : 'استلم المحادثة ليعرف الفريق أنك تتابعها'}
                    className={`inline-flex items-center gap-1.5 h-10 px-3 rounded-lg border text-xs font-black transition-colors disabled:opacity-50 cursor-pointer ${selectedChat.agentId ? 'border-sky-500/30 bg-sky-500/10 text-sky-800 dark:text-sky-300 hover:bg-sky-500/15' : 'border-labbaik-border text-neutral-700 dark:text-neutral-200 hover:border-labbaik-blue/40 hover:text-labbaik-blue'}`}>
                    {agentBusy ? <Loader2 size={16} className="animate-spin" /> : <UserRound size={16} />}
                    <span className="hidden @5xl:inline">{selectedChat.agentId ? `يتابعها ${selectedChat.agentName || 'عضو آخر'} · استلام` : 'استلام المحادثة'}</span>
                  </button>
                )}
                {selectedChat.platform === 'whatsapp' && <AppCustomerButton phone={selectedChat.customerPhone} />}
                <StatusMenu status={normalizeStatus(selectedChat, now)} snoozedUntil={selectedChat.snoozedUntil} busy={statusBusy} onChange={(next, until) => void changeStatus(next, until)} />
                <button
                  type="button"
                  onClick={toggleAi}
                  aria-pressed={aiOn}
                  title={aiOn ? 'إيقاف الرد الآلي لهذه المحادثة' : 'تشغيل الرد الآلي لهذه المحادثة'}
                  className={`inline-flex items-center gap-2 h-10 px-3 rounded-lg border text-xs font-black transition-colors cursor-pointer ${aiOn ? 'bg-labbaik-blue/10 border-labbaik-blue/30 text-labbaik-blue dark:text-purple-200' : 'bg-red-500/10 border-red-500/30 text-red-700 dark:text-red-300'}`}
                >
                  <span className={`h-2 w-2 rounded-full ${aiOn ? 'bg-labbaik-blue dark:bg-purple-300' : 'bg-red-500'}`} />
                  <span className="hidden @5xl:inline">{aiOn ? 'الرد الآلي يعمل' : 'الرد الآلي متوقف'}</span>
                </button>
                {selectedChat.platform === 'whatsapp' && (
                  <button
                    type="button"
                    onClick={() => void toggleBlock()}
                    disabled={blockBusy}
                    aria-pressed={Boolean(selectedChat.blockedAt)}
                    title={selectedChat.blockedAt ? 'إلغاء حظر العميل' : 'حظر العميل: تتجاهل المنصة رسائله ولا تصله الحملات'}
                    className={`inline-flex items-center gap-1.5 h-10 px-3 rounded-lg border text-xs font-black transition-colors cursor-pointer disabled:opacity-50 ${selectedChat.blockedAt ? 'bg-red-500 border-red-500 text-white hover:bg-red-600' : 'border-labbaik-border text-neutral-600 dark:text-neutral-300 hover:text-red-600 hover:border-red-500/40 hover:bg-red-500/10'}`}
                  >
                    {blockBusy ? <Loader2 size={16} className="animate-spin" /> : <Ban size={16} />}
                    <span className="hidden @5xl:inline">{selectedChat.blockedAt ? 'محظور · إلغاء' : 'حظر'}</span>
                  </button>
                )}
                {selectedChat.customerId && (
                  <button
                    type="button"
                    onClick={() => setShowProfile(!showProfile)}
                    aria-label="ملف العميل"
                    aria-pressed={showProfile}
                    title="ملف العميل"
                    className={`grid h-10 w-10 place-items-center rounded-lg border transition-colors cursor-pointer ${showProfile ? 'border-labbaik-blue bg-labbaik-blue text-labbaik-on-accent' : 'border-labbaik-border text-neutral-600 dark:text-neutral-300 hover:text-labbaik-blue hover:border-labbaik-blue/40'}`}
                  >
                    <Contact size={18} />
                  </button>
                )}
              </div>
            </div>
            <div
              ref={messagesScrollRef}
              onScroll={(e) => { if (e.currentTarget.scrollTop < 120) void loadOlderRef.current(); }}
              aria-busy={messagesLoading || loadingOlder}
              className="flex-1 overflow-y-auto px-4 lg:px-8 py-6 space-y-2.5 custom-scrollbar"
            >
              {hasOlderMessages && (
                <div className="flex justify-center pb-1">
                  {loadingOlder ? (
                    <span className="flex items-center gap-2 text-xs font-bold text-labbaik-text-muted"><Loader2 size={14} className="animate-spin" /> جاري تحميل الرسائل الأقدم...</span>
                  ) : (
                    <button type="button" onClick={() => void loadOlderMessages()} className="h-8 px-3 rounded-full bg-labbaik-surface text-xs font-bold text-labbaik-text-muted hover:text-labbaik-blue cursor-pointer">تحميل رسائل أقدم</button>
                  )}
                </div>
              )}
              {messagesLoading && (
                <div className="flex justify-center py-10"><Loader2 size={20} className="animate-spin text-labbaik-text-muted" /><span className="sr-only">جاري تحميل الرسائل...</span></div>
              )}
              {messagesError && (
                <div className="py-10 text-center text-sm font-bold text-labbaik-text-muted">تعذر تحميل الرسائل. أعد فتح المحادثة للمحاولة مجددًا.</div>
              )}
              {messages.map((msg, idx) => {
                const day = dayKey(msg.timestamp || now);
                const newDay = Boolean(day) && (idx === 0 || day !== dayKey(messages[idx - 1].timestamp || now));
                const ref = messageRef(msg);
                const quote = quoteOf(msg);
                const mine = msg.from === 'me';
                const replyButton = ref && (
                  <button
                    type="button"
                    onClick={() => setReplyTo(msg)}
                    aria-label="الرد على هذه الرسالة"
                    title="رد"
                    className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-labbaik-text-muted opacity-0 transition-opacity hover:bg-labbaik-surface hover:text-labbaik-blue focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-60 cursor-pointer"
                  >
                    <Reply size={16} />
                  </button>
                );
                return (
                <Fragment key={msg._id || `live-${msg.timestamp}-${idx}`}>
                {newDay && (
                  <div className="sticky top-0 z-10 flex justify-center py-1 pointer-events-none">
                    <span className="rounded-lg bg-labbaik-surface/95 px-3 py-1 text-[11px] font-bold text-labbaik-text-muted shadow-[0_1px_2px_rgba(15,10,30,0.08)]">{dayLabel(msg.timestamp || now)}</span>
                  </div>
                )}
                {msg.type === 'reaction' ? (
                  <div key={msg._id || `live-${msg.timestamp}-${idx}`} className="flex justify-start">
                    <span className="inline-flex items-center gap-1.5 h-7 px-3 rounded-full bg-labbaik-surface text-xs font-bold text-labbaik-text-muted">
                      {msg.text}
                      <span className="tabular-nums font-medium">{safeFormatDate(msg.timestamp || Date.now(), 'HH:mm')}</span>
                    </span>
                  </div>
                ) : msg.type === 'system_error' ? (
                  <div key={msg._id || `live-${msg.timestamp}-${idx}`} className="flex justify-center py-1">
                    <div role="alert" className="max-w-[90%] rounded-xl border border-red-500/30 bg-red-50 dark:bg-red-500/10 px-4 py-3 text-red-800 dark:text-red-200">
                      <div className="flex items-start gap-2.5">
                        <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                        <div className="space-y-0.5 text-right">
                          <p className="text-xs font-black">تنبيه إرسال واتساب</p>
                          <p className="text-xs font-medium leading-6">{msg.text}</p>
                          {canResend(idx) && (() => {
                            const key = msg._id || `live-${msg.timestamp}-${idx}`;
                            const busy = resendingId === key;
                            return (
                              <button
                                type="button"
                                disabled={!!resendingId}
                                onClick={() => void resendFailed(msg, key)}
                                className="mt-1.5 inline-flex items-center gap-1.5 h-7 px-3 rounded-full border border-red-500/40 text-xs font-bold hover:bg-red-100 dark:hover:bg-red-500/20 disabled:opacity-60 cursor-pointer disabled:cursor-not-allowed"
                              >
                                {busy ? <Loader2 size={13} className="animate-spin" /> : <RotateCcw size={13} />}
                                إعادة الإرسال
                              </button>
                            );
                          })()}
                        </div>
                      </div>
                    </div>
                  </div>
                ) : (
                <div data-msg-ref={ref} className={`group flex items-center gap-1 ${mine ? 'justify-end' : 'justify-start'}`}>
                  {mine && replyButton}
                  <div className={`max-w-[85%] lg:max-w-[65%] px-3.5 py-2.5 rounded-2xl transition-shadow ${mine ? 'bg-labbaik-blue text-labbaik-on-accent rounded-tl-sm' : 'bg-labbaik-surface text-neutral-900 dark:text-white rounded-tr-sm'} ${highlightRef && highlightRef === ref ? 'ring-4 ring-amber-400/70' : ''}`}>
                    {quote && (
                      <button
                        type="button"
                        onClick={() => jumpToMessage(quote.ref)}
                        title="الذهاب إلى الرسالة"
                        className={`mb-1.5 block w-full min-w-40 rounded-lg border-s-[3px] px-2.5 py-1.5 text-start cursor-pointer ${mine ? 'bg-white/15 border-white/70 hover:bg-white/20' : 'bg-labbaik-page border-labbaik-blue hover:bg-labbaik-blue/10 dark:border-purple-300'}`}
                      >
                        <span className={`block text-[11px] font-black ${mine ? '' : 'text-labbaik-blue dark:text-purple-300'}`}>{quote.who}</span>
                        <span className={`block text-xs line-clamp-2 ${mine ? 'opacity-85' : 'text-labbaik-text-muted'}`} dir="auto">{quote.text}</span>
                      </button>
                    )}
                    {!isAttachmentPlaceholder(msg) && (
                      <div className="flex justify-between items-start gap-3">
                        <p className="text-sm leading-relaxed whitespace-pre-wrap break-words">{msg.text}</p>
                        {msg.from !== 'me' && getSentimentIcon(msg.sentiment)}
                      </div>
                    )}
                    <MessageExtras msg={msg} />
                    <div className={`flex items-center gap-2 mt-1 ${msg.from === 'me' ? 'justify-end text-white/80' : 'justify-start text-labbaik-text-muted'}`}>
                      {msg.from === 'me' && msg.agentName && <span className="text-[11px] font-bold truncate max-w-32" title="كتبها">{msg.agentId === me ? 'أنت' : msg.agentName}</span>}
                      <span className="text-[11px] font-bold tabular-nums">{safeFormatDate(msg.timestamp || Date.now(), 'HH:mm')}</span>
                      {renderMessageStatus(msg)}
                    </div>
                  </div>
                  {!mine && replyButton}
                </div>
                )}
                </Fragment>
                );
              })}
            </div>
            <div className="px-4 lg:px-6 py-3 border-t border-labbaik-border bg-labbaik-surface">
              {selectedChat.blockedAt ? (
                <div className="flex items-center justify-between gap-3 rounded-xl border border-red-500/30 bg-red-50 dark:bg-red-500/10 px-4 py-3 text-sm text-red-800 dark:text-red-200">
                  <span className="flex items-center gap-2 font-bold"><Ban size={16} /> هذا العميل محظور: رسائله تُتجاهل ولا يمكن مراسلته.</span>
                  <button type="button" onClick={() => void toggleBlock()} disabled={blockBusy} className="shrink-0 text-xs font-black underline cursor-pointer disabled:opacity-50">إلغاء الحظر</button>
                </div>
              ) : (
                <>
                  {replyWindowClosed && (
                    <div className="mb-2 flex items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-50 dark:bg-amber-500/10 px-4 py-2.5 text-sm text-amber-900 dark:text-amber-200">
                      <span className="flex items-center gap-2 font-bold"><AlertTriangle size={16} className="shrink-0" /> نافذة الـ24 ساعة مُغلقة: لا يمكن إرسال رسالة حرة حتى يراسلك العميل، أرسل له قالبًا.</span>
                      <button type="button" onClick={() => navigate(`/dashboard/whatsapp-templates?to=${encodeURIComponent(selectedChat.customerPhone)}`)}
                        className="shrink-0 h-8 px-3 rounded-lg border border-amber-600/40 text-xs font-black hover:bg-amber-500/15 cursor-pointer">أرسل قالبًا</button>
                    </div>
                  )}
                  <Composer
                    key={selectedChat._id}
                    disabled={replyWindowClosed}
                    onSend={(text) => sendText(text)}
                    onSendFile={selectedChat.platform === 'whatsapp' ? sendFile : undefined}
                    replyTo={replyTo ? { who: authorOf(replyTo.from, replyTo.agentName, replyTo.agentId), text: quoteText(replyTo.type, replyTo.text || '') } : null}
                    onCancelReply={() => setReplyTo(null)}
                  />
                </>
              )}
            </div>
          </>
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center p-10 text-center">
            <Inbox size={44} strokeWidth={1.5} className="text-labbaik-text-muted mb-3" />
            <p className="text-sm font-bold text-labbaik-text-muted">اختر محادثة من القائمة</p>
          </div>
        )}
      </div>

      {takeover && <TakeoverDialog mode={takeover.mode} agentName={takeover.agentName} since={takeover.since} now={now} onAnswer={answerTakeover} />}

      {selectedChat && showProfile && selectedChat.customerId && (
        <CustomerProfile
          customerId={selectedChat.customerId}
          onClose={() => setShowProfile(false)}
          onUpdated={() => void refreshCustomerLabels()}
          onTransferred={handleCustomerTransferred}
        />
      )}

      {showTagEditor && (
        <div className="fixed inset-0 z-[999] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="tag-editor-title" onKeyDown={(e) => { if (e.key === 'Escape') setShowTagEditor(false); }}>
          <div className="absolute inset-0 bg-black/50" onClick={() => setShowTagEditor(false)} />
          <div className="relative bg-labbaik-surface border border-labbaik-border p-6 rounded-2xl shadow-[0_24px_48px_-16px_rgba(15,10,30,0.45)] w-full max-w-lg animate-slide-up space-y-6">
            <div className="flex justify-between items-start gap-4">
              <div>
                <h4 id="tag-editor-title" className="text-lg font-black text-neutral-900 dark:text-white">وسوم المحادثة</h4>
                <p className="text-labbaik-text-muted text-sm mt-1">اختر وسمًا لتفعيله أو إلغائه، أو أنشئ وسمًا جديدًا.</p>
              </div>
              <button type="button" onClick={() => setShowTagEditor(false)} aria-label="إغلاق" className="grid h-9 w-9 place-items-center rounded-lg text-labbaik-text-muted hover:text-neutral-900 dark:hover:text-white hover:bg-labbaik-page transition-colors cursor-pointer"><CloseIcon size={20} /></button>
            </div>
            <form onSubmit={handleAddNewTag} className="space-y-2">
              <label htmlFor="new-tag" className="text-sm font-bold text-neutral-700 dark:text-neutral-200">وسم جديد</label>
              <div className="relative group">
                <Hash className="absolute right-3.5 top-1/2 -translate-y-1/2 text-labbaik-text-muted group-focus-within:text-labbaik-blue transition-colors" size={16} />
                <input id="new-tag" autoFocus type="text" value={newTagInput} onChange={(e) => setNewTagInput(e.target.value)} placeholder="اكتب اسم الوسم ثم اضغط Enter" className="w-full h-11 bg-labbaik-page border border-labbaik-border rounded-lg pr-10 pl-4 text-sm text-neutral-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-labbaik-blue/40 focus:border-labbaik-blue transition-colors font-medium placeholder:text-labbaik-text-muted" />
              </div>
            </form>
            <div className="space-y-2">
              <span className="text-sm font-bold text-neutral-700 dark:text-neutral-200">الوسوم المتوفرة</span>
              <div className="flex flex-wrap gap-2 max-h-64 overflow-y-auto custom-scrollbar">
                {allTags.map(tag => {
                  const active = Boolean(selectedChat?.tags?.includes(tag));
                  return (
                    <button type="button" key={tag} onClick={() => handleToggleTag(tag)} aria-pressed={active} className={`inline-flex items-center gap-1.5 h-9 px-3 rounded-lg border text-sm font-bold transition-colors cursor-pointer ${active ? 'border-labbaik-blue bg-labbaik-blue text-labbaik-on-accent' : 'border-labbaik-border text-neutral-700 dark:text-neutral-200 hover:border-labbaik-blue/40'}`}>
                      {active && <Check size={14} />} {formatTag(tag)}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

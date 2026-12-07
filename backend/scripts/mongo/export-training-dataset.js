// =====================================================================================================
// Exports the inbox conversations (labbaik_chats.conversations) as an ANONYMIZED training dataset for the
// AI agent: what customers asked and how the team answered. Reads only; changes nothing in the database.
//
// What leaves the database:
//   - the message text of customers, the team, and (optionally) the bot/flows, in order, with its role
//   - per conversation: platform, branch (storeId), status, rating, month it started
//   - a random, one-way conversation id and agent id (a new random salt each run, so nothing maps back)
//
// What NEVER leaves the database:
//   - customer phone (customerPhone, and messages.from, which holds the phone), customerId, customerName
//   - message metadata (WhatsApp ids, business numbers, shared contacts, locations), attachments, file names
//   - team member names and ids (closures, closedBy, agentName)
//   - system errors, reactions, rating requests and rating taps
//   - campaign / broadcast messages (type 'template'): they are marketing, not answers to the customer
// And inside the text itself these are replaced with tags:
//   phone numbers → [جوال]   national/iqama ids → [هوية]   card numbers → [بطاقة]   IBAN → [آيبان]
//   other long numbers (orders, tracking, 7+ digits) → [رقم]   e-mails → [بريد]   links → [رابط]
//   the customer's own name (as saved on the conversation) → [اسم_العميل]   team member names → [الموظف]
//
// Output files (in OUT_DIR, default /tmp/labbaik-export):
//   conversations.jsonl  one conversation per line: { id, platform, store, status, rating, month, messages:[{role,text,type,at}] }
//   chat_format.jsonl    the same as {"messages":[{"role":"user"|"assistant","content":...}]} (team replies only), the
//                        format most fine-tuning / RAG tools accept directly
//   pairs.csv            one row per (customer message → team reply) pair, UTF-8 with BOM so Excel shows Arabic
//   summary.json         counts: conversations, messages per role, every redaction made
//
// Run (on the server; the database is only reachable inside Docker):
//   docker cp backend/scripts/mongo/export-training-dataset.js labbaik-mongodb:/tmp/export.js
//   MURL=$(docker exec labbaik-backend printenv MONGO_URL | sed 's/@mongodb:/@localhost:/')
//   # Trial on 2,000 conversations first, and read the output:
//   docker exec labbaik-mongodb mongosh "$MURL" --quiet --eval "var LIMIT=2000" --file /tmp/export.js
//   # Full export (OFF-PEAK; reads every conversation):
//   docker exec labbaik-mongodb mongosh "$MURL" --quiet --file /tmp/export.js
//   docker cp labbaik-mongodb:/tmp/labbaik-export ./labbaik-export && docker exec labbaik-mongodb rm -rf /tmp/labbaik-export
//
// Options (--eval "var NAME=value; ..."):
//   LIMIT=n              stop after n conversations (trial runs)
//   SINCE='2025-01-01'   only conversations with activity on/after this date
//   STORE='<storeId>'    only one branch
//   INCLUDE_BOT=false    leave automatic flow/AI messages out of conversations.jsonl (they never go to pairs/chat)
//   LEGACY_AS_AGENT=false  team messages older than the isManual field can't be told apart from bot ones; by default
//                        they count as team replies. Set false to keep only messages known to be typed by the team.
//   MIN_TEAM_REPLIES=1   skip conversations with fewer team replies than this
//   OUT_DIR='/tmp/x'     where to write
//   SAMPLE=3000          a uniform random pick of this many conversations out of all that qualify (reads them all)
// =====================================================================================================

const fs = require('fs');
const crypto = require('crypto');

/* global LIMIT, SINCE, STORE, INCLUDE_BOT, LEGACY_AS_AGENT, MIN_TEAM_REPLIES, OUT_DIR, SAMPLE */
const opts = {
  limit: typeof LIMIT !== 'undefined' ? Number(LIMIT) || 0 : 0,
  since: typeof SINCE !== 'undefined' ? SINCE : null,
  store: typeof STORE !== 'undefined' ? STORE : null,
  includeBot: typeof INCLUDE_BOT !== 'undefined' ? INCLUDE_BOT !== false : true,
  legacyAsAgent: typeof LEGACY_AS_AGENT !== 'undefined' ? LEGACY_AS_AGENT !== false : true,
  minTeamReplies: typeof MIN_TEAM_REPLIES !== 'undefined' ? Number(MIN_TEAM_REPLIES) : 1,
  outDir: typeof OUT_DIR !== 'undefined' ? String(OUT_DIR) : '/tmp/labbaik-export',
  sample: typeof SAMPLE !== 'undefined' ? Number(SAMPLE) || 0 : 0,
};
const BATCH = 500;
const OUT = opts.outDir;

// ---------------------------------------------------------------- redaction

const stats = {
  conversationsRead: 0, conversationsWritten: 0, skippedNoTeamReply: 0, skippedNoCustomer: 0,
  messages: { customer: 0, agent: 0, agent_legacy: 0, bot: 0, campaign: 0, dropped: 0 },
  pairs: 0, redactions: {},
};
const count = (tag) => { stats.redactions[tag] = (stats.redactions[tag] || 0) + 1; return tag; };

const toLatinDigits = (s) => s.replace(/[٠-٩۰-۹]/g, (d) => String(d.charCodeAt(0) & 0xf));

function classifyNumber(raw) {
  let d = raw.replace(/\D/g, '');
  if (!raw.trim().startsWith('+') && d.startsWith('00')) d = d.slice(2);
  if (/^(?:966|0)?5\d{8}$/.test(d)) return count('[جوال]');
  if (d.length === 10 && /^[12]/.test(d)) return count('[هوية]');
  if (d.length >= 13 && d.length <= 19) return count('[بطاقة]');
  if (d.length >= 11 && d.length <= 15) return count('[جوال]'); // international numbers
  return count('[رقم]');
}

// Lets "احمد" match "أحمد/إحمد/آحمد" and "فاطمة" match "فاطمه".
// (ي/ى are NOT folded: that made the name "علي" match the word "على".)
const ARABIC_VARIANTS = { 'ا': '[اأإآ]', 'أ': '[اأإآ]', 'إ': '[اأإآ]', 'آ': '[اأإآ]', 'ة': '[ةه]', 'ه': '[ةه]' };
const escapeName = (s) => [...s].map((c) => ARABIC_VARIANTS[c] || c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('');
// Words in a name that are too common to replace on their own.
const NAME_STOPWORDS = new Set(['على', 'الى', 'إلى', 'الي', 'عليكم', 'السلام', 'اهلا', 'أهلا', 'مرحبا', 'شكرا', 'تمام', 'طيب', 'ابو', 'أبو', 'بن', 'بنت', 'عبد', 'ال', 'آل', 'ام', 'أم', 'الله', 'mr', 'mrs', 'ms', 'dr', 'eng', 'the', 'and',
  'متجر', 'مؤسسة', 'شركة', 'store', 'shop', 'iphone', 'android', 'whatsapp']);

function nameTokens(name) {
  if (!name || typeof name !== 'string') return [];
  const clean = toLatinDigits(name).replace(/[^\p{L}\p{M}\s'-]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const out = new Set();
  if (clean.split(' ').length > 1) out.add(clean);
  for (const t of clean.split(' ')) {
    const bare = t.replace(/^ال/, '');
    if ([...t].length >= 3 && !NAME_STOPWORDS.has(t.toLowerCase()) && !NAME_STOPWORDS.has(bare)) out.add(t);
  }
  return [...out].sort((a, b) => b.length - a.length); // full name before its parts
}

function nameRegex(names) {
  const parts = [...new Set(names.flatMap(nameTokens))];
  if (!parts.length) return null;
  // A name may carry a one-letter Arabic prefix (و/ف/ب/ل) or "يا"; keep the prefix, replace the name.
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(يا ?|[وفبل])?(?:${parts.map(escapeName).join('|')})(?![\\p{L}\\p{M}\\p{N}])`, 'giu');
}

function redact(text, customerRe, agentRe) {
  let s = toLatinDigits(String(text || ''));
  s = s.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, () => count('[بريد]'));
  s = s.replace(/(?:https?:\/\/|www\.)[^\s]+/gi, () => count('[رابط]'));
  s = s.replace(/\bSA\s?\d{2}(?:[\s-]?[0-9A-Z]){18,24}\b/gi, () => count('[آيبان]'));
  // Any run of 7+ digits, allowing spaces/dashes/dots between them (055 123 4567, +966-55-...)
  s = s.replace(/(?:\+|\b00)?\d(?:[\s\-.]?\d){6,}/g, (m) => classifyNumber(m));
  if (customerRe) s = s.replace(customerRe, (m, pre) => (pre || '') + count('[اسم_العميل]'));
  if (agentRe) s = s.replace(agentRe, (m, pre) => (pre || '') + count('[الموظف]'));
  return s.trim();
}

// ---------------------------------------------------------------- message roles

const MEDIA_LABEL = { image: '[صورة]', video: '[فيديو]', audio: '[رسالة_صوتية]', document: '[ملف]', sticker: '[ملصق]' };

function roleOf(m) {
  if (!m || m.from === 'system' || m.type === 'system_error' || m.type === 'reaction') return null;
  if (m.from === 'me') {
    const source = m.metadata && m.metadata.source;
    if (source === 'rating_request') return null;
    if (m.type === 'template') return 'campaign'; // campaign / broadcast templates: never training replies
    if (m.isManual === true) return 'agent';
    if (m.isManual === false || source === 'flow' || source === 'ai_reply') return 'bot';
    return 'agent_legacy';
  }
  if (m.metadata && m.metadata.rating) return null; // the customer's rating tap
  return 'customer';
}

// The text to keep, before redaction; null drops the message.
function rawText(m) {
  if (MEDIA_LABEL[m.type]) {
    // For media the stored text falls back to the file name, which can carry a person's name: keep only a caption.
    const caption = (m.metadata && m.metadata.media && m.metadata.media.caption)
      || (m.attachments && m.attachments[0] && m.attachments[0].caption) || '';
    return caption ? `${MEDIA_LABEL[m.type]} ${caption}` : MEDIA_LABEL[m.type];
  }
  if (m.type === 'location') return '[موقع]';
  if (m.type === 'contacts') return '[جهة_اتصال]';
  if (m.type === 'unsupported') return null;
  const t = String(m.text || '').trim();
  return t || null;
}

// ---------------------------------------------------------------- per conversation

let SALT = crypto.randomBytes(16).toString('hex');
const pseudo = (value) => crypto.createHash('sha256').update(SALT + String(value)).digest('hex').slice(0, 16);

function buildConversation(c) {
  const customerRe = nameRegex([c.customerName]);
  const agentNames = [c.agentName, c.closedByName, c.ratedAgentName, ...(c.closures || []).map((x) => x && x.name),
    ...(c.messages || []).map((m) => m && m.agentName)].filter(Boolean);
  const agentRe = nameRegex(agentNames);
  const start = (c.messages && c.messages[0] && c.messages[0].timestamp) || c.createdAt;
  const t0 = start ? new Date(start).getTime() : null;

  const messages = [];
  for (const m of c.messages || []) {
    let role = roleOf(m);
    if (role === 'agent_legacy') stats.messages.agent_legacy++;
    else if (role) stats.messages[role]++;
    else { stats.messages.dropped++; continue; }
    if (role === 'campaign') continue;
    if (role === 'agent_legacy') role = opts.legacyAsAgent ? 'agent' : 'bot';
    if (role === 'bot' && !opts.includeBot) continue;
    const raw = rawText(m);
    if (raw === null) { stats.messages.dropped++; continue; }
    const text = redact(raw, customerRe, agentRe);
    if (!text) continue;
    const entry = { role, text, type: m.type || 'text' };
    if (t0 && m.timestamp) entry.at = Math.max(0, Math.round((new Date(m.timestamp).getTime() - t0) / 1000)); // seconds since start
    if (role === 'agent' && m.agentId) entry.agent = pseudo('agent:' + m.agentId);
    messages.push(entry);
  }
  return {
    id: pseudo('conv:' + c._id),
    platform: c.platform || null,
    store: c.storeId || null,
    status: c.status || null,
    rating: c.rating || null,
    month: t0 ? new Date(t0).toISOString().slice(0, 7) : null,
    messages,
  };
}

// Consecutive messages of the same side become one turn; bot messages are left out of the training turns.
function turns(conv) {
  const out = [];
  for (const m of conv.messages) {
    if (m.role === 'bot') continue;
    const role = m.role === 'customer' ? 'user' : 'assistant';
    const last = out[out.length - 1];
    if (last && last.role === role) last.content += '\n' + m.text;
    else out.push({ role, content: m.text });
  }
  return out;
}

const csvCell = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// ---------------------------------------------------------------- run

let bufConv = [], bufChat = [], bufPairs = [], reservoir = [], seen = 0, fConv, fChat, fPairs, flush;

function main() {
  const filter = { 'messages.from': 'me' };
  if (opts.since) filter.lastMessageAt = { $gte: new Date(opts.since) };
  if (opts.store) filter.storeId = String(opts.store);
  const projection = {
    customerName: 1, agentName: 1, closedByName: 1, ratedAgentName: 1, 'closures.name': 1,
    platform: 1, storeId: 1, status: 1, rating: 1, createdAt: 1,
    'messages.from': 1, 'messages.text': 1, 'messages.type': 1, 'messages.timestamp': 1, 'messages.isManual': 1,
    'messages.agentId': 1, 'messages.agentName': 1, 'messages.metadata.source': 1, 'messages.metadata.rating': 1,
    'messages.metadata.media.caption': 1, 'messages.attachments.caption': 1,
  };

  fs.mkdirSync(OUT, { recursive: true });
  fConv = fs.openSync(`${OUT}/conversations.jsonl`, 'w');
  fChat = fs.openSync(`${OUT}/chat_format.jsonl`, 'w');
  fPairs = fs.openSync(`${OUT}/pairs.csv`, 'w');
  fs.writeSync(fPairs, '﻿' + ['conversation_id', 'platform', 'store', 'rating', 'customer_message', 'team_reply'].join(',') + '\n');

  const coll = db.getCollection('conversations');
  const total = opts.limit || coll.countDocuments(filter);
  print(`Exporting up to ${total} conversations → ${OUT}`);
  const cursor = coll.find(filter, projection).sort({ _id: 1 }).batchSize(BATCH);
  if (cursor.noCursorTimeout) cursor.noCursorTimeout();

  flush = () => {
    if (bufConv.length) fs.writeSync(fConv, bufConv.join('\n') + '\n');
    if (bufChat.length) fs.writeSync(fChat, bufChat.join('\n') + '\n');
    if (bufPairs.length) fs.writeSync(fPairs, bufPairs.join('\n') + '\n');
    bufConv = []; bufChat = []; bufPairs = [];
  };

  const started = Date.now();
  while (cursor.hasNext()) {
    if (opts.limit && stats.conversationsRead >= opts.limit) break;
    const c = cursor.next();
    stats.conversationsRead++;
    const conv = buildConversation(c);
    const teamReplies = conv.messages.filter((m) => m.role === 'agent').length;
    if (!conv.messages.some((m) => m.role === 'customer')) { stats.skippedNoCustomer++; continue; }
    if (teamReplies < opts.minTeamReplies) { stats.skippedNoTeamReply++; continue; }

    if (opts.sample) { // reservoir sampling: a uniform random pick of `sample` conversations from all that qualify
      seen++;
      if (reservoir.length < opts.sample) reservoir.push(conv);
      else { const j = Math.floor(Math.random() * seen); if (j < opts.sample) reservoir[j] = conv; }
    } else emit(conv);
    if (bufConv.length >= BATCH) flush();
    if (stats.conversationsRead % 20000 === 0) {
      const rate = stats.conversationsRead / ((Date.now() - started) / 1000);
      print(`  ${stats.conversationsRead} / ${total} read, ${opts.sample ? seen + ' qualify' : stats.conversationsWritten + ' written'} (${Math.round(rate)}/s)`);
    }
  }
  for (const conv of reservoir) emit(conv);
  if (opts.sample) stats.qualifying = seen;
  flush();
  [fConv, fChat, fPairs].forEach((f) => fs.closeSync(f));
  finish(started);
}

function emit(conv) {
    stats.conversationsWritten++;
    bufConv.push(JSON.stringify(conv));
    const t = turns(conv);
    while (t.length && t[0].role === 'assistant') t.shift(); // a chat starts with the customer
    const chat = t.slice(); while (chat.length && chat[chat.length - 1].role === 'user') chat.pop(); // and ends with a team reply
    if (chat.length) bufChat.push(JSON.stringify({ messages: chat }));
    for (let i = 0; i + 1 < t.length; i++) {
      if (t[i].role === 'user' && t[i + 1].role === 'assistant') {
        bufPairs.push([conv.id, conv.platform, conv.store, conv.rating, t[i].content, t[i + 1].content].map(csvCell).join(','));
        stats.pairs++;
      }
    }
}

function finish(started) {
  stats.options = opts;
  stats.finishedAt = new Date().toISOString();
  stats.seconds = Math.round((Date.now() - started) / 1000);
  fs.writeFileSync(`${OUT}/summary.json`, JSON.stringify(stats, null, 2));
  print(JSON.stringify(stats, null, 2));
  print(`Done. Files in ${OUT}: conversations.jsonl, chat_format.jsonl, pairs.csv, summary.json`);
}

if (typeof module !== 'undefined' && typeof db === 'undefined') {
  module.exports = { redact, nameRegex, roleOf, rawText, buildConversation, turns, stats, setSalt: (s) => { SALT = s; } };
} else {
  main();
}

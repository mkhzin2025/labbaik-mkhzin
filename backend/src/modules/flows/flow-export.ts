/**
 * Turns a stored flow into data an AI can learn from: what the bot says at each node and where each choice
 * leads (`steps`), and every path a customer can take, written out as user/assistant messages
 * (`conversations`). Pure functions; the walking rules follow flow-engine.ts (edges per option handle,
 * text/buttons/list/link rendering, stop at a question, handoff or end).
 */
import type { FlowEdge, FlowNode } from './flow-engine';

export type ExportLang = 'ar' | 'en' | 'all';
export type TextLang = 'ar' | 'en' | 'mixed' | null;

export interface ExportMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ExportConversation {
  lang: TextLang;
  /** How the path stops: the flow ends, hands off to the team, loops back to a question already asked, or an option leads nowhere. */
  end: 'end' | 'handoff_to_human' | 'loop' | 'unlinked_option';
  messages: ExportMessage[];
}

export interface ExportStep {
  type: string;
  lang: TextLang;
  says: string | null;
  choices?: { id: string; label: string; description?: string; next: string | null }[];
  fallback?: string;
  next?: string | null;
  trigger?: unknown;
  endsWith?: 'handoff_to_human';
}

export interface ExportableFlow {
  nodes: FlowNode[];
  edges: FlowEdge[];
}

/** Paths stop here so a heavily branching flow can't build a response without limit. */
export const MAX_CONVERSATIONS = 5000;
const DEFAULT_OPENING = 'السلام عليكم';

const isQuestion = (node: FlowNode) => node.type === 'buttons' || node.type === 'list';

function outputEdge(edges: FlowEdge[], id: string, handle?: string) {
  return edges.find((edge) => edge.source === id
    && (handle ? edge.sourceHandle === handle : !edge.sourceHandle || edge.sourceHandle === 'out'));
}

export function startNode(flow: ExportableFlow) {
  return (flow.nodes || []).find((node) => node.type === 'start' || node.data?.isStart);
}

/** What the customer sees for a node, as plain text (options numbered, link button and footer spelled out). */
export function botText(node: FlowNode) {
  const data = node.data || {};
  const text = String(data.text || '').trim();
  const parts: string[] = [];
  if (data.media) parts.push(`[${data.media.type}${data.media.filename ? `: ${data.media.filename}` : ''}]`);
  if (text) parts.push(text);
  const options = (data.buttons || []).map((option, index) => `${index + 1}. ${option.label}`);
  if (isQuestion(node) && options.length) parts.push(options.join('\n'));
  if (node.type === 'link') parts.push(`${data.buttonText || 'الرابط'}: ${data.url || ''}`);
  if (data.footer) parts.push(`_${data.footer}_`);
  return parts.join('\n\n');
}

/** Arabic, English, both (each at least a quarter of the letters), or null when there are no letters. */
export function detectLang(text: string): TextLang {
  const arabic = (text.match(/[؀-ۿ]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  const total = arabic + latin;
  if (!total) return null;
  if (arabic / total >= 0.25 && latin / total >= 0.25) return 'mixed';
  return arabic > latin ? 'ar' : 'en';
}

/** Whether something in `lang` belongs in an export for `wanted`; bilingual and language-less items belong to both. */
export function matchesLang(lang: TextLang, wanted: ExportLang) {
  return wanted === 'all' || lang === wanted || lang === 'mixed' || lang === null;
}

export function describeSteps(flow: ExportableFlow): Record<string, ExportStep> {
  const edges = flow.edges || [];
  const steps: Record<string, ExportStep> = {};
  for (const node of flow.nodes || []) {
    const says = node.type === 'start' || node.type === 'end' ? null : botText(node);
    const step: ExportStep = { type: node.type, lang: says ? detectLang(says) : null, says };
    if (isQuestion(node)) {
      step.choices = (node.data?.buttons || []).map((option) => ({
        id: option.id,
        label: option.label,
        ...(option.description ? { description: option.description } : {}),
        next: outputEdge(edges, node.id, option.id)?.target || null,
      }));
      const fallback = outputEdge(edges, node.id, 'fallback');
      if (fallback) step.fallback = fallback.target;
    } else if (node.type !== 'handoff' && node.type !== 'end') {
      step.next = outputEdge(edges, node.id)?.target || null;
    }
    if (node.type === 'start') step.trigger = node.data?.trigger || { type: 'new_conversation' };
    if (node.type === 'handoff') step.endsWith = 'handoff_to_human';
    steps[node.id] = step;
  }
  return steps;
}

/**
 * Every customer path from the start node. A path stops when it would ask a question it already asked
 * (e.g. "back to main menu"), so loops end instead of repeating. The opening customer message is the first
 * keyword for keyword flows, otherwise a greeting, since those flows start on any first message.
 */
export function describeConversations(flow: ExportableFlow) {
  const edges = flow.edges || [];
  const byId = new Map((flow.nodes || []).map((node) => [node.id, node]));
  const start = startNode(flow);
  const conversations: ExportConversation[] = [];
  let truncated = false;
  if (!start) return { conversations, truncated };

  // Bot messages from `id` until it waits for a reply or the flow stops (the engine's runFrom).
  const run = (id: string) => {
    const said: string[] = [];
    const seen = new Set<string>();
    let node = byId.get(id);
    while (node) {
      if (node.type === 'end') return { said, wait: null, end: 'end' as const };
      if (node.type !== 'start') said.push(botText(node));
      if (node.type === 'handoff') return { said, wait: null, end: 'handoff_to_human' as const };
      if (isQuestion(node)) return { said, wait: node, end: null };
      if (seen.has(node.id)) return { said, wait: null, end: 'loop' as const };
      seen.add(node.id);
      node = byId.get(outputEdge(edges, node.id)?.target || '');
    }
    return { said, wait: null, end: 'end' as const };
  };

  const finish = (end: ExportConversation['end'], messages: ExportMessage[]) => {
    // The first bot message is usually the bilingual greeting/language choice; judge by what follows it.
    const later = messages.slice(2).map((message) => message.content).join('\n');
    conversations.push({ lang: detectLang(later) ?? detectLang(messages.map((m) => m.content).join('\n')), end, messages });
  };

  const walk = (fromId: string, messages: ExportMessage[], asked: Set<string>) => {
    if (conversations.length >= MAX_CONVERSATIONS) {
      truncated = true;
      return;
    }
    const { said, wait, end } = run(fromId);
    const withBot = said.length ? [...messages, { role: 'assistant' as const, content: said.join('\n\n') }] : messages;
    if (!wait) return finish(end || 'end', withBot);
    if (asked.has(wait.id)) return finish('loop', withBot);
    const nextAsked = new Set(asked).add(wait.id);
    for (const option of wait.data?.buttons || []) {
      const reply = [...withBot, { role: 'user' as const, content: option.label }];
      const target = outputEdge(edges, wait.id, option.id)?.target;
      if (target) walk(target, reply, nextAsked);
      else finish('unlinked_option', reply);
    }
  };

  const trigger = start.data?.trigger;
  const opening = trigger?.type === 'keyword' ? trigger.keywords?.find((keyword) => keyword.trim()) || DEFAULT_OPENING : DEFAULT_OPENING;
  walk(start.id, [{ role: 'user', content: opening }], new Set());
  return { conversations, truncated };
}

/** The whole export for one flow, narrowed to one language when asked (bilingual parts are kept in both). */
export function exportFlow(flow: ExportableFlow, lang: ExportLang = 'all') {
  const nodes = (flow.nodes || []).map(({ id, type, data }) => ({ id, type, data }));
  const edges = (flow.edges || []).map(({ source, target, sourceHandle }) => ({ source, target, sourceHandle: sourceHandle || null }));
  const allSteps = describeSteps(flow);
  const { conversations, truncated } = describeConversations(flow);
  const keptIds = new Set(Object.keys(allSteps).filter((id) => matchesLang(allSteps[id].lang, lang)));
  return {
    startNode: startNode(flow)?.id || null,
    trigger: startNode(flow)?.data?.trigger || { type: 'new_conversation' },
    nodes: nodes.filter((node) => keptIds.has(node.id)),
    edges: edges.filter((edge) => keptIds.has(edge.source) && keptIds.has(edge.target)),
    steps: Object.fromEntries(Object.entries(allSteps).filter(([id]) => keptIds.has(id))),
    conversations: conversations.filter((conversation) => matchesLang(conversation.lang, lang)),
    truncated,
  };
}

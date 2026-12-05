import { NotFoundException, UnauthorizedException, BadRequestException, HttpException } from '@nestjs/common';
import { detectLang, exportFlow } from './flow-export';
import type { FlowGraph } from './flow-engine';
import { FlowExportController, RATE_LIMIT } from './flow-export.controller';

// start → language choice → (ar main | en main); ar main → handoff or back to the language choice.
const graph: FlowGraph = {
  nodes: [
    { id: 'start', type: 'start', data: { trigger: { type: 'new_conversation' } } },
    { id: 'lang', type: 'buttons', data: { text: 'اختر اللغة\nChoose your language', buttons: [{ id: 'lang-ar', label: 'العربية' }, { id: 'lang-en', label: 'English' }] } },
    { id: 'ar-main', type: 'buttons', data: { text: 'حياك الله، كيف نخدمك؟', buttons: [{ id: 'ar-cs', label: 'خدمة العملاء' }, { id: 'ar-back', label: 'القائمة الرئيسية' }, { id: 'ar-x', label: 'غير مربوط' }] } },
    { id: 'ar-cs', type: 'handoff', data: { text: 'تم تحويلك لفريق خدمة العملاء' } },
    { id: 'en-main', type: 'message', data: { text: 'Welcome to our store' } },
    { id: 'en-end', type: 'end', data: {} },
  ],
  edges: [
    { source: 'start', target: 'lang' },
    { source: 'lang', target: 'ar-main', sourceHandle: 'lang-ar' },
    { source: 'lang', target: 'en-main', sourceHandle: 'lang-en' },
    { source: 'ar-main', target: 'ar-cs', sourceHandle: 'ar-cs' },
    { source: 'ar-main', target: 'lang', sourceHandle: 'ar-back' },
    { source: 'en-main', target: 'en-end' },
  ],
};

describe('flow export', () => {
  it('detects the language of a text', () => {
    expect(detectLang('مرحبا بك')).toBe('ar');
    expect(detectLang('Welcome')).toBe('en');
    expect(detectLang('مرحبا Welcome')).toBe('mixed');
    expect(detectLang('🎉 123')).toBeNull();
  });

  it('walks every customer path as user/assistant messages', () => {
    const { conversations, steps, truncated } = exportFlow(graph);
    expect(truncated).toBe(false);
    expect(conversations.map((c) => c.end).sort()).toEqual(['end', 'handoff_to_human', 'loop', 'unlinked_option']);

    const handoff = conversations.find((c) => c.end === 'handoff_to_human')!;
    expect(handoff.lang).toBe('ar');
    expect(handoff.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
    expect(handoff.messages[1].content).toContain('1. العربية\n2. English');
    expect(handoff.messages[5].content).toBe('تم تحويلك لفريق خدمة العملاء');

    expect(steps.lang.choices).toEqual([
      { id: 'lang-ar', label: 'العربية', next: 'ar-main' },
      { id: 'lang-en', label: 'English', next: 'en-main' },
    ]);
    expect(steps['ar-cs'].endsWith).toBe('handoff_to_human');
  });

  it('narrows to one language and keeps bilingual parts in both', () => {
    const en = exportFlow(graph, 'en');
    expect(en.conversations).toHaveLength(1);
    expect(en.conversations[0].messages.at(-1)!.content).toBe('Welcome to our store');
    expect(Object.keys(en.steps).sort()).toEqual(['en-end', 'en-main', 'lang', 'start']);
    expect(en.edges.every((e) => e.source !== 'ar-main' && e.target !== 'ar-main')).toBe(true);

    const ar = exportFlow(graph, 'ar');
    expect(ar.conversations.every((c) => c.lang === 'ar')).toBe(true);
    expect(ar.steps['en-main']).toBeUndefined();
  });
});

describe('FlowExportController', () => {
  const KEY = 'k'.repeat(40);
  const flow = { id: 'f1', name: 'Official', store: { id: 's1', name: 'Main' }, isActive: true, isDefault: true, isProtected: true, updatedAt: new Date(), ...graph };
  let service: any;
  let res: any;
  const make = (key?: string) => new FlowExportController(service, { get: () => key } as any);
  const req = (ip = '1.1.1.1') => ({ headers: { 'x-forwarded-for': `9.9.9.9, ${ip}` } });

  beforeEach(() => {
    service = { findForExport: jest.fn().mockResolvedValue([flow]) };
    res = { setHeader: jest.fn() };
  });

  it('is off (404) without a long enough configured key', async () => {
    await expect(make(undefined).export(KEY, undefined, undefined, undefined, req(), res)).rejects.toBeInstanceOf(NotFoundException);
    await expect(make('short').export('short', undefined, undefined, undefined, req(), res)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects a missing or wrong key', async () => {
    await expect(make(KEY).export(undefined, undefined, undefined, undefined, req(), res)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(make(KEY).export(`${KEY}x`, undefined, undefined, undefined, req(), res)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(service.findForExport).not.toHaveBeenCalled();
  });

  it('validates the parameters', async () => {
    const c = make(KEY);
    await expect(c.export(KEY, undefined, 'fr', undefined, req(), res)).rejects.toBeInstanceOf(BadRequestException);
    await expect(c.export(KEY, undefined, undefined, 'xml', req(), res)).rejects.toBeInstanceOf(BadRequestException);
    await expect(c.export(KEY, 'not-a-uuid', undefined, undefined, req(), res)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('returns the flows as JSON, or one conversation per line as JSONL', async () => {
    const c = make(KEY);
    const json: any = await c.export(KEY, undefined, 'en', undefined, req(), res);
    expect(service.findForExport).toHaveBeenCalledWith(undefined);
    expect(json.flows[0]).toMatchObject({ id: 'f1', name: 'Official', store: { name: 'Main' } });
    expect(json.flows[0].conversations).toHaveLength(1);
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');

    const jsonl = (await c.export(KEY, undefined, undefined, 'jsonl', req(), res)) as string;
    const lines = jsonl.trim().split('\n').map((line) => JSON.parse(line));
    expect(lines).toHaveLength(4);
    expect(lines[0]).toHaveProperty('messages');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/x-ndjson; charset=utf-8');
  });

  it('limits requests per client IP (the proxy-added one)', async () => {
    const c = make(KEY);
    for (let i = 0; i < RATE_LIMIT; i++) await c.export('wrong', undefined, undefined, undefined, req(), res).catch(() => undefined);
    await expect(c.export(KEY, undefined, undefined, undefined, req(), res)).rejects.toBeInstanceOf(HttpException);
    await expect(c.export(KEY, undefined, undefined, undefined, req('2.2.2.2'), res)).resolves.toBeDefined();
  });
});

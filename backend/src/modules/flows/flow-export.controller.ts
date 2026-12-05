import { BadRequestException, Controller, Get, Headers, NotFoundException, Query, Request, Res, UnauthorizedException, HttpException, HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { createHash, timingSafeEqual } from 'crypto';
import { isUUID } from 'class-validator';
import { FlowsService } from './flows.service';
import { exportFlow } from './flow-export';
import type { ExportLang } from './flow-export';

const LANGS: ExportLang[] = ['ar', 'en', 'all'];
const FORMATS = ['json', 'jsonl'] as const;
/** Shortest key accepted; a shorter FLOW_EXPORT_KEY leaves the endpoint switched off. */
export const MIN_KEY_LENGTH = 32;
export const RATE_LIMIT = 30;
const RATE_WINDOW_MS = 60_000;

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Read-only export of chatbot flows for AI training, outside the dashboard login: a single fixed key in the
 * X-Export-Key header (FLOW_EXPORT_KEY). With no key configured the route answers 404 as if it did not exist.
 * Lives under /flows because that is a prefix the server's proxy already sends to the backend.
 */
@ApiTags('Flows')
@Controller('flows/public')
export class FlowExportController {
  /** Requests per client IP in the current minute (in memory: resets on restart, per container). */
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly flowsService: FlowsService,
    private readonly config: ConfigService,
  ) {}

  @Get('export')
  @ApiOperation({ summary: 'Export a flow (default: the protected official flows) as JSON or JSONL for AI training' })
  @ApiHeader({ name: 'X-Export-Key', required: true, description: 'The FLOW_EXPORT_KEY secret' })
  @ApiQuery({ name: 'id', required: false, description: 'Flow id; omit for the protected flows' })
  @ApiQuery({ name: 'lang', required: false, enum: LANGS })
  @ApiQuery({ name: 'format', required: false, enum: FORMATS })
  async export(
    @Headers('x-export-key') key: string | undefined,
    @Query('id') id: string | undefined,
    @Query('lang') lang: string | undefined,
    @Query('format') format: string | undefined,
    @Request() req: any,
    @Res({ passthrough: true }) res: any,
  ) {
    this.limit(this.clientIp(req));
    this.checkKey(key);

    const wantedLang = (lang || 'all') as ExportLang;
    if (!LANGS.includes(wantedLang)) throw new BadRequestException('lang must be ar, en or all');
    const wantedFormat = format || 'json';
    if (!(FORMATS as readonly string[]).includes(wantedFormat)) throw new BadRequestException('format must be json or jsonl');
    if (id && !isUUID(id)) throw new BadRequestException('id must be a flow id (uuid)');

    const flows = (await this.flowsService.findForExport(id)).map((flow) => ({
      id: flow.id,
      name: flow.name,
      store: flow.store ? { id: flow.store.id, name: flow.store.name } : null,
      isActive: flow.isActive,
      isDefault: flow.isDefault,
      isProtected: flow.isProtected,
      updatedAt: flow.updatedAt,
      ...exportFlow({ nodes: flow.nodes || [], edges: flow.edges || [] }, wantedLang),
    }));

    res.setHeader('Cache-Control', 'no-store');
    if (wantedFormat === 'jsonl') {
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      return flows
        .flatMap((flow) => flow.conversations.map((c) => JSON.stringify({ flow: flow.name, lang: c.lang, end: c.end, messages: c.messages })))
        .join('\n') + '\n';
    }
    return { exportedAt: new Date().toISOString(), lang: wantedLang, flows };
  }

  private checkKey(given: string | undefined) {
    const expected = String(this.config.get('FLOW_EXPORT_KEY') || '');
    if (expected.length < MIN_KEY_LENGTH) throw new NotFoundException();
    // Compare digests so the comparison is constant-time and length-independent.
    if (!given || !timingSafeEqual(digest(given), digest(expected))) throw new UnauthorizedException('Invalid export key');
  }

  /** The last X-Forwarded-For entry is the one our proxy added; earlier entries come from the client and can be forged. */
  private clientIp(req: any) {
    const forwarded = String(req?.headers?.['x-forwarded-for'] || '').split(',').pop()!.trim();
    return forwarded || req?.ip || req?.socket?.remoteAddress || 'unknown';
  }

  private limit(ip: string) {
    const now = Date.now();
    if (this.hits.size > 10_000) {
      for (const [key, entry] of this.hits) if (entry.resetAt <= now) this.hits.delete(key);
    }
    const entry = this.hits.get(ip);
    if (!entry || entry.resetAt <= now) {
      this.hits.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
      return;
    }
    entry.count += 1;
    if (entry.count > RATE_LIMIT) throw new HttpException('Too many requests', HttpStatus.TOO_MANY_REQUESTS);
  }
}

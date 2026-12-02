import { Body, Controller, Post, Request } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { TrialRequestsService } from './trial-requests.service';
import type { TrialRequestInput } from './trial-requests.service';

/**
 * The public website form. Served under /organizations because the production proxy only forwards known path
 * prefixes to the backend. The requests are read and handled in the platform console (/organizations/platform/requests).
 */
@ApiTags('Trial requests')
@Controller('organizations/trial-requests')
export class TrialRequestsController {
  constructor(private readonly trialRequests: TrialRequestsService) {}

  @Post()
  @ApiOperation({ summary: 'Public: request a trial / subscription from the website' })
  create(@Body() body: TrialRequestInput, @Request() req: any) {
    const forwarded = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
    return this.trialRequests.create(body || {}, forwarded || req.ip || null);
  }
}

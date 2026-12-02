import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Request, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PlatformAuthGuard } from '../auth/guards/platform-auth.guard';
import { PlatformService } from './platform.service';
import { CreateTenantDto, SetTenantSubscriptionDto } from './platform.dto';
import { TrialRequestsService } from '../trial-requests/trial-requests.service';

/**
 * Platform console for the Tael Bot super admin. Served under /organizations because the production proxy only
 * forwards known path prefixes to the backend. Only a super admin session gets in; tenant sessions are refused.
 */
@ApiTags('Platform console')
@ApiBearerAuth()
@Controller('organizations/platform')
@UseGuards(PlatformAuthGuard)
export class PlatformController {
  constructor(private readonly platform: PlatformService, private readonly trialRequests: TrialRequestsService) {}

  @Get('me')
  me(@Request() req: any) {
    return { id: req.user.id, fullName: req.user.fullName, email: req.user.email, role: req.user.role };
  }

  @Get('overview')
  @ApiOperation({ summary: 'Every tenant with its plan and usage counts (no conversation or customer data)' })
  overview() {
    return this.platform.overview();
  }

  @Get('plans')
  plans() {
    return this.platform.plans();
  }

  @Post('tenants')
  @ApiOperation({ summary: 'Create a tenant: owner account, organization, first branch, optional trial' })
  createTenant(@Body() dto: CreateTenantDto) {
    return this.platform.createTenant(dto);
  }

  @Patch('tenants/:id/subscription')
  @ApiOperation({ summary: 'Start or extend a trial, activate, or suspend a tenant subscription' })
  setSubscription(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SetTenantSubscriptionDto) {
    return this.platform.setSubscription(id, dto);
  }

  // ---------- Website trial / subscription requests ----------

  @Get('requests/summary')
  async requestsSummary() {
    return { newCount: await this.trialRequests.newCount() };
  }

  @Get('requests')
  @ApiOperation({ summary: 'Requests sent from the website "request a trial" form' })
  requests(@Query('status') status?: string, @Query('page') page?: string) {
    return this.trialRequests.list(status, Math.min(1000, Math.max(1, Math.trunc(Number(page) || 1))));
  }

  @Patch('requests/:id')
  setRequestStatus(@Param('id', ParseUUIDPipe) id: string, @Body('status') status: unknown) {
    return this.trialRequests.setStatus(id, status);
  }
}

import { Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

/** Platform console routes: a super admin session only (tenant tokens are refused). */
@Injectable()
export class PlatformAuthGuard extends AuthGuard('platform-jwt') {}

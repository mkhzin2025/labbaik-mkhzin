import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UsersService, normalizeEmail } from '../../users/users.service';

/**
 * Platform billing / account-deletion admin. The decision uses the account's stored email (looked up by
 * the token's `sub`), never the email claim in the token, and is refused while any other account shares
 * that email ignoring case, so a look-alike registration such as `Owner@x.com` can never pass as `owner@x.com`.
 */
@Injectable()
export class PlatformAdminGuard implements CanActivate {
  private readonly logger = new Logger(PlatformAdminGuard.name);

  constructor(
    private readonly config: ConfigService,
    private readonly usersService: UsersService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const deny = () => new ForbiddenException('Platform administrator access is required');
    const configured = String(this.config.get<string>('PLATFORM_ADMIN_EMAILS') || '')
      .split(',')
      .map(normalizeEmail)
      .filter(Boolean);
    const userId = request.user?.id;
    if (!userId || !configured.length) throw deny();

    const user = await this.usersService.findById(userId);
    const email = normalizeEmail(user?.email || '');
    if (!user || !email || !configured.includes(email)) throw deny();

    if ((await this.usersService.countByEmailIgnoringCase(email)) !== 1) {
      this.logger.warn(`Platform admin access refused: more than one account shares an allowlisted email (user ${user.id}). Remove the duplicate account.`);
      throw deny();
    }
    return true;
  }
}

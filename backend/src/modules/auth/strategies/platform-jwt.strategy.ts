import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { UsersService } from '../../users/users.service';
import { UserRole } from '../../users/entities/user.entity';
import { PLATFORM_SCOPE } from '../platform-scope';

/** Accepts only platform-console sessions, and only while the account is still a super admin. */
@Injectable()
export class PlatformJwtStrategy extends PassportStrategy(Strategy, 'platform-jwt') {
  constructor(configService: ConfigService, private readonly usersService: UsersService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.get<string>('JWT_SECRET') || 'LABBAIK_SECRET_2026',
    });
  }

  async validate(payload: any) {
    if (payload?.purpose || payload?.scope !== PLATFORM_SCOPE || !payload.sub) throw new UnauthorizedException();
    // Checked on every request, so taking the role away ends the session at once.
    const user = await this.usersService.findById(payload.sub);
    if (!user || user.role !== UserRole.SUPER_ADMIN) throw new UnauthorizedException();
    return { id: user.id, email: user.email, fullName: user.fullName, role: user.role };
  }
}

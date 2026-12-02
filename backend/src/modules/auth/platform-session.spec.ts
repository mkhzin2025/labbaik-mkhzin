import { Test } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import { UsersService } from '../users/users.service';
import { OrganizationsService } from '../organizations/organizations.service';
import { StoresService } from '../stores/stores.service';
import { SmsService } from './sms.service';
import { MetaWhatsAppService } from '../meta-whatsapp/meta-whatsapp.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { PlatformJwtStrategy } from './strategies/platform-jwt.strategy';
import { isTenantSession, PLATFORM_SCOPE } from './platform-scope';

jest.mock('bcrypt', () => ({ compare: jest.fn(async () => true), hash: jest.fn() }));

const superAdmin = { id: 'sa-1', email: 'ops@taelbot.com', password: 'x', fullName: 'Ops', role: 'super_admin', phoneNumber: null };
const config = { get: () => 'test-secret' } as any;

describe('platform (super admin) sessions', () => {
  const jwt: any = { sign: jest.fn(() => 'token') };
  const organizations = { getMembership: jest.fn() };
  const sms = { send: jest.fn() };
  const users = { findByEmail: jest.fn(), findById: jest.fn() };
  const whatsapp = { sendLoginOtp: jest.fn() };
  let auth: AuthService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UsersService, useValue: users },
        { provide: ConfigService, useValue: { get: (key: string) => (key === 'PLATFORM_OTP_ORG_ID' ? 'platform-org' : undefined) } },
        { provide: JwtService, useValue: jwt },
        { provide: OrganizationsService, useValue: organizations },
        { provide: StoresService, useValue: {} },
        { provide: SmsService, useValue: sms },
        { provide: MetaWhatsAppService, useValue: whatsapp },
      ],
    }).compile();
    auth = module.get(AuthService);
    (bcrypt.compare as jest.Mock).mockResolvedValue(true);
  });

  it('signs a super admin in to the platform without looking up (or creating) an organization', async () => {
    users.findByEmail.mockResolvedValue({ ...superAdmin });
    const result: any = await auth.login({ email: superAdmin.email, password: 'secret' } as any);
    expect(organizations.getMembership).not.toHaveBeenCalled();
    expect(result.platform).toBe(true);
    expect(result.organization).toBeUndefined();
    expect(jwt.sign).toHaveBeenCalledWith(expect.objectContaining({ sub: 'sa-1', scope: PLATFORM_SCOPE }));
    expect(jwt.sign.mock.calls[0][0]).not.toHaveProperty('organizationId');
    expect(result.user.password).toBeUndefined();
  });

  it('asks a super admin with a phone for an SMS code first', async () => {
    users.findByEmail.mockResolvedValue({ ...superAdmin, phoneNumber: '966500000000' });
    const result: any = await auth.login({ email: superAdmin.email, password: 'secret' } as any);
    expect(result.otpRequired).toBe(true);
    expect(sms.send).toHaveBeenCalledWith('966500000000', expect.any(String));
    expect(organizations.getMembership).not.toHaveBeenCalled();
  });

  it('resends a super admin code by WhatsApp from the platform organization number', async () => {
    users.findById.mockResolvedValue({ ...superAdmin, phoneNumber: '966558656690' });
    jwt.verify = jest.fn(() => ({ sub: 'sa-1', purpose: 'login-otp' })) as any;
    const result: any = await auth.resendLoginCode('challenge', 'whatsapp');
    expect(whatsapp.sendLoginOtp).toHaveBeenCalledWith('platform-org', '966558656690', expect.any(String));
    expect(result.channel).toBe('whatsapp');
    expect(organizations.getMembership).not.toHaveBeenCalled();
  });

  it('tenant routes refuse a platform session and a half-finished login', async () => {
    const strategy = new JwtStrategy(config);
    await expect(strategy.validate({ sub: 'sa-1', role: 'super_admin', scope: PLATFORM_SCOPE })).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(strategy.validate({ sub: 'sa-1', role: 'super_admin' })).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(strategy.validate({ sub: 'u-1', purpose: 'login-otp' })).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(strategy.validate({ sub: 'u-1', role: 'admin', organizationId: 'org-1' })).resolves.toMatchObject({ id: 'u-1', organizationId: 'org-1' });
  });

  it('platform routes accept only a platform session of a current super admin', async () => {
    const strategy = new PlatformJwtStrategy(config, users as any);
    await expect(strategy.validate({ sub: 'u-1', role: 'admin', organizationId: 'org-1' })).rejects.toBeInstanceOf(UnauthorizedException);
    users.findById.mockResolvedValue({ ...superAdmin, role: 'admin' });
    await expect(strategy.validate({ sub: 'sa-1', scope: PLATFORM_SCOPE })).rejects.toBeInstanceOf(UnauthorizedException);
    users.findById.mockResolvedValue({ ...superAdmin });
    await expect(strategy.validate({ sub: 'sa-1', scope: PLATFORM_SCOPE })).resolves.toMatchObject({ id: 'sa-1', role: 'super_admin' });
  });

  it('isTenantSession', () => {
    expect(isTenantSession({ role: 'admin' })).toBe(true);
    expect(isTenantSession({ scope: PLATFORM_SCOPE })).toBe(false);
    expect(isTenantSession(null)).toBe(false);
  });
});

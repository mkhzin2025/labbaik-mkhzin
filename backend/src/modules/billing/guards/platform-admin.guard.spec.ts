import { ForbiddenException } from '@nestjs/common';
import { PlatformAdminGuard } from './platform-admin.guard';

describe('PlatformAdminGuard', () => {
  const accounts = [
    { id: 'admin', email: 'owner@example.com' },
    { id: 'tenant', email: 'tenant@example.net' },
  ];
  const users = {
    findById: jest.fn(async (id: string) => accounts.find((a) => a.id === id) || null),
    countByEmailIgnoringCase: jest.fn(async (email: string) => accounts.filter((a) => a.email.toLowerCase() === email.toLowerCase()).length),
  };
  const config = { get: () => ' Owner@Example.com ' };
  const guard = new PlatformAdminGuard(config as any, users as any);
  const ctx = (user: any) => ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as any;

  afterEach(() => accounts.splice(2));

  it('allows the allowlisted account', async () => {
    await expect(guard.canActivate(ctx({ id: 'admin', email: 'owner@example.com' }))).resolves.toBe(true);
  });

  it('ignores the email claim in the token', async () => {
    await expect(guard.canActivate(ctx({ id: 'tenant', email: 'owner@example.com' }))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses a case-variant look-alike account, and fails closed while the duplicate exists', async () => {
    accounts.push({ id: 'attacker', email: 'Owner@example.com' });
    await expect(guard.canActivate(ctx({ id: 'attacker', email: 'Owner@example.com' }))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(guard.canActivate(ctx({ id: 'admin', email: 'owner@example.com' }))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses unknown users and an empty allowlist', async () => {
    await expect(guard.canActivate(ctx({ id: 'ghost' }))).rejects.toBeInstanceOf(ForbiddenException);
    const empty = new PlatformAdminGuard({ get: () => '' } as any, users as any);
    await expect(empty.canActivate(ctx({ id: 'admin' }))).rejects.toBeInstanceOf(ForbiddenException);
  });
});

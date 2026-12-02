import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { InjectModel } from '@nestjs/mongoose';
import { DataSource } from 'typeorm';
import { Model } from 'mongoose';
import { randomBytes } from 'crypto';
import * as bcrypt from 'bcrypt';
import { Conversation } from '../conversations/schemas/conversation.schema';
import { BillingService } from '../billing/billing.service';
import { User, UserRole } from '../users/entities/user.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { OrganizationMember, OrganizationRole } from '../organizations/entities/organization-member.entity';
import { Store } from '../stores/entities/store.entity';
import { normalizePhoneNumber } from '../../common/utils/phone.util';
import { TtlCache } from '../../common/utils/ttl-cache';
import { CreateTenantDto, SetTenantSubscriptionDto } from './platform.dto';

const DAY_MS = 86_400_000;

export type TenantStats = {
  members: number;
  branches: number;
  customers: number;
  conversations: number;
  conversationsLast30Days: number;
  messages: number;
  campaigns: number;
  whatsappNumbers: number;
};

const emptyStats = (): TenantStats => ({
  members: 0, branches: 0, customers: 0, conversations: 0, conversationsLast30Days: 0, messages: 0, campaigns: 0, whatsappNumbers: 0,
});

/**
 * The platform console (super admin). Reads tenants only as counts: never a conversation, message text,
 * customer record, phone number, channel credential or webhook setting.
 */
@Injectable()
export class PlatformService {
  // Counting every conversation's messages touches the whole collection; the console can lag a minute.
  private readonly statsCache = new TtlCache<Map<string, TenantStats>>(60_000, 1);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectModel(Conversation.name) private readonly conversationModel: Model<Conversation>,
    private readonly billing: BillingService,
  ) {}

  async overview() {
    const [organizations, stats, subscriptions] = await Promise.all([
      this.dataSource.query(`
        SELECT o.id, o.name, o.slug, o."createdAt",
               u."fullName" AS "ownerName", u.email AS "ownerEmail"
          FROM organizations o
          LEFT JOIN LATERAL (
            SELECT m."userId" FROM organization_members m
             WHERE m."organizationId" = o.id AND m.role = 'owner'
             ORDER BY m."createdAt" ASC LIMIT 1
          ) owner ON true
          LEFT JOIN users u ON u.id = owner."userId"
         ORDER BY o."createdAt" DESC`),
      this.statsCache.get('all', ['all'], () => this.collectStats()),
      this.billing.platformSubscriptions(),
    ]);

    const tenants = organizations.map((org: any) => ({
      id: org.id,
      name: org.name,
      slug: org.slug,
      createdAt: org.createdAt,
      owner: org.ownerEmail ? { fullName: org.ownerName, email: org.ownerEmail } : null,
      subscription: subscriptions.get(org.id) || null,
      stats: stats.get(org.id) || emptyStats(),
    }));

    const totals = tenants.reduce((sum: TenantStats & { tenants: number; trialing: number; active: number }, tenant: any) => {
      for (const key of Object.keys(emptyStats()) as (keyof TenantStats)[]) sum[key] += tenant.stats[key];
      sum.tenants += 1;
      if (tenant.subscription?.status === 'trialing') sum.trialing += 1;
      if (tenant.subscription?.status === 'active') sum.active += 1;
      return sum;
    }, { ...emptyStats(), tenants: 0, trialing: 0, active: 0 });

    return { generatedAt: new Date().toISOString(), totals, tenants };
  }

  plans() {
    return this.billing.platformPlans();
  }

  /** A new tenant: owner account, organization, first branch, and (optionally) a trial on a plan. */
  async createTenant(dto: CreateTenantDto) {
    const email = dto.ownerEmail.trim().toLowerCase();
    const phoneNumber = this.parsePhone(dto.ownerPhone);
    const organizationName = dto.organizationName.trim();
    const ownerFullName = dto.ownerFullName.trim();
    if (!organizationName || !ownerFullName) throw new BadRequestException('اسم العميل واسم المالك مطلوبان.');

    const { organization, user } = await this.dataSource.transaction(async (manager) => {
      const existing = await manager.getRepository(User).createQueryBuilder('u').where('LOWER(u.email) = :email', { email }).getOne();
      if (existing) throw new ConflictException('هذا البريد مسجّل بحساب آخر في المنصة. استخدم بريدًا مختلفًا.');

      const user = await manager.save(manager.create(User, {
        email,
        fullName: ownerFullName,
        password: await bcrypt.hash(dto.ownerPassword, 10),
        phoneNumber,
        role: UserRole.ADMIN,
      }));
      const organization = await manager.save(manager.create(Organization, {
        name: organizationName,
        slug: `${this.slugify(organizationName) || 'workspace'}-${randomBytes(3).toString('hex')}`,
      }));
      await manager.save(manager.create(OrganizationMember, { organizationId: organization.id, userId: user.id, role: OrganizationRole.OWNER }));
      await manager.save(manager.create(Store, {
        name: dto.branchName?.trim() || 'الفرع الرئيسي',
        description: `الفرع الرئيسي لـ ${organization.name}`,
        owner: user,
        organizationId: organization.id,
      }));
      return { organization, user };
    });

    const subscription = dto.planId
      ? await this.billing.platformSetSubscription(organization.id, { planId: dto.planId, status: 'trialing', days: dto.trialDays })
      : null;
    this.statsCache.invalidate('all');
    return {
      organization: { id: organization.id, name: organization.name, slug: organization.slug },
      owner: { id: user.id, fullName: user.fullName, email: user.email },
      subscription,
    };
  }

  setSubscription(organizationId: string, dto: SetTenantSubscriptionDto) {
    return this.billing.platformSetSubscription(organizationId, dto);
  }

  /** Counts per organization, from grouped queries (one per table) plus one Mongo aggregation. */
  private async collectStats() {
    const stats = new Map<string, TenantStats>();
    const add = (organizationId: string | null, key: keyof TenantStats, value: unknown) => {
      if (!organizationId) return;
      if (!stats.has(organizationId)) stats.set(organizationId, emptyStats());
      stats.get(organizationId)![key] += Number(value) || 0;
    };

    const [members, stores, customers, campaigns, numbers] = await Promise.all([
      this.dataSource.query(`SELECT "organizationId" AS org, COUNT(*) AS n FROM organization_members GROUP BY 1`),
      this.dataSource.query(`SELECT id, "organizationId" AS org FROM stores`),
      this.dataSource.query(`SELECT s."organizationId" AS org, COUNT(*) AS n FROM customers c JOIN stores s ON s.id = c."storeId" GROUP BY 1`),
      this.dataSource.query(`SELECT "organizationId" AS org, COUNT(*) AS n FROM whatsapp_campaigns GROUP BY 1`),
      this.dataSource.query(`SELECT "organizationId" AS org, COUNT(*) AS n FROM meta_whatsapp_connections WHERE status IN ('connected', 'webhook_active') GROUP BY 1`),
    ]);
    for (const row of members) add(row.org, 'members', row.n);
    for (const row of customers) add(row.org, 'customers', row.n);
    for (const row of campaigns) add(row.org, 'campaigns', row.n);
    for (const row of numbers) add(row.org, 'whatsappNumbers', row.n);

    const orgByStore = new Map<string, string>();
    for (const row of stores) {
      if (!row.org) continue;
      orgByStore.set(String(row.id), row.org);
      add(row.org, 'branches', 1);
    }

    const since = new Date(Date.now() - 30 * DAY_MS);
    const conversations = await this.conversationModel.aggregate([
      { $group: {
        _id: '$storeId',
        conversations: { $sum: 1 },
        recent: { $sum: { $cond: [{ $gte: ['$lastMessageAt', since] }, 1, 0] } },
        messages: { $sum: { $size: { $ifNull: ['$messages', []] } } },
      } },
    ]).allowDiskUse(true);
    for (const row of conversations) {
      const org = orgByStore.get(String(row._id));
      add(org || null, 'conversations', row.conversations);
      add(org || null, 'conversationsLast30Days', row.recent);
      add(org || null, 'messages', row.messages);
    }
    return stats;
  }

  private parsePhone(value?: string | null): string | null {
    if (!String(value || '').trim()) return null;
    const phone = normalizePhoneNumber(value);
    if (!/^\d{10,15}$/.test(phone) || (phone.startsWith('966') && !/^9665\d{8}$/.test(phone))) {
      throw new BadRequestException('رقم الجوال غير صحيح. اكتبه هكذا: 05XXXXXXXX');
    }
    return phone;
  }

  private slugify(value: string) {
    return value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9؀-ۿ]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  }
}

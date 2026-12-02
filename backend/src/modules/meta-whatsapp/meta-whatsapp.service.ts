import { normalizePhoneNumber } from '../../common/utils/phone.util';
import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import axios from 'axios';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import {
  MetaConnectionMode,
  MetaConnectionScope,
  MetaConnectionStatus,
  MetaInboundRouting,
  MetaWebhookMode,
  MetaWhatsAppConnection,
} from './entities/meta-whatsapp-connection.entity';
import { WhatsAppTemplate } from './entities/whatsapp-template.entity';
import { SaveMetaWhatsAppConnectionDto, SendWhatsAppTemplateBulkDto, SendWhatsAppTemplateDto, UpdateMetaWhatsAppConnectionDto } from './dto/meta-whatsapp.dto';
import { OrganizationsService } from '../organizations/organizations.service';
import { OrganizationRole } from '../organizations/entities/organization-member.entity';
import { CredentialEncryptionService } from '../channels/credential-encryption.service';
import { Channel, ChannelStatus, ChannelType } from '../channels/entities/channel.entity';
import { ConversationsService } from '../conversations/conversations.service';
import { CustomersService } from '../customers/customers.service';
import { EventsGateway } from '../events/events.gateway';
import { BillingService } from '../billing/billing.service';
import { Store } from '../stores/entities/store.entity';
import { MetaTemplatePayloadBuilder } from './services/meta-template-payload.builder';

/** Multer's in-memory file, typed locally because @types/multer is not installed. */
export type UploadedMediaFile = { buffer: Buffer; mimetype: string; originalname: string; size: number };

const DEFAULT_NAME_FALLBACK = 'عميلنا العزيز';

/** Meta's size limits for template header media. */
const HEADER_MEDIA_LIMITS = { image: 5 * 1024 * 1024, video: 16 * 1024 * 1024, document: 16 * 1024 * 1024 } as const;

function headerMediaType(mimeType: string): keyof typeof HEADER_MEDIA_LIMITS | null {
  if (['image/jpeg', 'image/png'].includes(mimeType)) return 'image';
  if (['video/mp4', 'video/3gpp'].includes(mimeType)) return 'video';
  if (mimeType === 'application/pdf') return 'document';
  return null;
}

function extensionForMime(mimeType: string) {
  return ({ 'image/jpeg': '.jpg', 'image/png': '.png', 'video/mp4': '.mp4', 'video/3gpp': '.3gp', 'application/pdf': '.pdf' } as Record<string, string>)[mimeType] || '';
}

/** How long webhook/campaign hot paths reuse a connection, branch list or lastWebhookAt write. */
const HOT_CACHE_MS = 30_000;

@Injectable()
export class MetaWhatsAppService implements OnModuleInit {
  private readonly logger = new Logger(MetaWhatsAppService.name);
  // Meta sends tens of status webhooks a second during a campaign; these lookups would otherwise
  // re-read the same connection and branch list (and rewrite lastWebhookAt) on every one of them.
  private readonly hotConnections = new Map<string, { at: number; value: Promise<MetaWhatsAppConnection> }>();
  private readonly hotStoreIds = new Map<string, { at: number; value: Promise<string[]> }>();
  private readonly webhookTouchedAt = new Map<string, number>();

  constructor(
    @InjectRepository(MetaWhatsAppConnection) private readonly connectionRepository: Repository<MetaWhatsAppConnection>,
    @InjectRepository(WhatsAppTemplate) private readonly templateRepository: Repository<WhatsAppTemplate>,
    @InjectRepository(Channel) private readonly channelRepository: Repository<Channel>,
    private readonly organizationsService: OrganizationsService,
    private readonly credentialEncryption: CredentialEncryptionService,
    private readonly configService: ConfigService,
    private readonly conversationsService: ConversationsService,
    private readonly customersService: CustomersService,
    private readonly eventsGateway: EventsGateway,
    private readonly billingService: BillingService,
    private readonly templatePayloadBuilder: MetaTemplatePayloadBuilder,
  ) {}


  async onModuleInit() {
    try {
      await this.connectionRepository.query(`
        ALTER TABLE meta_whatsapp_connections 
        ADD COLUMN IF NOT EXISTS "webhookMode" varchar NOT NULL DEFAULT 'global';
      `);
    } catch (e: any) {
      this.logger.warn(`Auto-migration for webhookMode skipped or failed: ${e.message}`);
    }
  }

  /**
   * Read-only list; the controller limits it to members with WhatsApp or channels access. Members who
   * cannot manage integrations (e.g. campaign staff) also get the webhook verify token masked.
   */
  async listConnectionsForUser(userId: string, organizationId?: string) {
    const { organization, membership } = await this.organizationsService.getMembership(userId, organizationId);
    const canManage = [OrganizationRole.OWNER, OrganizationRole.ADMIN].includes(membership.role);
    const rows = await this.connectionRepository.find({
      where: { organizationId: organization.id },
      relations: ['store', 'defaultStore'],
      order: { createdAt: 'ASC' },
    });
    return Promise.all(rows.map(async (row) => {
      const connection = this.toPublicConnection(await this.getConnectionWithSecrets(row.id));
      return canManage ? connection : { ...connection, verifyToken: '********' };
    }));
  }

  async getForUser(userId: string, organizationId?: string, storeId?: string, scope: MetaConnectionScope = MetaConnectionScope.STORE, connectionId?: string) {
    const connection = await this.findForUser(userId, organizationId, { storeId, scope, connectionId, required: false });
    return connection ? this.toPublicConnection(await this.getConnectionWithSecrets(connection.id)) : null;
  }

  async saveForUser(userId: string, dto: SaveMetaWhatsAppConnectionDto | UpdateMetaWhatsAppConnectionDto, organizationId?: string) {
    const { organization } = await this.organizationsService.assertCanManageIntegrations(userId, organizationId);
    const requestedScope = dto.scope ?? MetaConnectionScope.STORE;
    let store: Store | null = null;
    let defaultStore: Store | null = null;

    if (requestedScope === MetaConnectionScope.STORE) {
      if (!dto.storeId) throw new BadRequestException('Branch is required when Meta scope is STORE');
      store = await this.organizationsService.assertStoreBelongsToOrganization(organization.id, dto.storeId);
      defaultStore = store;
    } else {
      const listed = await this.organizationsService.listStoresForUser(userId, organization.id);
      if (!listed.stores.length) throw new BadRequestException('Create at least one branch before configuring an organization WhatsApp number');
      if (dto.defaultStoreId) defaultStore = await this.organizationsService.assertStoreBelongsToOrganization(organization.id, dto.defaultStoreId);
      else defaultStore = listed.stores[0];
    }

    let connection = await this.findByScope(organization.id, requestedScope, store?.id || null);
    const requestedMode = dto.mode ?? connection?.mode ?? MetaConnectionMode.SHARED_APP;
    if (requestedMode === MetaConnectionMode.SHARED_APP) await this.billingService.assertMetaLabbaikReady(organization.id);
    const existingSecrets = connection ? await this.getConnectionWithSecrets(connection.id) : null;

    if (!connection) {
      const createDto = dto as SaveMetaWhatsAppConnectionDto;
      if (!createDto.wabaId || !createDto.phoneNumberId || !createDto.accessToken) throw new BadRequestException('WABA ID, Phone Number ID and Access Token are required');
      if ((createDto.mode || MetaConnectionMode.SHARED_APP) === MetaConnectionMode.OWN_APP && !createDto.appSecret) throw new BadRequestException('Meta App Secret is required when the tenant uses its own Meta App');
      const verifyToken = randomBytes(32).toString('base64url');
      connection = this.connectionRepository.create({
        organizationId: organization.id,
        scope: requestedScope,
        storeId: store?.id || null,
        defaultStoreId: defaultStore?.id || null,
        inboundRouting: dto.inboundRouting || MetaInboundRouting.LAST_CUSTOMER_STORE,
        mode: createDto.mode || MetaConnectionMode.SHARED_APP,
        appId: createDto.appId || null,
        appSecret: createDto.appSecret ? this.credentialEncryption.encryptSecret(createDto.appSecret)! : null,
        wabaId: createDto.wabaId,
        phoneNumberId: createDto.phoneNumberId,
        displayPhoneNumber: createDto.displayPhoneNumber || null,
        accessToken: this.credentialEncryption.encryptSecret(createDto.accessToken)!,
        verifyToken: this.credentialEncryption.encryptSecret(verifyToken)!,
        status: MetaConnectionStatus.DRAFT,
        lastError: null,
      });
      connection = await this.connectionRepository.save(connection);
    } else {
      const updateDto = dto as UpdateMetaWhatsAppConnectionDto;
      connection.scope = requestedScope;
      connection.storeId = store?.id || null;
      connection.defaultStoreId = defaultStore?.id || null;
      connection.inboundRouting = updateDto.inboundRouting ?? connection.inboundRouting;
      connection.mode = updateDto.mode ?? connection.mode;
      connection.appId = updateDto.appId ?? connection.appId;
      if (connection.mode === MetaConnectionMode.OWN_APP && !updateDto.appSecret && !existingSecrets?.appSecret) throw new BadRequestException('Meta App Secret is required when the tenant uses its own Meta App');
      if (updateDto.appSecret && updateDto.appSecret !== '********') connection.appSecret = this.credentialEncryption.encryptSecret(updateDto.appSecret)!;
      else if (!connection.appSecret && existingSecrets?.appSecret) connection.appSecret = existingSecrets.appSecret;
      connection.wabaId = updateDto.wabaId ?? connection.wabaId;
      connection.phoneNumberId = updateDto.phoneNumberId ?? connection.phoneNumberId;
      connection.displayPhoneNumber = updateDto.displayPhoneNumber ?? connection.displayPhoneNumber;
      if (updateDto.accessToken && updateDto.accessToken !== '********') connection.accessToken = this.credentialEncryption.encryptSecret(updateDto.accessToken)!;
      else if (existingSecrets?.accessToken) connection.accessToken = existingSecrets.accessToken;
      connection.lastError = null;
      connection = await this.connectionRepository.save(connection);
    }

    connection.webhookUrl = this.buildWebhookUrl(connection.id);
    connection = await this.connectionRepository.save(connection);
    await this.syncWhatsAppChannels(connection, userId);
    return this.toPublicConnection(await this.getConnectionWithSecrets(connection.id));
  }

  async testForUser(userId: string, organizationId?: string, options: { connectionId?: string; storeId?: string; scope?: MetaConnectionScope } = {}) {
    await this.organizationsService.assertCanManageIntegrations(userId, organizationId);
    const connection = await this.findForUser(userId, organizationId, { ...options, required: true }) as MetaWhatsAppConnection;
    const secretConnection = await this.getConnectionWithSecrets(connection.id);
    try {
      const token = this.credentialEncryption.decryptSecret(secretConnection.accessToken)!;
      const version = this.getGraphVersion();
      const { data } = await axios.get(`https://graph.facebook.com/${version}/${connection.wabaId}/phone_numbers`, {
        headers: { Authorization: `Bearer ${token}` },
        params: { fields: 'id,display_phone_number,verified_name,quality_rating,status' },
        timeout: 15000,
      });
      const phone = (data?.data || []).find((item: any) => String(item.id) === String(connection.phoneNumberId));
      if (!phone) throw new BadRequestException('Phone Number ID does not belong to the configured WABA or is not visible to this token');
      connection.displayPhoneNumber = phone.display_phone_number || connection.displayPhoneNumber;

      // Auto-heal / verify if WABA is already subscribed to an app
      let isSubscribed = false;
      try {
        const subRes = await axios.get(`https://graph.facebook.com/${version}/${connection.wabaId}/subscribed_apps`, {
          headers: { Authorization: `Bearer ${token}` },
          timeout: 10000,
        });
        const subscribedApps: any[] = subRes.data?.data || [];
        isSubscribed = subscribedApps.some((item: any) => {
          if (connection.appId) return String(item.id || item.whatsapp_business_api_data?.id) === String(connection.appId);
          return !!(item.whatsapp_business_api_data || item.id);
        });
        if (isSubscribed && !connection.appId && subscribedApps.length > 0) {
          connection.appId = String(subscribedApps[0].whatsapp_business_api_data?.id || subscribedApps[0].id || '');
        }
      } catch {}

      connection.status = isSubscribed ? MetaConnectionStatus.WEBHOOK_ACTIVE : MetaConnectionStatus.CONNECTED;
      connection.lastError = null;
      if (isSubscribed && !connection.webhookSubscribedAt) {
        connection.webhookSubscribedAt = new Date();
      }
      await this.connectionRepository.save(connection);
      await this.syncWhatsAppChannels(connection, userId);
      return { success: true, connectionId: connection.id, scope: connection.scope, storeId: connection.storeId, phoneNumber: phone, status: connection.status };
    } catch (error: any) {
      if (error instanceof BadRequestException) throw error;
      const message = this.metaErrorMessage(error);
      connection.status = MetaConnectionStatus.ERROR;
      connection.lastError = message;
      await this.connectionRepository.save(connection);
      throw new BadRequestException(message);
    }
  }

  async subscribeWebhookForUser(
    userId: string,
    organizationId?: string,
    options: { connectionId?: string; storeId?: string; scope?: MetaConnectionScope; mode?: MetaWebhookMode } = {},
  ) {
    await this.organizationsService.assertCanManageIntegrations(userId, organizationId);
    const connection = await this.findForUser(userId, organizationId, { ...options, required: true }) as MetaWhatsAppConnection;
    const secretConnection = await this.getConnectionWithSecrets(connection.id);
    const accessToken = this.credentialEncryption.decryptSecret(secretConnection.accessToken)!;
    const verifyToken = this.credentialEncryption.decryptSecret(secretConnection.verifyToken)!;
    const webhookUrl = this.resolveWebhookUrl(connection);
    const version = this.getGraphVersion();
    const mode = options.mode || MetaWebhookMode.GLOBAL;

    try {
      if (mode === MetaWebhookMode.OVERRIDE) {
        // OVERRIDE MODE: Explicit override callback requested by user
        await axios.post(
          `https://graph.facebook.com/${version}/${connection.wabaId}/subscribed_apps`,
          { override_callback_uri: webhookUrl, verify_token: verifyToken },
          { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }, timeout: 15000 },
        );
        connection.webhookUrl = webhookUrl;
        connection.webhookMode = MetaWebhookMode.OVERRIDE;
      } else {
        // GLOBAL / APP CALLBACK MODE (DEFAULT):
        // 1. Post to subscribed_apps WITHOUT body
        await axios.post(
          `https://graph.facebook.com/${version}/${connection.wabaId}/subscribed_apps`,
          {},
          { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }, timeout: 15000 },
        ).catch((err) => {
          this.logger.log(`POST subscribed_apps notice: ${err?.response?.data?.error?.message || err.message}`);
        });

        // 2. Verify via GET subscribed_apps
        const getRes = await axios.get(
          `https://graph.facebook.com/${version}/${connection.wabaId}/subscribed_apps`,
          { headers: { Authorization: `Bearer ${accessToken}` }, timeout: 15000 },
        );

        const subscribedApps: any[] = getRes.data?.data || [];

        // 3. Resolve expected App ID
        let expectedAppId = connection.appId;
        if (!expectedAppId) {
          try {
            const appRes = await axios.get(`https://graph.facebook.com/${version}/app`, {
              headers: { Authorization: `Bearer ${accessToken}` },
              timeout: 10000,
            });
            if (appRes.data?.id) {
              expectedAppId = String(appRes.data.id);
              connection.appId = expectedAppId;
            }
          } catch {
            expectedAppId = this.configService.get<string>('META_APP_ID') || null;
          }
        }

        // 4. Verify that the app is in subscribed_apps
        const matchedApp = subscribedApps.find((item: any) => {
          const itemId = String(item.whatsapp_business_api_data?.id || item.id || '');
          if (expectedAppId) return itemId === String(expectedAppId);
          return !!(item.whatsapp_business_api_data || item.id);
        });

        if (!matchedApp) {
          throw new BadRequestException({
            code: 'META_APP_NOT_SUBSCRIBED',
            message: `التطبيق (${expectedAppId ? `App ID: ${expectedAppId}` : 'المطلوب'}) غير مشترك في هذا الـ WABA (${connection.wabaId}). يرجى التحقق من اشتراك التطبيق في حساب واتساب للأعمال من Meta Dashboard.`,
            wabaId: connection.wabaId,
            appId: expectedAppId,
            subscribedAppsCount: subscribedApps.length,
          });
        }

        if (!connection.appId && matchedApp) {
          connection.appId = String(matchedApp.whatsapp_business_api_data?.id || matchedApp.id);
        }

        connection.webhookMode = MetaWebhookMode.GLOBAL;

      }

      connection.status = MetaConnectionStatus.WEBHOOK_ACTIVE;
      connection.webhookSubscribedAt = new Date();
      connection.lastError = null;
      await this.connectionRepository.save(connection);

      return {
        success: true,
        connectionId: connection.id,
        wabaId: connection.wabaId,
        appId: connection.appId || '',
        subscriptionVerified: true,
        webhookMode: (connection.webhookMode || MetaWebhookMode.GLOBAL).toUpperCase(),
        status: connection.status,
      };
    } catch (error: any) {
      if (error instanceof BadRequestException && (error.getResponse() as any)?.code) {
        throw error;
      }

      const meta = error?.response?.data?.error;
      const metaCode = meta?.code;
      const metaSubcode = meta?.error_subcode;
      const details = meta?.error_data?.details || meta?.message || error?.message || 'فشلت عملية الاشتراك في Webhook';
      const fbtraceId = meta?.fbtrace_id;

      connection.lastError = `Meta: ${details}${metaCode ? ` (code ${metaCode})` : ''}${metaSubcode ? ` (subcode ${metaSubcode})` : ''}`;
      connection.status = MetaConnectionStatus.ERROR;
      await this.connectionRepository.save(connection);

      this.logger.error(`Webhook subscription failed for connection ${connection.id}: ${connection.lastError}`);

      throw new BadRequestException({
        code: 'META_WEBHOOK_SUBSCRIBE_FAILED',
        message: connection.lastError,
        metaCode,
        metaSubcode,
        details,
        fbtraceId,
      });
    }
  }

  async syncTemplatesForUser(userId: string, organizationId?: string, options: { connectionId?: string; storeId?: string; scope?: MetaConnectionScope } = {}) {
    await this.organizationsService.assertCanManageIntegrations(userId, organizationId);
    const connection = await this.findForUser(userId, organizationId, { ...options, required: true }) as MetaWhatsAppConnection;
    const secretConnection = await this.getConnectionWithSecrets(connection.id);
    const accessToken = this.credentialEncryption.decryptSecret(secretConnection.accessToken)!;
    let url: string | null = `https://graph.facebook.com/${this.getGraphVersion()}/${connection.wabaId}/message_templates`;
    let params: any = { fields: 'id,name,status,category,language,components,quality_score', limit: 100 };
    const remoteTemplates: any[] = [];

    try {
      for (let page = 0; url && page < 20; page++) {
        const response = await axios.get(url, { headers: { Authorization: `Bearer ${accessToken}` }, params, timeout: 20000 });
        remoteTemplates.push(...(response.data?.data || []));
        url = response.data?.paging?.next || null;
        params = undefined;
      }
      const seen = new Set<string>();
      for (const remote of remoteTemplates) {
        const key = `${remote.name}::${remote.language}`;
        seen.add(key);
        let template = await this.templateRepository.findOne({ where: { connectionId: connection.id, name: remote.name, language: remote.language } });
        if (!template) template = this.templateRepository.create({ connectionId: connection.id, name: remote.name, language: remote.language });
        template.metaTemplateId = remote.id ? String(remote.id) : null;
        template.category = remote.category || null;
        template.status = remote.status || null;
        template.components = remote.components || [];
        template.qualityScore = remote.quality_score || null;
        await this.templateRepository.save(template);
      }
      const locals = await this.templateRepository.find({ where: { connectionId: connection.id } });
      const stale = locals.filter((item) => !seen.has(`${item.name}::${item.language}`));
      if (stale.length) await this.templateRepository.remove(stale);
      connection.templatesSyncedAt = new Date();
      connection.lastError = null;
      await this.connectionRepository.save(connection);
      return { synced: remoteTemplates.length, connectionId: connection.id, templates: await this.templateRepository.find({ where: { connectionId: connection.id }, order: { createdAt: 'DESC', name: 'ASC', language: 'ASC' } }) };
    } catch (error: any) {
      const message = this.metaErrorMessage(error);
      connection.lastError = message;
      await this.connectionRepository.save(connection);
      throw new BadRequestException(message);
    }
  }

  /** Newest first: the templates fetched last from Meta lead the list. */
  async listTemplatesForUser(userId: string, organizationId?: string, options: { connectionId?: string; storeId?: string; scope?: MetaConnectionScope } = {}) {
    const connection = await this.findForUser(userId, organizationId, { ...options, required: true }) as MetaWhatsAppConnection;
    return this.templateRepository.find({ where: { connectionId: connection.id }, order: { createdAt: 'DESC', name: 'ASC', language: 'ASC' } });
  }

  async sendTemplateForUser(userId: string, templateId: string, dto: SendWhatsAppTemplateDto, organizationId?: string) {
    const { connection, template, organization } = await this.getOwnedTemplate(userId, organizationId, templateId);
    const store = await this.resolveOutboundStore(userId, organization.id, connection, dto.storeId);
    if ((template.status || '').toUpperCase() !== 'APPROVED') throw new BadRequestException('Only APPROVED WhatsApp templates can be sent');
    return this.sendOneTemplate(store, connection, template, dto.to, dto);
  }

  /**
   * Uploads a template header file to Meta (the returned media id is what the send uses) and keeps a local
   * copy so the composer and campaign details can show it.
   */
  async uploadHeaderMediaForUser(userId: string, organizationId: string | undefined, connectionId: string, file: UploadedMediaFile) {
    const connection = await this.findForUser(userId, organizationId, { connectionId, required: true }) as MetaWhatsAppConnection;
    if (!file?.buffer?.length) throw new BadRequestException('اختر ملفًا لرفعه.');
    return this.storeHeaderMedia(connection, file.buffer, file.mimetype, file.originalname);
  }

  /** Reuses the sample file the template was approved with (its Meta example) as the header media. */
  async useTemplateSampleMediaForUser(userId: string, organizationId: string | undefined, templateId: string) {
    const { connection, template } = await this.getOwnedTemplate(userId, organizationId, templateId);
    const header = (template.components || []).find((component: any) => String(component.type).toUpperCase() === 'HEADER');
    const sampleUrl: string | undefined = header?.example?.header_handle?.[0];
    if (!sampleUrl) throw new BadRequestException('لا توجد صورة مثال محفوظة لهذا القالب في Meta.');
    const url = new URL(sampleUrl);
    const trustedHost = ['.fbcdn.net', '.fbsbx.com', '.whatsapp.net', '.facebook.com'].some((suffix) => url.hostname.endsWith(suffix));
    if (url.protocol !== 'https:' || !trustedHost) throw new BadRequestException('رابط صورة المثال غير مدعوم.');
    try {
      const response = await axios.get<ArrayBuffer>(sampleUrl, { responseType: 'arraybuffer', timeout: 30000, maxContentLength: HEADER_MEDIA_LIMITS.document });
      const mimeType = String(response.headers['content-type'] || '').split(';')[0].trim();
      return this.storeHeaderMedia(connection, Buffer.from(response.data), mimeType, `${template.name}${extensionForMime(mimeType)}`);
    } catch (error: any) {
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException('انتهت صلاحية صورة المثال لدى Meta. ارفع الصورة من جهازك بدلًا منها.');
    }
  }

  headerMediaPath(filename: string) {
    return join(this.headerMediaRoot(), filename);
  }

  private async storeHeaderMedia(connection: MetaWhatsAppConnection, buffer: Buffer, mimeType: string, originalName?: string) {
    const type = headerMediaType(mimeType);
    if (!type) throw new BadRequestException('نوع الملف غير مدعوم. المسموح: صور JPG/PNG، فيديو MP4، أو مستند PDF.');
    if (buffer.length > HEADER_MEDIA_LIMITS[type]) {
      throw new BadRequestException(`حجم الملف أكبر من المسموح (${Math.round(HEADER_MEDIA_LIMITS[type] / 1024 / 1024)} ميجابايت).`);
    }
    const secretConnection = await this.getConnectionWithSecrets(connection.id);
    const accessToken = this.credentialEncryption.decryptSecret(secretConnection.accessToken)!;
    const extension = extensionForMime(mimeType);
    const filename = originalName || `header${extension}`;
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', mimeType);
    form.append('file', new Blob([new Uint8Array(buffer)], { type: mimeType }), filename);
    let mediaId: string;
    try {
      const { data } = await axios.post(`https://graph.facebook.com/${this.getGraphVersion()}/${connection.phoneNumberId}/media`, form, {
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: 60000,
        maxBodyLength: Infinity,
      });
      mediaId = String(data?.id || '');
    } catch (error) {
      throw new BadRequestException(this.metaErrorMessage(error));
    }
    if (!mediaId) throw new BadRequestException('Meta لم يُرجع معرف الملف.');

    const file = `${randomBytes(16).toString('hex')}${extension}`;
    const root = this.headerMediaRoot();
    if (!existsSync(root)) mkdirSync(root, { recursive: true });
    writeFileSync(join(root, file), buffer);
    return { id: mediaId, type, mimeType, filename, file, size: buffer.length };
  }

  private headerMediaRoot() {
    return join(this.configService.get<string>('UPLOADS_DIR') || join(process.cwd(), 'uploads'), 'whatsapp-campaigns');
  }

  /**
   * A sign-in code over WhatsApp with the authentication template (META_WHATSAPP_OTP_TEMPLATE, default
   * mkhzin_login_otp, in WHATSAPP_LANGUAGE), sent from the organization's own connected number.
   * The template has one body variable (the code) and a copy-code button that carries the code too.
   * Not recorded in the inbox and not charged to the wallet: it is the platform's own security message.
   */
  async sendLoginOtp(organizationId: string, phone: string, code: string) {
    const name = (this.configService.get<string>('META_WHATSAPP_OTP_TEMPLATE') || 'mkhzin_login_otp').trim();
    const language = (this.configService.get<string>('WHATSAPP_LANGUAGE') || 'ar').trim();
    const to = this.normalizePhone(phone);
    if (!to) throw new BadRequestException('رقم الجوال غير صالح.');

    const { connection, template } = await this.loginOtpSender(organizationId, name, language);
    if (!connection) throw new ServiceUnavailableException('واتساب غير مربوط لهذه المنشأة. استخدم الرسالة النصية.');

    // A synced template tells whether it has the copy-code button; unsynced, assume the standard authentication layout.
    const hasButton = !template || (template.components || []).some((c: any) =>
      String(c?.type).toUpperCase() === 'BUTTONS' && (c.buttons || []).some((b: any) => ['URL', 'OTP', 'COPY_CODE'].includes(String(b?.type).toUpperCase())));
    const components: any[] = [{ type: 'body', parameters: [{ type: 'text', text: code }] }];
    if (hasButton) components.push({ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] });

    const secretConnection = await this.cachedConnection(connection.id);
    const accessToken = this.credentialEncryption.decryptSecret(secretConnection.accessToken)!;
    try {
      await axios.post(
        `https://graph.facebook.com/${this.getGraphVersion()}/${connection.phoneNumberId}/messages`,
        {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to,
          type: 'template',
          template: { name, language: { code: template?.language || language }, components },
        },
        { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }, timeout: 20000 },
      );
    } catch (error) {
      this.logger.error(`Login code over WhatsApp to ${to} failed: ${this.metaErrorMessage(error)}`);
      throw new ServiceUnavailableException('تعذر إرسال الرمز عبر واتساب. جرّب الرسالة النصية.');
    }
  }

  /** The organization's number that has the template approved; else its organization-wide number; else any of its numbers. */
  private async loginOtpSender(organizationId: string, name: string, language: string) {
    const templates = await this.templateRepository.createQueryBuilder('template')
      .innerJoinAndSelect('template.connection', 'connection')
      .where('connection.organizationId = :organizationId', { organizationId })
      .andWhere('template.name = :name', { name })
      .getMany();
    const approved = (t: WhatsAppTemplate) => String(t.status || '').toUpperCase() === 'APPROVED';
    const sameLanguage = (t: WhatsAppTemplate) => t.language === language || t.language.split('_')[0] === language;
    const template = templates.find((t) => approved(t) && sameLanguage(t)) || templates.find(approved) || null;
    if (template) return { connection: template.connection, template };

    const connections = await this.connectionRepository.find({ where: { organizationId }, order: { createdAt: 'ASC' } as any });
    const connection = connections.find((c) => c.scope === MetaConnectionScope.ORGANIZATION) || connections[0] || null;
    return { connection, template: null };
  }

  async findTemplateWithConnection(templateId: string) {
    const template = await this.templateRepository.findOne({ where: { id: templateId } });
    if (!template) return null;
    const connection = await this.connectionRepository.findOne({ where: { id: template.connectionId } });
    return connection ? { template, connection } : null;
  }

  async sendOneTemplate(
    store: Store,
    connection: MetaWhatsAppConnection,
    template: WhatsAppTemplate,
    to: string,
    dto: Partial<SendWhatsAppTemplateDto>,
    extraMetadata: Record<string, unknown> = {},
    // false for test sends: no customer record, no inbox conversation.
    record = true,
  ) {
    const secretConnection = await this.cachedConnection(connection.id);
    const accessToken = this.credentialEncryption.decryptSecret(secretConnection.accessToken)!;
    const buildResult = this.templatePayloadBuilder.validateAndBuild(template, dto);
    const components = buildResult.components;
    const normalizedTo = this.normalizePhone(to);
    if (!normalizedTo) throw new BadRequestException('Invalid WhatsApp phone number');

    const payload: any = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: normalizedTo,
      type: 'template',
      template: { name: template.name, language: { code: template.language } },
    };
    if (components.length) payload.template.components = components;

    const walletCharge = await this.billingService.chargeMetaUsageForStore(
      store.id,
      this.billingService.getTemplateUsageType(template.category),
      { referenceId: template.id, templateName: template.name, category: template.category || null, metaConnectionId: connection.id },
    );

    try {
      const { data } = await axios.post(
        `https://graph.facebook.com/${this.getGraphVersion()}/${connection.phoneNumberId}/messages`,
        payload,
        { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }, timeout: 20000 },
      );
      const customer = record
        ? await this.customersService.findOrCreate(store, normalizedTo, {
          fullName: `WhatsApp ${normalizedTo}`,
          phoneNumber: normalizedTo,
          whatsappId: normalizedTo,
        }, 'whatsapp')
        : null;
      const messageData = {
        from: 'me',
        text: buildResult.renderedPreview,
        type: 'template',
        isManual: true,
        timestamp: Date.now(),
        customerId: customer?.id,
        metadata: {
          whatsappMessageId: data?.messages?.[0]?.id,
          metaConnectionId: connection.id,
          templateId: template.id,
          templateName: template.name,
          templateLanguage: template.language,
          templateParameters: {
            body: dto.bodyParameters || [],
            header: dto.headerParameters || [],
            button: dto.buttonParameters || [],
            otp: dto.otpCode || null,
          },
          status: 'accepted',
          walletTransactionId: walletCharge?.id || null,
          ...extraMetadata,
        },
      };
      if (!record) return { success: true, meta: data, message: messageData };
      await this.conversationsService.addMessage(normalizedTo, store.id, 'whatsapp', messageData);
      this.eventsGateway.server.to(`store_${store.id}`).emit('new_message', { ...messageData, customerPhone: normalizedTo, platform: 'whatsapp', storeId: store.id });
      this.eventsGateway.server.to(`organization_${connection.organizationId}`).emit('organization_message', { ...messageData, customerPhone: normalizedTo, platform: 'whatsapp', storeId: store.id, organizationId: connection.organizationId });
      return { success: true, meta: data, message: messageData };
    } catch (error: any) {
      if (walletCharge) await this.billingService.refundMetaUsage(walletCharge.id, 'Meta template send failed');
      throw new BadRequestException(this.metaErrorMessage(error));
    }
  }

  /** Fills the {{customer.*}} tokens for one recipient. Generated placeholder names use the fallback instead. */
  personalizeTemplateDto(
    dto: Partial<SendWhatsAppTemplateBulkDto>,
    customer: { fullName?: string | null; phoneNumber?: string | null; whatsappId?: string | null; email?: string | null; storeName?: string | null; store?: { name?: string } | null },
  ) {
    const phone = customer.phoneNumber || customer.whatsappId || '';
    const name = this.customersService.isPlaceholderName(customer.fullName, phone)
      ? (dto.nameFallback?.trim() || DEFAULT_NAME_FALLBACK)
      : String(customer.fullName);
    const replace = (value: string) => String(value || '')
      .replace(/\{\{customer\.fullName\}\}/g, name)
      .replace(/\{\{customer\.phoneNumber\}\}/g, phone)
      .replace(/\{\{customer\.email\}\}/g, customer.email || '')
      .replace(/\{\{customer\.branchName\}\}/g, customer.storeName || customer.store?.name || '');

    const personalizeButton = (btn: any) => {
      if (typeof btn === 'string') return replace(btn);
      if (typeof btn === 'object' && btn) {
        return {
          ...btn,
          text: btn.text ? replace(btn.text) : undefined,
          payload: btn.payload ? replace(btn.payload) : undefined,
        };
      }
      return btn;
    };

    return {
      otpCode: dto.otpCode ? replace(dto.otpCode) : undefined,
      bodyParameters: (dto.bodyParameters || []).map(replace),
      headerParameters: (dto.headerParameters || []).map(replace),
      buttonParameters: (dto.buttonParameters || []).map(personalizeButton),
      headerMedia: dto.headerMedia,
      components: dto.components,
    };
  }


  /**
   * Button clicks Meta counted for a template between two dates, per button per UTC day (template_analytics).
   * Covers URL buttons too, which send no webhook. Totals only: Meta does not say who clicked.
   */
  async templateButtonClicks(
    connectionId: string,
    template: { templateId: string | null; name: string; language: string },
    from: Date,
    to: Date,
  ): Promise<{ day: number; type: string; text: string; count: number }[]> {
    const local = (template.templateId && await this.templateRepository.findOne({ where: { id: template.templateId } }))
      || await this.templateRepository.findOne({ where: { connectionId, name: template.name, language: template.language } });
    if (!local?.metaTemplateId) throw new NotFoundException('Template is not synced from Meta');

    const secretConnection = await this.cachedConnection(connectionId);
    const accessToken = this.credentialEncryption.decryptSecret(secretConnection.accessToken)!;
    const rows: { day: number; type: string; text: string; count: number }[] = [];
    let url: string | null = `https://graph.facebook.com/${this.getGraphVersion()}/${secretConnection.wabaId}/template_analytics`;
    let params: Record<string, string | number> | undefined = {
      start: Math.floor(from.getTime() / 1000),
      end: Math.floor(to.getTime() / 1000),
      granularity: 'DAILY',
      metric_types: JSON.stringify(['CLICKED']),
      template_ids: JSON.stringify([local.metaTemplateId]),
    };
    try {
      for (let page = 0; url && page < 10; page++) {
        const response = await axios.get(url, { headers: { Authorization: `Bearer ${accessToken}` }, params, timeout: 15000 });
        for (const group of response.data?.data || []) {
          for (const point of group?.data_points || []) {
            const day = Number(point?.start || 0) * 1000;
            for (const click of point?.clicked || []) {
              const count = Number(click?.count || 0);
              if (count > 0) rows.push({ day, type: String(click?.type || 'unknown'), text: String(click?.button_content || ''), count });
            }
          }
        }
        url = response.data?.paging?.next || null;
        params = undefined;
      }
    } catch (error: any) {
      throw new BadRequestException(this.metaErrorMessage(error));
    }
    return rows;
  }

  async getWebhookConnection(connectionId: string) {
    return this.cachedConnection(connectionId);
  }

  /** getConnectionWithSecrets for hot paths (webhooks, campaign sends); at most HOT_CACHE_MS stale. */
  private cachedConnection(id: string) {
    const hit = this.hotConnections.get(id);
    if (hit && Date.now() - hit.at < HOT_CACHE_MS) return hit.value;
    const value = this.getConnectionWithSecrets(id);
    this.hotConnections.set(id, { at: Date.now(), value });
    value.catch(() => this.hotConnections.delete(id));
    return value;
  }

  async verifyWebhook(connectionId: string, mode: string, token: string, challenge: string) {
    const connection = await this.getConnectionWithSecrets(connectionId);
    const expected = this.credentialEncryption.decryptSecret(connection.verifyToken);
    if (mode === 'subscribe' && expected && this.safeEqual(token || '', expected)) return challenge;
    throw new UnauthorizedException('Webhook verification failed');
  }

  verifyWebhookSignature(connection: MetaWhatsAppConnection, signature?: string, rawBody?: Buffer, payload?: any) {
    const ownSecret = connection.appSecret ? this.credentialEncryption.decryptSecret(connection.appSecret) : undefined;
    const appSecret = ownSecret || this.configService.get<string>('META_APP_SECRET');
    if (!appSecret) throw new UnauthorizedException('Meta App Secret is not configured for this connection');
    if (!signature?.startsWith('sha256=')) throw new UnauthorizedException('Missing Meta webhook signature');
    const body = rawBody || Buffer.from(JSON.stringify(payload || {}));
    const expected = `sha256=${createHmac('sha256', appSecret).update(body).digest('hex')}`;
    if (!this.safeEqual(signature, expected)) throw new UnauthorizedException('Invalid Meta webhook signature');
  }

  async touchWebhook(connectionId: string) {
    const last = this.webhookTouchedAt.get(connectionId) || 0;
    if (Date.now() - last < HOT_CACHE_MS) return;
    this.webhookTouchedAt.set(connectionId, Date.now());
    await this.connectionRepository.update({ id: connectionId }, { lastWebhookAt: new Date(), lastError: null });
  }

  async resolveInboundStore(connection: MetaWhatsAppConnection, customerPhone: string) {
    if (connection.scope === MetaConnectionScope.STORE) {
      if (!connection.storeId) throw new NotFoundException('Meta branch connection has no branch');
      return this.organizationsService.assertStoreBelongsToOrganization(connection.organizationId, connection.storeId);
    }
    if (connection.inboundRouting === MetaInboundRouting.LAST_CUSTOMER_STORE) {
      const previous = await this.customersService.findMostRecentStoreForPhone(connection.organizationId, customerPhone);
      if (previous) return previous;
    }
    if (connection.defaultStoreId) return this.organizationsService.assertStoreBelongsToOrganization(connection.organizationId, connection.defaultStoreId);
    const stores = await this.organizationsService.listStoresByOrganization(connection.organizationId);
    if (!stores.length) throw new NotFoundException('No branch exists for this organization');
    return stores[0];
  }

  async getOrganizationStoreIds(connection: MetaWhatsAppConnection) {
    if (connection.scope === MetaConnectionScope.STORE) return connection.storeId ? [connection.storeId] : [];
    const hit = this.hotStoreIds.get(connection.organizationId);
    if (hit && Date.now() - hit.at < HOT_CACHE_MS) return hit.value;
    const value = this.organizationsService.listStoresByOrganization(connection.organizationId).then((stores) => stores.map((store) => store.id));
    this.hotStoreIds.set(connection.organizationId, { at: Date.now(), value });
    value.catch(() => this.hotStoreIds.delete(connection.organizationId));
    return value;
  }

  async findChannelForConnection(connection: MetaWhatsAppConnection, storeId?: string) {
    const targetStoreId = storeId || connection.storeId || connection.defaultStoreId;
    if (!targetStoreId) throw new NotFoundException('No branch is available for this WhatsApp connection');
    const findChannel = () => this.channelRepository.createQueryBuilder('channel')
      .leftJoinAndSelect('channel.store', 'store')
      .leftJoinAndSelect('store.owner', 'owner')
      .where('store.id = :storeId', { storeId: targetStoreId })
      .andWhere('channel.type = :type', { type: ChannelType.WHATSAPP })
      .andWhere("channel.credentials->>'metaConnectionId' = :connectionId", { connectionId: connection.id })
      .getOne();
    const channel = await findChannel();
    if (channel) return channel;

    // Branches added after the organization number was saved have no channel yet; create it instead of dropping the message.
    if (connection.scope === MetaConnectionScope.ORGANIZATION || connection.storeId === targetStoreId) {
      const store = await this.organizationsService.assertStoreBelongsToOrganization(connection.organizationId, targetStoreId);
      const secretConnection = await this.getConnectionWithSecrets(connection.id);
      await this.upsertWhatsAppChannel(secretConnection, store.id);
      this.logger.log(`Created missing WhatsApp channel for branch ${store.id} on connection ${connection.id}`);
      const created = await findChannel();
      if (created) return created;
    }
    throw new NotFoundException('WhatsApp channel not found for connection and branch');
  }

  async getOwnedTemplate(userId: string, organizationId: string | undefined, templateId: string) {
    const organization = await this.organizationsService.getForUser(userId, organizationId);
    const template = await this.templateRepository.findOne({ where: { id: templateId } });
    if (!template) throw new NotFoundException('WhatsApp template not found');
    const connection = await this.connectionRepository.findOne({ where: { id: template.connectionId, organizationId: organization.id } });
    if (!connection) throw new NotFoundException('WhatsApp template is not available in this organization');
    return { organization, connection, template };
  }

  private async resolveOutboundStore(userId: string, organizationId: string, connection: MetaWhatsAppConnection, requestedStoreId?: string) {
    if (connection.scope === MetaConnectionScope.STORE) {
      if (!connection.storeId) throw new BadRequestException('Store-scoped Meta connection is missing its branch');
      if (requestedStoreId && requestedStoreId !== connection.storeId) throw new BadRequestException('This WhatsApp number belongs to another branch');
      return (await this.organizationsService.getStoreForUser(userId, organizationId, connection.storeId)).store;
    }
    if (requestedStoreId) return (await this.organizationsService.getStoreForUser(userId, organizationId, requestedStoreId)).store;
    if (connection.defaultStoreId) {
      try { return (await this.organizationsService.getStoreForUser(userId, organizationId, connection.defaultStoreId)).store; } catch {}
    }
    return (await this.organizationsService.getStoreForUser(userId, organizationId)).store;
  }

  private async findForUser(
    userId: string,
    organizationId: string | undefined,
    options: { connectionId?: string; storeId?: string; scope?: MetaConnectionScope; required: boolean },
  ) {
    const organization = await this.organizationsService.getForUser(userId, organizationId);
    let connection: MetaWhatsAppConnection | null = null;
    if (options.connectionId) connection = await this.connectionRepository.findOne({ where: { id: options.connectionId, organizationId: organization.id } });
    else {
      const scope = options.scope || MetaConnectionScope.STORE;
      if (scope === MetaConnectionScope.STORE) {
        const { store } = await this.organizationsService.getStoreForUser(userId, organization.id, options.storeId);
        connection = await this.findByScope(organization.id, scope, store.id);
      } else connection = await this.findByScope(organization.id, scope, null);
    }
    if (!connection && options.required) throw new NotFoundException(options.scope === MetaConnectionScope.ORGANIZATION ? 'Organization Meta WhatsApp connection is not configured' : 'Meta WhatsApp connection is not configured for this branch');
    return connection;
  }

  private async findByScope(organizationId: string, scope: MetaConnectionScope, storeId: string | null) {
    const query = this.connectionRepository.createQueryBuilder('connection')
      .where('connection.organizationId = :organizationId', { organizationId })
      .andWhere('connection.scope = :scope', { scope });
    if (scope === MetaConnectionScope.ORGANIZATION) query.andWhere('connection.storeId IS NULL');
    else query.andWhere('connection.storeId = :storeId', { storeId });
    return query.getOne();
  }

  private async getConnectionWithSecrets(id: string) {
    const connection = await this.connectionRepository.createQueryBuilder('connection')
      .addSelect(['connection.accessToken', 'connection.verifyToken', 'connection.appSecret'])
      .leftJoinAndSelect('connection.store', 'store')
      .leftJoinAndSelect('connection.defaultStore', 'defaultStore')
      .where('connection.id = :id', { id })
      .getOne();
    if (!connection) throw new NotFoundException('Meta WhatsApp connection not found');
    return connection;
  }

  private async syncWhatsAppChannels(connection: MetaWhatsAppConnection, userId: string) {
    const secretConnection = await this.getConnectionWithSecrets(connection.id);
    const stores = connection.scope === MetaConnectionScope.STORE
      ? [await this.organizationsService.assertStoreBelongsToOrganization(connection.organizationId, connection.storeId!)]
      : await this.organizationsService.listStoresByOrganization(connection.organizationId);

    for (const store of stores) await this.upsertWhatsAppChannel(secretConnection, store.id);
  }

  private async upsertWhatsAppChannel(secretConnection: MetaWhatsAppConnection, storeId: string) {
    let channel = await this.channelRepository.createQueryBuilder('channel')
      .leftJoin('channel.store', 'store')
      .where('store.id = :storeId', { storeId })
      .andWhere('channel.type = :type', { type: ChannelType.WHATSAPP })
      .andWhere("channel.credentials->>'metaConnectionId' = :connectionId", { connectionId: secretConnection.id })
      .getOne();
    const credentials = {
      phoneNumberId: secretConnection.phoneNumberId,
      displayPhoneNumber: secretConnection.displayPhoneNumber,
      businessAccountId: secretConnection.wabaId,
      accessToken: secretConnection.accessToken,
      metaConnectionId: secretConnection.id,
      metaScope: secretConnection.scope,
    };
    if (!channel) channel = this.channelRepository.create({ type: ChannelType.WHATSAPP, status: ChannelStatus.ACTIVE, credentials, store: { id: storeId } as Store });
    else { channel.status = ChannelStatus.ACTIVE; channel.credentials = credentials; }
    await this.channelRepository.save(channel);
  }

  private toPublicConnection(connection: MetaWhatsAppConnection) {
    return {
      id: connection.id,
      organizationId: connection.organizationId,
      scope: connection.scope,
      storeId: connection.storeId,
      defaultStoreId: connection.defaultStoreId,
      inboundRouting: connection.inboundRouting,
      mode: connection.mode,
      appId: connection.appId,
      appSecret: connection.appSecret ? '********' : '',
      wabaId: connection.wabaId,
      phoneNumberId: connection.phoneNumberId,
      displayPhoneNumber: connection.displayPhoneNumber,
      accessToken: connection.accessToken ? '********' : '',
      verifyToken: this.credentialEncryption.decryptSecret(connection.verifyToken),
      webhookUrl: this.resolveWebhookUrl(connection),
      status: connection.status,
      webhookMode: (connection.webhookMode || MetaWebhookMode.GLOBAL).toUpperCase(),
      lastError: connection.lastError,
      webhookSubscribedAt: connection.webhookSubscribedAt,
      lastWebhookAt: connection.lastWebhookAt,
      templatesSyncedAt: connection.templatesSyncedAt,
      graphApiVersion: this.getGraphVersion(),
    };
  }

  private resolveWebhookUrl(connection: MetaWhatsAppConnection): string {
    const currentBuild = this.buildWebhookUrl(connection.id);
    if (!connection.webhookUrl || connection.webhookUrl.includes('localhost') || connection.webhookUrl.includes('127.0.0.1')) {
      return currentBuild;
    }
    return connection.webhookUrl;
  }

  private buildWebhookUrl(connectionId: string) {
    const base = (
      this.configService.get<string>('PUBLIC_WEBHOOK_URL') ||
      this.configService.get<string>('PUBLIC_API_URL') ||
      this.configService.get<string>('WEBHOOK_BASE_URL') ||
      (this.configService.get<string>('APP_DOMAIN') ? `https://${this.configService.get<string>('APP_DOMAIN')}` : '') ||
      `http://localhost:${this.configService.get<string>('PORT') || 3000}`
    ).trim().replace(/\/$/, '');
    return `${base}/webhooks/meta/whatsapp/${connectionId}`;
  }

  private getGraphVersion() {
    return this.configService.get<string>('META_GRAPH_API_VERSION') || 'v26.0';
  }

  private normalizePhone(value: string) {
    return normalizePhoneNumber(value);
  }

  private metaErrorMessage(error: any) {
    const meta = error?.response?.data?.error;
    if (meta) {
      const details = meta.error_data?.details || meta.message || 'Meta request failed';
      return `Meta: ${details}${meta.code ? ` (code ${meta.code})` : ''}${meta.error_subcode ? ` (subcode ${meta.error_subcode})` : ''}${meta.fbtrace_id ? ` [fbtrace_id: ${meta.fbtrace_id}]` : ''}`;
    }
    return error?.message || 'Meta request failed';
  }

  private safeEqual(a: string, b: string) {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
  }

}
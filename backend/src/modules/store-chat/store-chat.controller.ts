import { Body, Controller, Get, HttpException, Post, Query, Request } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Access } from '../organizations/access';
import { User } from '../users/entities/user.entity';
import { StoreChatService } from './store-chat.service';
import { ProductSearchService } from './product-search.service';

/** Mkhzin store chats inside the platform, for the organizations allowed in MKHZIN_STORE_ORG_IDS. */
@ApiTags('Store chat')
@ApiBearerAuth()
@Access('conversations')
@Controller('store-chat')
export class StoreChatController {
  constructor(
    private readonly storeChat: StoreChatService,
    private readonly products: ProductSearchService,
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  @Get('status')
  @ApiOperation({ summary: 'Whether store chats are enabled for the caller organization' })
  status(@Request() req) {
    const enabled = this.storeChat.isEnabledFor(req.user.organizationId);
    // Labels and keys only; the branch URLs stay on the server
    return {
      enabled,
      branches: enabled ? this.storeChat.branches.map(({ key, label }) => ({ key, label })) : [],
      productSearch: this.products.isEnabledFor(req.user.organizationId),
    };
  }

  @Get('products/stores')
  @ApiOperation({ summary: 'ERP stores/branches to search products in' })
  productStores(@Request() req) {
    this.products.assertEnabled(req.user.organizationId);
    return this.products.stores();
  }

  @Get('products')
  @ApiOperation({ summary: 'Search products of one ERP store by name, SKU or barcode (prices include VAT)' })
  searchProducts(@Request() req, @Query() query: Record<string, string>) {
    this.products.assertEnabled(req.user.organizationId);
    const storeId = String(query.storeId || '').trim();
    if (!/^\d{1,6}$/.test(storeId)) throw new HttpException('اختر الفرع أولاً', 400);
    const page = Math.min(10000, Math.max(1, Math.trunc(Number(query.page) || 1)));
    return this.products.search(storeId, String(query.q || '').slice(0, 200), page);
  }

  @Get('needs-reply-count')
  @ApiOperation({ summary: 'Store chats waiting on a reply, summed over all branches (sidebar badge)' })
  needsReplyCount(@Request() req) {
    this.storeChat.assertEnabled(req.user.organizationId);
    return this.storeChat.needsReplyCount();
  }

  @Get('customer-lookup')
  @ApiOperation({ summary: 'The app account(s) of a phone number in every store branch, with a link to each in the store dashboard' })
  customerLookup(@Request() req, @Query('phone') phone?: string) {
    this.storeChat.assertEnabled(req.user.organizationId);
    const digits = String(phone ?? '').replace(/\D/g, '');
    if (digits.length < 9 || digits.length > 15) throw new HttpException('رقم الجوال غير صالح', 400);
    return this.storeChat.lookupCustomer(digits);
  }

  @Get('order-lookup')
  @ApiOperation({ summary: 'An order by number in every store branch, with shipping and preparation status and a link to it in the store dashboard' })
  orderLookup(@Request() req, @Query('orderNumber') orderNumber?: string) {
    this.storeChat.assertEnabled(req.user.organizationId);
    const q = String(orderNumber ?? '').trim().replace(/^#/, '');
    if (q.length < 3 || q.length > 40 || !/^[\p{L}\p{N}\-_ ]+$/u.test(q)) throw new HttpException('رقم الطلب غير صالح', 400);
    return this.storeChat.lookupOrder(q);
  }

  @Get('unread-total-count')
  unreadTotal(@Request() req, @Query('branch') branch?: string) {
    this.storeChat.assertEnabled(req.user.organizationId);
    return this.storeChat.request(branch, 'GET', '/unread-total-count');
  }

  @Get('customers')
  customers(@Request() req, @Query('branch') branch?: string) {
    this.storeChat.assertEnabled(req.user.organizationId);
    return this.storeChat.request(branch, 'GET', '/customers-with-unread');
  }

  @Get('unread-count')
  unreadCount(@Request() req, @Query('customerId') customerId: string, @Query('branch') branch?: string) {
    this.storeChat.assertEnabled(req.user.organizationId);
    return this.storeChat.request(branch, 'GET', '/unread-count', { params: { customerId: StoreChatService.assertUuid(customerId) } });
  }

  @Get('messages')
  messages(@Request() req, @Query() query: Record<string, string>) {
    this.storeChat.assertEnabled(req.user.organizationId);
    const branch = query.branch;
    const params: Record<string, unknown> = { customerId: StoreChatService.assertUuid(query.customerId) };
    if (query.cursor) params.cursor = StoreChatService.assertUuid(query.cursor, 'cursor');
    if (query.limit) params.limit = Math.min(100, Math.max(1, Math.trunc(Number(query.limit) || 30)));
    return this.storeChat.request(branch, 'GET', '/messages', { params });
  }

  @Post('messages')
  async send(@Request() req, @Body() body: { customerId?: string; content?: string; branch?: string }) {
    this.storeChat.assertEnabled(req.user.organizationId);
    const customerId = StoreChatService.assertUuid(body?.customerId);
    const content = String(body?.content ?? '').trim();
    if (!content) throw new HttpException('اكتب الرسالة أولاً', 400);
    if (content.length > 2000) throw new HttpException('الرسالة أطول من 2000 حرف', 400);

    // The sender's name comes from the signed-in user, never from the browser
    const user = await this.users.findOne({ where: { id: req.user.id } });
    const senderName = (user?.fullName || req.user.email || '').trim().slice(0, 100) || undefined;

    return this.storeChat.request(body?.branch, 'POST', '/messages', { data: { customerId, content, senderName } });
  }

  @Get('customer-shipments')
  shipments(@Request() req, @Query() query: Record<string, string>) {
    this.storeChat.assertEnabled(req.user.organizationId);
    const branch = query.branch;
    return this.storeChat.request(branch, 'GET', '/customer-shipments', {
      params: { customerId: StoreChatService.assertUuid(query.customerId), ...StoreChatService.pageParams(query) },
    });
  }

  @Get('customer-returns')
  returns(@Request() req, @Query() query: Record<string, string>) {
    this.storeChat.assertEnabled(req.user.organizationId);
    const branch = query.branch;
    return this.storeChat.request(branch, 'GET', '/customer-returns', {
      params: { customerId: StoreChatService.assertUuid(query.customerId), ...StoreChatService.pageParams(query) },
    });
  }
}

import { StoreChatService } from './store-chat.service';

describe('store chat needs-reply count', () => {
  it('counts unread chats and chats where the customer wrote last', () => {
    expect(StoreChatService.countNeedsReply([
      { unreadCount: 2, lastMessage: { senderType: 'CUSTOMER' } },
      { unreadCount: 0, lastMessage: { senderType: 'CUSTOMER' } },
      { unreadCount: 0, lastMessage: { senderType: 'EMPLOYEE' } },
      { unreadCount: 0, lastMessage: null },
      { unreadCount: 1 },
    ])).toBe(3);
  });

  it('treats a malformed answer as nothing waiting', () => {
    expect(StoreChatService.countNeedsReply(null)).toBe(0);
    expect(StoreChatService.countNeedsReply({})).toBe(0);
  });
});

describe('store customer lookup', () => {
  const env: Record<string, string> = {
    MKHZIN_STORE_BRANCHES: 'tabuk|تبوك|https://a.example,qassim|القصيم|https://b.example',
    MKHZIN_STORE_API_TOKEN: 'x'.repeat(40),
  };
  const service = new StoreChatService({ get: (k: string) => env[k] } as any);
  const id = '11111111-2222-4333-8444-555555555555';

  it('links each match to the store dashboard on its branch, and marks a branch that is down', async () => {
    jest.spyOn(service, 'request').mockImplementation(async (branch?: string) => {
      if (branch === 'qassim') throw new Error('down');
      return [{ customerId: id, firstName: 'محمد' }, { customerId: 'not-a-uuid' }] as any;
    });
    const result = await service.lookupCustomer('966500000000');
    expect(result).toEqual([
      { key: 'tabuk', label: 'تبوك', ok: true, customers: [expect.objectContaining({ customerId: id, adminUrl: `https://admin.mkhzin-store.com/cashback/${id}?branch=tabuk` })] },
      { key: 'qassim', label: 'القصيم', ok: false, customers: [] },
    ]);
  });
});

describe('store order lookup', () => {
  const env: Record<string, string> = {
    MKHZIN_STORE_BRANCHES: 'tabuk|تبوك|https://a.example,hafar|حفر الباطن|https://c.example',
    MKHZIN_STORE_API_TOKEN: 'x'.repeat(40),
  };
  const service = new StoreChatService({ get: (k: string) => env[k] } as any);
  const id = '11111111-2222-4333-8444-555555555555';

  it('asks every branch and links each order to its page on that branch', async () => {
    const spy = jest.spyOn(service, 'request').mockImplementation(async (branch?: string) => {
      if (branch === 'hafar') throw new Error('down');
      return [{ orderId: id, orderNumber: 'ORD-7123' }, { orderId: 'bad' }] as any;
    });
    const result = await service.lookupOrder('7123');
    expect(spy).toHaveBeenCalledWith('tabuk', 'GET', '/order-lookup', { params: { orderNumber: '7123' } });
    expect(result).toEqual([
      { key: 'tabuk', label: 'تبوك', ok: true, orders: [expect.objectContaining({ orderNumber: 'ORD-7123', adminUrl: `https://admin.mkhzin-store.com/orders/${id}?branch=tabuk` })] },
      { key: 'hafar', label: 'حفر الباطن', ok: false, orders: [] },
    ]);
  });
});

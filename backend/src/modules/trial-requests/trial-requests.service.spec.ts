import { TrialRequestsService } from './trial-requests.service';

function setup() {
  const saved: any[] = [];
  const repo = {
    create: (data: any) => data,
    save: jest.fn(async (data: any) => { saved.push(data); return { id: 'r1', ...data }; }),
  };
  const service = new TrialRequestsService(repo as any);
  return { service, repo, saved };
}

describe('TrialRequestsService', () => {
  const valid = { name: '  محمد  ', phone: '055 123 4567', company: 'شركة المثال', message: '' };

  it('normalizes Saudi mobile numbers', () => {
    expect(TrialRequestsService.normalizePhone('0551234567')).toBe('966551234567');
    expect(TrialRequestsService.normalizePhone('+966 55 123 4567')).toBe('966551234567');
    expect(TrialRequestsService.normalizePhone('00966551234567')).toBe('966551234567');
    expect(TrialRequestsService.normalizePhone('551234567')).toBe('966551234567');
  });

  it('saves a valid request', async () => {
    const { service, saved } = setup();
    await expect(service.create(valid, '1.1.1.1')).resolves.toEqual({ ok: true });
    expect(saved[0]).toMatchObject({ name: 'محمد', phone: '966551234567', company: 'شركة المثال', message: null, status: 'new' });
  });

  it('rejects missing or malformed fields', async () => {
    const { service } = setup();
    await expect(service.create({ ...valid, name: 'a' }, null)).rejects.toThrow('الاسم مطلوب');
    await expect(service.create({ ...valid, company: '' }, null)).rejects.toThrow('اسم المنشأة مطلوب');
    await expect(service.create({ ...valid, phone: '12ab' }, null)).rejects.toThrow('رقم الجوال غير صحيح');
  });

  it('silently drops bots that fill the hidden field', async () => {
    const { service, repo } = setup();
    await expect(service.create({ ...valid, website: 'spam.example' }, null)).resolves.toEqual({ ok: true });
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('limits how many requests one address may send', async () => {
    const { service } = setup();
    for (let i = 0; i < 5; i += 1) await service.create(valid, '2.2.2.2');
    await expect(service.create(valid, '2.2.2.2')).rejects.toThrow('أرسلت عدة طلبات');
    await expect(service.create(valid, '3.3.3.3')).resolves.toEqual({ ok: true });
  });
});

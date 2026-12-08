import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { loadPhoneNumber, setPhoneNumber } from './contact.js';
import { UpdateProfileDto } from './profile.dto.js';

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  upsert: vi.fn(),
  deleteMany: vi.fn(),
  auditEvent: vi.fn(),
}));

vi.mock('../lib/prisma.js', () => ({
  prisma: {
    userContact: {
      findUnique: mocks.findUnique,
      upsert: mocks.upsert,
      deleteMany: mocks.deleteMany,
    },
  },
}));
vi.mock('../cipseq/audit.js', () => ({ auditEvent: mocks.auditEvent }));

const PHONE = '+919876543210';

describe('contact', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.findUnique.mockResolvedValue(null);
    mocks.deleteMany.mockResolvedValue({ count: 0 });
  });

  it('loads null when no number was given', async () => {
    await expect(loadPhoneNumber('user-1')).resolves.toBeNull();
  });

  it('stores a new number and audits that it was set, never the number', async () => {
    await setPhoneNumber('user-1', PHONE);
    expect(mocks.upsert).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      create: { userId: 'user-1', phoneNumber: PHONE },
      update: { phoneNumber: PHONE },
    });
    expect(mocks.auditEvent).toHaveBeenCalledWith(
      'user-1',
      'account.phone_set',
      null,
    );
  });

  it('changes nothing when the same number is sent again', async () => {
    mocks.findUnique.mockResolvedValue({ phoneNumber: PHONE });
    await setPhoneNumber('user-1', PHONE);
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.auditEvent).not.toHaveBeenCalled();
  });

  it('removes it with null, and audits only if there was one', async () => {
    await setPhoneNumber('user-1', null);
    expect(mocks.auditEvent).not.toHaveBeenCalled();

    mocks.deleteMany.mockResolvedValue({ count: 1 });
    await setPhoneNumber('user-1', null);
    expect(mocks.auditEvent).toHaveBeenCalledWith(
      'user-1',
      'account.phone_removed',
      null,
    );
  });

  it('still succeeds when the audit write fails', async () => {
    mocks.auditEvent.mockRejectedValue(new Error('down'));
    await expect(setPhoneNumber('user-1', PHONE)).resolves.toBeUndefined();
  });

  describe('phoneNumber validation', () => {
    const errors = (phoneNumber: unknown) =>
      validateSync(plainToInstance(UpdateProfileDto, { phoneNumber }));

    it.each([PHONE, '+14155550123', '+447911123456', null, undefined])(
      'accepts %s',
      (value) => {
        expect(errors(value)).toEqual([]);
      },
    );

    it.each([
      '9876543210',
      '+91 98765 43210',
      '+0123456789',
      '+1234',
      '+1234567890123456',
      12345678,
    ])('refuses %s', (value) => {
      expect(errors(value)).not.toEqual([]);
    });
  });
});

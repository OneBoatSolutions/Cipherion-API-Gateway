const { adminApiKey, auditCreate, tx, findUsers, send } = vi.hoisted(() => {
  const adminApiKey = {
    findUnique: vi.fn(),
    update: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
    updateMany: vi.fn(),
  };
  const auditCreate = vi.fn();
  return {
    adminApiKey,
    auditCreate,
    tx: {
      $executeRaw: vi.fn(),
      adminApiKey,
      auditEvent: { create: auditCreate },
    },
    findUsers: vi.fn(),
    send: vi.fn(),
  };
});
vi.mock('../lib/cipseq-prisma.js', () => ({
  cipseqPrisma: {
    adminApiKey,
    $transaction: (run: (client: typeof tx) => unknown) => run(tx),
  },
}));
vi.mock('../lib/prisma.js', () => ({
  prisma: {
    user: {
      findMany: (...args: unknown[]) => findUsers(...args),
      findUnique: vi.fn(),
    },
  },
}));
vi.mock('../lib/mailer.js', () => ({
  mailer: { send: (...a: unknown[]) => send(...a) },
}));

import { ConflictException, NotFoundException } from '@nestjs/common';
import {
  ADMIN_KEY_PATTERN,
  createAdminKey,
  findAdminKey,
  hashAdminKey,
  MAX_ACTIVE_ADMIN_KEYS,
  revokeAdminKey,
} from './admin-keys.js';

const KEY = `cip_admin_${'A'.repeat(43)}`;

describe('admin API keys', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    adminApiKey.update.mockResolvedValue({});
    findUsers.mockResolvedValue([]);
  });

  it('creates a random key, storing only its hash', async () => {
    adminApiKey.count.mockResolvedValue(0);
    adminApiKey.create.mockImplementation(({ data }) => ({
      id: 'key-1',
      name: data.name,
      keyPrefix: data.keyPrefix,
      createdAt: new Date(),
    }));

    const created = await createAdminKey('master-1', 'Dashboard');

    expect(created.key).toMatch(ADMIN_KEY_PATTERN);
    const { data } = adminApiKey.create.mock.calls[0][0];
    expect(data.keyHash).toBe(hashAdminKey(created.key));
    expect(data).not.toHaveProperty('key');
    expect(created.key.startsWith(data.keyPrefix)).toBe(true);
    expect(auditCreate.mock.calls[0][0].data).toMatchObject({
      action: 'admin_key.created',
      metadata: { keyId: 'key-1', name: 'Dashboard' },
    });
    expect(JSON.stringify(auditCreate.mock.calls)).not.toContain(created.key);
  });

  it(`refuses an 11th active key`, async () => {
    adminApiKey.count.mockResolvedValue(MAX_ACTIVE_ADMIN_KEYS);
    await expect(createAdminKey('master-1', 'One more')).rejects.toThrow(
      ConflictException,
    );
    expect(adminApiKey.create).not.toHaveBeenCalled();
  });

  it('finds a valid key and records its use', async () => {
    adminApiKey.findUnique.mockResolvedValue({
      id: 'key-1',
      revokedAt: null,
      lastUsedAt: null,
    });
    await expect(findAdminKey(KEY)).resolves.toBe('key-1');
    expect(adminApiKey.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { keyHash: hashAdminKey(KEY) } }),
    );
    expect(adminApiKey.update).toHaveBeenCalled();
  });

  it('records use at most once a minute', async () => {
    adminApiKey.findUnique.mockResolvedValue({
      id: 'key-1',
      revokedAt: null,
      lastUsedAt: new Date(Date.now() - 5_000),
    });
    await findAdminKey(KEY);
    expect(adminApiKey.update).not.toHaveBeenCalled();
  });

  it('refuses a revoked key, an unknown key and a malformed one', async () => {
    adminApiKey.findUnique.mockResolvedValueOnce({
      id: 'key-1',
      revokedAt: new Date(),
      lastUsedAt: null,
    });
    await expect(findAdminKey(KEY)).resolves.toBeNull();
    adminApiKey.findUnique.mockResolvedValueOnce(null);
    await expect(findAdminKey(KEY)).resolves.toBeNull();
    await expect(findAdminKey('not-a-key')).resolves.toBeNull();
    expect(adminApiKey.findUnique).toHaveBeenCalledTimes(2);
  });

  it('revokes a key once, and answers the same after', async () => {
    adminApiKey.findUnique.mockResolvedValueOnce({
      name: 'Dashboard',
      revokedAt: null,
    });
    adminApiKey.updateMany.mockResolvedValue({ count: 1 });
    await revokeAdminKey('master-1', 'key-1');
    expect(auditCreate).toHaveBeenCalledTimes(1);

    adminApiKey.findUnique.mockResolvedValueOnce({
      name: 'Dashboard',
      revokedAt: new Date(),
    });
    await revokeAdminKey('master-1', 'key-1');
    expect(auditCreate).toHaveBeenCalledTimes(1);
  });

  it('answers 404 for an unknown key id', async () => {
    adminApiKey.findUnique.mockResolvedValue(null);
    await expect(revokeAdminKey('master-1', 'key-x')).rejects.toThrow(
      NotFoundException,
    );
  });
});

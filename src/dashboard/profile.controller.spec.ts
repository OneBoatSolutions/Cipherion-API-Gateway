import { HttpException } from '@nestjs/common';
import { APIError } from 'better-auth/api';
import type { FastifyRequest } from 'fastify';
import type { AuthUser } from '../auth/auth.types.js';
import { ProfileController } from './profile.controller.js';

const { updateUser, findUniqueOrThrow, accountFindUnique, setPhoneNumber } =
  vi.hoisted(() => ({
    updateUser: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    accountFindUnique: vi.fn(),
    setPhoneNumber: vi.fn(),
  }));
const loadPhoneNumber = vi.hoisted(() => vi.fn());

vi.mock('../auth.js', () => ({ auth: { api: { updateUser } } }));
vi.mock('./contact.js', () => ({ loadPhoneNumber, setPhoneNumber }));
vi.mock('../lib/prisma.js', () => ({
  prisma: {
    user: { findUniqueOrThrow },
    accountProfile: { findUnique: accountFindUnique },
  },
}));

describe('ProfileController', () => {
  const controller = new ProfileController();
  const request = { headers: { cookie: 'session=abc' } } as FastifyRequest;
  const createdAt = new Date('2026-11-03T06:36:46.000Z');
  const user = {
    id: 'user-1',
    name: 'Ada',
    email: 'ada@cipherion.com',
    emailVerified: true,
    createdAt,
    updatedAt: createdAt,
  } as AuthUser;
  const saved = {
    id: 'user-1',
    name: 'Ada',
    email: 'ada@cipherion.com',
    emailVerified: true,
    image: null as string | null,
    createdAt,
  };
  const profile = {
    ...saved,
    accountType: null,
    companyName: null,
    phoneNumber: null,
  };
  const PHONE = '+919876543210';
  const IMAGE = 'https://cdn.example.com/avatars/ada.png';

  beforeEach(() => {
    updateUser.mockReset().mockResolvedValue({ status: true });
    findUniqueOrThrow.mockReset();
    accountFindUnique.mockReset().mockResolvedValue(null);
    loadPhoneNumber.mockReset().mockResolvedValue(null);
    setPhoneNumber.mockReset().mockResolvedValue(undefined);
  });

  it('returns the profile from the session', async () => {
    await expect(controller.get(user)).resolves.toEqual(profile);
  });

  it('includes the chosen account type', async () => {
    accountFindUnique.mockResolvedValue({
      accountType: 'INDIVIDUAL',
      companyName: null,
      createdAt,
    });

    await expect(controller.get(user)).resolves.toEqual({
      ...profile,
      accountType: 'INDIVIDUAL',
    });
  });

  it('updates the name through Better Auth and returns the saved profile', async () => {
    findUniqueOrThrow.mockResolvedValue({ ...saved, name: 'Ada L.' });

    await expect(
      controller.update(request, user, { name: 'Ada L.' }),
    ).resolves.toEqual({ ...profile, name: 'Ada L.' });
    expect(updateUser).toHaveBeenCalledWith(
      expect.objectContaining({ body: { name: 'Ada L.' } }),
    );
  });

  it('sets the image link through Better Auth and returns it', async () => {
    findUniqueOrThrow.mockResolvedValue({ ...saved, image: IMAGE });

    await expect(
      controller.update(request, user, { image: IMAGE }),
    ).resolves.toEqual({ ...profile, image: IMAGE });
    expect(updateUser).toHaveBeenCalledWith(
      expect.objectContaining({ body: { image: IMAGE } }),
    );
  });

  it('removes the image with null, leaving the name alone', async () => {
    findUniqueOrThrow.mockResolvedValue(saved);

    await controller.update(request, user, { image: null });

    expect(updateUser).toHaveBeenCalledWith(
      expect.objectContaining({ body: { image: null } }),
    );
  });

  it('returns the image from the session', async () => {
    await expect(
      controller.get({ ...user, image: IMAGE } as AuthUser),
    ).resolves.toEqual({ ...profile, image: IMAGE });
  });

  it('includes the phone number', async () => {
    loadPhoneNumber.mockResolvedValue(PHONE);
    await expect(controller.get(user)).resolves.toEqual({
      ...profile,
      phoneNumber: PHONE,
    });
  });

  it('saves the phone number on its own, without Better Auth', async () => {
    loadPhoneNumber.mockResolvedValue(PHONE);
    await expect(
      controller.update(request, user, { phoneNumber: PHONE }),
    ).resolves.toEqual({ ...profile, phoneNumber: PHONE });
    expect(setPhoneNumber).toHaveBeenCalledWith(user.id, PHONE);
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('removes the phone number with null', async () => {
    await controller.update(request, user, { phoneNumber: null });
    expect(setPhoneNumber).toHaveBeenCalledWith(user.id, null);
  });

  it('leaves the phone number alone when it is left out', async () => {
    findUniqueOrThrow.mockResolvedValue({ ...saved, name: 'Ada L.' });
    await controller.update(request, user, { name: 'Ada L.' });
    expect(setPhoneNumber).not.toHaveBeenCalled();
  });

  it('skips Better Auth when nothing was sent', async () => {
    await expect(controller.update(request, user, {})).resolves.toEqual(
      profile,
    );
    expect(updateUser).not.toHaveBeenCalled();
  });

  it("passes Better Auth's status through, e.g. 503 when Redis is down", async () => {
    updateUser.mockRejectedValue(
      new APIError('SERVICE_UNAVAILABLE', { message: 'Unavailable' }),
    );

    const error = await controller
      .update(request, user, { name: 'Ada L.' })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(503);
  });
});

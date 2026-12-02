import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UpdateProfileDto } from '../dashboard/profile.dto.js';
import { isProfileImageUrl } from './profile-image.js';

describe('profile image link', () => {
  it.each([
    'https://cdn.example.com/avatars/ada.png',
    'https://example.com/a?size=64#x',
    `https://example.com/${'a'.repeat(2020)}`,
  ])('accepts %s', (value) => {
    expect(isProfileImageUrl(value)).toBe(true);
  });

  it.each([
    ['http', 'http://cdn.example.com/ada.png'],
    ['javascript', 'javascript:alert(1)'],
    ['data', 'data:image/png;base64,AAAA'],
    ['credentials', 'https://user:pass@example.com/a.png'],
    ['not a URL', 'ada.png'],
    ['too long', `https://example.com/${'a'.repeat(2048)}`],
    ['a number', 42],
    ['empty', ''],
  ])('refuses %s', (_name, value) => {
    expect(isProfileImageUrl(value)).toBe(false);
  });

  const errors = (body: object) =>
    validateSync(plainToInstance(UpdateProfileDto, body)).map(
      ({ property }) => property,
    );

  it('lets the DTO leave the image out, or remove it with null', () => {
    expect(errors({})).toEqual([]);
    expect(errors({ image: null })).toEqual([]);
    expect(errors({ image: 'https://example.com/a.png' })).toEqual([]);
    expect(errors({ image: 'http://example.com/a.png' })).toEqual(['image']);
  });
});

// A profile image is only a link: the gateway stores it and returns it, and the
// frontend loads the image. The gateway never fetches it, so there's no
// server-side request to abuse. Only https, so it can't be mixed content or a
// javascript: or data: URL, and no credentials in it.
export const PROFILE_IMAGE_MAX_LENGTH = 2048;

export const PROFILE_IMAGE_RULE =
  'image must be an https URL of at most 2048 characters, or null to remove it';

export function isProfileImageUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > PROFILE_IMAGE_MAX_LENGTH) {
    return false;
  }
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.hostname !== '' &&
      url.username === '' &&
      url.password === ''
    );
  } catch {
    return false;
  }
}

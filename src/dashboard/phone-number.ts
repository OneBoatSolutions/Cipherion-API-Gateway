// The phone number rule, in its own file so DTOs (and the API docs, which load
// them) don't load the database client through contact.ts.

// E.164: a plus, a country code that doesn't start with 0, up to 15 digits. The
// migration (prisma/migrations/*_user_contact) has the same CHECK.
export const PHONE_NUMBER_PATTERN = /^\+[1-9]\d{7,14}$/;
export const PHONE_NUMBER_RULE =
  'phoneNumber must be in international format, such as +919876543210';

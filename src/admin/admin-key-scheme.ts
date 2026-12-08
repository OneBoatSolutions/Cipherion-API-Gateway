// The admin API key's security scheme in the API docs (src/openapi.ts). In its
// own file so the docs don't load the guard and its database clients.
export const ADMIN_KEY_SCHEME = 'adminKey';

// The first paragraph of every admin route's description.
export const ADMIN_KEY_AUTH = [
  '**Authentication: an admin API key, sent as a bearer token.** Every request needs the header',
  '`Authorization: Bearer cip_admin_<43 characters>`. There is no session cookie here: a signed-in browser session',
  "is ignored, and a missing, wrong or revoked key answers `404`, so the route isn't revealed.",
  'A master account creates the key with `POST /master/admin-keys`, and it is shown only once.',
  'In Swagger UI, click **Authorize**, paste the key (without `Bearer `) under **adminKey**, then try the route.',
  "Call these routes from the admin dashboard's server, never from a browser, so the key stays secret.",
].join(' ');

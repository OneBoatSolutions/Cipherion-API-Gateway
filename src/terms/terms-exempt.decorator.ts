import { SetMetadata } from '@nestjs/common';

export const TERMS_EXEMPT_KEY = 'termsExempt';

// A signed-in route that keeps working after the deadline to accept the Terms
// and Conditions has passed (src/terms/terms.ts). Only the workspace and the
// terms routes: sign-in and sign-out are Better Auth's @Public() routes.
export const TermsExempt = () => SetMetadata(TERMS_EXEMPT_KEY, true);

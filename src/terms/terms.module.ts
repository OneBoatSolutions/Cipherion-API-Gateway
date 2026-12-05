import { Module } from '@nestjs/common';
import { TermsController } from './terms.controller.js';

// Reading and accepting the Terms and Conditions. Admin API keys publish them
// in src/admin/admin-terms.controller.ts.
@Module({
  controllers: [TermsController],
})
export class TermsModule {}

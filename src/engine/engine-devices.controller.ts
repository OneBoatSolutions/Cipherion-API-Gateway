import { Body, Controller, Post } from '@nestjs/common';
import {
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiOperation,
} from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { registerDevice } from '../cipseq/device-registration.js';
import { DeviceResponse, RegisterDeviceDto } from '../cipseq/devices.dto.js';
import { EngineRoute } from './engine-docs.js';

// Registration on the engine listener. DevicesController isn't mounted here,
// because it also holds request-approval and revoke, which have no place on this
// public port.
@Controller('cipseq/devices')
export class EngineDevicesController {
  @ApiOperation({
    summary: 'Register a device and request approval for its groups',
    description:
      'The same as on the console port. Grants no certificate and no group access by itself.',
  })
  @EngineRoute('session')
  @ApiCreatedResponse({ type: DeviceResponse })
  @ApiConflictResponse({
    description:
      'The id belongs to someone else, has a different key, or was revoked',
  })
  @ApiForbiddenResponse({
    description:
      'PLAN_LIMIT_REACHED: the free plan allows no more active devices',
  })
  @Post()
  register(
    @CurrentUser() user: AuthUser,
    @Body() body: RegisterDeviceDto,
  ): Promise<DeviceResponse> {
    return registerDevice(user, body);
  }
}

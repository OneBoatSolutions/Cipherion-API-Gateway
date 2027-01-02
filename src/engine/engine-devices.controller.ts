import { Body, Controller, Post } from '@nestjs/common';
import {
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiOperation,
  OmitType,
} from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { registerDevice } from '../cipseq/device-registration.js';
import { DeviceResponse, RegisterDeviceDto } from '../cipseq/devices.dto.js';
import { EngineRoute } from './engine-docs.js';

// Exactly these four fields: installed engines refuse an answer with any other, so
// adding one needs a coordinated engine release. A new DeviceResponse field is for
// the dashboard and stays out of here.
export class EngineDeviceResponse extends OmitType(DeviceResponse, [
  'os',
] as const) {}

// Registration on the engine listener. DevicesController isn't mounted here,
// because it also holds request-approval and revoke, which have no place on this
// public port.
@Controller('cipseq/devices')
export class EngineDevicesController {
  @ApiOperation({
    summary: 'Register a device and request approval for its groups',
    description:
      'The same as on the console port, but the answer has no `os`. Grants no certificate and no group access by itself.',
  })
  @EngineRoute('session')
  @ApiCreatedResponse({ type: EngineDeviceResponse })
  @ApiConflictResponse({
    description:
      'The id belongs to someone else, has a different key, or was revoked',
  })
  @ApiForbiddenResponse({
    description:
      'PLAN_LIMIT_REACHED: the free plan allows no more active devices',
  })
  @Post()
  async register(
    @CurrentUser() user: AuthUser,
    @Body() body: RegisterDeviceDto,
  ): Promise<EngineDeviceResponse> {
    const { id, name, status, createdAt } = await registerDevice(user, body);
    return { id, name, status, createdAt };
  }
}

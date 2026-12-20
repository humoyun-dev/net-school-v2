import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { showIdRequestSchema, startShowRequestSchema } from '@netschool/contracts';
import type { Request } from 'express';
import { requestContext } from '../../common/request-context.ts';
import { DeviceRoute } from '../../common/route-flags.ts';
import { parseBody } from '../../common/validation.ts';
import { authenticatedDevice, DeviceAuthGuard } from '../devices/device-auth.guard.ts';
import { MediaService } from './media.service.ts';

@Controller('api/v1')
export class MediaController {
  constructor(@Inject(MediaService) private readonly media: MediaService) {}

  @Get('media')
  info() {
    return { enabled: this.media.enabled };
  }

  @Post('lessons/:lessonId/show')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  start(@Param('lessonId') lessonId: string, @Body() body: unknown, @Req() req: Request) {
    const { deviceId } = parseBody(startShowRequestSchema, body ?? {});
    return this.media.start(requestContext(req), lessonId, deviceId);
  }

  @Post('lessons/:lessonId/show/renew')
  @HttpCode(204)
  async renew(@Param('lessonId') lessonId: string, @Query() query: unknown, @Req() req: Request): Promise<void> {
    await this.media.renew(requestContext(req), lessonId, parseBody(showIdRequestSchema, query).showId);
  }

  @Delete('lessons/:lessonId/show')
  @HttpCode(204)
  async stop(@Param('lessonId') lessonId: string, @Query() query: unknown, @Req() req: Request): Promise<void> {
    await this.media.stop(requestContext(req), lessonId, parseBody(showIdRequestSchema, query).showId);
  }
}

@Controller('api/v1/device/show')
@DeviceRoute()
@UseGuards(DeviceAuthGuard)
export class DeviceShowController {
  constructor(@Inject(MediaService) private readonly media: MediaService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  watch(@Req() req: Request, @Query('showId') expected: unknown) {
    const showId = expected === undefined ? undefined : parseBody(showIdRequestSchema, { showId: expected }).showId;
    return this.media.watch(authenticatedDevice(req), showId);
  }

  @Get('status')
  @Header('Cache-Control', 'no-store')
  status(@Req() req: Request) {
    return this.media.watchStatus(authenticatedDevice(req));
  }
}

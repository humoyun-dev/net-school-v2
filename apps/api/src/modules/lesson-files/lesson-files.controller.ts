import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { declareFileRequestSchema, shareFileQuerySchema } from '@netschool/contracts';
import type { Request } from 'express';
import { ApiError } from '../../common/errors.ts';
import { requestContext } from '../../common/request-context.ts';
import { DeviceRoute } from '../../common/route-flags.ts';
import { parseBody } from '../../common/validation.ts';
import { authenticatedDevice, DeviceAuthGuard, DeviceUploadGuard } from '../devices/device-auth.guard.ts';
import { LessonFilesService } from './lesson-files.service.ts';

const binary = (req: Request) => {
  if (req.headers['content-type'] !== 'application/octet-stream') throw new ApiError('validation_failed');
  return req;
};

// Doim yuklab olinadi, brauzerda hech qachon ochilmaydi.
const attachment = (file: { name: string; size: number; stream: NodeJS.ReadableStream }) =>
  new StreamableFile(file.stream as never, {
    type: 'application/octet-stream',
    length: file.size,
    disposition: `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
  });

@Controller('api/v1')
export class LessonFilesController {
  constructor(@Inject(LessonFilesService) private readonly files: LessonFilesService) {}

  @Post('lessons/:lessonId/files')
  share(@Param('lessonId') lessonId: string, @Query() query: unknown, @Req() req: Request) {
    const { name } = parseBody(shareFileQuerySchema, query);
    return this.files.share(requestContext(req), lessonId, name, binary(req));
  }

  @Get('rooms/:roomId/lesson-files')
  list(@Param('roomId') roomId: string, @Req() req: Request) {
    return this.files.ofRoom(requestContext(req), roomId);
  }

  @Delete('lesson-files/:fileId')
  @HttpCode(204)
  async remove(@Param('fileId') fileId: string, @Req() req: Request): Promise<void> {
    await this.files.remove(requestContext(req), fileId);
  }

  @Get('lesson-files/:fileId/content')
  async download(@Param('fileId') fileId: string, @Req() req: Request) {
    return attachment(await this.files.download(requestContext(req), fileId));
  }
}

@Controller('api/v1/device/files')
@DeviceRoute()
export class DeviceFilesController {
  constructor(@Inject(LessonFilesService) private readonly files: LessonFilesService) {}

  @Post()
  @UseGuards(DeviceAuthGuard)
  declare(@Body() body: unknown, @Req() req: Request) {
    return this.files.declare(authenticatedDevice(req), parseBody(declareFileRequestSchema, body));
  }

  @Delete(':fileId')
  @UseGuards(DeviceAuthGuard)
  @HttpCode(204)
  discard(@Param('fileId') fileId: string, @Query('lessonId') lessonId: string, @Req() req: Request) {
    return this.files.discard(authenticatedDevice(req), lessonId, fileId);
  }

  @Put(':fileId/content')
  @UseGuards(DeviceUploadGuard)
  @HttpCode(204)
  async content(@Param('fileId') fileId: string, @Req() req: Request): Promise<void> {
    const length = Number(req.headers['content-length'] ?? -1);
    await this.files.receive(authenticatedDevice(req), fileId, length, binary(req));
  }

  @Get(':fileId')
  @UseGuards(DeviceAuthGuard)
  async download(@Param('fileId') fileId: string, @Req() req: Request) {
    return attachment(await this.files.deviceDownload(authenticatedDevice(req), fileId));
  }
}

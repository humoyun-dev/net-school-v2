import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { declareRecordingRequestSchema, examRecordingRequestSchema } from '@netschool/contracts';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { ApiError } from '../../common/errors.ts';
import { requestContext } from '../../common/request-context.ts';
import { DeviceRoute } from '../../common/route-flags.ts';
import { parseBody } from '../../common/validation.ts';
import { authenticatedDevice, DeviceAuthGuard, DeviceUploadGuard } from '../devices/device-auth.guard.ts';
import { RecordingsService } from './recordings.service.ts';

const binary = (req: Request) => {
  if (req.headers['content-type'] !== 'application/octet-stream') throw new ApiError('validation_failed');
  return req;
};

@Controller('api/v1/device/recordings')
@DeviceRoute()
export class DeviceRecordingsController {
  constructor(@Inject(RecordingsService) private readonly recordings: RecordingsService) {}

  @Post()
  @UseGuards(DeviceAuthGuard)
  declare(@Body() body: unknown, @Req() req: Request) {
    // dbb4a09 Companion `captureMode` yubormaydi. Bo‘lak qabul qilinmaydi, lekin javob 409: o‘sha klient 400 da faylni diskdan
    // o‘chiradi, 409 da saqlab, 30 s gacha oraliqda qayta uradi.
    if (typeof body === 'object' && body && 'sha256' in body && !('captureMode' in body))
      throw new ApiError('capability_unavailable', 'Recording requires a newer Companion');
    return this.recordings.declare(authenticatedDevice(req), parseBody(declareRecordingRequestSchema, body));
  }

  @Put(':id/content')
  @UseGuards(DeviceUploadGuard)
  @HttpCode(204)
  async content(@Param('id') id: string, @Req() req: Request): Promise<void> {
    const length = Number(req.headers['content-length'] ?? -1);
    await this.recordings.receive(authenticatedDevice(req), id, length, binary(req));
  }
}

// Doim yuklab olinadi, brauzerda hech qachon ochilmaydi.
const attachment = (file: { name: string; size: number; stream: NodeJS.ReadableStream }) =>
  new StreamableFile(file.stream as never, {
    type: 'application/octet-stream',
    length: file.size,
    disposition: `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
  });

// Bir so'rovda ko'pi bilan 31 kun: bir necha kun to'xtatilmagan imtihon ham bitta video bo'lib ochilsin.
const RANGE_MAX_MS = 31 * 86_400_000;
const rangeSchema = z
  .object({
    from: z.iso.datetime({ offset: true }),
    to: z.iso.datetime({ offset: true }),
    lessonId: z.uuid().optional(),
  })
  // `localFrom` — `from` so'rovdagidek (ko'rayotgan odamning mahalliy vaqti): fayl nomi uchun.
  .transform((q) => ({ from: new Date(q.from), to: new Date(q.to), lessonId: q.lessonId ?? null, localFrom: q.from }))
  .refine((q) => q.to > q.from && q.to.getTime() - q.from.getTime() <= RANGE_MAX_MS, 'from < to, at most 31 days');

// Maktab admini (panel sessiyasi).
@Controller('api/v1')
export class AdminRecordingsController {
  constructor(@Inject(RecordingsService) private readonly recordings: RecordingsService) {}

  @Get('rooms/:roomId/recordings')
  list(@Param('roomId') roomId: string, @Req() req: Request) {
    return this.recordings.ofRoom(requestContext(req), roomId);
  }

  @Get('devices/:deviceId/recordings')
  ofDevice(@Param('deviceId') deviceId: string, @Query() query: unknown, @Req() req: Request) {
    const { from, to } = parseBody(rangeSchema, query);
    return this.recordings.ofDevice(requestContext(req), deviceId, from, to);
  }

  @Get('recordings/:id/content')
  async content(@Param('id') id: string, @Req() req: Request) {
    return attachment(await this.recordings.view(requestContext(req), id));
  }

  // Bitta yaxlit video, qayta kodlashsiz. Pleyer istalgan joyga o'tishi uchun bayt oralig'i (Range) bilan beriladi.
  @Get('devices/:deviceId/recording.mp4')
  async merge(
    @Param('deviceId') deviceId: string,
    @Query() query: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const range = parseBody(rangeSchema, query);
    const gone = new AbortController();
    res.once('close', () => gone.abort());
    // Ruxsat tekshirilguncha uzilib bo'lgan so'rovga `close` qayta kelmaydi.
    if (res.destroyed) gone.abort();
    const file = await this.recordings.merge(requestContext(req), deviceId, range, gone.signal);
    res.setHeader('etag', file.etag);
    res.setHeader('content-type', file.contentType);
    // Inline: panel imtihon videosini joyida ijro etadi; yuklab olish havolasi `download` atributi bilan ishlaydi.
    res.setHeader('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    // Yozuv umumiy keshga tushmasin: sendFile'ning standart `public` sarlavhasi yozilmaydi.
    res.sendFile(file.path, { cacheControl: false, lastModified: false, dotfiles: 'allow' }, (err) => {
      if (!err) return;
      if (res.headersSent) return void res.destroy();
      // Noto'g'ri oraliq (416) va shart (412): Content-Range'ni sendFile qo'ygan.
      res.removeHeader('content-type');
      res.removeHeader('content-disposition');
      res.status((err as { status?: number }).status ?? 500).end();
    });
  }

  @Post('exam-recordings')
  @HttpCode(200)
  setExam(@Body() body: unknown, @Req() req: Request) {
    return this.recordings.setExam(requestContext(req), parseBody(examRecordingRequestSchema, body));
  }

  @Get('exam-recordings')
  examRecordings(@Req() req: Request) {
    return this.recordings.examRecordings(requestContext(req));
  }
}

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { constants, copyFile, mkdir, rm, stat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { declareFileResponseSchema, fileDeliverPayloadSchema } from '@netschool/contracts';
import type { z } from 'zod';
import type { HubClient } from './hub-client.ts';

export type FileDelivery = z.infer<typeof fileDeliverPayloadSchema>;

const MAX_NAME = 150;
// Windows zaxira nomlari (kengaytmasi bilan ham).
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

// Hub'dan kelgan nom hech qachon yo'lga aylanmaydi: ajratgichlar va Windows taqiqlagan belgilar almashtiriladi.
export function safeName(name: string): string {
  let out = name
    // biome-ignore lint/suspicious/noControlCharactersInRegex: boshqaruv belgilari ham taqiqlanadi
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .trim()
    .replace(/[. ]+$/, '');
  if (out === '') return 'fayl';
  if (RESERVED.test(out)) out = `_${out}`;
  if (out.length > MAX_NAME) {
    const ext = extname(out).slice(0, 20);
    out = `${out.slice(0, MAX_NAME - ext.length)}${ext}`;
  }
  return out;
}

async function sha256Of(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

// Dars fayllari: o'qituvchi materialini `folder`ga saqlash va o'quvchi ishini topshirish.
export class LessonFiles {
  readonly #hub: Pick<HubClient, 'json' | 'download' | 'upload'>;
  readonly folder: string;

  constructor(deps: { hub: Pick<HubClient, 'json' | 'download' | 'upload'>; folder: string }) {
    this.#hub = deps.hub;
    this.folder = deps.folder;
  }

  // Saqlangan fayl nomini qaytaradi. Mavjud fayl ustidan hech qachon yozilmaydi; fayl ochilmaydi.
  async receive(payload: unknown): Promise<string> {
    const file = fileDeliverPayloadSchema.parse(payload);
    await mkdir(this.folder, { recursive: true });
    const temp = join(this.folder, `.${randomUUID()}.part`);
    try {
      await this.#hub.download(`/api/v1/device/files/${file.fileId}`, temp, file.size);
      if ((await stat(temp)).size !== file.size || (await sha256Of(temp)) !== file.sha256) {
        throw new Error('downloaded file does not match its checksum');
      }
      const name = safeName(file.name);
      const ext = extname(name);
      const stem = name.slice(0, name.length - ext.length);
      for (let n = 1; n < 1000; n++) {
        const candidate = n === 1 ? name : `${stem} (${n})${ext}`;
        try {
          await copyFile(temp, join(this.folder, candidate), constants.COPYFILE_EXCL);
          return candidate;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        }
      }
      throw new Error('too many files with the same name');
    } finally {
      // Tozalash xatosi (skaner faylni ushlab turishi) saqlangan faylni "yiqildi" qilmaydi.
      await rm(temp, { force: true }).catch(() => undefined);
    }
  }

  async submit(
    lessonId: string,
    path: string,
    onPending: () => Promise<'retry' | 'discard' | 'keep'>,
  ): Promise<boolean> {
    const { size } = await stat(path);
    const declared = await this.#hub.json(
      'POST',
      '/api/v1/device/files',
      { lessonId, name: basename(path).slice(0, 200), size, sha256: await sha256Of(path) },
      declareFileResponseSchema,
    );
    if (declared.status === 'ready') return true;
    if (declared.status === 'pending') {
      const choice = await onPending();
      if (choice === 'discard')
        await this.#hub.json('DELETE', `/api/v1/device/files/${declared.id}?lessonId=${lessonId}`, undefined, null);
      if (choice !== 'retry') return false;
    }
    await this.#hub.upload(`/api/v1/device/files/${declared.id}/content`, path, size);
    return true;
  }
}

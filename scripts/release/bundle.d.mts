import type { KeyObject } from 'node:crypto';

export const MAGIC: string;
export const PURPOSE: string;
export function makeBundle(input: {
  zip: Buffer;
  privateKey: KeyObject;
  version: string;
  sequence: number;
  arch: string;
  os?: string;
}): Buffer;
export function rawPublicKey(key: KeyObject): string;

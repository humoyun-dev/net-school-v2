import { MeshControlClient } from '@netschool/meshcentral-adapter';
import { vi } from 'vitest';
import { meshListeners } from '../../contracts/harness/go.ts';

export interface MeshRequest {
  action: string;
  payload: Record<string, unknown>;
}

export interface MeshSpy {
  requests: MeshRequest[];
  restore(): void;
}

// Hub va harness'ning MeshCentral'ga yuborgan so'rovlari (asl metod o'zgarishsiz chaqiriladi).
export function spyOnMesh(): MeshSpy {
  const requests: MeshRequest[] = [];
  const original = MeshControlClient.prototype.request;
  const spy = vi.spyOn(MeshControlClient.prototype, 'request').mockImplementation(function (
    this: MeshControlClient,
    ...args: Parameters<typeof original>
  ) {
    requests.push({ action: args[0], payload: (args[1] ?? {}) as Record<string, unknown> });
    return original.apply(this, args) as Promise<never>;
  });
  // E2E_HUB=go: hub so'rovlari boshqa jarayonda, ular MeshCentral proksisidan keladi.
  const listener = (msg: { action: string } & Record<string, unknown>) => {
    requests.push({ action: msg.action, payload: msg });
  };
  meshListeners.add(listener);
  return {
    requests,
    restore: () => {
      meshListeners.delete(listener);
      spy.mockRestore();
    },
  };
}

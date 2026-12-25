// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { DeviceTile, type TileResult } from '../src/classroom/device-tile.tsx';
import { LocaleProvider } from '../src/i18n/i18n.tsx';

afterEach(cleanup);

function renderTile(
  recording?: { state: string; reason?: string },
  over: { presence?: string; locked?: boolean; result?: TileResult; ip?: string } = {},
) {
  const capabilities = {
    protocolVersion: 1,
    os: 'windows',
    architecture: 'x64',
    desktopSession: 'windows',
    capabilities: recording ? { 'classroom.recording': recording } : {},
  };
  const device = {
    id: 'd1',
    hostname: 'pc-01',
    companion: { presence: over.presence ?? 'online' },
    agent: 'online',
    capabilities,
    locked: over.locked,
    ip: over.ip,
  };
  render(
    <LocaleProvider initial="uz">
      <DeviceTile
        device={device as never}
        frameUrl={null}
        help={null}
        result={over.result ?? null}
        selected={false}
        canCommand={false}
        onToggle={() => {}}
        onClearHelp={() => {}}
      />
    </LocaleProvider>,
  );
}

describe('device tile recording badge', () => {
  test('a stopped recording is shown', () => {
    renderTile({ state: 'degraded', reason: 'capture_failed' });
    expect(screen.getByText("Yozuv to'xtadi")).toBeTruthy();
  });

  test('a working or unknown recording shows nothing', () => {
    renderTile({ state: 'available' });
    expect(screen.queryByText("Yozuv to'xtadi")).toBeNull();
    cleanup();
    renderTile();
    expect(screen.queryByText("Yozuv to'xtadi")).toBeNull();
  });
});

describe('device tile ip', () => {
  test('the address is shown, also for a PC that is off', () => {
    renderTile(undefined, { ip: '180.181.0.43', presence: 'stale' });
    expect(screen.getByText('180.181.0.43')).toBeTruthy();
  });
});

describe('device tile lock', () => {
  const EXPIRED = /Muddati o'tdi/;

  test('a locked computer says so whatever the newest command was', () => {
    renderTile(undefined, { locked: true, result: { type: 'message.show', status: 'succeeded' } });
    const line = screen.getByText('Ekran bloklangan');
    expect(line.querySelector('svg')).toBeTruthy();
    expect(document.querySelector('.result')?.textContent).toBe('Xabar: Bajarildi');
  });

  test('a locked computer that is off will lock later, so its expired command is not a failure', () => {
    renderTile(undefined, {
      locked: true,
      presence: 'stale',
      result: { type: 'overlay.lock', status: 'expired' },
    });
    expect(screen.getByText('Yoqilishi bilan ekrani bloklanadi')).toBeTruthy();
    expect(screen.queryByText(EXPIRED)).toBeNull();
  });

  test('a computer that is not locked keeps the expired result and has no lock line', () => {
    renderTile(undefined, { locked: false, result: { type: 'overlay.lock', status: 'expired' } });
    expect(screen.getByText(EXPIRED)).toBeTruthy();
    expect(screen.queryByText('Ekran bloklangan')).toBeNull();
  });

  test('a real failure to lock still shows', () => {
    renderTile(undefined, { locked: true, result: { type: 'overlay.lock', status: 'failed' } });
    expect(screen.getByText(/Bajarilmadi/)).toBeTruthy();
  });
});

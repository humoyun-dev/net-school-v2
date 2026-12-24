// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { ScopePicker } from '../src/power/scope-picker.tsx';
import { type Fake, id, orgAdmin, renderPage, SITE, sites } from './support/admin.tsx';

afterEach(cleanup);

// `down` dagi so'rovlar yiqiladi (hub qayta ishga tushyapti), keyin tuzaladi.
function setup(down: Set<string>, site?: string) {
  const fake: Fake = {
    get: (p) => {
      if (down.has(p)) throw new Error('503');
      if (p === '/api/v1/sites') return { sites };
      if (p === `/api/v1/sites/${SITE}/rooms`) return { rooms: [{ id: id(20), siteId: SITE, name: '101-xona' }] };
      if (p === `/api/v1/sites/${SITE}/devices`) return { devices: [{ id: id(50), hostname: 'PC-1' }] };
      return undefined;
    },
  };
  return renderPage(
    <ScopePicker orgWide onChange={() => {}} kinds={['rooms', 'devices', 'sites', 'organization']} site={site} />,
    orgAdmin,
    fake,
  );
}
const SITES = '/api/v1/sites';
const ROOMS = `/api/v1/sites/${SITE}/rooms`;
const DEVICES = `/api/v1/sites/${SITE}/devices`;
const retry = () => fireEvent.click(screen.getByRole('button', { name: 'Qayta urinish' }));

describe('place picker', () => {
  test.each([
    ['buildings', SITES, null, '101-xona'],
    ['rooms', ROOMS, null, '101-xona'],
    ['computers', DEVICES, 'Kompyuterlar', 'PC-1'],
  ])('%s that fail to load show an error, and Retry loads them', async (_name, path, kind, item) => {
    const down = new Set([path]);
    setup(down);
    if (kind) fireEvent.click(screen.getByLabelText(kind));
    expect((await screen.findByRole('alert')).textContent).toContain("Server bilan aloqa yo'q");
    down.clear();
    retry();
    expect(await screen.findByLabelText(item)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('no error where the failed list is not needed', async () => {
    const down = new Set([SITES]);
    setup(down);
    await screen.findByRole('alert');
    fireEvent.click(screen.getByLabelText('Butun universitet'));
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();
    // Bino tashqaridan berilgan: binolar ro'yxati yiqilsa ham xonalar ko'rinadi.
    const { gets } = setup(down, SITE);
    expect(await screen.findByLabelText('101-xona')).toBeTruthy();
    await waitFor(() => expect(gets).toContain(SITES));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

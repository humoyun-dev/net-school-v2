// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { ExamRecordingPage } from '../src/admin/exam-recording-page.tsx';
import { AT, type Fake, id, orgAdmin, renderPage, sites } from './support/admin.tsx';

afterEach(cleanup);

const fake: Fake = {
  get: (p) => {
    if (p === '/api/v1/sites') return { sites };
    if (p === '/api/v1/exam-recordings')
      return { devices: [{ deviceId: id(90), hostname: 'PC-7', siteId: id(2), enabledAt: AT }] };
    return undefined;
  },
  send: (_method, path) => {
    if (path === '/api/v1/power-actions/preview')
      return { deviceCount: 3, unbound: 0, agentOnline: 3, agentOffline: 0 };
    return { enabled: true, devices: 3 };
  },
};

describe('exam recording page', () => {
  test('the currently-enabled computers are listed', async () => {
    renderPage(<ExamRecordingPage />, orgAdmin, fake);
    expect(await screen.findByText('PC-7')).toBeTruthy();
  });

  test('turning it on for the university shows the count and submits with confirmDeviceCount', async () => {
    const { sent } = renderPage(<ExamRecordingPage />, orgAdmin, fake);
    fireEvent.click(await screen.findByLabelText('Butun universitet'));
    fireEvent.click(screen.getByRole('button', { name: 'Davom etish' }));
    const dialog = await screen.findByRole('dialog');
    // Preview — ko'lam bo'yicha son (quvvat preview'idan), amal qo'llanmaydi.
    expect(sent[0]).toMatchObject({
      method: 'POST',
      path: '/api/v1/power-actions/preview',
      body: { type: 'reboot', scope: { kind: 'organization' } },
    });
    fireEvent.change(within(dialog).getByLabelText('Qurilmalar sonini yozing'), { target: { value: '3' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tasdiqlash' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({
      path: '/api/v1/exam-recordings',
      body: { scope: { kind: 'organization' }, enabled: true, confirmDeviceCount: 3 },
    });
  });
});

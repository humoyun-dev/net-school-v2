// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { LocaleProvider } from '../src/i18n/i18n.tsx';
import { shortDate, When } from '../src/ui/when.tsx';

afterEach(cleanup);

test('short date adds the year only for another year', () => {
  const now = new Date(2026, 11, 23);
  expect(shortDate(new Date(2026, 8, 5), 'uz', now)).toBe('5-sen');
  expect(shortDate(new Date(2025, 0, 31), 'uz', now)).toBe('31-yan 2025');
});

test('today and yesterday are named, by calendar day and not by 24 hours', () => {
  const text = (at: Date) =>
    render(
      <LocaleProvider initial="uz">
        <When at={at.toISOString()} />
      </LocaleProvider>,
    ).container.textContent;
  const at = new Date();
  at.setHours(9, 5, 0, 0);
  expect(text(at)).toBe('Bugun, 09:05');
  at.setDate(at.getDate() - 1);
  at.setHours(23, 59);
  expect(text(at)).toBe('Kecha, 23:59');
});

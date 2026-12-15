import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeEmail, parseSeatIds } from '../src';

it('normalizes addresses and rejects invalid input', async () => {
  const cases: [string, string | null][] = JSON.parse(await readFile(
    join(__dirname, 'fixtures/email-cases.json'), 'utf8',
  ));
  for (const [input, expected] of cases) expect(normalizeEmail(input)).toBe(expected);
  for (const input of [false, null, 123, 'a\0@b.c']) expect(normalizeEmail(input)).toBeNull();
  expect(normalizeEmail('😀'.repeat(251) + '@xy')).not.toBeNull();
});

it('accepts distinct positive safe IDs after decimal conversion', () => {
  expect(parseSeatIds(['01', 2, '9007199254740991'])).toEqual([1, 2, Number.MAX_SAFE_INTEGER]);
  for (const ids of [[1, '1'], [true], [], ['1.0'], ['1e2'], [1.2], ['0'], [-1], ['9007199254740992']]) {
    expect(parseSeatIds(ids)).toBeNull();
  }
});

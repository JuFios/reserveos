import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateSlots, normalizeEmail, parseSeatIds } from '../src';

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

it('chooses the lowest free slots or refuses the entire request', () => {
  expect(allocateSlots([2, 4, 6], 3)).toEqual([1, 3, 5]);
  expect(allocateSlots([1, 2, 3, 4, 5, 6, 7], 2)).toBeNull();
  expect(allocateSlots([1, 2, 3, 4, 5, 6, 7], 1)).toEqual([8]);
});

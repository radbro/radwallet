import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeAdded, mergeFields, parseAdded, sharedValue } from '../src/shared.js';

const base = { loadArt: true, uiScale: 1, aggregator: { enabled: false }, indexer: { enabled: true, entries: ['a'] } };

test('preferences: an older window does not switch a service back on', () => {
  const disk = { ...base, loadArt: false, indexer: { enabled: false, entries: ['a'] } };
  assert.deepEqual(mergeFields({ ...base, uiScale: 1.2 }, base, disk), { ...disk, uiScale: 1.2 });
});

test('preferences: a new indexer key does not undo a switch-off in another window', () => {
  const mine = { ...base, indexer: { enabled: true, entries: ['a', 'b'] } };
  const disk = { ...base, indexer: { enabled: false, entries: ['a'] } };
  assert.deepEqual(mergeFields(mine, base, disk).indexer, { enabled: false, entries: ['a', 'b'] });
});

test('preferences: a field that storage does not have yet stays', () => {
  const disk: Partial<typeof base> = { ...base };
  delete disk.aggregator;
  assert.deepEqual(mergeFields(base, base, disk as typeof base), base);
});

const t = (address: string, symbol = 'T') => ({ address: address as `0x${string}`, symbol });

test('added tokens: every window keeps what the others added, once each', () => {
  const disk = { 1: [t('0xA'), t('0xB')], 8453: [t('0xC')] };
  assert.deepEqual(mergeAdded({ 1: [t('0xa', 'old'), t('0xD')], 10: [t('0xE')] }, {}, disk),
    { 1: [t('0xA'), t('0xB'), t('0xD')], 8453: [t('0xC')], 10: [t('0xE')] });
});

test('added tokens: stored junk is dropped', () => {
  assert.deepEqual(parseAdded('nope'), {});
  assert.deepEqual(parseAdded('[]'), {});
  assert.deepEqual(parseAdded('{"1":[{"address":"0xA"},null,{}],"2":5}'), { 1: [{ address: '0xA' }] });
});

test('two windows on one store: changes cross over, and an edit made during a write is kept', async () => {
  const disk = new Map<string, string>();
  let duringWrite: (() => void) | null = null;
  const storage = {
    get: async (key: string) => disk.get(key) ?? null,
    set: async (key: string, value: string) => { duringWrite?.(); duringWrite = null; disk.set(key, value); },
  };
  const start = { a: 0, b: 0 };
  const open = (onAdopt?: (next: typeof start) => void) => {
    const w = { value: start, shared: null as unknown as ReturnType<typeof sharedValue<typeof start>> };
    w.shared = sharedValue('fields-test', storage, {
      base: start, parse: (raw) => (raw ? JSON.parse(raw) : start), mine: () => w.value,
      merge: mergeFields, adopt: (next) => { w.value = next; onAdopt?.(next); },
    });
    return w;
  };
  let received!: () => void;
  const delivered = new Promise<void>(resolve => { received = resolve; });
  const one = open();
  const two = open(next => { if (next.b === 5) received(); });
  one.value = { ...one.value, a: 1 };
  duringWrite = () => { one.value = { ...one.value, b: 5 }; };
  await one.shared.save();
  assert.deepEqual(one.value, { a: 1, b: 5 });
  assert.equal(disk.get('fields-test'), '{"a":1,"b":0}');
  await two.shared.save(); // changed nothing: must not write its old copy
  assert.deepEqual(two.value, { a: 1, b: 0 });
  await one.shared.save();
  assert.equal(disk.get('fields-test'), '{"a":1,"b":5}');
  // Wait for the second window to adopt the change, even on a busy runner.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([delivered, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('second window never received the edit')), 5000);
    })]);
  } finally {
    clearTimeout(timer);
  }
  assert.deepEqual(two.value, { a: 1, b: 5 }, 'the second window hears about it');
});

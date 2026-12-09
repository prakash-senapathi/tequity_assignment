import test from 'node:test';
import assert from 'node:assert/strict';
import { wins, meta } from './rules';

const t = (s: number) => new Date(Date.UTC(2026, 10, 2, 11, 30, s)).toISOString();

test('newer time wins, older loses', () => {
  assert.equal(wins(meta(t(5), 'portal', 'a', 'e1'), meta(t(4), 'salesforce', 'b', 'e0')), true);
  assert.equal(wins(meta(t(3), 'salesforce', 'a', 'e1'), meta(t(4), 'portal', 'b', 'e0')), false);
});

test('tie across sides: salesforce wins', () => {
  assert.equal(wins(meta(t(4), 'salesforce', 'a', 'e1'), meta(t(4), 'portal', 'b', 'e0')), true);
  assert.equal(wins(meta(t(4), 'portal', 'a', 'e1'), meta(t(4), 'salesforce', 'b', 'e0')), false);
});

test('tie on same side: higher eventId wins (deterministic)', () => {
  assert.equal(wins(meta(t(4), 'salesforce', 'a', 'evt_2'), meta(t(4), 'salesforce', 'b', 'evt_1')), true);
  assert.equal(wins(meta(t(4), 'salesforce', 'a', 'evt_1'), meta(t(4), 'salesforce', 'b', 'evt_2')), false);
});

test('first value for a field always wins', () => {
  assert.equal(wins(meta(t(0), 'portal', 'a', 'e'), undefined), true);
});

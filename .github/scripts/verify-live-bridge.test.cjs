'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createRetryingFetch, retryAfterMs } = require('./verify-live-bridge.cjs');

const url = 'https://sickn33.github.io/redirect-manifest.json';

function fixture(responses) {
  const delays = [];
  let calls = 0;
  const fetch = createRetryingFetch({
    fetchImpl: async () => {
      const [status, retryAfter] = responses[Math.min(calls++, responses.length - 1)];
      return new Response('body', { status, headers: retryAfter ? { 'Retry-After': retryAfter } : {} });
    },
    wait: async delay => { delays.push(delay); },
    random: () => 0.5,
    now: () => Date.UTC(2026, 11, 6),
    report: () => {},
  });
  return { fetch, delays, calls: () => calls };
}

test('supports delta-seconds and HTTP dates', () => {
  const now = Date.UTC(2026, 11, 6);
  assert.equal(retryAfterMs('10', now), 10_000);
  assert.equal(retryAfterMs(new Date(now + 12_000).toUTCString(), now), 12_000);
  assert.equal(retryAfterMs(new Date(now - 12_000).toUTCString(), now), 0);
  assert.equal(retryAfterMs('invalid', now), 0);
});

test('honors Retry-After and retries 5xx with exponential jitter', async () => {
  const run = fixture([[429, '10'], [500], [503], [200]]);
  assert.equal(await (await run.fetch(url)).text(), 'body');
  assert.deepEqual(run.delays, [10_000, 1500, 3000]);
});

test('permanent HTTP failures stop new probes immediately', async () => {
  const run = fixture([[404], [200]]);
  await assert.rejects(run.fetch(url), /returned 404/);
  await assert.rejects(run.fetch(url), /returned 404/);
  assert.equal(run.calls(), 1);
  assert.deepEqual(run.delays, []);
});

test('a Retry-After beyond the budget fails without sleeping', async () => {
  const run = fixture([[429, '61']]);
  await assert.rejects(run.fetch(url), /retry budget exhausted.*429/);
  assert.equal(run.calls(), 1);
  assert.deepEqual(run.delays, []);
});

test('parallel probes share one cumulative wait budget', async () => {
  const run = fixture([[503, '35'], [429, '35'], [200]]);
  const [first, second] = await Promise.allSettled([run.fetch(url), run.fetch(url)]);
  assert.match(first.reason.message, /retry budget exhausted/);
  assert.match(second.reason.message, /need 35000 ms, 25000 ms left/);
  assert.deepEqual(run.delays, [35_000]);
});

test('continuous 429 is capped at four attempts', async () => {
  const run = fixture([[429]]);
  await assert.rejects(run.fetch(url), /returned 429/);
  assert.equal(run.calls(), 4);
  assert.deepEqual(run.delays, [750, 1500, 3000]);
});

test('paces concurrent live requests before sending them', async () => {
  let clock = 0;
  const starts = [];
  const fetch = createRetryingFetch({
    fetchImpl: async () => {
      starts.push(clock);
      return new Response('body');
    },
    wait: async delay => { clock += delay; },
    monotonicNow: () => clock,
    requestIntervalMs: 35,
  });

  await Promise.all([fetch(url), fetch(url), fetch(url)]);
  assert.deepEqual(starts, [0, 35, 70]);
});

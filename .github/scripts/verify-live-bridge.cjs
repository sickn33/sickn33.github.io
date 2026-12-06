'use strict';

const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const REQUEST_TIMEOUT_MS = 15_000;
const RETRY_BUDGET_MS = 60_000;
const MAX_ATTEMPTS = 4;
const INITIAL_BACKOFF_MS = 1_000;
const LIVE_REQUEST_INTERVAL_MS = 35;

function retryAfterMs(value, now) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

function createRetryingFetch({
  fetchImpl = globalThis.fetch,
  wait = sleep,
  random = Math.random,
  now = Date.now,
  monotonicNow = () => performance.now(),
  report = console.error,
  requestIntervalMs = 0,
} = {}) {
  // All probes share this budget, including the concurrent redirect checks.
  let remainingMs = RETRY_BUDGET_MS;
  let terminalError;
  let nextRequest = Promise.resolve();
  let lastRequestAt = -Infinity;

  function admitRequest() {
    const admission = nextRequest.then(async () => {
      if (terminalError) throw terminalError;
      const delay = Math.ceil(lastRequestAt + requestIntervalMs - monotonicNow());
      if (delay > 0) await wait(delay);
      if (terminalError) throw terminalError;
      lastRequestAt = monotonicNow();
    });
    nextRequest = admission.catch(() => {});
    return admission;
  }

  return async (url, options) => {
    for (let attempt = 1; ; attempt += 1) {
      if (terminalError) throw terminalError;
      if (requestIntervalMs > 0) await admitRequest();
      let response;
      let failure;
      try {
        response = await fetchImpl(url, {
          ...options,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (response.status === 200) return response;
        failure = new Error(`live probe failed: ${url} returned ${response.status}`);
        // Release the connection before waiting or returning an error.
        await response.body?.cancel().catch(() => {});
      } catch (error) {
        if (error.name !== 'TimeoutError' && error.message !== 'fetch failed') throw error;
        failure = error;
      }

      const retryable = !response || response.status === 429
        || (response.status >= 500 && response.status <= 599);
      if (!retryable || attempt === MAX_ATTEMPTS) {
        terminalError = failure;
        throw failure;
      }
      const backoffMs = INITIAL_BACKOFF_MS * 2 ** (attempt - 1);
      const jitteredMs = Math.round(backoffMs * (0.5 + random() / 2));
      const delayMs = Math.max(jitteredMs, retryAfterMs(response?.headers.get('retry-after'), now()));
      if (delayMs > remainingMs) {
        terminalError = new Error(
          `Live probe retry budget exhausted (need ${delayMs} ms, ${remainingMs} ms left): ${failure.message}`,
          { cause: failure },
        );
        throw terminalError;
      }
      remainingMs -= delayMs;
      report(`Retrying live probe in ${delayMs} ms (${attempt}/${MAX_ATTEMPTS - 1} retries): ${failure.message}`);
      await wait(delayMs);
    }
  };
}

function selectLiveMode(requestedMode, env, now = new Date()) {
  if (requestedMode === 'all' || requestedMode === 'sample') return requestedMode;
  if (requestedMode !== 'auto') throw new Error(`Invalid live verification mode: ${requestedMode}`);

  const weeklyAudit = env.EVENT_NAME === 'schedule' && now.getUTCDay() === 1 && now.getUTCHours() === 0;
  const unchanged = env.DRIFT_OUTCOME === 'success' && !env.HAD_SYNC_PR
    && env.BASE_SHA && env.BASE_SHA === env.PUBLISHED_SHA;
  return unchanged && !weeklyAudit ? 'sample' : 'all';
}

async function main() {
  const [verifier, deploymentRoot, requestedMode] = process.argv.slice(2);
  const liveMode = selectLiveMode(requestedMode, process.env);
  console.log(`Live redirect verification mode: ${liveMode}`);
  const { verifyLiveDeployment } = require(path.resolve(verifier));
  const result = await verifyLiveDeployment({
    deploymentRoot,
    liveRoot: 'https://sickn33.github.io/',
    liveMode,
    attempts: 1,
    timeoutMs: REQUEST_TIMEOUT_MS,
    fetchImpl: createRetryingFetch({ requestIntervalMs: LIVE_REQUEST_INTERVAL_MS }),
  });
  console.log(`Verified ${result.checked_redirects}/${result.route_count} live redirect pairs`);
}

if (require.main === module) {
  main().catch(error => {
    console.error(`Redirect bridge live verification failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { createRetryingFetch, retryAfterMs, selectLiveMode };

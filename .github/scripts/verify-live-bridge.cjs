'use strict';

const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const REQUEST_TIMEOUT_MS = 15_000;
const RETRY_BUDGET_MS = 60_000;
const MAX_ATTEMPTS = 4;
const INITIAL_BACKOFF_MS = 1_000;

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
  report = console.error,
} = {}) {
  // All probes share this budget, including the concurrent redirect checks.
  let remainingMs = RETRY_BUDGET_MS;
  let terminalError;
  return async (url, options) => {
    for (let attempt = 1; ; attempt += 1) {
      if (terminalError) throw terminalError;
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

async function main() {
  const [verifier, deploymentRoot, liveMode] = process.argv.slice(2);
  const { verifyLiveDeployment } = require(path.resolve(verifier));
  const result = await verifyLiveDeployment({
    deploymentRoot,
    liveRoot: 'https://sickn33.github.io/',
    liveMode,
    attempts: 1,
    timeoutMs: REQUEST_TIMEOUT_MS,
    fetchImpl: createRetryingFetch(),
  });
  console.log(`Verified ${result.checked_redirects}/${result.route_count} live redirect pairs`);
}

if (require.main === module) {
  main().catch(error => {
    console.error(`Redirect bridge live verification failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { createRetryingFetch, retryAfterMs };

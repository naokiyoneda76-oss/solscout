const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { samples } = require('../lib/mockdata');

async function smoke() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: require('node:path').join(__dirname, '..'),
    env: { ...process.env, PORT: '0', COINGECKO_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  const lines = createInterface({ input: child.stdout });
  const stopped = once(child, 'exit');
  const timeout = AbortSignal.timeout(8000);
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: timeout }),
      stopped.then(([code]) => { throw new Error('Server exited: ' + code); })
    ]);
    const origin = line.match(/http:\/\/localhost:\d+/)?.[0];
    assert.ok(origin);

    async function get(path, headers) {
      const response = await fetch(origin + path, { headers, signal: timeout });
      assert.equal(response.status, 200, path);
      return response;
    }

    const health = await (await get('/api/health')).json();
    assert.equal(health.mode, 'mock');
    assert.equal(typeof health.cacheEntries, 'number');
    const discovery = await (await get('/api/discover')).json();
    assert.equal(discovery.trendingPools.data.length, 3);
    assert.equal(discovery.newPools.data.length, 3);
    assert.ok(discovery.trending.coins.length && discovery.markets.data.length);
    assert.equal(typeof discovery.markets.meta.cached, 'boolean');

    const expected = [/Low risk/, /Moderate risk/, /High risk/];
    for (const [index, sample] of samples.entries()) {
      const report = await (await get('/api/investigate?mint=' + sample.mint)).json();
      assert.equal(report.info.data.attributes.name, sample.name);
      assert.ok(report.price.data.attributes.token_prices[sample.mint]);
      assert.ok(report.pools.data.length);
      assert.equal(report.ohlcv.data.attributes.ohlcv_list.length, 168);
      assert.equal(report.assessment.signals.length, 8);
      assert.match(report.assessment.verdict, expected[index]);
      assert.equal(report.steps.length, 4);
      for (const step of report.steps) {
        assert.ok(step.endpoint.startsWith('/onchain/'));
        assert.equal(typeof step.cached, 'boolean');
        assert.ok(step.ms >= 0);
      }
    }

    const mints = samples.map(t => t.mint).join(',');
    const prices = await (await get('/api/price?mints=' + mints)).json();
    assert.equal(Object.keys(prices.data.attributes.token_prices).length, 3);
    const streamed = await get('/api/investigate?mint=' + samples[0].mint, { Accept: 'application/x-ndjson' });
    const events = (await streamed.text()).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(events.map(e => e.type), [...Array(4).fill(['start', 'step']).flat(), 'result']);
    assert.ok(events.at(-1).report.steps.every(step => step.cached));
    assert.match(await (await get('/')).text(), /SolScout/);
    console.log('Smoke passed: static page, health, discover, three reports, batch pricing, streaming and cache hits');
  } finally {
    lines.close();
    child.kill();
    await stopped;
  }
}

if (require.main === module) {
  smoke().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}

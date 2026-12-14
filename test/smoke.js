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
      assert.equal(report.assessment.signals.length, 9);
      assert.equal(typeof report.assessment.scoreLow, 'number');
      assert.equal(typeof report.assessment.scoreHigh, 'number');
      assert.ok(report.assessment.scoreHigh >= report.assessment.scoreLow);
      assert.equal(report.assessment.provisional, false);
      assert.equal(report.chain.status, 'ok');
      if (index === 0) assert.equal(report.crossCheck.status, 'match');
      assert.match(report.assessment.verdict, expected[index]);
      assert.equal(report.steps.length, 6);
      for (const [stepIndex, step] of report.steps.entries()) {
        assert.ok(step.endpoint.startsWith(stepIndex < 4 ? '/onchain/' : 'solana-rpc'));
        assert.equal(typeof step.cached, 'boolean');
        assert.ok(step.ms >= 0);
      }
    }

    const mints = samples.map(t => t.mint).join(',');
    const prices = await (await get('/api/price?mints=' + mints)).json();
    assert.equal(Object.keys(prices.data.attributes.token_prices).length, 3);
    const streamed = await get('/api/investigate?mint=' + samples[0].mint, { Accept: 'application/x-ndjson' });
    const events = (await streamed.text()).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(events.map(e => e.type), [...Array(6).fill(['start', 'step']).flat(), 'result']);
    assert.ok(events.at(-1).report.steps.slice(0, 4).every(step => step.cached));
    assert.ok(events.at(-1).report.steps.slice(4).every(step => step.cached === false));
    const watch = await (await get('/api/investigate?watch=1&mint=' + samples[0].mint)).json();
    assert.equal(watch.price, null);
    assert.deepEqual(watch.steps.slice(-2).map(step => step.endpoint),
      ['solana-rpc getAccountInfo', 'solana-rpc getTokenLargestAccounts']);

    const scout = await get('/api/scout', { Accept: 'application/x-ndjson' });
    assert.match(scout.headers.get('content-type'), /^application\/x-ndjson/);
    assert.equal(scout.headers.get('cache-control'), 'no-store');
    const scoutEvents = (await scout.text()).trim().split('\n').map(line => JSON.parse(line));
    const candidates = scoutEvents.find(event => event.type === 'candidates');
    const done = scoutEvents.find(event => event.type === 'done');
    assert.ok(candidates);
    assert.ok(done);
    assert.ok(done.creditsSpent <= 20);
    const scoutJson = await (await get('/api/scout')).json();
    assert.deepEqual(scoutJson, {
      candidates: candidates.candidates,
      briefs: scoutEvents.filter(event => event.type === 'brief').map(event => event.brief),
      creditsSpent: done.creditsSpent,
      budget: 20
    });
    assert.match(await (await get('/')).text(), /SolScout/);
    console.log('Smoke passed: static page, health, discover, three reports, batch pricing, streaming, cache hits, watch and scout');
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

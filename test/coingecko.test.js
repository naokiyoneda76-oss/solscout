const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { CoinGeckoClient } = require('../lib/coingecko');
const { samples } = require('../lib/mockdata');

const { mint } = samples[0];

async function stubClient(t, statusForCall) {
  const directory = await mkdtemp(join(tmpdir(), 'solscout-test-'));
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    const status = statusForCall(++calls);
    return new Response(JSON.stringify({ data: [] }), { status });
  };
  t.after(async () => {
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  });
  return { client: new CoinGeckoClient('test-key', directory), calls: () => calls };
}

test('CoinGecko blocks further retry attempts when the budget is exhausted', async t => {
  const { client, calls } = await stubClient(t, () => 429);
  await client.withBudget(2, async budget => {
    await assert.rejects(client.get('info', mint), {
      message: 'CoinGecko request budget exhausted',
      budgetExhausted: true
    });
    assert.equal(calls(), 2);
    assert.equal(budget.spent, 2);
  });
});

test('CoinGecko counts discovery and investigation requests but cache hits are free', async t => {
  const { client, calls } = await stubClient(t, () => 200);
  await client.withBudget(20, async budget => {
    await client.get('newPools');
    await client.get('info', mint);
    await client.get('pools', mint);
    assert.equal(budget.spent, 3);
    assert.equal((await client.get('info', mint)).meta.cached, true);
    assert.equal(budget.spent, 3);
    assert.equal(calls(), 3);
  });
});

test('A successful CoinGecko retry spends another credit', async t => {
  const { client, calls } = await stubClient(t, call => call === 1 ? 429 : 200);
  await client.withBudget(20, async budget => {
    await client.get('info', mint);
    assert.equal(budget.spent, 2);
    assert.equal(calls(), 2);
  });
});

test('A cold Scout-style flow with a retry never exceeds the budget', async t => {
  // One injected 429 forces a retry, so the uncapped flow would issue
  // 1 (new pools) + 5 x 4 (investigations) + 1 (retry) = 22 requests.
  const { client, calls } = await stubClient(t, call => call === 3 ? 429 : 200);
  await client.withBudget(20, async budget => {
    await client.get('newPools');
    let exhausted = false;
    for (let i = 0; i < 5 && !exhausted; i++) {
      const candidate = 'CandidateMint' + i + '1111111111111111111111';
      for (const run of [
        () => client.get('info', candidate),
        () => client.get('price', [candidate]),
        () => client.get('pools', candidate),
        () => client.get('ohlcv', 'Pool' + i + '111111111111111111111111111111', 'base')
      ]) {
        try {
          await run();
        } catch (error) {
          assert.equal(error.budgetExhausted, true);
          exhausted = true;
          break;
        }
      }
    }
    assert.equal(exhausted, true);
    assert.equal(budget.spent, 20);
    assert.equal(calls(), 20);
  });
});

test('An exhausted caller does not exhaust a concurrent caller sharing the request', async t => {
  const { client, calls } = await stubClient(t, () => 200);
  const exhausted = client.withBudget(0, budget => {
    assert.equal(budget.spent, 0);
    return assert.rejects(client.get('info', mint), { budgetExhausted: true });
  });
  const available = client.withBudget(1, async budget => {
    await client.get('info', mint);
    assert.equal(budget.spent, 1);
  });
  await Promise.all([exhausted, available]);
  assert.equal(calls(), 1);
});

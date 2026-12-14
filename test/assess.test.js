const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assess, mainPool } = require('../lib/assess');
const { mock, samples } = require('../lib/mockdata');
const { endpoints } = require('../lib/coingecko');

function fixture(index) {
  const { mint } = samples[index];
  const pools = mock(endpoints.pools(mint));
  pools.meta = { fetchedAt: new Date().toISOString() };
  return {
    info: mock(endpoints.info(mint)),
    pools,
    ohlcv: mock(endpoints.ohlcv(mainPool(pools).attributes.address, 'base'))
  };
}

test('A healthy token scores high and has all signals observed', () => {
  const result = assess(fixture(0));
  assert.ok(result.score >= 75);
  assert.equal(result.coverage, 1);
  assert.match(result.verdict, /Low risk/);
});

test('A token with active authorities and thin liquidity is high risk', () => {
  const result = assess(fixture(2));
  assert.ok(result.score < 50);
  assert.match(result.verdict, /High risk/);
  assert.equal(result.signals.find(s => s.id === 'mint_authority').score, 0);
  assert.equal(result.signals.find(s => s.id === 'freeze_authority').score, 0);
});

test('Both authorities earn full points when CoinGecko reports no', () => {
  const input = structuredClone(fixture(0));
  input.info.data.attributes.mint_authority = 'no';
  input.info.data.attributes.freeze_authority = 'no';
  const { signals } = assess(input);
  for (const id of ['mint_authority', 'freeze_authority']) {
    const signal = signals.find(s => s.id === id);
    assert.equal(signal.observed, false);
    assert.equal(signal.score, signal.max);
  }
});

test('Both authorities earn zero points when CoinGecko reports yes', () => {
  const input = structuredClone(fixture(0));
  input.info.data.attributes.mint_authority = 'yes';
  input.info.data.attributes.freeze_authority = 'yes';
  const { signals } = assess(input);
  for (const id of ['mint_authority', 'freeze_authority']) {
    const signal = signals.find(s => s.id === id);
    assert.equal(signal.observed, true);
    assert.equal(signal.score, 0);
  }
});

test('Missing signals have null observations and points and lower coverage', () => {
  const input = fixture(0);
  delete input.info.data.attributes.mint_authority;
  input.ohlcv = null;
  const result = assess(input);
  assert.equal(result.coverage, 6 / 8);
  assert.equal(result.signals.find(s => s.id === 'mint_authority').observed, null);
  assert.equal(result.signals.find(s => s.id === 'volatility').score, null);
  assert.equal(assess({}).coverage, 0);
});

test('The moderate-risk mock falls in the middle score band', () => {
  const result = assess(fixture(1));
  assert.ok(result.score >= 50 && result.score < 75);
  assert.match(result.verdict, /Moderate risk/);
});

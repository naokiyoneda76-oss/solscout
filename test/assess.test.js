const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assess, mainPool } = require('../lib/assess');
const { mock, samples, mockChain } = require('../lib/mockdata');
const { endpoints } = require('../lib/coingecko');

function fixture(index) {
  const { mint } = samples[index];
  const pools = mock(endpoints.pools(mint));
  pools.meta = { fetchedAt: new Date().toISOString() };
  return {
    info: mock(endpoints.info(mint)),
    pools,
    chain: mockChain(mint),
    ohlcv: mock(endpoints.ohlcv(mainPool(pools).attributes.address, 'base'))
  };
}

test('A healthy token scores high and has all signals observed', () => {
  const result = assess(fixture(0));
  assert.ok(result.score >= 75);
  assert.equal(result.coverage, 1);
  assert.equal(result.signals.length, 9);
  assert.equal(result.signals.reduce((sum, signal) => sum + signal.max, 0), 100);
  assert.equal(result.score, result.scoreLow);
  assert.equal(result.scoreHigh, result.scoreLow);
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
  const input = { ...fixture(0), chain: null };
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
  const input = { ...fixture(0), chain: null };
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
  input.chain = null;
  input.info.data.attributes.freeze_authority = 'no';
  delete input.info.data.attributes.mint_authority;
  input.ohlcv = null;
  const result = assess(input);
  assert.equal(result.coverage, 6 / 9);
  assert.equal(result.signals.find(s => s.id === 'mint_authority').observed, null);
  assert.equal(result.signals.find(s => s.id === 'volatility').score, null);
  assert.equal(assess({}).coverage, 0);
});

test('The moderate-risk mock falls in the middle score band', () => {
  const result = assess(fixture(1));
  assert.ok(result.score >= 50 && result.score < 75);
  assert.match(result.verdict, /Moderate risk/);
});

test('Removing any signal input cannot increase the lower score', () => {
  for (const [index, { name }] of samples.entries()) {
    const full = assess(fixture(index));
    for (const { id } of full.signals) {
      const input = fixture(index);
      switch (id) {
        case 'mint_authority':
        case 'freeze_authority':
          input.chain = null;
          delete input.info.data.attributes[id];
          break;
        case 'gt_score':
          delete input.info.data.attributes.gt_score;
          break;
        case 'volatility':
          input.ohlcv = null;
          break;
        case 'holder_concentration':
          input.chain.concentration = null;
          break;
        default:
          input.pools = null;
      }
      const variant = assess(input);
      assert.equal(variant.signals.find(s => s.id === id).score, null, name + ' ' + id);
      assert.ok(variant.scoreLow <= full.scoreLow, name + ' ' + id);
    }
  }
});

test('An unknown mint authority widens the range without improving the lower score', () => {
  const input = { ...fixture(0), chain: null };
  const attrs = input.info.data.attributes;
  attrs.mint_authority = 'yes';
  attrs.freeze_authority = 'no';
  const active = assess(input);
  delete attrs.mint_authority;
  const unknown = assess(input);
  assert.equal(unknown.scoreLow, active.scoreLow);
  assert.equal(unknown.scoreHigh, active.scoreHigh + 20);
  assert.equal(active.provisional, false);
  assert.equal(unknown.provisional, true);
  assert.ok(unknown.verdict.includes(`${unknown.scoreLow}–${unknown.scoreHigh}`));
  assert.match(unknown.verdict, /Provisional assessment/);
});

test('Null CoinGecko authorities remain unknown and do not count toward coverage', () => {
  const input = { ...fixture(0), chain: null };
  input.info.data.attributes.mint_authority = null;
  input.info.data.attributes.freeze_authority = null;
  const result = assess(input);
  for (const id of ['mint_authority', 'freeze_authority']) {
    const signal = result.signals.find(s => s.id === id);
    assert.equal(signal.observed, null);
    assert.equal(signal.score, null);
  }
  assert.equal(result.coverage, 6 / 9);
  assert.equal(result.provisional, true);
});

test('Verified RPC authority overrides CoinGecko', () => {
  const input = fixture(0);
  input.info.data.attributes.mint_authority = 'yes';
  const signal = assess(input).signals.find(s => s.id === 'mint_authority');
  assert.equal(signal.observed, false);
  assert.equal(signal.score, signal.max);
  assert.match(signal.note, /Source: Solana RPC/);
});

test('A score range spanning moderate and low risk makes the classification uncertain', () => {
  const result = assess({
    info: { data: { attributes: { gt_score: 100, mint_authority: 'no', freeze_authority: 'no' } } },
    pools: null, ohlcv: null, chain: null
  });
  assert.equal(result.scoreLow, 50);
  assert.equal(result.scoreHigh, 100);
  assert.match(result.verdict, /Moderate risk indicated/);
  assert.match(result.verdict, /cannot be determined/);
});

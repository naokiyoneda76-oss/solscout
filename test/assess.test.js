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

test('健全なトークンは高スコアで全項目を観測する', () => {
  const result = assess(fixture(0));
  assert.ok(result.score >= 75);
  assert.equal(result.coverage, 1);
  assert.match(result.verdict, /低リスク/);
});

test('権限が残存し流動性が薄いトークンは高リスクになる', () => {
  const result = assess(fixture(2));
  assert.ok(result.score < 50);
  assert.match(result.verdict, /高リスク/);
  assert.equal(result.signals.find(s => s.id === 'mint_authority').score, 0);
  assert.equal(result.signals.find(s => s.id === 'freeze_authority').score, 0);
});

test('CoinGecko の権限が no の場合は両方とも満点になる', () => {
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

test('CoinGecko の権限が yes の場合は両方とも0点になる', () => {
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

test('欠損項目は観測値と得点が null になりカバー率が下がる', () => {
  const input = fixture(0);
  delete input.info.data.attributes.mint_authority;
  input.ohlcv = null;
  const result = assess(input);
  assert.equal(result.coverage, 6 / 8);
  assert.equal(result.signals.find(s => s.id === 'mint_authority').observed, null);
  assert.equal(result.signals.find(s => s.id === 'volatility').score, null);
  assert.equal(assess({}).coverage, 0);
});

test('中リスクのモックは中間のスコア帯になる', () => {
  const result = assess(fixture(1));
  assert.ok(result.score >= 50 && result.score < 75);
  assert.match(result.verdict, /中リスク/);
});

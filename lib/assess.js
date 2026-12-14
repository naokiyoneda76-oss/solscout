function number(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const result = Number(value);
  return Number.isFinite(result) && result >= 0 ? result : null;
}

function mainPool(pools) {
  return (pools?.data ?? []).reduce((best, pool) =>
    (number(pool?.attributes?.reserve_in_usd) ?? -1) >
    (number(best?.attributes?.reserve_in_usd) ?? -1) ? pool : best, pools?.data?.[0]);
}

function assess({ info, pools, ohlcv }) {
  const attrs = info?.data?.attributes ?? {};
  const primary = mainPool(pools)?.attributes ?? {};
  const liquidity = number(primary.reserve_in_usd);
  const volumes = (pools?.data ?? []).map(p => number(p?.attributes?.reserve_in_usd));
  const total = volumes.every(v => v !== null) ? volumes.reduce((a, b) => a + b, 0) : null;
  const candles = (ohlcv?.data?.attributes?.ohlcv_list ?? []).filter(row =>
    Array.isArray(row) && number(row[0]) !== null && number(row[4]) > 0).sort((a, b) => a[0] - b[0]);
  const returns = candles.slice(1).map((row, i) => Math.log(row[4]) - Math.log(candles[i][4]));
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const volatility = returns.length < 2 ? null : Math.sqrt(returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / returns.length);
  const asOf = Date.parse(pools?.meta?.fetchedAt ?? '') || Number(candles.at(-1)?.[0]) * 1000;
  const age = (asOf - Date.parse(primary.pool_created_at ?? '')) / 86400000;
  const volume = number(primary.volume_usd?.h24);
  const signals = [];
  function add(id, label, max, observed, ratio, note) {
    signals.push({ id, label, max, observed, score: observed === null ? null : Math.round(max * ratio), note });
  }

  for (const [id, label, max, note] of [
    ['mint_authority', '追加発行権限', 20, '権限残存で0点'],
    ['freeze_authority', '凍結権限', 15, '権限残存で0点']
  ]) {
    const value = attrs[id];
    let active = null;
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      active = normalized === '' ? null : normalized !== 'no';
    } else if (value === true || value === null || value === false) {
      active = value === true;
    }
    add(id, label, max, active, active ? 0 : 1, note);
  }
  const gt = number(attrs.gt_score);
  add('gt_score', 'GT Score', 15, gt, gt >= 80 ? 1 : gt >= 60 ? .75 : gt >= 40 ? .4 : .1, '80 / 60 / 40で段階評価');
  add('liquidity', '主要プール流動性', 20, liquidity, Math.max(0, Math.min(1, (Math.log10(liquidity || 1) - 3) / 3)), '千〜百万 USD を対数評価');
  add('pool_age', 'プール年齢（日）', 10, Number.isFinite(age) && age >= 0 ? age : null, age >= 90 ? 1 : age >= 30 ? .7 : age >= 7 ? .4 : .1, '90 / 30 / 7日で段階評価');
  const share = total > 0 ? liquidity / total : null;
  add('concentration', '主要プール占有率', 7, share, share <= .6 ? 1 : share <= .8 ? .6 : .15, '60%超と80%超で減点');
  add('volatility', '時間足ボラティリティ', 8, volatility, volatility <= .02 ? 1 : volatility <= .06 ? .6 : .1, '対数収益率の標準偏差が2%超と6%超で減点');
  const turnover = liquidity > 0 && volume !== null ? volume / liquidity : null;
  add('turnover', '24h 出来高／流動性', 5, turnover, turnover >= .05 && turnover <= 2 ? 1 : turnover >= .01 && turnover <= 4 ? .6 : .2, '0.05〜2倍を満点とし、両極端で減点');

  const known = signals.filter(s => s.observed !== null);
  const max = known.reduce((sum, signal) => sum + signal.max, 0);
  const score = max ? Math.round(100 * known.reduce((sum, s) => sum + s.score, 0) / max) : 0;
  const coverage = known.length / signals.length;
  const band = !max ? '評価不能' : score >= 75 ? '低リスク傾向' : score >= 50 ? '中リスク傾向' : '高リスク傾向';
  const factors = known.filter(s => s.score < s.max)
    .sort((a, b) => (b.max - b.score) - (a.max - a.score)).slice(0, 3).map(s => s.label);
  const verdict = [band, factors.length ? '主な減点要因は' + factors.join('、') : '', coverage < 1 ? '未確認のシグナルあり' : ''].filter(Boolean).join('。') + '。';
  return { score, coverage, signals, verdict };
}

module.exports = { assess, mainPool };

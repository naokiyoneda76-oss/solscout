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
    ['mint_authority', 'Mint authority', 20, '0 points if the authority is active'],
    ['freeze_authority', 'Freeze authority', 15, '0 points if the authority is active']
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
  add('gt_score', 'GT Score', 15, gt, gt >= 80 ? 1 : gt >= 60 ? .75 : gt >= 40 ? .4 : .1, 'Score tiers at 80 / 60 / 40');
  add('liquidity', 'Top-pool liquidity', 20, liquidity, Math.max(0, Math.min(1, (Math.log10(liquidity || 1) - 3) / 3)), 'Logarithmic scale from $1,000 to $1,000,000');
  add('pool_age', 'Pool age (days)', 10, Number.isFinite(age) && age >= 0 ? age : null, age >= 90 ? 1 : age >= 30 ? .7 : age >= 7 ? .4 : .1, 'Score tiers at 90 / 30 / 7 days');
  const share = total > 0 ? liquidity / total : null;
  add('concentration', 'Top-pool share', 7, share, share <= .6 ? 1 : share <= .8 ? .6 : .15, 'Deductions above 60% and 80%');
  add('volatility', 'Hourly volatility', 8, volatility, volatility <= .02 ? 1 : volatility <= .06 ? .6 : .1, 'Deductions when the standard deviation of log returns exceeds 2% and 6%');
  const turnover = liquidity > 0 && volume !== null ? volume / liquidity : null;
  add('turnover', '24h volume-to-liquidity', 5, turnover, turnover >= .05 && turnover <= 2 ? 1 : turnover >= .01 && turnover <= 4 ? .6 : .2, 'Full points from 0.05× to 2×, with deductions at both extremes');

  const known = signals.filter(s => s.observed !== null);
  const max = known.reduce((sum, signal) => sum + signal.max, 0);
  const score = max ? Math.round(100 * known.reduce((sum, s) => sum + s.score, 0) / max) : 0;
  const coverage = known.length / signals.length;
  const band = !max ? 'Unable to assess risk' : score >= 75 ? 'Low risk indicated' : score >= 50 ? 'Moderate risk indicated' : 'High risk indicated';
  const factors = known.filter(s => s.score < s.max)
    .sort((a, b) => (b.max - b.score) - (a.max - a.score)).slice(0, 3).map(s => s.label);
  const verdict = [band, factors.length ? 'The main deductions are ' + factors.join(', ') : '', coverage < 1 ? 'Some signals could not be verified' : ''].filter(Boolean).join('. ') + '.';
  return { score, coverage, signals, verdict };
}

module.exports = { assess, mainPool };

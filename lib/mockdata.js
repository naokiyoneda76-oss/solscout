const samples = [
  { mint: 'So11111111111111111111111111111111111111112', name: 'Harbor', symbol: 'HBR', price: 12.48, gt: 94, reserves: [2840000, 2200000], days: 410, turnover: .42, swing: .009 },
  { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', name: 'Driftwood', symbol: 'DRFT', price: .0842, gt: 54, reserves: [96000, 17000], days: 24, turnover: 1.8, swing: .05 },
  { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', name: 'Ember', symbol: 'EMBR', price: .00038, gt: 19, reserves: [2700], days: .3, turnover: 8, swing: .28 }
];

const now = Date.now();
const pools = samples.map((token, i) => token.reserves.map((reserve, j) => {
  const address = String(i * 2 + j + 2).repeat(44);
  return {
    id: 'solana_' + address, type: 'pool',
    attributes: {
      address, name: token.symbol + ' / USDC', base_token_price_usd: String(token.price),
      reserve_in_usd: String(reserve), volume_usd: { h24: String(reserve * token.turnover) },
      pool_created_at: new Date(now - (token.days + j) * 86400000).toISOString()
    },
    relationships: { base_token: { data: { id: 'solana_' + token.mint, type: 'token' } } }
  };
}));

function candles(token) {
  let seed = 48271;
  let close = token.price;
  const end = Math.floor(now / 3600000) * 3600;
  const rows = Array.from({ length: 168 }, (_, i) => {
    seed = (seed * 16807) % 2147483647;
    const open = close;
    close *= Math.exp((seed / 2147483647 - .48) * token.swing);
    return [end - (167 - i) * 3600, open, Math.max(open, close) * 1.002,
      Math.min(open, close) * .998, close, token.reserves[0] * token.turnover / 24];
  });
  const scale = token.price / close;
  return rows.map(([ts, o, h, l, c, v]) => [ts, o * scale, h * scale, l * scale, c * scale, v]).reverse();
}

function mock(endpoint) {
  const parts = endpoint.split('?')[0].split('/');
  const last = parts.at(-1);
  const included = samples.map(t => ({
    id: 'solana_' + t.mint, type: 'token',
    attributes: { address: t.mint, name: t.name, symbol: t.symbol }
  }));
  if (last === 'trending_pools' || last === 'new_pools') {
    const data = pools.map(group => group[0]);
    return { data: last === 'new_pools' ? data.reverse() : data, included };
  }
  if (last === 'trending') return { coins: samples.map(t => ({ item: { id: t.symbol.toLowerCase(), name: t.name, symbol: t.symbol } })), nfts: [], exchanges: [] };
  if (last === 'markets') return samples.map(t => ({ id: t.symbol.toLowerCase(), name: t.name, symbol: t.symbol.toLowerCase(), current_price: t.price }));
  if (parts.includes('token_price')) return { data: { id: 'solana', type: 'simple_token_price', attributes: {
    token_prices: Object.fromEntries(samples.filter(t => last.split(',').includes(t.mint)).map(t => [t.mint, String(t.price)]))
  } } };
  if (last === 'hour') {
    const index = pools.findIndex(group => group.some(p => p.attributes.address === parts.at(-3)));
    return { data: { type: 'ohlcv_request_response', attributes: { ohlcv_list: index < 0 ? [] : candles(samples[index]) } } };
  }
  const index = samples.findIndex(t => t.mint === parts.at(-2));
  if (last === 'pools') return { data: pools[index] ?? [], included };
  if (index < 0) return { data: null };
  const t = samples[index];
  return { data: { id: 'solana_' + t.mint, type: 'token', attributes: {
    address: t.mint, name: t.name, symbol: t.symbol, gt_score: t.gt,
    mint_authority: index === 2 ? t.mint : null, freeze_authority: index === 2 ? t.mint : null,
    price_usd: String(t.price), fdv_usd: String(t.price * 100000000), total_supply: '100000000',
    holders: { count: [46000, 3200, 87][index] }
  } } };
}

function mockChain(mint) {
  const index = samples.findIndex(t => t.mint === mint);
  if (index < 0) {
    return { status: 'invalid', mintAuthority: null, freezeAuthority: null, supply: null,
      supplyRaw: null, decimals: null, ownerProgram: null, concentration: null };
  }
  return {
    status: 'ok',
    mintAuthority: index === 2 ? mint : null,
    freezeAuthority: index === 2 ? mint : null,
    supply: '100000000',
    supplyRaw: '100000000000000',
    decimals: 6,
    ownerProgram: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    concentration: {
      share: [.42, .68, .93][index],
      accounts: 20,
      largest: [[.16, .09, .06], [.32, .17, .08], [.62, .18, .07]][index].map(
        (share, i) => ({ address: String(i + 2).repeat(44), share }))
    }
  };
}

module.exports = { mock, samples, mockChain };

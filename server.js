const http = require('node:http');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { CoinGeckoClient, endpoints } = require('./lib/coingecko');
const { assess, mainPool } = require('./lib/assess');
const { SolanaClient, buildCrossCheck } = require('./lib/solana');
const { samples } = require('./lib/mockdata');

const client = new CoinGeckoClient(process.env.COINGECKO_API_KEY, join(__dirname, '.cache'));
const solana = new SolanaClient({
  mockMode: client.mode === 'mock',
  ...(process.env.SOLANA_RPC_URL ? { rpcUrl: process.env.SOLANA_RPC_URL } : {})
});
const SCOUT_BUDGET = 20;
const DAY_MS = 86400000;
const liveSamples = [
  { name: 'Jupiter', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN' },
  { name: 'USD Coin', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' },
  { name: 'Bonk', mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' }
];
const address = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const staticFiles = {
  '/': ['index.html', 'text/html'],
  '/index.html': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css']
};

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function stream(res) {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  return value => { if (!res.destroyed) res.write(JSON.stringify(value) + '\n'); };
}

async function investigate(mint, emit, watch = false) {
  const steps = [];
  async function step(kind, ...args) {
    const endpoint = endpoints[kind](...args);
    emit({ type: 'start', endpoint });
    const start = performance.now();
    let data;
    let error;
    let budgetExhausted = false;
    try {
      data = await client.get(kind, ...args);
    } catch (cause) {
      budgetExhausted = cause.budgetExhausted === true;
      error = budgetExhausted ? 'Request budget exhausted' : cause.upstreamStatus ? cause.message : 'Could not fetch data';
    }
    const items = data?.data?.attributes?.ohlcv_list ?? data?.data?.attributes?.token_prices ?? data?.data;
    const count = Array.isArray(items) ? items.length : kind === 'price' ? Object.keys(items ?? {}).length : Number(Boolean(items));
    const record = { endpoint, cached: data?.meta.cached ?? false, ms: Math.round(performance.now() - start), count };
    if (error) record.error = error;
    if (budgetExhausted) record.budgetExhausted = true;
    steps.push(record);
    emit({ type: 'step', ...record });
    return data ?? null;
  }

  async function rpcStep(endpoint, fn, countItems) {
    emit({ type: 'start', endpoint });
    const start = performance.now();
    let chain;
    try {
      chain = await fn();
    } catch {
      chain = { status: 'unavailable', mintAuthority: null, freezeAuthority: null, supply: null,
        supplyRaw: null, decimals: null, ownerProgram: null, concentration: null };
    }
    const record = { endpoint, cached: false, ms: Math.round(performance.now() - start), count: 0 };
    if (chain.status === 'invalid') record.error = 'Not a token mint account';
    else if (chain.status === 'unavailable') record.error = 'Solana RPC unavailable';
    else {
      const count = countItems(chain);
      if (count == null) record.error = 'Token account concentration unavailable';
      else record.count = count;
    }
    steps.push(record);
    emit({ type: 'step', ...record });
    return chain;
  }

  let info = await step('info', mint);
  // The mock fixtures use null for renounced authorities. Live nulls mean unknown.
  if (client.mode === 'mock' && info?.data?.attributes) {
    const attrs = info.data.attributes;
    info = { ...info, data: { ...info.data, attributes: { ...attrs,
      mint_authority: attrs.mint_authority ?? 'no', freeze_authority: attrs.freeze_authority ?? 'no' } } };
  }
  const price = watch ? null : await step('price', [mint]);
  const pools = await step('pools', mint);
  const primary = mainPool(pools);
  const pool = primary?.attributes?.address ?? primary?.id?.replace(/^solana_/, '');
  const side = primary?.relationships?.quote_token?.data?.id === 'solana_' + mint ? 'quote' : 'base';
  const ohlcv = address.test(pool ?? '') ? await step('ohlcv', pool, side) : null;
  const chain = await rpcStep('solana-rpc getAccountInfo', () => solana.getChainData(mint), () => 1);
  await rpcStep('solana-rpc getTokenLargestAccounts', () => chain, data => data.concentration?.accounts);
  return { mint, info, price, pools, ohlcv, chain, crossCheck: buildCrossCheck(info, chain),
    assessment: assess({ info, pools, ohlcv, chain }), steps };
}

async function scout(newPools, emit, budget) {
  const now = Date.now();
  const names = new Map((newPools.included ?? []).map(token => [token.id, token.attributes?.name]));
  const byMint = new Map();
  for (const pool of newPools.data ?? []) {
    const id = pool.relationships?.base_token?.data?.id;
    if (typeof id !== 'string' || !id.startsWith('solana_')) continue;
    const mint = id.slice('solana_'.length);
    const attrs = pool.attributes;
    const reserve = Number(attrs?.reserve_in_usd);
    if (!address.test(mint) || !Number.isFinite(reserve) || reserve <= (byMint.get(mint)?.reserve ?? -1)) continue;
    byMint.set(mint, { mint, name: names.get(id) || attrs.name, reserve, poolCreatedAt: attrs.pool_created_at });
  }
  const candidates = [...byMint.values()].filter(({ reserve, poolCreatedAt }) => {
    const age = now - Date.parse(poolCreatedAt);
    return reserve >= 5000 && age >= 0 && age <= 2 * DAY_MS;
  }).sort((a, b) => b.reserve - a.reserve).slice(0, 5);
  emit({ type: 'candidates', candidates, budget: budget.limit });

  let budgetExhausted = false;
  for (const candidate of candidates) {
    const { mint } = candidate;
    if (budgetExhausted || budget.spent >= budget.limit) {
      emit({ type: 'skipped', mint, reason: 'budget' });
      continue;
    }
    let report;
    try {
      report = await investigate(mint, () => {});
    } catch {
      emit({ type: 'brief-error', mint, error: 'Investigation failed' });
      continue;
    }
    if (report.steps.some(step => step.budgetExhausted)) {
      budgetExhausted = true;
      emit({ type: 'skipped', mint, reason: 'budget' });
      continue;
    }
    const attrs = report.info?.data?.attributes;
    const pool = mainPool(report.pools)?.attributes;
    const age = (Date.now() - Date.parse(pool?.pool_created_at)) / DAY_MS;
    const liquidity = pool?.reserve_in_usd;
    const { score, scoreLow, scoreHigh, provisional, coverage, verdict, signals } = report.assessment;
    const factors = signals.filter(s => s.observed !== null && s.score < s.max)
      .sort((a, b) => (b.max - b.score) - (a.max - a.score)).slice(0, 3).map(s => s.label);
    const brief = {
      mint, name: attrs?.name || candidate.name, symbol: attrs?.symbol ?? null,
      price: report.price?.data?.attributes?.token_prices?.[mint] ?? null,
      score, scoreLow, scoreHigh, provisional, coverage, verdict, factors,
      liquidity: liquidity != null && liquidity !== '' && Number.isFinite(Number(liquidity)) ? Number(liquidity) : null,
      poolAgeDays: Number.isFinite(age) ? Math.round(age * 10) / 10 : null
    };
    emit({ type: 'brief', brief, creditsSpent: budget.spent });
  }
  emit({ type: 'done', creditsSpent: budget.spent, budget: budget.limit });
}

const server = http.createServer(async (req, res) => {
  try {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    if (req.method !== 'GET') return json(res, 405, { error: 'Only GET requests are supported' });
    if (pathname === '/api/health') return json(res, 200, { mode: client.mode, cacheEntries: client.cacheEntries });
    if (pathname === '/api/status') return json(res, 200, {
      hitRate: client.requests ? client.hits / client.requests : null,
      samples: client.mode === 'mock' ? samples.map(({ mint, name }) => ({ mint, name })) : liveSamples
    });
    if (pathname === '/api/discover') {
      const keys = ['trendingPools', 'newPools', 'trending', 'markets'];
      const results = await Promise.allSettled(keys.map(key => client.get(key)));
      if (results.every(r => r.status === 'rejected')) return json(res, 502, { error: 'Could not fetch discovery data' });
      return json(res, 200, Object.fromEntries(keys.map((key, i) => [key, results[i].value ?? null])));
    }
    if (pathname === '/api/price') {
      const mints = [...new Set((searchParams.get('mints') ?? '').split(','))];
      if (mints.length > 30 || !mints.every(mint => address.test(mint))) return json(res, 400, { error: 'Specify 1 to 30 valid mint addresses' });
      return json(res, 200, await client.get('price', mints));
    }
    if (pathname === '/api/scout') {
      return await client.withBudget(SCOUT_BUDGET, async budget => {
        const newPools = await client.get('newPools');
        if (req.headers.accept?.includes('application/x-ndjson')) {
          await scout(newPools, stream(res), budget);
          return res.end();
        }
        const events = [];
        await scout(newPools, event => events.push(event), budget);
        const { candidates } = events[0];
        const briefs = events.filter(event => event.type === 'brief').map(event => event.brief);
        return json(res, 200, { candidates, briefs, creditsSpent: budget.spent, budget: budget.limit });
      });
    }
    if (pathname === '/api/investigate') {
      const mint = (searchParams.get('mint') ?? '').trim();
      if (!address.test(mint)) return json(res, 400, { error: 'Enter a valid Solana mint address' });
      const watch = searchParams.get('watch') === '1';
      if (req.headers.accept?.includes('application/x-ndjson')) {
        const emit = stream(res);
        emit({ type: 'result', report: await investigate(mint, emit, watch) });
        return res.end();
      }
      return json(res, 200, await investigate(mint, () => {}, watch));
    }
    if (Object.hasOwn(staticFiles, pathname)) {
      const [file, type] = staticFiles[pathname];
      const body = await readFile(join(__dirname, 'public', file));
      res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
      return res.end(body);
    }
    json(res, 404, { error: 'Page not found' });
  } catch (error) {
    if (res.headersSent) return res.end();
    json(res, 502, { error: error.upstreamStatus ? error.message : 'Could not fetch data' });
  }
});

server.listen(Number(process.env.PORT ?? 8787), () => {
  console.log('SolScout ' + client.mode + ' http://localhost:' + server.address().port);
});

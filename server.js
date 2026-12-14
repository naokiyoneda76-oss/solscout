const http = require('node:http');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { CoinGeckoClient, endpoints } = require('./lib/coingecko');
const { assess, mainPool } = require('./lib/assess');
const { samples } = require('./lib/mockdata');

const client = new CoinGeckoClient(process.env.COINGECKO_API_KEY, join(__dirname, '.cache'));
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

async function investigate(mint, emit, watch = false) {
  const steps = [];
  async function step(kind, ...args) {
    const endpoint = endpoints[kind](...args);
    emit({ type: 'start', endpoint });
    const start = performance.now();
    let data;
    let error;
    try {
      data = await client.get(kind, ...args);
    } catch (cause) {
      error = cause.upstreamStatus ? cause.message : 'Could not fetch data';
    }
    const items = data?.data?.attributes?.ohlcv_list ?? data?.data?.attributes?.token_prices ?? data?.data;
    const count = Array.isArray(items) ? items.length : kind === 'price' ? Object.keys(items ?? {}).length : Number(Boolean(items));
    const record = { endpoint, cached: data?.meta.cached ?? false, ms: Math.round(performance.now() - start), count };
    if (error) record.error = error;
    steps.push(record);
    emit({ type: 'step', ...record });
    return data ?? null;
  }

  const info = await step('info', mint);
  const price = watch ? null : await step('price', [mint]);
  const pools = await step('pools', mint);
  const primary = mainPool(pools);
  const pool = primary?.attributes?.address ?? primary?.id?.replace(/^solana_/, '');
  const side = primary?.relationships?.quote_token?.data?.id === 'solana_' + mint ? 'quote' : 'base';
  const ohlcv = address.test(pool ?? '') ? await step('ohlcv', pool, side) : null;
  return { mint, info, price, pools, ohlcv, assessment: assess({ info, pools, ohlcv }), steps };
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
    if (pathname === '/api/investigate') {
      const mint = (searchParams.get('mint') ?? '').trim();
      if (!address.test(mint)) return json(res, 400, { error: 'Enter a valid Solana mint address' });
      if (req.headers.accept?.includes('application/x-ndjson')) {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
        const emit = value => { if (!res.destroyed) res.write(JSON.stringify(value) + '\n'); };
        emit({ type: 'result', report: await investigate(mint, emit) });
        return res.end();
      }
      return json(res, 200, await investigate(mint, () => {}, searchParams.get('watch') === '1'));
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

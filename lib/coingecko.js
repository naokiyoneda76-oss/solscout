const { mkdir, readFile, writeFile, rename } = require('node:fs/promises');
const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash, randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { mock } = require('./mockdata');

const network = '/onchain/networks/solana';
const endpoints = {
  trendingPools: network + '/trending_pools?include=base_token',
  newPools: network + '/new_pools?include=base_token',
  info: mint => network + '/tokens/' + mint + '/info',
  price: mints => '/onchain/simple/networks/solana/token_price/' + [...mints].sort().join(','),
  pools: mint => network + '/tokens/' + mint + '/pools',
  ohlcv: (pool, side) => network + '/pools/' + pool + '/ohlcv/hour?aggregate=1&limit=168&token=' + side,
  trending: '/search/trending',
  markets: '/coins/markets?vs_currency=usd&category=solana-ecosystem'
};
const ttl = { trendingPools: 300, newPools: 300, info: 21600, price: 60, pools: 900, ohlcv: 1800, trending: 900, markets: 300 };

class CoinGeckoClient {
  constructor(key, directory) {
    this.key = key;
    this.mode = key ? 'live' : 'mock';
    this.directory = join(directory, this.mode);
    this.cache = new Map();
    this.pending = new Map();
    this.budgetStorage = new AsyncLocalStorage();
    this.queue = [];
    this.active = 0;
    this.hits = 0;
    this.requests = 0;
  }

  async withBudget(limit, run) {
    const budget = { limit, spent: 0 };
    return this.budgetStorage.run(budget, () => run(budget));
  }

  consumeBudget() {
    const budget = this.budgetStorage.getStore();
    if (!budget) return;
    if (budget.spent >= budget.limit) {
      throw Object.assign(new Error('CoinGecko request budget exhausted'), { budgetExhausted: true });
    }
    budget.spent++;
  }

  get cacheEntries() {
    for (const [path, entry] of this.cache) {
      if (entry.expires <= Date.now()) this.cache.delete(path);
    }
    return this.cache.size;
  }

  async get(kind, ...args) {
    const template = endpoints[kind];
    const path = typeof template === 'function' ? template(...args) : template;
    this.requests++;
    const budget = this.budgetStorage.getStore();
    while (this.pending.has(path)) {
      const pending = this.pending.get(path);
      try {
        const entry = await pending.task;
        this.hits++;
        return this.wrap(entry, true);
      } catch (error) {
        if (!error.budgetExhausted || pending.budget === budget) throw error;
        // A different caller's exhausted budget must not block this request.
      }
    }
    const task = this.load(path, ttl[kind]);
    this.pending.set(path, { task, budget });
    try {
      return this.wrap(await task);
    } finally {
      this.pending.delete(path);
    }
  }

  wrap(entry, cached = entry.cached) {
    const payload = Array.isArray(entry.body) ? { data: entry.body } : entry.body;
    return { ...payload, meta: { cached, fetchedAt: entry.fetchedAt } };
  }

  async load(path, seconds) {
    const file = join(this.directory, createHash('sha256').update(path).digest('hex') + '.json');
    let entry = this.cache.get(path);
    if (!entry) {
      try {
        entry = JSON.parse(await readFile(file, 'utf8'));
      } catch {
        // A missing or unreadable cache entry can be fetched again.
      }
    }
    if (entry?.expires > Date.now()) {
      this.cache.set(path, entry);
      this.hits++;
      return { ...entry, cached: true };
    }

    const body = await this.schedule(() => this.fetch(path));
    const now = Date.now();
    entry = { body, expires: now + seconds * 1000, fetchedAt: new Date(now).toISOString(), cached: false };
    this.cache.set(path, entry);
    try {
      await mkdir(this.directory, { recursive: true });
      const temporary = file + '.' + randomUUID();
      await writeFile(temporary, JSON.stringify(entry));
      await rename(temporary, file);
    } catch {
      // The memory cache remains available on read-only deployments.
    }
    return entry;
  }

  async schedule(run) {
    if (this.active >= 4) await new Promise(resolve => this.queue.push(resolve));
    else this.active++;
    try {
      return await run();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }

  async fetch(path) {
    if (!this.key) {
      this.consumeBudget();
      return mock(path);
    }
    for (let attempt = 0; ; attempt++) {
      this.consumeBudget();
      const response = await fetch('https://api.coingecko.com/api/v3' + path, {
        headers: { 'x-cg-demo-api-key': this.key },
        redirect: 'error',
        signal: AbortSignal.timeout(12000)
      });
      if (response.ok) return response.json();
      await response.body?.cancel();
      if (attempt < 2 && (response.status === 429 || response.status >= 500)) {
        await delay(500 * 2 ** attempt);
        continue;
      }
      throw Object.assign(new Error('CoinGecko HTTP ' + response.status), { upstreamStatus: response.status });
    }
  }
}

module.exports = { CoinGeckoClient, endpoints };

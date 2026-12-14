const { setTimeout: delay } = require('node:timers/promises');
const { mockChain } = require('./mockdata');

const tokenPrograms = new Set([
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
]);

function emptyResult(status) {
  return { status, mintAuthority: null, freezeAuthority: null, supply: null, supplyRaw: null,
    decimals: null, ownerProgram: null, concentration: null };
}

function rawAmount(value) {
  return typeof value === 'string' && /^\d+$/.test(value);
}

function validDecimals(value) {
  return Number.isInteger(value) && value >= 0 && value <= 255;
}

function validAuthority(value) {
  return value === null || activeAuthority(value);
}

function activeAuthority(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseMintAccount(value) {
  const ownerProgram = value?.owner;
  const parsed = value?.data?.parsed;
  if (!tokenPrograms.has(ownerProgram) || parsed?.type !== 'mint' || !parsed.info) return null;
  const { mintAuthority, freezeAuthority, supply: supplyRaw, decimals } = parsed.info;
  if (!validAuthority(mintAuthority) || !validAuthority(freezeAuthority) ||
      !rawAmount(supplyRaw) || !validDecimals(decimals)) return null;
  return { mintAuthority, freezeAuthority, supplyRaw, decimals, ownerProgram };
}

function computeConcentration(largestValue, supplyRaw) {
  if (!Array.isArray(largestValue) || !rawAmount(supplyRaw)) return null;
  const supply = BigInt(supplyRaw);
  if (supply === 0n) return null;
  const accounts = [];
  let total = 0n;
  for (const entry of largestValue) {
    if (typeof entry?.address !== 'string' || !rawAmount(entry.amount)) return null;
    const amount = BigInt(entry.amount);
    total += amount;
    accounts.push({ address: entry.address, amount });
  }
  const share = amount => Number(amount) / Number(supply);
  accounts.sort((a, b) => a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0);
  return {
    share: share(total),
    accounts: accounts.length,
    largest: accounts.slice(0, 3).map(({ address, amount }) => ({ address, share: share(amount) }))
  };
}

function supplyNumber(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

function formatSupply(value) {
  if (supplyNumber(value?.uiAmountString) !== null) return value.uiAmountString;
  if (!rawAmount(value?.amount) || !validDecimals(value.decimals)) return null;
  const amount = BigInt(value.amount).toString();
  if (value.decimals === 0) return amount;
  const digits = amount.padStart(value.decimals + 1, '0');
  const fraction = digits.slice(-value.decimals).replace(/0+$/, '');
  return digits.slice(0, -value.decimals) + (fraction ? '.' + fraction : '');
}

class SolanaClient {
  constructor({ rpcUrl = 'https://api.mainnet-beta.solana.com', fetchImpl = globalThis.fetch,
    mockMode = false, timeoutMs = 8000, fallbackRpcUrls = ['https://solana-rpc.publicnode.com'] } = {}) {
    this.rpcUrl = rpcUrl;
    this.fallbackRpcUrls = fallbackRpcUrls;
    this.fetchImpl = fetchImpl;
    this.mockMode = mockMode;
    this.timeoutMs = timeoutMs;
    this.cache = new Map();
    this.authorityEvidence = new Map();
  }

  async rpc(method, params, url = this.rpcUrl) {
    const controller = new AbortController();
    let timer;
    try {
      const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Solana RPC timed out'));
          controller.abort();
        }, this.timeoutMs);
      });
      const request = async () => {
        const response = await this.fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          signal: controller.signal
        });
        if (!response.ok) throw new Error('Solana RPC HTTP ' + response.status);
        const body = await response.json();
        if (body?.error) {
          const error = new Error('Invalid Solana RPC response');
          error.rpcCode = body.error.code;
          throw error;
        }
        if (!Object.hasOwn(body ?? {}, 'result')) throw new Error('Invalid Solana RPC response');
        return body.result;
      };
      return await Promise.race([request(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async loadLargestAccounts(mint, config) {
    const urls = [this.rpcUrl, ...this.fallbackRpcUrls.filter(url => url !== this.rpcUrl)];
    const retryDelays = [800, 2000, 4000];
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.rpc('getTokenLargestAccounts', [mint, config], urls[attempt % urls.length]);
      } catch (error) {
        if (attempt === retryDelays.length) throw error;
        await delay(retryDelays[attempt]);
      }
    }
  }

  async load(mint) {
    const config = { commitment: 'confirmed' };
    let account;
    try {
      account = await this.rpc('getAccountInfo', [mint, { ...config, encoding: 'jsonParsed' }]);
    } catch (error) {
      if (error?.rpcCode === -32602) return emptyResult('invalid');
      throw error;
    }
    const value = account?.value;
    if (value === null) return emptyResult('invalid');
    if (typeof value?.owner !== 'string') return emptyResult('unavailable');
    if (!tokenPrograms.has(value.owner) || value.data?.parsed?.type !== 'mint') return emptyResult('invalid');
    const parsed = parseMintAccount(value);
    if (!parsed) return emptyResult('unavailable');

    const [tokenSupply, largestAccounts] = await Promise.allSettled([
      this.rpc('getTokenSupply', [mint, config]),
      this.loadLargestAccounts(mint, config)
    ]);
    const supply = formatSupply(tokenSupply.value?.value);
    const concentration = supplyNumber(supply) > 0
      ? computeConcentration(largestAccounts.value?.value, parsed.supplyRaw) : null;
    return { status: 'ok', ...parsed, supply, concentration };
  }

  async getChainData(mint) {
    if (this.mockMode) return mockChain(mint);
    const cached = this.cache.get(mint);
    if (cached?.expires > Date.now()) return cached.result;
    let result;
    try {
      result = await this.load(mint);
    } catch {
      result = emptyResult('unavailable');
    }
    if (result.status === 'ok') {
      this.authorityEvidence.set(mint, {
        mintAuthority: activeAuthority(result.mintAuthority),
        freezeAuthority: activeAuthority(result.freezeAuthority)
      });
    } else if (result.status === 'unavailable' && this.authorityEvidence.has(mint)) {
      result = { ...result, priorRpc: { ...this.authorityEvidence.get(mint) } };
    }
    const ttl = result.status === 'ok' && result.concentration === null ? 60_000 : 300_000;
    this.cache.set(mint, { result, expires: Date.now() + ttl });
    return result;
  }
}

function coinGeckoAuthority(value) {
  if (value === true) return true;
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'yes') return true;
  if (normalized === 'no') return false;
  return null;
}

function authorityState(active) {
  return active === null ? 'unknown' : active ? 'active' : 'renounced';
}

function buildCrossCheck(info, chain) {
  const attrs = info?.data?.attributes ?? {};
  const fields = [
    ['mint_authority', 'mintAuthority'],
    ['freeze_authority', 'freezeAuthority']
  ].map(([field, key]) => {
    const coingecko = authorityState(coinGeckoAuthority(attrs[field]));
    const onchain = authorityState(chain?.status === 'ok' ? Boolean(chain[key]) : chain?.priorRpc?.[key] ?? null);
    const match = coingecko === 'unknown' || onchain === 'unknown' ? null : coingecko === onchain;
    return { field, coingecko, onchain, match };
  });

  const reportedSupply = attrs.total_supply;
  const chainSupply = chain?.status === 'ok' ? chain.supply : null;
  const reported = supplyNumber(reportedSupply);
  const confirmed = supplyNumber(chainSupply);
  const tolerance = reported * .001;
  fields.push({
    field: 'total_supply',
    coingecko: reported === null ? null : reportedSupply,
    onchain: confirmed === null ? null : chainSupply,
    match: reported === null || confirmed === null ? null
      : confirmed >= reported - tolerance && confirmed <= reported + tolerance
  });

  let status = chain?.status;
  if (status !== 'invalid' && status !== 'unavailable') {
    status = fields.some(field => field.match === false) ? 'mismatch'
      : fields.every(field => field.match === true) ? 'match' : 'partial';
  }
  return { status, fields };
}

module.exports = { SolanaClient, buildCrossCheck, parseMintAccount, computeConcentration, coinGeckoAuthority };

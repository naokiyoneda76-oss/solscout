const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assess } = require('../lib/assess');
const { mockChain, samples } = require('../lib/mockdata');
const { SolanaClient, buildCrossCheck, parseMintAccount, computeConcentration, coinGeckoAuthority } = require('../lib/solana');

const { mint } = samples[0];
const owner = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const token2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const info = { data: { attributes: { mint_authority: 'no', freeze_authority: 'no', total_supply: '100000000' } } };

function mintAccount(mintAuthority = null) {
  return {
    owner,
    data: { parsed: { type: 'mint', info: {
      mintAuthority, freezeAuthority: null, supply: '100000000000000', decimals: 6
    } } }
  };
}

function rpcResults(account = mintAccount()) {
  return {
    getAccountInfo: { value: account },
    getTokenSupply: { value: { uiAmountString: '100000000' } },
    getTokenLargestAccounts: { value: [
      { address: 'smaller', amount: '20000000000000' },
      { address: 'larger', amount: '30000000000000' }
    ] }
  };
}

function stubRpc(results, requests = []) {
  return async (url, options) => {
    const request = JSON.parse(options.body);
    requests.push({ url, ...request });
    return { ok: true, json: async () => ({ jsonrpc: '2.0', id: request.id, result: results[request.method] }) };
  };
}

test('RPC mint, supply, and concentration match CoinGecko and are cached together', async () => {
  const requests = [];
  const client = new SolanaClient({ fetchImpl: stubRpc(rpcResults(), requests) });
  const chain = await client.getChainData(mint);
  assert.equal(chain.status, 'ok');
  assert.equal(chain.supply, '100000000');
  assert.deepEqual(chain.concentration, {
    share: .5, accounts: 2, largest: [{ address: 'larger', share: .3 }, { address: 'smaller', share: .2 }]
  });
  const check = buildCrossCheck(info, chain);
  assert.equal(check.status, 'match');
  assert.ok(check.fields.every(field => field.match === true));
  assert.deepEqual(await client.getChainData(mint), chain);
  assert.equal(requests.length, 3);
  assert.equal(requests[0].url, 'https://api.mainnet-beta.solana.com');
  assert.deepEqual(requests[0].params, [mint, { commitment: 'confirmed', encoding: 'jsonParsed' }]);
});

test('Largest accounts retry after a JSON-RPC rate limit', async () => {
  const requests = [];
  const fetchRpc = stubRpc(rpcResults(), requests);
  let largestAttempts = 0;
  const client = new SolanaClient({ fetchImpl: async (url, options) => {
    const { method } = JSON.parse(options.body);
    if (method === 'getTokenLargestAccounts' && ++largestAttempts === 1) {
      return { ok: true, json: async () => ({
        error: { code: 429, message: 'Too many requests for a specific RPC call' }
      }) };
    }
    return fetchRpc(url, options);
  } });
  const chain = await client.getChainData(mint);
  assert.equal(chain.status, 'ok');
  assert.equal(chain.concentration?.share, .5);
  assert.equal(largestAttempts, 2);
  assert.deepEqual(requests.map(request => request.method), [
    'getAccountInfo', 'getTokenSupply', 'getTokenLargestAccounts'
  ]);
});

test('An active on-chain mint authority disagrees with CoinGecko', async () => {
  const client = new SolanaClient({ fetchImpl: stubRpc(rpcResults(mintAccount(mint))) });
  const check = buildCrossCheck(info, await client.getChainData(mint));
  assert.equal(check.status, 'mismatch');
  assert.deepEqual(check.fields[0], {
    field: 'mint_authority', coingecko: 'renounced', onchain: 'active', match: false
  });
});

test('CoinGecko authority recognizes only true, yes, and no', () => {
  for (const value of ['unknown', 'N/A', 'false', '', null, false, 1]) {
    assert.equal(coinGeckoAuthority(value), null);
  }
  assert.equal(coinGeckoAuthority('YES'), true);
  assert.equal(coinGeckoAuthority(' No '), false);
  assert.equal(coinGeckoAuthority(true), true);
});

test('Earlier active RPC authority keeps its deduction during an outage', async () => {
  const fetchRpc = stubRpc(rpcResults(mintAccount(mint)));
  let unavailable = false;
  const fetchImpl = async (url, options) => {
    if (unavailable) throw new Error('RPC down');
    return fetchRpc(url, options);
  };
  const client = new SolanaClient({ fetchImpl });
  const verified = await client.getChainData(mint);
  assert.equal(verified.status, 'ok');
  assert.equal(verified.mintAuthority, mint);

  unavailable = true;
  client.cache.clear();
  const chain = await client.getChainData(mint);
  assert.equal(chain.status, 'unavailable');
  assert.deepEqual(chain.priorRpc, { mintAuthority: true, freezeAuthority: false });
  const check = buildCrossCheck(info, chain);
  assert.equal(check.status, 'unavailable');
  assert.equal(check.fields[0].onchain, 'active');
  assert.equal(check.fields[1].onchain, 'renounced');
  const result = assess({ info, chain });
  const mintSignal = assessment => assessment.signals.find(signal => signal.id === 'mint_authority');
  assert.equal(mintSignal(result).score, 0);
  assert.match(mintSignal(result).note, /Source: Solana RPC \(earlier observation; RPC currently unavailable\)/);
  assert.equal(result.provisional, true);
  assert.match(result.verdict, /An earlier Solana RPC observation of an active authority was retained/);

  const noHistory = await new SolanaClient({ fetchImpl }).getChainData(mint);
  assert.equal(noHistory.status, 'unavailable');
  assert.equal(noHistory.priorRpc, undefined);
  assert.equal(mintSignal(assess({ info, chain: noHistory })).score, 20);
});

test('Largest accounts rotate to the default public fallback after a primary failure', async () => {
  const primary = 'https://primary.example';
  const attempts = [];
  const fetchRpc = stubRpc(rpcResults());
  const client = new SolanaClient({ rpcUrl: primary, fetchImpl: async (url, options) => {
    if (JSON.parse(options.body).method === 'getTokenLargestAccounts') {
      attempts.push(url);
      if (url === primary) return { ok: false, status: 503 };
    }
    return fetchRpc(url, options);
  } });
  const chain = await client.getChainData(mint);
  assert.equal(chain.concentration?.share, .5);
  assert.deepEqual(attempts, [primary, 'https://solana-rpc.publicnode.com']);
});

test('RPC failure leaves CoinGecko assessment available', async () => {
  const client = new SolanaClient({ fetchImpl: async () => { throw new Error('RPC down'); } });
  const chain = await client.getChainData(mint);
  assert.equal(chain.status, 'unavailable');
  assert.equal(buildCrossCheck(info, chain).status, 'unavailable');
  const result = assess({ info, chain });
  assert.equal(result.scoreLow, 35);
  assert.equal(result.coverage, 2 / 9);
  assert.match(result.signals[0].note, /Source: CoinGecko/);
});

test('A missing mint account is invalid', async () => {
  const client = new SolanaClient({ fetchImpl: stubRpc(rpcResults(null)) });
  const chain = await client.getChainData(mint);
  assert.deepEqual(chain, mockChain('unknown'));
  assert.equal(buildCrossCheck(info, chain).status, 'invalid');
});

test('Invalid account params are classified as an invalid mint', async () => {
  const client = new SolanaClient({ fetchImpl: async (_url, options) => {
    assert.equal(JSON.parse(options.body).method, 'getAccountInfo');
    return { ok: true, json: async () => ({ error: { code: -32602, message: 'Invalid param' } }) };
  } });
  assert.equal((await client.getChainData(mint)).status, 'invalid');
});

test('Mint parsing accepts both token programs and rejects incomplete or non-mint accounts', () => {
  const expected = { mintAuthority: null, freezeAuthority: null, supplyRaw: '100000000000000', decimals: 6, ownerProgram: owner };
  assert.deepEqual(parseMintAccount(mintAccount()), expected);
  assert.deepEqual(parseMintAccount({ ...mintAccount(), owner: token2022 }), { ...expected, ownerProgram: token2022 });
  assert.equal(parseMintAccount({ ...mintAccount(), owner: 'other' }), null);
  assert.equal(parseMintAccount({ owner, data: { parsed: { type: 'account' } } }), null);
  const incomplete = mintAccount();
  delete incomplete.data.parsed.info.mintAuthority;
  assert.equal(parseMintAccount(incomplete), null);
});

test('Concentration uses exact raw integers for summing and ranking', () => {
  const accounts = [
    { address: 'second', amount: '9007199254740992' },
    { address: 'first', amount: '9007199254740993' },
    { address: 'fourth', amount: '1' },
    { address: 'third', amount: '2' }
  ];
  const concentration = computeConcentration(accounts, '36028797018963976');
  assert.equal(concentration.share, .5);
  assert.equal(concentration.accounts, 4);
  assert.deepEqual(concentration.largest.map(item => item.address), ['first', 'second', 'third']);
  assert.equal(computeConcentration(accounts, '0'), null);
  assert.equal(computeConcentration([{ address: 'bad', amount: '-1' }], '100'), null);
});

test('Supply fallback formats raw amounts without losing digits', async () => {
  const results = rpcResults();
  results.getTokenSupply.value = { amount: '9007199254740993', decimals: 6 };
  delete results.getTokenLargestAccounts;
  const chain = await new SolanaClient({ fetchImpl: stubRpc(results) }).getChainData(mint);
  assert.equal(chain.status, 'ok');
  assert.equal(chain.supply, '9007199254.740993');
  assert.equal(chain.concentration, null);
});

test('A failed supply call preserves verified authorities', async () => {
  const results = rpcResults();
  delete results.getTokenSupply;
  const chain = await new SolanaClient({ fetchImpl: stubRpc(results) }).getChainData(mint);
  assert.equal(chain.status, 'ok');
  assert.equal(chain.supply, null);
  assert.equal(chain.supplyRaw, '100000000000000');
  assert.equal(chain.concentration, null);
  assert.equal(buildCrossCheck(info, chain).status, 'partial');
});

test('Account HTTP, JSON-RPC, malformed body, and timeout failures are unavailable', async () => {
  const failures = [
    async () => ({ ok: false, status: 503 }),
    async () => ({ ok: true, json: async () => ({ error: { code: -32603 } }) }),
    stubRpc({ getAccountInfo: {} }),
    async () => new Promise(() => {})
  ];
  for (const fetchImpl of failures) {
    const chain = await new SolanaClient({ fetchImpl, timeoutMs: 10 }).getChainData(mint);
    assert.deepEqual(chain, { ...mockChain('unknown'), status: 'unavailable' });
  }
});

test('Mock mode returns fixture chain data without a fetch', async () => {
  const client = new SolanaClient({ mockMode: true, fetchImpl: () => assert.fail('Unexpected fetch') });
  for (const address of [...samples.map(sample => sample.mint), 'unknown']) {
    assert.deepEqual(await client.getChainData(address), mockChain(address));
  }
});

test('Cross-check normalizes authority states and uses a 0.1% supply tolerance', () => {
  const attrs = { mint_authority: true, freeze_authority: false, total_supply: '1000' };
  const source = { data: { attributes: attrs } };
  const chain = { ...mockChain(mint), mintAuthority: mint, supply: '1001' };
  const check = buildCrossCheck(source, chain);
  assert.equal(check.status, 'partial');
  assert.deepEqual(check.fields.map(field => field.match), [true, null, true]);
  assert.equal(buildCrossCheck(source, { ...chain, supply: '1001.01' }).status, 'mismatch');
});

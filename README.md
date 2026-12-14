# SolScout — Solana Token Due-Diligence Agent

SolScout is a due-diligence agent for Solana tokens. Paste a mint address and the
agent collects metadata, authority status, liquidity, pool age and price
history from CoinGecko, checks on-chain data through Solana JSON-RPC, and
produces a risk report with a score range on a 0–100 scale. The workflow runs
from **Discover** (trending / new pools and Scout Mode) through **Investigate**
(live step-by-step evidence collection) to **Watch**. Watch saves tokens in the
browser's localStorage. While the Watch view is open, it refreshes prices about
once a minute and re-assesses entries older than 15 minutes, using cached data
where possible. There is no server-side monitoring or notification delivery.

Solana's long tail is too large to vet by hand: mint/freeze authority left in
place, paper-thin liquidity and pools created minutes ago are classic rug-pull
signals. SolScout turns that manual checklist into an agent's job.

> Not investment advice. Scores summarize observable on-chain/market signals
> only.

## Live demo

**https://solscout-production-7b08713f.up.railway.app/** — SolScout running
live on Railway with a real CoinGecko Demo key connected: Discover, Investigate
and Watch all operate on live Solana data (watch for the `LIVE` badge in the
header). No sign-up or wallet needed.

## Screenshots

Captured from the live app running on real CoinGecko data.

![Discover — trending and new Solana pools](screenshots/discover.png)

![Investigate — due-diligence report for Bonk, with step log and signal breakdown](screenshots/investigate-report.png)

![Watch — watchlist with score and price deltas](screenshots/watch.png)

Demo video (2:55): https://youtu.be/0Z36L3j5tLQ

## How Solana is used

Solana is the product's subject, end to end:

- The input is a **Solana mint address**; every CoinGecko onchain call is
  scoped to network `solana`, so token info, authorities, pools, reserves and
  OHLCV all describe Solana DEX activity (Raydium, Orca, Meteora, PumpSwap
  pools as returned by the API).
- **Discover** surfaces Solana trending pools and pools created minutes ago —
  the long tail that only exists on Solana's high-throughput DEX ecosystem.
- The risk engine scores Solana-specific failure modes: a still-active
  **mint authority** (supply can be inflated), a still-active **freeze
  authority** (holder balances can be frozen), single-pool liquidity
  concentration and pool age on Solana DEXes.
- **Watch** stores saved Solana mints in the browser's localStorage. While the
  view is open, it refreshes prices about once a minute and re-assesses entries
  older than 15 minutes using cached data where possible. There is no
  server-side monitoring or notification delivery.

No wallet connection or transaction signing is required: the workflow is
read-only research using the CoinGecko API and Solana JSON-RPC.

### Scout Mode

Select **Scout new pools** in Discover to screen new Solana pools in one click.
Scout deduplicates by token mint, filters for liquidity of at least $5,000 and
pool age of at most 48 hours, and streams up to five briefs. Each run caps
CoinGecko spending at 20 credits.

## CoinGecko API usage

CoinGecko requests use endpoints available on the **free Demo plan**. Analyst-only endpoints (megafilter, top holders /
traders, wallet data, news, insights) are excluded by design.

| # | Endpoint | Used for |
|---|---|---|
| E1 | `GET /onchain/networks/solana/trending_pools` | Discover: trending pools |
| E2 | `GET /onchain/networks/solana/new_pools` | Discover: newly created pools |
| E3 | `GET /onchain/networks/solana/tokens/{mint}/info` | GT Score, mint/freeze authority, metadata, FDV |
| E4 | `GET /onchain/simple/networks/solana/token_price/{mints}` | Current price (batch) |
| E5 | `GET /onchain/networks/solana/tokens/{mint}/pools` | Top pools: liquidity, volume, creation date |
| E6 | `GET /onchain/pools/{pool}/ohlcv/hour?aggregate=1&limit=168` | 7-day hourly price history (chart + volatility) |
| E7 | `GET /search/trending` | Discover: trending searches |
| E8 | `GET /coins/markets?vs_currency=usd&category=solana-ecosystem` | Market context |

### Credit design (Demo plan: 10,000 credits / month)

- One investigation uses **4 CoinGecko credits** on a cold cache (E3 + E4 + E5 + E6).
  OHLCV is fetched for the top pool only. Solana RPC calls are free and spend
  zero CoinGecko credits.
- Scout uses at most **20 CoinGecko credits per run**.
  The budget counts every request, including new-pool discovery and each retry, and cache hits are free.
  Once the budget is exhausted, Scout skips remaining candidates and returns the completed briefs.
- Discover costs 4 credits on a cold cache, 0 while cached.
- Every response goes through a TTL cache (price 60s, pools 15 min, OHLCV
  30 min, token info 6 h), persisted to disk, with in-flight request
  de-duplication and a concurrency cap. A re-investigation served from cache
  costs **0 credits**; watchlist re-evaluation within TTL also costs 0.
- Measured in live testing: a cold investigation consumed exactly 4 credits,
  and a realistic load (~30 new investigations + ~20 Discover sessions +
  watchlist updates per day ≈ 250 credits/day ≈ 7,500/month) stays inside the
  free monthly quota.

## Risk assessment

Market and on-chain figures come from the CoinGecko API and Solana JSON-RPC.
SolScout computes the scores by applying its own deterministic weights
(`lib/assess.js`). Missing data is shown as unverified, lowers coverage, and
widens the score range.

The assessment uses nine signals.

| Signal | Source | What it catches |
|---|---|---|
| Mint authority | Solana RPC, with E3 fallback | Supply can still be inflated |
| Freeze authority | Solana RPC, with E3 fallback | Holder assets can be frozen |
| GT Score | E3 | CoinGecko's aggregated trust score |
| Liquidity depth | E5 top pool reserve (USD, log scale) | Exit is impossible / slippage traps |
| Pool age | E5 `pool_created_at` | Brand-new pools are higher risk |
| Liquidity concentration | E5 top-pool share | Single-pool dependence |
| Volatility | E6 log-return standard deviation | Unstable price action |
| Volume / liquidity ratio | E5 | Wash-trading heat or dead markets |
| Token-account concentration | Solana RPC `getTokenLargestAccounts` | Supply concentrated in the largest token accounts |

The concentration signal measures individual token accounts, including pool
and exchange accounts. Owner-level holder concentration groups balances by
owner.

The score is a range [low, high]. The low bound counts points from confirmed
evidence only, while the high bound assumes every unverified signal earns full
points. The low bound determines the band. **75–100** indicates a lower-risk
tendency, **50–74** is medium, and **below 50** is higher risk. The verdict
highlights the largest deductions. If either mint or freeze authority is
unverified, SolScout labels the assessment **provisional**.

### On-chain cross-check

SolScout uses `getAccountInfo` to verify mint and freeze authority and
`getTokenSupply` to check total supply against CoinGecko. It reports mismatches
alongside both values. `getTokenLargestAccounts` supplies a separate
token-account concentration signal. During an RPC outage, the assessment uses
available CoinGecko data and is labeled **provisional** if either authority
remains unknown.

The public mainnet RPC aggressively rate-limits `getTokenLargestAccounts`.
SolScout retries briefly and reports token-account concentration as unverified
if the retries fail. The uncertainty widens the score range without inflating
the score. Set `SOLANA_RPC_URL` to a dedicated endpoint, including a free-tier
endpoint, for a more reliable concentration signal.

## Setup

Requires Node.js 20 or later (developed and tested on Node 24). The app uses the
Node standard library and has zero dependencies.

```bash
git clone https://github.com/naokiyoneda76-oss/solscout.git
cd solscout
cp .env.example .env
# Edit .env and set COINGECKO_API_KEY.
node --env-file=.env server.js
# open http://localhost:8787
```

| Environment variable | Description |
|---|---|
| `PORT` | HTTP port (default `8787`) |
| `SOLANA_RPC_URL` | Optional dedicated Solana RPC endpoint (defaults to the public mainnet RPC). |
| `COINGECKO_API_KEY` | CoinGecko Demo API key. Get one free at https://www.coingecko.com/en/api (Demo plan). If unset, the app runs in **mock mode** with realistic sample data and shows a `MOCK DATA` badge, so the full product can be reviewed without a key. |

Use `--env-file=.env` to have Node load the file. If you export the key in
your shell, run `node server.js`.

The key is held server-side only and is never sent to the browser. `.env` and
the `.cache/` directory are git-ignored.

## Architecture

```
[Browser: static frontend (vanilla HTML/CSS/JS, zero dependencies)]
        |  fetch /api/*  (investigation and Scout stream as NDJSON)
[Node.js server (standard library only)]
        |  - holds the API key server-side
        |  - TTL cache (memory + file), request de-duplication, retry
        |  - mock transport when no key is configured
        +----------------------------------+
        v                                  v
[CoinGecko Demo API]                 [Solana JSON-RPC]
```

```
server.js          static hosting + JSON API proxy
lib/coingecko.js   CoinGecko client (cache, throttling, retry, step recording)
lib/assess.js      deterministic risk rule engine (pure functions)
lib/solana.js      Solana RPC client and CoinGecko cross-check
lib/mockdata.js    mock responses in the real API schema
public/            frontend (Discover / Investigate / Watch)
test/              assessment and Solana RPC unit tests + HTTP smoke test
```

## Tests

```bash
npm test   # assessment and Solana RPC unit tests + mock-mode HTTP smoke test
```

The unit suite has 21 cases (10 assessment and 11 Solana RPC), including
regression tests for CoinGecko's `"yes"` / `"no"` authority fields. The HTTP
smoke test exercises the app in mock mode.
Live-data verification was performed against real Solana tokens (e.g. a
well-established token scoring 100 with coverage 1.0, and a minutes-old pool
token correctly losing most points on liquidity and pool age while its
renounced authorities scored full marks).

## License

MIT

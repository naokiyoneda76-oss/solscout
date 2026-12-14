# SolScout — Solana Token Due-Diligence Agent

SolScout is a due-diligence agent for Solana tokens. Paste a mint address and the
agent walks the CoinGecko API on its own — collecting token metadata, authority
status, liquidity, pool age and price history — then produces an evidence-backed
risk report with a 0–100 score. It covers the full workflow in one product:
**Discover** (trending / new pools) → **Investigate** (step-by-step evidence
collection, shown live in the UI) → **Watch** (cached re-evaluation of saved
tokens).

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

Demo video (2:45): https://youtu.be/nKMHvsDg5SE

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
- **Watch** re-evaluates saved Solana mints over time (price every minute from
  cache-aware polling, full re-assessment on TTL expiry).

No wallet connection or transaction signing is required: the workflow is
read-only research over Solana onchain data served by the CoinGecko API.

## CoinGecko API usage

All data comes from the CoinGecko API, and the product is deliberately designed
to run entirely within the **free Demo plan** — only endpoints available on the
Demo ("All") tier are used. Analyst-only endpoints (megafilter, top holders /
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

- One investigation = **4 credits** (E3 + E4 + E5 + E6; OHLCV is fetched for the
  top pool only).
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

Scoring is a **deterministic rule engine** (`lib/assess.js`, pure functions, no
external LLM). Every number in a report comes from API data; missing data is
reported as "unverified" and lowers the report's coverage ratio instead of
being silently treated as safe.

8 signals, each scored from its observed value:

| Signal | Source | What it catches |
|---|---|---|
| Mint authority | E3 | Supply can still be inflated |
| Freeze authority | E3 | Holder assets can be frozen |
| GT Score | E3 | CoinGecko's aggregated trust score |
| Liquidity depth | E5 top pool reserve (USD, log scale) | Exit is impossible / slippage traps |
| Pool age | E5 `pool_created_at` | Brand-new pools are higher risk |
| Liquidity concentration | E5 top-pool share | Single-pool dependence |
| Volatility | E6 log-return standard deviation | Unstable price action |
| Volume / liquidity ratio | E5 | Wash-trading heat or dead markets |

Score bands: **75–100** lower-risk tendency, **50–74** medium, **below 50**
higher risk. The verdict sentence is generated from the score band plus the
largest deductions, so every conclusion in the UI can be traced back to the raw
values shown next to it.

## Setup

Requires Node.js 20+. No dependencies — Node standard library only.

```bash
git clone https://github.com/naokiyoneda76-oss/solscout.git
cd solscout
node server.js
# open http://localhost:8787
```

| Environment variable | Description |
|---|---|
| `PORT` | HTTP port (default `8787`) |
| `COINGECKO_API_KEY` | CoinGecko Demo API key. Get one free at https://www.coingecko.com/en/api (Demo plan). If unset, the app runs in **mock mode** with realistic sample data and shows a `MOCK DATA` badge, so the full product can be reviewed without a key. |

You can also put the key in a `.env` file in the project root (see the
included `.env.example`):

```bash
cp .env.example .env
# edit .env and set COINGECKO_API_KEY
```

The key is held server-side only and is never sent to the browser. `.env` and
the `.cache/` directory are git-ignored.

## Architecture

```
[Browser: static frontend (vanilla HTML/CSS/JS, zero dependencies)]
        |  fetch /api/*  (investigation streams as NDJSON step logs)
[Node.js server (standard library only)]
        |  - holds the API key server-side
        |  - TTL cache (memory + file), request de-duplication, retry
        |  - mock transport when no key is configured
        v
[CoinGecko Demo API  https://api.coingecko.com/api/v3]
```

```
server.js          static hosting + JSON API proxy
lib/coingecko.js   CoinGecko client (cache, throttling, retry, step recording)
lib/assess.js      deterministic risk rule engine (pure functions)
lib/mockdata.js    mock responses in the real API schema
public/            frontend (Discover / Investigate / Watch)
test/              unit tests for the rule engine + HTTP smoke test
```

## Tests

```bash
npm test   # rule-engine unit tests (node:test) + mock-mode HTTP smoke test
```

Unit tests: 6/6 pass, including regression tests for the real API's
`"yes"` / `"no"` string format for mint/freeze authority fields.
Live-data verification was performed against real Solana tokens (e.g. a
well-established token scoring 100 with coverage 1.0, and a minutes-old pool
token correctly losing most points on liquidity and pool age while its
renounced authorities scored full marks).

## License

MIT

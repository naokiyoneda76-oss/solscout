'use strict';
const $ = id => document.getElementById(id);
const sections = ['discover', 'investigate', 'watch'];
const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 6 });
let mode;
let investigation;
let watch = [];
let watchRefresh;
let storageKey;

function element(tag, content, className) {
  const node = document.createElement(tag);
  if (content != null) node.textContent = content;
  if (className) node.className = className;
  return node;
}

function numeric(value) {
  return value != null && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;
}

function usd(value) {
  const n = numeric(value);
  return n === null ? '—' : currency.format(n);
}

function age(value) {
  const hours = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 3600000));
  return Number.isFinite(hours) ? hours >= 24 ? Math.floor(hours / 24) + 'd ago' : hours + 'h ago' : '—';
}

function button(label, action, secondary = false) {
  const node = element('button', label, secondary ? 'secondary' : '');
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function table(headers, rows) {
  const wrap = element('div', null, 'scroll');
  const node = element('table');
  const head = node.createTHead().insertRow();
  headers.forEach(label => head.append(element('th', label)));
  const body = node.createTBody();
  rows.forEach(values => {
    const row = body.insertRow();
    values.forEach(value => {
      const cell = row.insertCell();
      if (value instanceof Node) cell.append(value);
      else cell.textContent = value ?? '—';
    });
  });
  wrap.append(node);
  return wrap;
}

async function api(path, options) {
  const response = await fetch('/api/' + path, options);
  if (!response.ok) throw new Error((await response.json()).error ?? 'Request failed');
  return options?.headers ? response : response.json();
}

async function status() {
  const data = await api('status');
  $('hits').textContent = 'Cache hit rate ' + (data.hitRate === null ? '—' : Math.round(data.hitRate * 100) + '%');
  $('samples').replaceChildren(...data.samples.map(t => button(t.name, () => investigate(t.mint), true)));
}

function navigate() {
  const hash = location.hash.slice(1);
  const selected = sections.includes(hash) ? hash : 'discover';
  sections.forEach(id => {
    $(id).hidden = id !== selected;
    const link = document.querySelector('nav a[href="#' + id + '"]');
    if (id === selected) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  if (selected === 'watch') {
    renderWatch();
    refreshWatch();
  }
}

function poolGroup(title, payload) {
  const group = element('section', null, 'discovery-group');
  const grid = element('div', null, 'card-grid');
  group.append(element('h2', title), grid);
  for (const pool of payload?.data ?? []) {
    const a = pool.attributes ?? {};
    const id = pool.relationships?.base_token?.data?.id;
    const mint = id?.startsWith('solana_') ? id.slice(7) : null;
    const name = payload.included?.find(token => token.id === id)?.attributes?.name;
    const card = element('article', null, 'panel');
    card.append(element('h3', name ?? a.name ?? 'Unknown name'));
    const list = element('dl');
    for (const [key, value] of [['Price', usd(a.base_token_price_usd)], ['24h volume', usd(a.volume_usd?.h24)],
      ['Liquidity', usd(a.reserve_in_usd)], ['Age', age(a.pool_created_at)]]) {
      const item = element('div');
      item.append(element('dt', key), element('dd', value));
      list.append(item);
    }
    card.append(list);
    if (mint) card.append(button('Investigate ↗', () => investigate(mint), true));
    grid.append(card);
  }
  if (!grid.childElementCount) grid.append(element('p', payload ? 'No matching pools' : 'Could not load data', 'muted'));
  return group;
}

async function discover() {
  const data = await api('discover');
  const context = element('div', null, 'context-grid');
  for (const [label, items] of [
    ['Trending searches on CoinGecko', data.trending?.coins?.slice(0, 5).map(row => row.item?.name)],
    ['Solana ecosystem', data.markets?.data?.slice(0, 5).map(row => row.name + ' ' + usd(row.current_price))]
  ]) {
    const panel = element('section', null, 'panel');
    panel.append(element('h2', label), element('p', items?.filter(Boolean).join('　·　') || '—', 'muted'));
    context.append(panel);
  }
  $('discovery').replaceChildren(poolGroup('Trending pools', data.trendingPools), poolGroup('New pools', data.newPools), context);
}

async function* readEvents(response) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) yield JSON.parse(line);
    }
    if (buffer.trim()) yield JSON.parse(buffer);
  } finally {
    reader.releaseLock();
  }
}

function scoutCard(brief) {
  const card = element('article', null, 'panel');
  const name = brief.name || brief.mint;
  const facts = element('dl');
  for (const [label, value] of [
    ['Price', usd(brief.price)],
    ['Top-pool liquidity', usd(brief.liquidity)],
    ['Pool age', brief.poolAgeDays == null ? '—' : brief.poolAgeDays + ' days']
  ]) {
    const item = element('div');
    item.append(element('dt', label), element('dd', value));
    facts.append(item);
  }
  card.append(element('h3', brief.symbol ? name + ' (' + brief.symbol + ')' : name),
    scoreSummary(brief), facts,
    element('p', 'Top deductions: ' + (brief.factors.join(', ') || 'None confirmed'), 'muted'),
    button('Investigate ↗', () => investigate(brief.mint), true));
  return card;
}

async function scout() {
  const trigger = $('scout-button');
  const progress = $('scout-status');
  const results = $('scout-results');
  const empty = 'No new pools currently pass the Scout filters (liquidity ≥ $5,000, pool age ≤ 48h).';
  trigger.disabled = true;
  results.replaceChildren();
  progress.textContent = 'Finding new pools…';
  try {
    const response = await api('scout', { headers: { Accept: 'application/x-ndjson' } });
    let candidateCount;
    for await (const event of readEvents(response)) {
      if (event.type === 'candidates') {
        candidateCount = event.candidates.length;
        progress.textContent = candidateCount
          ? `Scouting ${candidateCount} candidates (budget ${event.budget} CoinGecko credits)…`
          : empty;
      } else if (event.type === 'brief') {
        results.append(scoutCard(event.brief));
      } else if (event.type === 'brief-error') {
        results.append(element('p', 'Could not investigate ' + event.mint, 'panel muted'));
      } else if (event.type === 'skipped') {
        results.append(element('p', 'Scout budget reached before investigating ' + event.mint, 'panel muted'));
      } else if (event.type === 'done') {
        if (candidateCount === 0) results.append(element('p', empty, 'muted'));
        progress.textContent = `Scout complete · ${event.creditsSpent} / ${event.budget} credits used`;
        return;
      }
    }
    throw new Error('Scout ended before completion');
  } catch (error) {
    progress.textContent = error.message;
  } finally {
    trigger.disabled = false;
    status().catch(() => {});
  }
}

async function investigate(mint) {
  location.hash = 'investigate';
  $('mint').value = mint;
  investigation?.abort();
  const controller = new AbortController();
  investigation = controller;
  $('steps').replaceChildren();
  $('report').replaceChildren();
  $('investigation-error').textContent = '';
  let current;
  let complete = false;
  try {
    const response = await api('investigate?mint=' + encodeURIComponent(mint), {
      headers: { Accept: 'application/x-ndjson' }, signal: controller.signal
    });
    for await (const event of readEvents(response)) {
      if (controller.signal.aborted) break;
      if (event.type === 'start') {
        const row = element('li');
        current = element('div', 'fetching…', 'muted');
        row.append(element('code', event.endpoint), current);
        $('steps').append(row);
      } else if (event.type === 'step') {
        current.textContent = [event.count + ' items', event.ms + ' ms', event.cached ? 'cache hit' : 'fresh fetch', event.error].filter(Boolean).join(' · ');
      } else if (event.type === 'result') {
        renderReport(event.report);
        complete = true;
      }
      if (event.type === 'step') await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!controller.signal.aborted && !complete) throw new Error('No investigation result was received');
  } catch (error) {
    if (!controller.signal.aborted) $('investigation-error').textContent = error.message;
  } finally {
    if (investigation === controller) status().catch(() => {});
  }
}

function scoreRange(low, high) {
  return low != null && high > low ? low + '–' + high : low ?? '—';
}

function scoreSummary(assessment) {
  const { score, scoreLow = score, scoreHigh = scoreLow, coverage, provisional, verdict } = assessment;
  const description = element('div');
  const scoreText = coverage ? scoreRange(scoreLow, scoreHigh) + ' / 100' +
    (scoreHigh > scoreLow ? ' (lower bound from confirmed evidence)' : '') : '—';
  const line = element('p', 'Score ' + scoreText + ' · Coverage ' + Math.round(coverage * 100) + '%');
  if (provisional) line.append(' ', element('span', 'PROVISIONAL — authority status unverified', 'badge warn'));
  description.append(line, element('p', verdict));
  return description;
}

function crossCheckPanel(crossCheck) {
  const statuses = {
    match: 'Match', mismatch: 'Mismatch', partial: 'Partial',
    unavailable: 'Unavailable', invalid: 'Not a token mint'
  };
  const labels = { mint_authority: 'Mint authority', freeze_authority: 'Freeze authority', total_supply: 'Total supply' };
  const states = { active: 'Active', renounced: 'Renounced (none)', unknown: 'Unknown' };
  const panel = element('section', null, 'panel');
  panel.append(element('h2', 'On-chain cross-check (Solana RPC)'),
    element('p', 'Status: ' + statuses[crossCheck.status]),
    table(['Field', 'CoinGecko', 'On-chain', 'Result'], crossCheck.fields.map(({ field, coingecko, onchain, match }) => [
      labels[field], states[coingecko] ?? coingecko, states[onchain] ?? onchain,
      match == null ? '—' : match ? 'Match' : 'Mismatch'
    ])),
    element('p', 'On-chain values come directly from the Solana RPC and are shown as-is; a mismatch is reported as a fact and never silently overwritten. Token account concentration counts the largest token accounts (including pool and exchange accounts) and is not the same as owner-level holder concentration.', 'muted'));
  return panel;
}

function gauge(score, high, coverage) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 160 100');
  svg.setAttribute('class', 'gauge');
  svg.setAttribute('aria-hidden', 'true');
  const color = !coverage ? '#9caec0' : score >= 75 ? '#72f2c7' : score >= 50 ? '#ffd283' : '#ff929c';
  const uncertainty = coverage && high > score
    ? '<path d="M 16 84 A 64 64 0 0 1 144 84" pathLength="100" fill="none" stroke="' + color +
      '" stroke-width="10" stroke-opacity=".35" stroke-dasharray="' + (high - score) +
      ' 100" stroke-dashoffset="' + (-score) + '"/>'
    : '';
  svg.innerHTML = '<path d="M 16 84 A 64 64 0 0 1 144 84" pathLength="100" fill="none" stroke="#263748" stroke-width="10"/>' +
    '<path d="M 16 84 A 64 64 0 0 1 144 84" pathLength="100" fill="none" stroke="' + color +
    '" stroke-width="10" stroke-dasharray="' + score + ' 100"/>' +
    uncertainty + '<text x="80" y="78" text-anchor="middle" fill="' + color + '" font-size="36">' + (coverage ? score : '—') + '</text>';
  return svg;
}

function chart(ohlcv) {
  const rows = (ohlcv?.data?.attributes?.ohlcv_list ?? []).filter(row =>
    Array.isArray(row) && row.slice(0, 5).length === 5 && row.slice(0, 5).every(v => numeric(v) !== null))
    .sort((a, b) => a[0] - b[0]);
  if (rows.length < 2) return element('p', 'Not enough price history yet', 'muted');
  const canvas = element('canvas');
  canvas.width = 840;
  canvas.height = 280;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Hourly candlesticks for the top pool. High ' + usd(Math.max(...rows.map(r => r[2]))) + ', low ' + usd(Math.min(...rows.map(r => r[3]))));
  const ctx = canvas.getContext('2d');
  const low = Math.min(...rows.map(r => r[3]));
  const high = Math.max(...rows.map(r => r[2]));
  const y = v => high === low ? 122 : 18 + (high - v) / (high - low) * 205;
  const widths = 710 / rows.length;
  ctx.font = '13px monospace';
  for (let tick = 0; tick <= 4; tick++) {
    const value = high - (high - low) * tick / 4;
    const line = 18 + tick * 205 / 4;
    ctx.fillStyle = '#263748';
    ctx.fillRect(0, line, 715, 1);
    ctx.fillStyle = '#9caec0';
    ctx.fillText(usd(value), 725, line + 4);
  }
  rows.forEach(([, open, high, low, close], index) => {
    const x = (index + .5) * widths;
    ctx.fillStyle = Number(close) >= Number(open) ? '#72f2c7' : '#ff929c';
    ctx.fillRect(x, y(high), 1, Math.max(1, y(low) - y(high)));
    ctx.fillRect(x - widths * .3, Math.min(y(open), y(close)), widths * .6, Math.max(1, Math.abs(y(open) - y(close))));
  });
  ctx.fillStyle = '#9caec0';
  ctx.fillText(new Date(rows[0][0] * 1000).toISOString().slice(0, 10), 0, 256);
  ctx.fillText(new Date(rows.at(-1)[0] * 1000).toISOString().slice(0, 10) + ' UTC', 580, 256);
  return canvas;
}

function renderReport(report) {
  const { mint, info, price, pools, ohlcv, assessment, chain, crossCheck } = report;
  const name = info?.data?.attributes?.name ?? mint;
  const currentPrice = getPrice(price, mint);
  const summary = element('section', null, 'panel');
  const scoreRow = element('div', null, 'score-row');
  const { score, scoreLow = score, scoreHigh = scoreLow, coverage } = assessment;
  scoreRow.append(gauge(coverage ? scoreLow : 0, scoreHigh, coverage), scoreSummary(assessment));
  const save = button('Add to Watch', () => {
    updateWatch({ mint, name, ...watchScore(assessment), price: currentPrice, assessedAt: Date.now() });
    save.textContent = 'Added to Watch';
  });
  save.disabled = !storageKey || (!assessment.coverage && currentPrice === null);
  summary.append(element('h2', name), element('p', 'Price ' + usd(currentPrice), 'muted'), scoreRow, save);

  const signals = element('section', null, 'panel');
  signals.append(element('h2', 'Signal breakdown'), table(['Signal', 'Observed value', 'Points', 'Scoring rule'], assessment.signals.map(signal => {
    const { observed, id } = signal;
    let value = observed;
    if (observed === null) value = 'Unknown';
    else if (typeof observed === 'boolean') value = observed ? 'Active' : 'Disabled';
    else if (id === 'liquidity') value = usd(observed);
    else if (id === 'concentration' || id === 'holder_concentration' || id === 'volatility') value = (observed * 100).toFixed(2) + '%';
    else value = Number(observed.toFixed(2));
    return [signal.label, value, (signal.score ?? '—') + ' / ' + signal.max, signal.note];
  })));
  const history = element('section', null, 'panel');
  history.append(element('h2', 'Top-pool price history / 1-hour candles'), chart(ohlcv));
  const liquidity = element('section', null, 'panel');
  liquidity.append(element('h2', 'Pools'), table(['Pool', 'Liquidity', '24h volume', 'Age'],
    (pools?.data ?? []).map(({ attributes: a = {} }) => [a.name, usd(a.reserve_in_usd), usd(a.volume_usd?.h24), age(a.pool_created_at)])));
  const details = element('details', null, 'panel');
  details.append(element('summary', 'Source data'), element('pre', JSON.stringify({ info, price, pools, ohlcv, crossCheck, chain }, null, 2)));
  const panels = [summary, signals];
  if (crossCheck) panels.push(crossCheckPanel(crossCheck));
  $('report').replaceChildren(...panels, history, liquidity, details);
}

function getPrice(payload, mint) {
  return numeric(payload?.data?.attributes?.token_prices?.[mint]);
}

function watchScore({ score, scoreLow = score, scoreHigh = scoreLow, coverage, provisional }) {
  const low = coverage ? scoreLow : null;
  return { score: low, scoreLow: low, scoreHigh: coverage ? scoreHigh : null,
    coverage: Number.isFinite(coverage) ? coverage : null, provisional: Boolean(provisional) };
}

function saveWatch() {
  try {
    localStorage.setItem(storageKey, JSON.stringify(watch));
  } catch {
    $('watch-status').textContent = 'The watchlist could not be saved in this browser';
  }
}

function updateWatch(entry) {
  const previous = watch.find(row => row.mint === entry.mint);
  if (previous) Object.assign(previous, entry, {
    previousScore: previous.score, previousPrice: previous.price, previousCoverage: previous.coverage
  });
  else watch.push(entry);
  saveWatch();
  renderWatch();
}

function delta(value, previous, percent = false) {
  if (value == null || previous == null || (percent && previous === 0)) return '—';
  const diff = percent ? 100 * (value - previous) / previous : value - previous;
  return (diff > 0 ? '+' : '') + (percent ? diff.toFixed(2) + '%' : diff + ' pt');
}

function renderWatch() {
  if (!watch.length) {
    $('watch-list').replaceChildren(element('p', 'Add tokens from an investigation report.', 'muted'));
    return;
  }
  const coverageChanged = row => Number.isFinite(row.coverage) &&
    Number.isFinite(row.previousCoverage) && row.coverage !== row.previousCoverage;
  const coveragePercent = value => Math.round(value * 100) + '%';
  const rows = watch.map(row => [
    button(row.name, () => investigate(row.mint), true), scoreRange(row.scoreLow ?? row.score, row.scoreHigh),
    delta(row.score, row.previousScore),
    Number.isFinite(row.coverage) ? coveragePercent(row.coverage) +
      (coverageChanged(row) ? ' (was ' + coveragePercent(row.previousCoverage) + ')' : '') : '—',
    usd(row.price), delta(row.price, row.previousPrice, true),
    button('Remove', () => {
      watch = watch.filter(item => item.mint !== row.mint);
      saveWatch();
      renderWatch();
    }, true)
  ]);
  const list = $('watch-list');
  list.replaceChildren(table(['Token', 'Score', 'Score change', 'Coverage', 'Price', 'Price change', 'Actions'], rows));
  if (watch.some(coverageChanged)) {
    list.append(element('p', 'Coverage changed since the previous check for one or more tokens — a score move may reflect a change in available evidence rather than a change in risk.', 'muted'));
  }
}

async function refreshWatch() {
  if ($('watch').hidden || !watch.length || watchRefresh) return;
  watchRefresh = true;
  $('watch-status').textContent = 'Updating watchlist…';
  try {
    const saved = [...watch];
    for (let i = 0; i < saved.length; i += 30) {
      const batch = saved.slice(i, i + 30);
      const payload = await api('price?mints=' + batch.map(row => row.mint).join(','));
      for (const row of batch) {
        if (!watch.includes(row) || row.priceFetchedAt === payload.meta?.fetchedAt) continue;
        const price = getPrice(payload, row.mint);
        if (price !== null) {
          row.previousPrice = row.price;
          row.price = price;
          row.priceFetchedAt = payload.meta?.fetchedAt;
        }
      }
    }
    for (const row of saved) {
      if (!watch.includes(row) || Date.now() - row.assessedAt < 900000) continue;
      const report = await api('investigate?watch=1&mint=' + encodeURIComponent(row.mint));
      if (watch.includes(row) && report.assessment.coverage && !report.steps.some(step => step.error && step.endpoint.startsWith('/onchain/'))) {
        row.previousScore = row.score;
        row.previousCoverage = row.coverage;
        Object.assign(row, watchScore(report.assessment));
        row.assessedAt = Date.now();
      }
    }
    $('watch-status').textContent = '';
  } catch {
    $('watch-status').textContent = 'Some watchlist data could not be updated';
  } finally {
    watchRefresh = false;
    saveWatch();
    renderWatch();
    status().catch(() => {});
  }
}

$('scout-button').addEventListener('click', scout);
$('search').addEventListener('submit', event => {
  event.preventDefault();
  investigate($('mint').value.trim());
});
window.addEventListener('hashchange', navigate);
navigate();

async function initialize() {
  const health = await api('health');
  mode = health.mode;
  $('mode').textContent = mode === 'live' ? 'LIVE' : 'MOCK DATA';
  $('mode').classList.toggle('live', mode === 'live');
  storageKey = 'solscout-watch-' + mode;
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    if (Array.isArray(saved)) watch = saved;
  } catch {
    // An unavailable or malformed store leaves an empty list.
  }
  navigate();
  setInterval(refreshWatch, 60000);
  await discover();
  await status();
}

initialize().catch(error => {
  $('discovery').replaceChildren(element('p', error.message, 'error'), button('Reload', () => location.reload(), true));
  status().catch(() => {});
});

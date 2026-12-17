/**
 * Tests for cost.cjs — cost dashboard (Spec B v2 Y-6, v3.0).
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  computeCost,
  appendRecord,
  readRecords,
  aggregate,
  isSuspectRecord,
  renderTable,
  renderChart,
  resolveRate,
  ratesFromModelPricing,
  managedSettingsDir,
  loadManagedModelPricing,
  effectiveRates,
  METRICS_DIR,
  TOKENS_FILE,
  DEFAULT_RATES,
} = require('../pan-wizard-core/bin/lib/cost.cjs');
const { runPanTools, createTempProject, cleanup } = require('./helpers.cjs');
const os = require('os');

describe('cost — resolveRate', () => {
  test('known model returns its rate', () => {
    const r = resolveRate('claude-opus-4-7', null, null);
    assert.equal(r.input, 5.0);
    assert.equal(r.output, 25.0);
  });

  test('claude-opus-4-8 has explicit rate', () => {
    const r = resolveRate('claude-opus-4-8', null, null);
    assert.ok(r, 'claude-opus-4-8 should resolve to a rate');
    assert.equal(r.input, 5.0);
    assert.equal(r.output, 25.0);
  });

  test('claude-fable-5 has explicit rate', () => {
    const r = resolveRate('claude-fable-5', null, null);
    assert.ok(r, 'claude-fable-5 should resolve to a rate');
    assert.equal(r.input, 10.0);
    assert.equal(r.output, 50.0);
  });

  // Fable 5.1 is the one Anthropic model whose cache reads are NOT 0.1× input
  // (0.025×, pricing page 2026-09-10). Before it had its own row, the
  // family-prefix fallback silently billed its reads at the Fable 5 rate.
  test('claude-fable-5-1 has its own row with the 0.025× cache-read rate (verified 2026-09-10)', () => {
    const r = resolveRate('claude-fable-5-1', null, null);
    assert.ok(r, 'claude-fable-5-1 should resolve to a rate');
    assert.equal(r.input, 10.0);
    assert.equal(r.output, 50.0);
    assert.equal(r.cache_read, 0.25);
    assert.equal(r.cache_write, 12.5);
    assert.notDeepEqual(r, resolveRate('claude-fable-5', null, null),
      'the 5.1 row must differ from Fable 5 — otherwise the row is not doing its job');
  });

  test('versioned and 1M-suffixed Fable 5.1 ids resolve to the 5.1 row, not to Fable 5', () => {
    // `claude-fable-5` is a prefix of `claude-fable-5-1`, so longest-prefix
    // matching is what keeps these on the right row. Pin it: a shorter-first
    // sort would send every 5.1 id back to the 4×-too-high read rate.
    const fable51 = resolveRate('claude-fable-5-1', null, null);
    assert.deepEqual(resolveRate('claude-fable-5-1-20260901', null, null), fable51);
    assert.deepEqual(resolveRate('claude-fable-5-1[1m]', null, null), fable51);
    // And the plain Fable 5 ids still land on Fable 5.
    assert.deepEqual(resolveRate('claude-fable-5[1m]', null, null), resolveRate('claude-fable-5', null, null));
  });

  test('reasoning tier fallback tracks the default Opus (Opus 5.5 since 2026-09-22)', () => {
    // The inherit tier runs on the session model, which Claude Code now defaults to
    // Opus 5.5 on every plan — a record with no model id prices as that, not Opus 5.
    const r = resolveRate(null, 'reasoning', null);
    assert.deepEqual(r, resolveRate('claude-opus-5-5', null, null));
    assert.equal(r.input, 4.0);
    assert.equal(r.cache_read, 0.20);
  });

  test('unknown model falls through to tier (mid tracks the sonnet alias: Sonnet 5.5; fast the haiku alias: Haiku 5.5)', () => {
    const r = resolveRate('claude-unknown-model', 'mid', null);
    assert.deepEqual(r, resolveRate('claude-sonnet-5-5', null, null));
    assert.deepEqual(resolveRate('claude-unknown-model', 'fast', null), resolveRate('claude-haiku-5-5', null, null).long ? (({ long, ...rest }) => rest)(resolveRate('claude-haiku-5-5', null, null)) : resolveRate('claude-haiku-5-5', null, null));
    assert.equal(r.input, 2.0);
  });

  test('null model + null tier returns null rate', () => {
    assert.equal(resolveRate(null, null, null), null);
  });

  test('config override wins over default', () => {
    const overrides = { 'claude-opus-4-7': { input: 1, output: 1, cache_read: 0.1, cache_write: 1 } };
    const r = resolveRate('claude-opus-4-7', null, overrides);
    assert.equal(r.input, 1);
  });

  // M13 regression: config overrides must get the same longest-prefix family
  // matching as DEFAULT_RATES, so an override keyed on the family applies to the
  // versioned id the hooks actually record.
  test('config override family-prefix-matches versioned model ids', () => {
    const overrides = { 'claude-opus-5': { input: 7, output: 7, cache_read: 0.7, cache_write: 7 } };
    const r = resolveRate('claude-opus-5-20260101', null, overrides);
    assert.ok(r, 'versioned id should resolve to the family override');
    assert.equal(r.input, 7, 'config override applies, not DEFAULT_RATES');
  });

  test('gemini-2.5-pro has explicit rate', () => {
    const r = resolveRate('gemini-2.5-pro', null, null);
    assert.ok(r, 'gemini-2.5-pro should resolve to a rate');
    assert.equal(r.input, 1.25);
    assert.equal(r.output, 10.0);
  });

  test('gemini-2.5-flash has explicit rate (mid tier pricing)', () => {
    const r = resolveRate('gemini-2.5-flash', null, null);
    assert.ok(r);
    assert.equal(r.input, 0.30);
    assert.equal(r.output, 2.50);
  });

  test('gemini-2.5-flash-lite has explicit rate (fast tier pricing)', () => {
    const r = resolveRate('gemini-2.5-flash-lite', null, null);
    assert.ok(r);
    assert.equal(r.input, 0.10);
    assert.equal(r.output, 0.40);
  });

  test('gemini-1.5-pro no longer has an explicit rate (retired model)', () => {
    // Removed from DEFAULT_RATES 2026-06; records fall back to tier rates.
    assert.equal(resolveRate('gemini-1.5-pro', null, null), null);
    const viaTier = resolveRate('gemini-1.5-pro', 'reasoning', null);
    assert.ok(viaTier, 'should fall back to tier rate when tier is known');
  });

  // Hook-captured ids are versioned; the table uses family keys (2026-06).
  test('versioned model ids prefix-match their family rate', () => {
    const versioned = resolveRate('claude-opus-4-8-20260301', null, null);
    assert.deepEqual(versioned, resolveRate('claude-opus-4-8', null, null));
    const ctx1m = resolveRate('claude-fable-5[1m]', null, null);
    assert.deepEqual(ctx1m, resolveRate('claude-fable-5', null, null));
    assert.equal(resolveRate('totally-unknown-model', null, null), null,
      'non-matching ids still fall through');
  });

  test('gpt-5.5 has explicit rate (verified 2026-09-23)', () => {
    const r = resolveRate('gpt-5.5', null, null);
    assert.ok(r, 'gpt-5.5 should resolve to a rate');
    assert.equal(r.input, 5.0);
    assert.equal(r.output, 30.0);
    // The page shows no cache-write charge for GPT-5.5 ("-"): write tokens bill as plain input.
    assert.equal(r.cache_read, 0.5);
    assert.equal(r.cache_write, 5.0);
  });

  test('gemini-3.1-pro has explicit rate, preview alias matches (verified 2026-09-23)', () => {
    const r = resolveRate('gemini-3.1-pro', null, null);
    assert.ok(r, 'gemini-3.1-pro should resolve to a rate');
    assert.equal(r.input, 2.00);
    assert.equal(r.output, 12.0);
    const preview = resolveRate('gemini-3.1-pro-preview', null, null);
    assert.deepEqual(preview, r, 'preview id should carry the same rate');
  });

  test('Gemini cache reads are the page\'s context-caching price, 0.1x input on every row but Argon (R26)', () => {
    // Until 2026-09-22 every Gemini row carried 0.25x input — 2.5x the page. The
    // tokens that create a cache bill at the standard input rate, so writes = input.
    // Gemini 4 Argon is the page's one exception: caching $0.10 on $2.00 input, 0.05x
    // (read 2026-10-19; both double together on 2026-12-01, so the ratio holds).
    const gemini = Object.keys(DEFAULT_RATES).filter((k) => k.startsWith('gemini-'));
    assert.ok(gemini.length > 0, 'non-vacuity: the table carries Gemini rows');
    for (const id of gemini) {
      const r = DEFAULT_RATES[id];
      const ratio = id === 'gemini-4-argon' ? 0.05 : 0.1;
      assert.equal(Number((r.cache_read / r.input).toFixed(6)), ratio, `${id}: cache_read must be ${ratio}x input`);
      assert.equal(r.cache_write, r.input, `${id}: cache creation bills at the standard input rate`);
    }
    const flash = resolveRate('gemini-3.8-flash', null, null);
    assert.deepEqual(flash, { input: 0.75, output: 3.75, cache_read: 0.075, cache_write: 0.75 });
  });

  test('gemini-4-argon prices at the page rate (M46; read 2026-10-19, doubles from 2026-12-01)', () => {
    // Copilot CLI offers it from 1.0.98; without a row resolveRate returned null and
    // every Argon request went unpriced.
    assert.deepEqual(resolveRate('gemini-4-argon', null, null), { input: 2.0, output: 10.0, cache_read: 0.10, cache_write: 2.0 });
  });

  test('claude-opus-5 has explicit rate ($5/$25, verified 2026-08)', () => {
    const r = resolveRate('claude-opus-5', null, null);
    assert.ok(r, 'claude-opus-5 should resolve to a rate');
    assert.equal(r.input, 5.0);
    assert.equal(r.output, 25.0);
    // versioned id prefix-matches the family
    assert.deepEqual(resolveRate('claude-opus-5-20260724', null, null), r);
  });

  test('claude-sonnet-5 has explicit rate ($2/$10 — launch price made permanent, verified 2026-09-10)', () => {
    const r = resolveRate('claude-sonnet-5', null, null);
    assert.ok(r, 'claude-sonnet-5 should resolve to a rate');
    assert.equal(r.input, 2.0);
    assert.equal(r.output, 10.0);
    assert.equal(r.cache_read, 0.20);
    assert.equal(r.cache_write, 2.50);
  });

  test('gpt-5.6 tiers: the bare id is an alias of Sol; each tier has its own row (verified 2026-09-23)', () => {
    // OpenAI's gpt-5.6 page: "The gpt-5.6 alias routes requests to GPT-5.6 Sol". The
    // Sol's $4/$20 was a promotion that ended after 2026-11-21; the pricing page lists
    // $5/$30 again (read 2026-12-15).
    const sol = resolveRate('gpt-5.6-sol', null, null);
    assert.deepEqual(sol, { input: 5.0, output: 30.0, cache_read: 0.5, cache_write: 6.25 });
    assert.deepEqual(resolveRate('gpt-5.6', null, null), sol, 'the alias prices as Sol');
    // Longest-prefix match must pick each tier's own row, even for versioned ids.
    const terra = resolveRate('gpt-5.6-terra-20260731', null, null);
    assert.deepEqual(terra, { input: 2.0, output: 12.0, cache_read: 0.2, cache_write: 2.5 });
    const luna = resolveRate('gpt-5.6-luna', null, null);
    assert.deepEqual(luna, { input: 0.20, output: 1.20, cache_read: 0.02, cache_write: 0.25 });
  });

  test('GPT-5.6 and GPT-6 cache writes bill at 1.25x input, in place of the input rate (R27)', () => {
    for (const id of ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.6-cyber']) {
      const r = DEFAULT_RATES[id];
      assert.ok(r, `${id} should have its own row`);
      assert.equal(Number((r.cache_write / r.input).toFixed(6)), 1.25, `${id}: cache_write must be 1.25x input`);
      assert.equal(Number((r.cache_read / r.input).toFixed(6)), 0.1, `${id}: cache_read must be 0.1x input`);
    }
    // GPT-6 Sol resolves exactly, not through a family prefix.
    assert.deepEqual(resolveRate('gpt-6-sol', null, null), { input: 2.0, output: 10.0, cache_read: 0.2, cache_write: 2.5 });
  });

  test('GPT-6.2 and GPT-6.3 have their own rows, Codex default included (MI-203, read 2026-12-15)', () => {
    const astra = { input: 8.0, output: 40.0, cache_read: 0.4, cache_write: 10.0 };
    assert.deepEqual(resolveRate('gpt-6.3-astra', null, null), astra);
    assert.deepEqual(resolveRate('gpt-6.2-astra', null, null), astra);
    assert.deepEqual(resolveRate('gpt-6.2-sol', null, null), { input: 2.0, output: 10.0, cache_read: 0.1, cache_write: 2.5 });
  });

  test('claude-opus-5-5 prices at its own row with the 0.05x cache-read multiplier (R25)', () => {
    const r = resolveRate('claude-opus-5-5', null, null);
    assert.deepEqual(r, { input: 4.0, output: 20.0, cache_read: 0.20, cache_write: 5.0, cache_write_1h: 8.0 });
    assert.equal(Number((r.cache_read / r.input).toFixed(6)), 0.05, 'Opus 5.5 hits bill at 0.05x input');
    // A dated or context-suffixed id lands on the 5.5 row, not on the shorter Opus 5 family.
    assert.deepEqual(resolveRate('claude-opus-5-5-20260922', null, null), r);
    assert.deepEqual(resolveRate('claude-opus-5-5[1m]', null, null), r);
    assert.notDeepEqual(r, resolveRate('claude-opus-5', null, null), 'the 5.5 row must differ from the Opus 5 fallback it replaces');
  });
});

describe('cost — rate-table staleness (models check)', () => {
  const { checkRatesStaleness, RATES_VERIFIED_AT } =
    require('../pan-wizard-core/bin/lib/cost.cjs');

  test('verification date is a valid ISO date', () => {
    assert.match(RATES_VERIFIED_AT, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(!Number.isNaN(new Date(RATES_VERIFIED_AT).getTime()));
  });

  test('not stale right after verification', () => {
    const result = checkRatesStaleness(new Date(RATES_VERIFIED_AT + 'T12:00:00Z'));
    assert.equal(result.stale, false);
    assert.equal(result.age_days, 0);
    assert.equal(result.rates_verified_at, RATES_VERIFIED_AT);
  });

  test('stale once past the threshold', () => {
    const verified = new Date(RATES_VERIFIED_AT + 'T00:00:00Z');
    const threshold = checkRatesStaleness(verified).stale_after_days;
    const future = new Date(verified.getTime() + (threshold + 1) * 86400000);
    const result = checkRatesStaleness(future);
    assert.equal(result.stale, true);
    assert.ok(result.age_days > result.stale_after_days);
  });

  test('models list excludes tier fallbacks but includes current entries', () => {
    const result = checkRatesStaleness();
    for (const tier of ['reasoning', 'mid', 'fast']) {
      assert.ok(!result.models.includes(tier), `${tier} is a tier, not a model`);
    }
    assert.ok(result.models.includes('claude-fable-5'));
    assert.ok(result.models.includes('claude-fable-5-1'));
    assert.ok(result.models.includes('gpt-5.5'));
    assert.ok(result.models.includes('gemini-3.1-pro'));
  });

  test('models check CLI returns staleness JSON', () => {
    const tmpDir = createTempProject();
    try {
      const res = runPanTools('models check', tmpDir);
      assert.ok(res.success, `models check should succeed: ${res.error}`);
      const parsed = JSON.parse(res.output);
      assert.equal(parsed.rates_verified_at, RATES_VERIFIED_AT);
      assert.equal(typeof parsed.stale, 'boolean');
      assert.ok(Array.isArray(parsed.models));
    } finally {
      cleanup(tmpDir);
    }
  });
});

/// Claude Code ≥2.1.242 reports spend at contracted rates from a MANAGED setting:
// `modelPricing: { multiplier?, overrides?: { id: { input, output, cacheRead,
// cacheWrite } } }` (settings-reference, read raw 2026-09-26). PAN honours the
// same block so its ledger and Claude Code's /usage agree. Until 2026-09-26 PAN
// parsed an undocumented per-id `inputCostPer1MTokens` shape, so a real policy
// file matched nothing; the first test pins that the documented shape is read.
describe('cost — Claude Code modelPricing as a rate source (2026-09)', () => {
  const writeJson = (file, obj) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(obj), 'utf-8');
  };
  const row = (input, output, cacheRead, cacheWrite) => ({ input, output, cacheRead, cacheWrite });
  let managedDir;
  beforeEach(() => { managedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-managed-')); });
  afterEach(() => { cleanup(managedDir); delete process.env.PAN_MANAGED_SETTINGS_DIR; });

  test('the documented example: overrides rows carry all four rates, and the multiplier applies on top', () => {
    // The settings-reference example, verbatim: Sonnet 4.6 at contract, then 15% off everything.
    const rates = ratesFromModelPricing({
      multiplier: 0.85,
      overrides: { 'claude-sonnet-4-6': row(2.4, 12, 0.24, 3) },
    });
    // "cacheWrite covers both five-minute and one-hour cache writes" — so the
    // one-hour rate is the same number.
    assert.deepEqual(rates, {
      'claude-sonnet-4-6': { input: 2.04, output: 10.2, cache_read: 0.204, cache_write: 2.55, cache_write_1h: 2.55 },
    });
  });

  test('a multiplier of 2 doubles an override row and every built-in rate (M2)', () => {
    const managed = { multiplier: 2, overrides: { 'contract-model': row(1, 2, 0.1, 1.25) } };
    const rates = effectiveRates({}, managed);
    assert.deepEqual(rates['contract-model'], { input: 2, output: 4, cache_read: 0.2, cache_write: 2.5, cache_write_1h: 2.5 });
    // A model no row covers is billed at list price × the multiplier — "scales every
    // cost Claude Code computes, whether or not an overrides row covers it".
    const opus = computeCost({ model: 'claude-opus-5-5-20260922', input_tokens: 1_000_000, output_tokens: 1_000_000,
      cache_read_tokens: 1_000_000, cache_write_tokens: 1_000_000 }, rates);
    const list = computeCost({ model: 'claude-opus-5-5-20260922', input_tokens: 1_000_000, output_tokens: 1_000_000,
      cache_read_tokens: 1_000_000, cache_write_tokens: 1_000_000 });
    assert.ok(Math.abs(opus - 2 * list) < 1e-9, `expected ${2 * list}, got ${opus}`);
    // The tier fallback scales too.
    assert.equal(computeCost({ tier: 'fast', input_tokens: 1_000_000 }, rates), 2 * computeCost({ tier: 'fast', input_tokens: 1_000_000 }));
  });

  test('a multiplier alone (no overrides) still reaches the built-in table', () => {
    const rates = effectiveRates({}, { multiplier: 0.5 });
    assert.ok(rates, 'a multiplier-only block must not collapse to "no override"');
    assert.deepEqual(Object.keys(rates), [], 'the multiplier is not a model id');
    assert.equal(computeCost({ model: 'claude-sonnet-5', output_tokens: 1_000_000 }, rates), 5);
  });

  test('project cost.rates are used exactly as written — the managed multiplier does not scale them', () => {
    const config = { cost: { rates: { 'shared-model': { input: 9, output: 9, cache_read: 9, cache_write: 9 } } } };
    const rates = effectiveRates(config, { multiplier: 3, overrides: { 'shared-model': row(1, 1, 1, 1), 'managed-only': row(3, 4, 0, 0) } });
    assert.equal(rates['shared-model'].input, 9, 'the project override wins over the managed row, unscaled');
    assert.equal(rates['managed-only'].input, 9, 'a managed row the project does not name applies, × 3');
  });

  test('an invalid multiplier is ignored and the rest of the block kept', () => {
    for (const bad of [0, -1, 10.5, 'lots', null, true, '']) {
      const rates = ratesFromModelPricing({ multiplier: bad, overrides: { m: row(1, 2, 0.1, 1) } });
      assert.deepEqual(rates.m, { input: 1, output: 2, cache_read: 0.1, cache_write: 1, cache_write_1h: 1 }, `multiplier ${JSON.stringify(bad)}`);
      assert.equal(effectiveRates({}, { multiplier: bad }), undefined, `multiplier ${JSON.stringify(bad)} alone overrides nothing`);
    }
    assert.equal(ratesFromModelPricing({ multiplier: 10, overrides: { m: row(1, 1, 1, 1) } }).m.input, 10, '10 is the documented maximum, inclusive');
  });

  test('Claude Code 2.1.334 cache-write keys: cacheWrite5m and cacheWrite1h, each falling back to cacheWrite', () => {
    const pricing = (o) => ratesFromModelPricing({ overrides: { m: { input: 1, output: 2, cacheRead: 0.1, ...o } } }).m;
    assert.deepEqual(pricing({ cacheWrite: 1.25 }), { input: 1, output: 2, cache_read: 0.1, cache_write: 1.25, cache_write_1h: 1.25 }, 'old key only: both writes');
    assert.deepEqual(pricing({ cacheWrite5m: 1.25, cacheWrite1h: 2 }), { input: 1, output: 2, cache_read: 0.1, cache_write: 1.25, cache_write_1h: 2 }, 'new keys only: priced, not dropped');
    assert.deepEqual(pricing({ cacheWrite: 1.25, cacheWrite1h: 2 }), { input: 1, output: 2, cache_read: 0.1, cache_write: 1.25, cache_write_1h: 2 }, 'a distinct 1h rate wins over cacheWrite');
    assert.equal(pricing({ cacheWrite5m: 1.25 }), undefined, 'a 5m rate with no 1h rate and no cacheWrite is incomplete');
    assert.equal(pricing({ cacheWrite5m: 1.25, cacheWrite1h: 'x' }), undefined, 'an invalid 1h rate drops the row');
    assert.deepEqual(pricing({ cacheWrite: 1.25, longPrompt: { input: 2 } }).cache_write, 1.25, 'longPrompt is ignored, not fatal');
  });

  test('a row missing a rate, or holding one outside 0-10000, is dropped', () => {
    const rates = ratesFromModelPricing({
      overrides: {
        good: row(1, 2, 0.1, 1.25),
        free: row(0, 0, 0, 0),
        negative: row(-1, 2, 0.1, 1),
        huge: row(1, 10001, 0.1, 1),
        missing: { input: 1, output: 2, cacheRead: 0.1 },
        text: row('cheap', 2, 0.1, 1),
        nothing: null,
      },
    });
    assert.deepEqual(Object.keys(rates).sort(), ['free', 'good']);
    assert.deepEqual(ratesFromModelPricing(null), {});
    assert.deepEqual(ratesFromModelPricing(['not', 'a', 'map']), {});
    assert.deepEqual(ratesFromModelPricing({ overrides: ['x'] }), {});
  });

  test('the undocumented per-id shape PAN used to read prices nothing', () => {
    assert.deepEqual(ratesFromModelPricing({ 'claude-sonnet-5': { inputCostPer1MTokens: 1, outputCostPer1MTokens: 2 } }), {});
  });

  test('effectiveRates with no override anywhere → undefined (the built-in fallback path)', () => {
    assert.equal(effectiveRates({}, null), undefined);
    assert.equal(effectiveRates(null, null), undefined);
    assert.equal(effectiveRates({}, { multiplier: 1 }), undefined, 'a multiplier of 1 changes nothing');
  });

  test('loadManagedModelPricing merges managed-settings.json with alphabetical drop-ins, later winning', () => {
    writeJson(path.join(managedDir, 'managed-settings.json'), {
      permissions: {}, modelPricing: { multiplier: 0.9, overrides: { a: row(1, 1, 1, 1), b: row(1, 1, 1, 1) } },
    });
    writeJson(path.join(managedDir, 'managed-settings.d', '20-finance.json'), {
      modelPricing: { multiplier: 1.2, overrides: { b: row(20, 20, 2, 25) } },
    });
    writeJson(path.join(managedDir, 'managed-settings.d', '10-team.json'), {
      modelPricing: { overrides: { b: row(10, 10, 1, 12.5), c: row(3, 3, 0.3, 3.75) } },
    });
    fs.writeFileSync(path.join(managedDir, 'managed-settings.d', '.hidden.json'), JSON.stringify({ modelPricing: { multiplier: 5, overrides: { z: row(99, 99, 9, 9) } } }));
    fs.writeFileSync(path.join(managedDir, 'managed-settings.d', 'notes.txt'), '{"modelPricing":{"overrides":{"y":{}}}}');
    fs.writeFileSync(path.join(managedDir, 'managed-settings.d', '30-broken.json'), '{ not json');
    const mp = loadManagedModelPricing(managedDir);
    assert.deepEqual(Object.keys(mp.overrides).sort(), ['a', 'b', 'c'], 'hidden, non-json and unparseable files are skipped; overrides merge per id');
    assert.equal(mp.overrides.b.input, 20, 'alphabetically later drop-in wins over earlier and over the base file');
    assert.equal(mp.multiplier, 1.2, 'a later multiplier replaces an earlier one');
  });

  test('loadManagedModelPricing returns null when there is no managed directory or no modelPricing key', () => {
    assert.equal(loadManagedModelPricing(path.join(managedDir, 'does-not-exist')), null);
    writeJson(path.join(managedDir, 'managed-settings.json'), { permissions: { deny: ['Bash'] } });
    assert.equal(loadManagedModelPricing(managedDir), null);
  });

  test('managedSettingsDir follows the documented per-OS directories and honours PAN_MANAGED_SETTINGS_DIR', () => {
    // code.claude.com/docs/en/managed-settings, read 2026-09-10. The legacy
    // Windows ProgramData path is NOT read by Claude Code, so it must not be here.
    assert.equal(managedSettingsDir('darwin', {}), '/Library/Application Support/ClaudeCode');
    assert.equal(managedSettingsDir('linux', {}), '/etc/claude-code');
    assert.equal(managedSettingsDir('win32', { ProgramFiles: 'C:\\Program Files' }), 'C:\\Program Files\\ClaudeCode');
    assert.ok(!managedSettingsDir('win32', {}).includes('ProgramData'));
    assert.equal(managedSettingsDir('linux', { PAN_MANAGED_SETTINGS_DIR: '/opt/cc' }), '/opt/cc');
  });

  test('end to end: a managed modelPricing block prices the ledger, and cost.rates still overrides it', () => {
    const tmpDir = createTempProject();
    try {
      writeJson(path.join(managedDir, 'managed-settings.json'), {
        modelPricing: { multiplier: 2, overrides: { 'contract-model': row(1, 2, 0.1, 1.25) } },
      });
      process.env.PAN_MANAGED_SETTINGS_DIR = managedDir;

      // Hook-shaped row. The SubagentStop hook appends its own JSONL line with
      // `cost_usd: null`, so the row is priced at READ time — write that shape
      // directly (appendRecord would price it at append time instead).
      const ledger = path.join(tmpDir, '.planning', METRICS_DIR, TOKENS_FILE);
      fs.mkdirSync(path.dirname(ledger), { recursive: true });
      fs.appendFileSync(ledger, JSON.stringify({
        ts: new Date().toISOString(), agent: 'pan-planner', model: 'contract-model',
        input_tokens: 1_000_000, output_tokens: 1_000_000, cost_usd: null,
      }) + '\n', 'utf-8');
      let agg = aggregate(tmpDir);
      assert.equal(agg.totals.calls, 1);
      assert.ok(Math.abs(agg.totals.cost_usd - 6) < 1e-9, `expected $6 from the managed rates × 2, got ${agg.totals.cost_usd}`);

      // CLI-shaped row: appendRecord prices at append time — from the managed block too.
      appendRecord(tmpDir, { agent: 'pan-verifier', model: 'contract-model', input_tokens: 1_000_000, output_tokens: 0 });
      const appended = readRecords(tmpDir).at(-1);
      assert.equal(appended.cost_usd, 2, 'append-time pricing must also see the managed rates and multiplier');

      // A project override for the same id beats the managed block. Only the
      // read-time (hook) row re-prices; the append-time row is frozen by design.
      writeJson(path.join(tmpDir, '.planning', 'config.json'), {
        cost: { rates: { 'contract-model': { input: 10, output: 20, cache_read: 1, cache_write: 12.5 } } },
      });
      agg = aggregate(tmpDir);
      assert.ok(Math.abs(agg.totals.cost_usd - 32) < 1e-9,
        `expected $30 (re-priced hook row, unscaled) + $2 (frozen CLI row) = $32, got ${agg.totals.cost_usd}`);
    } finally {
      cleanup(tmpDir);
    }
  });

  test('models check reports the managed model ids and the multiplier it applies', () => {
    writeJson(path.join(managedDir, 'managed-settings.json'), {
      modelPricing: { multiplier: 1.5, overrides: { 'contract-model': row(1, 2, 0.1, 1.25) } },
    });
    const tmpDir = createTempProject();
    try {
      // runPanTools inherits process.env; afterEach removes the variable again.
      process.env.PAN_MANAGED_SETTINGS_DIR = managedDir;
      const r = runPanTools('models check', tmpDir);
      assert.ok(r.success, `models check failed: ${r.error}`);
      const parsed = JSON.parse(r.output);
      assert.deepEqual(parsed.managed_model_pricing, ['contract-model']);
      assert.equal(parsed.managed_pricing_multiplier, 1.5);
      assert.ok(!('managed_pricing_multiplier_ignored' in parsed));
    } finally {
      cleanup(tmpDir);
    }
  });

  test('models check names a multiplier it could not apply', () => {
    writeJson(path.join(managedDir, 'managed-settings.json'), { modelPricing: { multiplier: 12 } });
    const tmpDir = createTempProject();
    try {
      process.env.PAN_MANAGED_SETTINGS_DIR = managedDir;
      const parsed = JSON.parse(runPanTools('models check', tmpDir).output);
      assert.equal(parsed.managed_pricing_multiplier, null);
      assert.equal(parsed.managed_pricing_multiplier_ignored, 12);
    } finally {
      cleanup(tmpDir);
    }
  });
});

describe('cost — computeCost', () => {
  test('computes expected USD for a known model', () => {
    const cost = computeCost({
      model: 'claude-opus-4-7',
      input_tokens: 1000,
      output_tokens: 100,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
    });
    // 1000 × 5 + 100 × 25 = 7500 per million = 0.0075 USD
    assert.ok(Math.abs(cost - 0.0075) < 0.0001, `expected ~0.0075, got ${cost}`);
  });

  test('caching the same workload is cheaper than not caching it', () => {
    // This test previously compared 10000 input WITHOUT cache against the SAME 10000
    // input PLUS 9000 cache_read, and asserted the second was cheaper. That only held
    // because computeCost subtracted cache_read from input — the defect. The axes are
    // disjoint (Anthropic's input_tokens already excludes cached tokens), so adding
    // cache_read tokens to an unchanged input legitimately costs MORE.
    //
    // The real claim — caching saves money — is about the same workload served two
    // ways: 10000 tokens all fresh, versus 1000 fresh with 9000 served from cache.
    const uncached = computeCost({
      model: 'claude-opus-4-7',
      input_tokens: 10000,
      output_tokens: 0,
    });
    const cached = computeCost({
      model: 'claude-opus-4-7',
      input_tokens: 1000,
      output_tokens: 0,
      cache_read_tokens: 9000,
    });
    assert.ok(cached < uncached, `cache should reduce cost: uncached=${uncached} cached=${cached}`);
  });

  test('cache_read tokens are billed, not free', () => {
    const withoutCacheRead = computeCost({ model: 'claude-opus-4-7', input_tokens: 1000, output_tokens: 0 });
    const withCacheRead = computeCost({ model: 'claude-opus-4-7', input_tokens: 1000, output_tokens: 0, cache_read_tokens: 9000 });
    assert.ok(withCacheRead > withoutCacheRead,
      'reading from cache is discounted, not free — it must still add to the bill');
  });

  test('returns null when model+tier unknown', () => {
    const c = computeCost({ input_tokens: 100, output_tokens: 100 });
    assert.equal(c, null);
  });

  test('zero tokens yields zero cost', () => {
    assert.equal(computeCost({ model: 'claude-opus-4-7', input_tokens: 0, output_tokens: 0 }), 0);
  });
});

describe('cost — appendRecord', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  function fileOf(dir) {
    return path.join(dir, '.planning', METRICS_DIR, TOKENS_FILE);
  }

  test('creates file + dir on first append', () => {
    const r = appendRecord(tmpDir, { agent: 'pan-planner', input_tokens: 100 });
    assert.equal(r.appended, true);
    assert.ok(fs.existsSync(fileOf(tmpDir)));
  });

  test('normalizes missing fields to null/0', () => {
    appendRecord(tmpDir, {});
    const line = JSON.parse(fs.readFileSync(fileOf(tmpDir), 'utf-8').trim());
    assert.equal(line.agent, null);
    assert.equal(line.input_tokens, 0);
    assert.equal(line.output_tokens, 0);
    assert.ok(line.ts);
  });

  test('computes cost automatically when model is known', () => {
    appendRecord(tmpDir, {
      model: 'claude-opus-4-7',
      input_tokens: 1000,
      output_tokens: 100,
    });
    const line = JSON.parse(fs.readFileSync(fileOf(tmpDir), 'utf-8').trim());
    assert.ok(typeof line.cost_usd === 'number');
    assert.ok(line.cost_usd > 0);
  });

  test('caller-supplied cost_usd overrides computation', () => {
    appendRecord(tmpDir, {
      model: 'claude-opus-4-7',
      input_tokens: 1000,
      cost_usd: 999.99,
    });
    const line = JSON.parse(fs.readFileSync(fileOf(tmpDir), 'utf-8').trim());
    assert.equal(line.cost_usd, 999.99);
  });

  test('null cost_usd when model unknown', () => {
    appendRecord(tmpDir, { input_tokens: 100 });
    const line = JSON.parse(fs.readFileSync(fileOf(tmpDir), 'utf-8').trim());
    assert.equal(line.cost_usd, null);
  });

  test('multiple appends produce multiple lines', () => {
    for (let i = 0; i < 5; i++) {
      appendRecord(tmpDir, { agent: 'x', input_tokens: 100 });
    }
    const lines = fs.readFileSync(fileOf(tmpDir), 'utf-8').split('\n').filter(Boolean);
    assert.equal(lines.length, 5);
  });
});

describe('cost — readRecords', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  test('empty when no log file', () => {
    assert.deepEqual(readRecords(tmpDir), []);
  });

  test('skips malformed lines', () => {
    appendRecord(tmpDir, { agent: 'a', input_tokens: 1 });
    const file = path.join(tmpDir, '.planning', METRICS_DIR, TOKENS_FILE);
    fs.appendFileSync(file, 'not-json\n', 'utf-8');
    appendRecord(tmpDir, { agent: 'b', input_tokens: 2 });
    const recs = readRecords(tmpDir);
    assert.equal(recs.length, 2);
    assert.equal(recs[0].agent, 'a');
    assert.equal(recs[1].agent, 'b');
  });
});

describe('cost — isSuspectRecord', () => {
  test('flags billion-scale cache-read and cache-read that dwarfs input', () => {
    assert.equal(isSuspectRecord({ input_tokens: 1e6, output_tokens: 2e6, cache_read_tokens: 9e9 }), true);
    assert.equal(isSuspectRecord({ input_tokens: 1000, output_tokens: 200, cache_read_tokens: 5e8 }), true); // >100x io
    assert.equal(isSuspectRecord({ output_tokens: 2e7 }), true); // absurd output
  });
  test('keeps plausible records, including legitimately cache-heavy ones', () => {
    assert.equal(isSuspectRecord({ input_tokens: 200000, output_tokens: 5000, cache_read_tokens: 1000000 }), false);
    assert.equal(isSuspectRecord({ input_tokens: 1000, output_tokens: 200, cache_read_tokens: 50 }), false);
    assert.equal(isSuspectRecord({ input_tokens: 500000, output_tokens: 20000, cache_read_tokens: 8000000 }), false); // ~16x io, fine
  });
});

describe('cost — aggregate', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  test('empty log yields zero totals', () => {
    const agg = aggregate(tmpDir);
    assert.equal(agg.totals.calls, 0);
    assert.equal(agg.totals.input_tokens, 0);
    assert.equal(agg.totals.cost_usd, 0);
  });

  test('aggregates by agent, command, tier, day', () => {
    appendRecord(tmpDir, { agent: 'pan-planner', command: 'plan-phase', tier: 'reasoning', model: 'claude-opus-4-7', input_tokens: 1000, output_tokens: 100 });
    appendRecord(tmpDir, { agent: 'pan-planner', command: 'plan-phase', tier: 'reasoning', model: 'claude-opus-4-7', input_tokens: 2000, output_tokens: 200 });
    appendRecord(tmpDir, { agent: 'pan-verifier', command: 'verify-phase', tier: 'mid', model: 'claude-sonnet-4-6', input_tokens: 500, output_tokens: 50 });

    const agg = aggregate(tmpDir);
    assert.equal(agg.totals.calls, 3);
    assert.equal(agg.totals.input_tokens, 3500);
    assert.equal(agg.totals.output_tokens, 350);
    assert.equal(agg.by_agent['pan-planner'].calls, 2);
    assert.equal(agg.by_agent['pan-verifier'].calls, 1);
    assert.equal(agg.by_command['plan-phase'].input, 3000);
    assert.equal(agg.by_tier['reasoning'].calls, 2);
    assert.equal(agg.by_tier['mid'].calls, 1);
  });

  test('quarantines physically-impossible records (pre-v3.12.4 transcript oversum)', () => {
    appendRecord(tmpDir, { agent: 'pan-planner', model: 'claude-opus-4-8', input_tokens: 1000, output_tokens: 200, cache_read_tokens: 50 });
    appendRecord(tmpDir, { agent: 'workflow-subagent', model: 'claude-opus-4-8', input_tokens: 1000000, output_tokens: 2000000, cache_read_tokens: 9000000000 });
    const agg = aggregate(tmpDir);
    assert.equal(agg.totals.calls, 1, 'only the sane record is counted');
    assert.equal(agg.totals.suspect_excluded, 1, 'the poisoned record is quarantined');
    assert.equal(agg.totals.cache_read_tokens, 50, 'billions are not summed into the totals');
    assert.equal(agg.by_agent['workflow-subagent'], undefined, 'suspect agent excluded from the breakdown');
  });

  test('unmeasured spawns — no tokens on any axis and no model — are excluded from calls, not counted as unknown-cost', () => {
    // The pre-v3.29 parent-slice path wrote one of these for every sibling that
    // stopped before the shared transcript grew: 480 of 976 rows across eleven
    // field ledgers, inflating call counts by up to 2x and cost_unknown with them.
    appendRecord(tmpDir, { agent: 'workflow-subagent', model: null, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, source: 'hook' });
    appendRecord(tmpDir, { agent: 'pan-executor', model: 'claude-opus-5', input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 });
    appendRecord(tmpDir, { agent: 'pan-planner', model: 'claude-opus-5', input_tokens: 10, output_tokens: 5 });
    const agg = aggregate(tmpDir);
    assert.equal(agg.totals.empty_excluded, 1);
    assert.equal(agg.totals.calls, 2, 'a zero-token run that names a model is a measured call');
    assert.equal(agg.totals.cost_unknown, 0);
    assert.equal(agg.by_agent['workflow-subagent'], undefined, 'an unmeasured spawn is not a call for its agent either');
    assert.match(renderTable(agg), /Calls\s+: 2 \(excluded: 1 empty\)/);
  });

  test('a timed long-running agent with heavy cache reads is not suspect; the same ratio on an untimed row still is; a six-hour-plus span always is', () => {
    // Under prompt caching every turn re-reads the cached context: a real
    // 65-turn agent in the field read 8.5M cached tokens against 47k output over
    // 12m44s (180×), and the pre-dedupe hooks booked it as 14.8M — 300×. The
    // ratio rule alone excluded fifty such rows (~3 billion real cache-read
    // tokens) from eleven ledgers.
    assert.equal(isSuspectRecord({ input_tokens: 236, output_tokens: 47950, cache_read_tokens: 14801352, duration_ms: 764316 }), false, 'timed, plausible span — a real agent even at 300×');
    assert.equal(isSuspectRecord({ input_tokens: 130, output_tokens: 47438, cache_read_tokens: 8513015, duration_ms: 764316 }), false, 'the deduped row, likewise');
    assert.equal(isSuspectRecord({ input_tokens: 236, output_tokens: 47950, cache_read_tokens: 14801352 }), true, 'untimed — the pre-v3.20 oversum signature still applies');
    assert.equal(isSuspectRecord({ input_tokens: 500, output_tokens: 90000, cache_read_tokens: 12000000, duration_ms: 45.7 * 3600e3 }), true, 'a 45-hour "subagent" is a session slice');
    assert.equal(isSuspectRecord({ input_tokens: 500, output_tokens: 9000, cache_read_tokens: 7486471684, duration_ms: 600000 }), true, 'the absolute ceiling holds regardless of timing');
    // A row measured from one actor's own transcript cannot carry anyone else's
    // usage, so the oversum test does not apply: a real 24-day main thread read
    // 9.5 billion cached tokens over 17,381 turns.
    assert.equal(isSuspectRecord({ token_source: 'session-transcript', model: 'claude-opus-5', input_tokens: 35032, output_tokens: 13080748, cache_read_tokens: 9560341733, duration_ms: 24 * 86400e3 }), false, 'a session transcript is exact, however long');
    assert.equal(isSuspectRecord({ token_source: 'agent-transcript', model: 'claude-opus-5', input_tokens: 10, output_tokens: 5000, cache_read_tokens: 30000000, duration_ms: 7 * 3600e3 }), false, 'a seven-hour agent measured from its own file is real');
    assert.equal(isSuspectRecord({ token_source: 'transcript', model: 'claude-opus-5', input_tokens: 10, output_tokens: 5000, cache_read_tokens: 30000000, duration_ms: 7 * 3600e3 }), true, 'the same numbers from a parent slice are a session, quarantined');
    assert.equal(isSuspectRecord({ input_tokens: 500, output_tokens: 12000000, cache_read_tokens: 1000, duration_ms: 600000 }), true, 'ten million output tokens in ten minutes is a cumulative counter');
    assert.equal(isSuspectRecord({ input_tokens: 500, output_tokens: 12000, cache_read_tokens: 1000, duration_ms: 5.9 * 3600e3 }), false, 'just under the six-hour span is still a subagent');
  });

  test('respects since filter', () => {
    appendRecord(tmpDir, { ts: '2026-01-01T00:00:00Z', agent: 'a', model: 'claude-opus-4-7', input_tokens: 1 });
    appendRecord(tmpDir, { ts: '2026-05-01T00:00:00Z', agent: 'b', model: 'claude-opus-4-7', input_tokens: 2 });
    const agg = aggregate(tmpDir, { since: '2026-04-01' });
    assert.equal(agg.totals.calls, 1);
    assert.equal(agg.totals.input_tokens, 2);
  });

  test('respects until filter', () => {
    appendRecord(tmpDir, { ts: '2026-01-01T00:00:00Z', agent: 'a', model: 'claude-opus-4-7', input_tokens: 1 });
    appendRecord(tmpDir, { ts: '2026-05-01T00:00:00Z', agent: 'b', model: 'claude-opus-4-7', input_tokens: 2 });
    const agg = aggregate(tmpDir, { until: '2026-03-01' });
    assert.equal(agg.totals.calls, 1);
    assert.equal(agg.totals.input_tokens, 1);
  });

  test('a bare --until date includes that whole day', () => {
    // `new Date('2026-10-05')` is that day's first instant, so the documented
    // "inclusive" bound left out every record written on the day itself.
    appendRecord(tmpDir, { ts: '2026-10-05T14:30:00Z', agent: 'a', model: 'claude-opus-4-7', input_tokens: 1 });
    appendRecord(tmpDir, { ts: '2026-10-06T00:00:01Z', agent: 'b', model: 'claude-opus-4-7', input_tokens: 2 });
    assert.equal(aggregate(tmpDir, { until: '2026-10-05' }).totals.calls, 1);
    assert.equal(aggregate(tmpDir, { until: '2026-10-05T12:00:00Z' }).totals.calls, 0, 'a full timestamp stays exact');
  });

  test('cache hit rate null when no cache activity', () => {
    appendRecord(tmpDir, { model: 'claude-opus-4-7', input_tokens: 1000, output_tokens: 100 });
    const agg = aggregate(tmpDir);
    // cache_read_tokens: 0, billed_input: 1000 → hit rate = 0/1000 = 0, but our code returns 0 not null here.
    // Actually: hitDenom = 0 + 1000 = 1000 > 0, so rate = 0/1000 = 0. null only when no activity at all.
    assert.equal(agg.cache_hit_rate_pct, 0);
  });

  test('cache hit rate computed from cache + billed input', () => {
    appendRecord(tmpDir, {
      model: 'claude-opus-4-7',
      input_tokens: 10000,
      cache_read_tokens: 8000,
      output_tokens: 100,
    });
    const agg = aggregate(tmpDir);
    // The axes are disjoint, so the denominator is simply cache_read + input:
    // 8000 / (8000 + 10000) = 44.4%. The old expectation of 80% came from
    // subtracting cache_read from input first, which collapsed the denominator and
    // pinned the metric at 100% whenever the cache was warmer than the fresh input.
    assert.equal(agg.cache_hit_rate_pct, 44.4);
  });

  test('cost_unknown counts records without derivable cost', () => {
    appendRecord(tmpDir, { input_tokens: 100 }); // no model, no tier
    appendRecord(tmpDir, { model: 'claude-opus-4-7', input_tokens: 100, output_tokens: 10 });
    const agg = aggregate(tmpDir);
    assert.equal(agg.totals.cost_unknown, 1);
  });
});

describe('cost — renderTable', () => {
  test('produces human-readable output with sections', () => {
    const agg = {
      totals: { calls: 3, input_tokens: 1000, output_tokens: 100, cache_read_tokens: 200, cache_write_tokens: 50, cost_usd: 0.0123, cost_unknown: 0 },
      cache_hit_rate_pct: 20,
      by_agent: { 'pan-planner': { calls: 2, input: 800, output: 80, cache_read: 200, cache_write: 50, cost: 0.0100 } },
      by_command: {},
      by_tier: {},
      by_day: {},
      window: { since: null, until: null },
    };
    const out = renderTable(agg);
    assert.ok(out.includes('PAN Wizard Cost Dashboard'));
    assert.ok(out.includes('Calls'));
    assert.ok(out.includes('$0.0123'));
    assert.ok(out.includes('pan-planner'));
  });
});

describe('cost — renderChart', () => {
  test('empty aggregation produces placeholder', () => {
    const out = renderChart({ by_day: {}, totals: { cost_usd: 0 } });
    assert.ok(out.includes('No cost data'));
  });

  test('per-day bars scale proportionally', () => {
    const out = renderChart({
      by_day: {
        '2026-04-01': { cost: 0.1 },
        '2026-04-02': { cost: 1.0 },
        '2026-04-03': { cost: 0.5 },
      },
      totals: { cost_usd: 1.6 },
    });
    assert.ok(out.includes('2026-04-01'));
    assert.ok(out.includes('2026-04-02'));
    assert.ok(out.includes('$1.6000'));
    // The largest value should have a full bar.
    const lines = out.split('\n');
    const biggest = lines.find(l => l.includes('2026-04-02'));
    const smallest = lines.find(l => l.includes('2026-04-01'));
    // Count █ chars.
    const bigBars = (biggest.match(/█/g) || []).length;
    const smallBars = (smallest.match(/█/g) || []).length;
    assert.ok(bigBars > smallBars);
  });
});

describe('cost — CLI dispatch', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  test('cost report returns zero aggregation on empty log', () => {
    const r = runPanTools('cost report', tmpDir);
    assert.ok(r.success, r.error);
    const json = JSON.parse(r.output);
    assert.equal(json.totals.calls, 0);
  });

  test('cost append + report round-trip via CLI', () => {
    const a = runPanTools('cost append --agent pan-planner --model claude-opus-4-7 --input-tokens 1000 --output-tokens 100', tmpDir);
    assert.ok(a.success, a.error);
    const aJson = JSON.parse(a.output);
    assert.equal(aJson.appended, true);

    const r = runPanTools('cost report', tmpDir);
    const rJson = JSON.parse(r.output);
    assert.equal(rJson.totals.calls, 1);
    assert.ok(rJson.totals.cost_usd > 0);
    assert.equal(rJson.by_agent['pan-planner'].calls, 1);
  });

  test('cost report --format table returns raw text', () => {
    runPanTools('cost append --model claude-opus-4-7 --input-tokens 100 --output-tokens 10', tmpDir);
    const r = runPanTools('cost report --format table --raw', tmpDir);
    assert.ok(r.success, r.error);
    assert.ok(r.output.includes('Cost Dashboard'));
    assert.ok(r.output.includes('Totals'));
  });

  test('cost report --format table|chart prints text without --raw too', () => {
    // The formats are a request for text; without --raw both used to print the JSON report.
    runPanTools('cost append --model claude-opus-4-7 --input-tokens 100 --output-tokens 10', tmpDir);
    const table = runPanTools('cost report --format table', tmpDir);
    assert.ok(table.success, table.error);
    assert.ok(table.output.includes('Cost Dashboard'), table.output.slice(0, 80));
    const chart = runPanTools('cost report --format chart', tmpDir);
    assert.ok(chart.success, chart.error);
    assert.ok(chart.output.includes('Total window cost'), chart.output.slice(0, 80));
    assert.equal(JSON.parse(runPanTools('cost report', tmpDir).output).totals.calls, 1, 'the default stays JSON');
  });

  test('report is the default even when flags come first (`cost --format chart`)', () => {
    // A leading flag was taken for the subcommand and refused, though /pan:cost
    // documents `report` as the default and shows `/pan:cost --format chart`.
    runPanTools('cost append --model claude-opus-4-7 --input-tokens 100 --output-tokens 10', tmpDir);
    const chart = runPanTools('cost --format chart', tmpDir);
    assert.ok(chart.success, chart.error);
    assert.ok(chart.output.includes('Total window cost'), chart.output.slice(0, 80));
    assert.equal(JSON.parse(runPanTools('cost --since 2020-01-01', tmpDir).output).totals.calls, 1);
  });

  test('cost clear removes the log', () => {
    runPanTools('cost append --model claude-opus-4-7 --input-tokens 100', tmpDir);
    const c = runPanTools('cost clear', tmpDir);
    assert.ok(c.success, c.error);
    const cJson = JSON.parse(c.output);
    assert.equal(cJson.cleared, true);
    const r = runPanTools('cost report', tmpDir);
    const rJson = JSON.parse(r.output);
    assert.equal(rJson.totals.calls, 0);
  });
});

describe('cost — v3.21.0 (config rates on append + malformed row counting)', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  test('appended cost_usd honors config.cost.rates overrides', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'config.json'),
      JSON.stringify({ cost: { rates: { 'claude-opus-4-8': { input: 999, output: 999, cache_read: 0, cache_write: 0 } } } }),
    );
    appendRecord(tmpDir, { model: 'claude-opus-4-8', input_tokens: 1000000, output_tokens: 0 });
    const rec = JSON.parse(fs.readFileSync(path.join(tmpDir, '.planning', 'metrics', 'tokens.jsonl'), 'utf-8').trim());
    assert.equal(rec.cost_usd, 999, 'custom $999/1M input rate applied at append time, not DEFAULT_RATES');
  });

  test('aggregate surfaces malformed_skipped for torn JSONL rows', () => {
    const f = path.join(tmpDir, '.planning', 'metrics', 'tokens.jsonl');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f,
      JSON.stringify({ agent: 'a', model: 'claude-opus-4-8', input_tokens: 10 }) + '\n'
      + '{ truncated mid-write\n'
      + JSON.stringify({ agent: 'b', model: 'claude-opus-4-8', input_tokens: 20 }) + '\n');
    const agg = aggregate(tmpDir);
    assert.equal(agg.totals.calls, 2, 'two valid rows counted');
    assert.equal(agg.totals.malformed_skipped, 1, 'the torn row is counted, not silently dropped');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Reality check R7 (2026-09-10): four ids priced on platform.claude.com resolved to
// null — both Mythos models and the DATED Opus 4.5 / Sonnet 4.5 ids, which had no
// family row to prefix-match onto. A null rate is a ledger row that silently costs
// nothing. Revert-proof: delete any one of the four rows and its test below fails.
// ─────────────────────────────────────────────────────────────────────────────
describe('R7: rows for the four models the pricing page prices but the table lacked', () => {
  test('claude-mythos-5-1 has its own row with the 0.025× cache-read rate', () => {
    const r = resolveRate('claude-mythos-5-1', null, null);
    assert.ok(r, 'claude-mythos-5-1 must resolve');
    assert.equal(r.input, 10.0); assert.equal(r.output, 50.0);
    assert.equal(r.cache_read, 0.25, 'Mythos 5.1 bills cache reads at 0.025x input, the same convention as Fable 5.1');
    assert.equal(r.cache_write, 12.5);
  });

  test('claude-mythos-5 is a distinct row (0.1× cache read), not a prefix match onto 5.1', () => {
    const r = resolveRate('claude-mythos-5', null, null);
    assert.ok(r); assert.equal(r.cache_read, 1.0);
    assert.notDeepEqual(r, resolveRate('claude-mythos-5-1', null, null));
    // longest-prefix: the 5.1 id must NOT fall back to the 5 row
    assert.equal(resolveRate('claude-mythos-5-1', null, null).cache_read, 0.25);
  });

  test('the dated Opus 4.5 id resolves to the Opus 4.5 row via family prefix', () => {
    const r = resolveRate('claude-opus-4-5-20251101', null, null);
    assert.ok(r, 'dated Opus 4.5 id must resolve');
    assert.deepEqual(r, resolveRate('claude-opus-4-5', null, null));
    assert.equal(r.input, 5.0); assert.equal(r.output, 25.0); assert.equal(r.cache_read, 0.5); assert.equal(r.cache_write, 6.25);
  });

  test('the dated Sonnet 4.5 id resolves to the Sonnet 4.5 row (pre-Sonnet-5 pricing)', () => {
    const r = resolveRate('claude-sonnet-4-5-20250929', null, null);
    assert.ok(r, 'dated Sonnet 4.5 id must resolve');
    assert.deepEqual(r, resolveRate('claude-sonnet-4-5', null, null));
    assert.equal(r.input, 3.0); assert.equal(r.output, 15.0);
    assert.notDeepEqual(r, resolveRate('claude-sonnet-5', null, null), 'Sonnet 5 is the cheaper $2/$10 row');
  });
});

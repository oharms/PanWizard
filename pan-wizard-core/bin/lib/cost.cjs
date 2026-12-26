/**
 * Cost — per-call cost aggregation and dashboard (Spec B v2 Y-6, v3.0).
 *
 * Storage: `.planning/metrics/tokens.jsonl` — append-only JSON Lines.
 *
 * Each line is a cost record:
 *   {
 *     ts: "2026-04-18T12:34:56.789Z",
 *     agent: "pan-planner" | null,         // agent name, if spawned as agent
 *     command: "exec-phase" | null,         // command name, if invoked directly
 *     model: "claude-opus-4-7" | null,      // model id when known
 *     tier: "reasoning" | "mid" | "fast" | null,
 *     input_tokens: 12345,
 *     output_tokens: 678,
 *     cache_read_tokens: 0,
 *     cache_write_tokens: 0,
 *     cost_usd: 0.123,                      // computed if model+tokens known, else null
 *     phase: "07" | null,
 *     session: "abc123" | null
 *   }
 *
 * The appender is deliberately tolerant: if fields are missing the record
 * is still written; aggregation skips null fields gracefully. Non-blocking
 * — failure to write never breaks the caller (cost is observability, not
 * critical path).
 *
 * Aggregation produces:
 *   - by agent, by command, by tier, by day
 *   - totals: input/output/cache tokens, cost
 *   - hit rate: cache_read / (cache_read + input - cache_write) if any cache activity
 *
 * Rate table is approximate — real pricing comes from the provider's API.
 * Rates are US dollars per million tokens, verified against each provider's
 * pricing page on the date in RATES_VERIFIED_AT (below). Users can override with
 * `.planning/config.json` → `cost.rates`.
 */

const fs = require('fs');
const path = require('path');
const { output, error, safeReadFile, loadConfig } = require('./core.cjs');
const { planningPath } = require('./utils.cjs');

const METRICS_DIR = 'metrics';
const TOKENS_FILE = 'tokens.jsonl';

/**
 * Default rate table ($ per million tokens).
 * Override per-model in config.json → cost.rates.
 *
 * `cache_write` is the five-minute cache write. `cache_write_1h` — Anthropic rows
 * only — is the one-hour write, 2x base input on every current Claude model
 * (pricing table "1h cache writes", read 2026-09-26). It prices the
 * `cache_write_1h_tokens` a ledger row carries when the transcript recorded the
 * lifetime split; a row without it, or a rate without `cache_write_1h`, bills every
 * write at `cache_write` (market-ideas queue M13). OpenAI and Google report no
 * lifetime split, so their rows carry none.
 */
// The prompt size above which a long-prompt rate applies (Haiku 5.5's tier). The
// cost-logger hook and `cost rebuild` record the tokens of every request over it as a
// row's `long_prompt`, with this figure as its `above`; hooks/pan-cost-logger.js keeps
// its own copy (hooks require nothing from lib), and a test pins the two equal.
const LONG_PROMPT_THRESHOLD = 100000;

const DEFAULT_RATES = {
  // Anthropic — platform.claude.com/docs/en/about-claude/pricing, every row read
  // 2026-09-23. Opus 4.6+/Opus 5 are $5/$25 (the old $15/$75 Opus pricing ended with
  // the 4.5 generation). cache_write is the 5-minute write rate (1.25× input; the
  // 1-hour write bills 2× and is priced from cache_write_1h, see above). Cache reads follow
  // the 0.1× convention EXCEPT on three models the page footnotes: Fable 5.1 and
  // Mythos 5.1 at 0.025× input, Opus 5.5 at 0.05×. Each needs its own row, because
  // the family-prefix fallback would otherwise price it at its predecessor's reads.
  // Fable 5.2 (claude-fable-5-2) is what the `fable` alias resolves to from Claude
  // Code 2.1.321 (model-config: no Fable model is any plan's default). Its row and
  // Mythos 5.2's were read from the pricing page 2026-11-13: $8/$40, 5-minute writes
  // $10, 1-hour writes $16, reads $0.20 (0.025× input). Without them the prefix
  // fallback priced both as Fable 5 / Mythos 5, reads 5× over. Cached re-reads are the
  // bulk of PAN's traffic (ADR-0044).
  'claude-fable-5-2':   { input: 8.0,  output: 40.0, cache_read: 0.20, cache_write: 10.0, cache_write_1h: 16.0 },
  'claude-fable-5-1':   { input: 10.0, output: 50.0, cache_read: 0.25, cache_write: 12.5, cache_write_1h: 20.0 },
  'claude-fable-5':     { input: 10.0, output: 50.0, cache_read: 1.0,  cache_write: 12.5, cache_write_1h: 20.0 },
  // Mythos 5.1 / Mythos 5 (limited availability): $10/$50; Mythos 5.1 reads at
  // 0.025× input like Fable 5.1, Mythos 5 follows the 0.1× rule (R7). Mythos 5.2:
  // Fable 5.2's prices (read 2026-11-13, above).
  'claude-mythos-5-2':  { input: 8.0,  output: 40.0, cache_read: 0.20, cache_write: 10.0, cache_write_1h: 16.0 },
  'claude-mythos-5-1':  { input: 10.0, output: 50.0, cache_read: 0.25, cache_write: 12.5, cache_write_1h: 20.0 },
  'claude-mythos-5':    { input: 10.0, output: 50.0, cache_read: 1.0,  cache_write: 12.5, cache_write_1h: 20.0 },
  // Opus 5.5 (claude-opus-5-5, released 2026-09-22): $4 input / $20 output, 5-minute
  // writes $5, cache hits $0.20 — the page prices its hits at 0.05× input. Claude
  // Code 2.1.280 made it the default model on every plan (model-config, read
  // 2026-09-23), so PAN's inherit tier now runs on it. Without this row the family
  // prefix priced it as Opus 5: cache reads 2.5× high, the rest a quarter high
  // (reality check 2026-09-22, R25). The models overview lists no dated snapshot —
  // from the 4.6 generation on, the dateless id is canonical.
  // Opus 5.6 (the `opus` alias from Claude Code 2.1.354): the same prices, read 2026-12-26.
  'claude-opus-5-6':    { input: 4.0,  output: 20.0, cache_read: 0.20, cache_write: 5.0, cache_write_1h: 8.0 },
  'claude-opus-5-5':    { input: 4.0,  output: 20.0, cache_read: 0.20, cache_write: 5.0, cache_write_1h: 8.0 },
  'claude-opus-5':      { input: 5.0,  output: 25.0, cache_read: 0.5,  cache_write: 6.25, cache_write_1h: 10.0 },
  'claude-opus-4-8':    { input: 5.0,  output: 25.0, cache_read: 0.5,  cache_write: 6.25, cache_write_1h: 10.0 },
  'claude-opus-4-7':    { input: 5.0,  output: 25.0, cache_read: 0.5,  cache_write: 6.25, cache_write_1h: 10.0 },
  'claude-opus-4-6':    { input: 5.0,  output: 25.0, cache_read: 0.5,  cache_write: 6.25, cache_write_1h: 10.0 },
  // Opus 4.5 (dated id claude-opus-4-5-20251101): without this row the dated id had
  // no family prefix to land on and priced as null (R7).
  'claude-opus-4-5':    { input: 5.0,  output: 25.0, cache_read: 0.5,  cache_write: 6.25, cache_write_1h: 10.0 },
  // Sonnet 5 is $2/$10: the launch price announced as introductory through
  // 2026-08-31 was made permanent and the scheduled rise to $3/$15 cancelled.
  // Lesson: never write down a pre-announced price — this row carried the future
  // rate for a month and over-billed by half.
  // Sonnet 5.5 (claude-sonnet-5-5): $2/$10, 5-minute writes $2.50, 1-hour $4, and
  // hits at 0.05x input, $0.10 (pricing page, read 2026-10-10; Claude Code 2.1.296
  // corrected its own figure from $0.20 the same week). Claude Code 2.1.284 points the
  // `sonnet` alias at it on the Anthropic API (model-config, read 2026-10-03). Its own
  // row is what keeps it off Sonnet 5's $0.20 hits through the family prefix.
  // Sonnet 5.6 (the `sonnet` alias from Claude Code 2.1.354): Sonnet 5.5's prices, read
  // 2026-12-26. Without the row the prefix priced it as Sonnet 5, cache reads 2x over.
  'claude-sonnet-5-6':  { input: 2.0,  output: 10.0, cache_read: 0.10, cache_write: 2.50, cache_write_1h: 4.0 },
  'claude-sonnet-5-5':  { input: 2.0,  output: 10.0, cache_read: 0.10, cache_write: 2.50, cache_write_1h: 4.0 },
  'claude-sonnet-5':    { input: 2.0,  output: 10.0, cache_read: 0.20, cache_write: 2.50, cache_write_1h: 4.0 },
  'claude-sonnet-4-6':  { input: 3.0,  output: 15.0, cache_read: 0.3,  cache_write: 3.75, cache_write_1h: 6.0 },
  // Sonnet 4.5 (dated id claude-sonnet-4-5-20250929): $3/$15/$0.30/$3.75 (R7).
  'claude-sonnet-4-5':  { input: 3.0,  output: 15.0, cache_read: 0.3,  cache_write: 3.75, cache_write_1h: 6.0 },
  // Haiku 5.5 (claude-haiku-5-5): $0.10/$0.50, 5-minute writes $0.125, 1-hour $0.20,
  // hits $0.01 — and every rate 5x for a request whose prompt is over 100,000 tokens,
  // counting cache reads and writes (pricing page "Long context pricing", read
  // 2026-10-10). Claude Code 2.1.293 makes it the `haiku` alias on the Anthropic API,
  // which is PAN's fast tier there. `long` prices the part of a row that came from
  // such requests (`long_prompt`, see computeCost).
  'claude-haiku-5-5':   { input: 0.10, output: 0.50, cache_read: 0.01, cache_write: 0.125, cache_write_1h: 0.20,
    long: { above: LONG_PROMPT_THRESHOLD, input: 0.50, output: 2.50, cache_read: 0.05, cache_write: 0.625, cache_write_1h: 1.0 } },
  // Haiku 4.5: API id claude-haiku-4-5-20251001, alias claude-haiku-4-5.
  'claude-haiku-4-5':   { input: 1.0,  output: 5.0,  cache_read: 0.1,  cache_write: 1.25, cache_write_1h: 2.0 },

  // OpenAI — developers.openai.com/api/docs/pricing, Standard tier, short context
  // (≤272K input tokens), read 2026-09-23. On the GPT-5.6 and GPT-6 families a cache
  // write bills at 1.25× input IN PLACE of the input rate ("writes are not an
  // additive fee"); GPT-5.5 charges no cache write ("-"), so its write tokens bill
  // as plain input. Until 2026-09-22 this block said "no separate write charge" for
  // every row, which had stopped being true — Terra and Luna writes were a fifth
  // low (R27). Longest-prefix match lets each tier key win over a shorter one.
  // GPT-6: Astra is the flagship; Sol and Luna were released 2026-09-22. GPT-6.1 Sol
  // was Codex's default model from 0.159.1 (2026-09-29): `model = "gpt-6.1-sol"` in
  // config-basic, and the subagent docs' starting model for demanding agents, with
  // gpt-6-luna for lower-cost ones (learn.chatgpt.com/docs/config-file/config-basic,
  // /agent-configuration/subagents, both read 2026-10-03). Its row was read from the
  // pricing page on 2026-10-03: GPT-6 Sol's prices, except cached input at 0.05×.
  // GPT-6.3 Astra is the default in Codex's bundled catalog from 0.177.3 (2026-12-11
  // release note; `codex debug models` lists it first), and Codex's models page recommends
  // it for demanding work and GPT-6.2 Sol for everyday work. Rows read from the pricing
  // page on 2026-12-15. Above 272K input tokens GPT-6.3 Astra's long rates (2x input,
  // 1.5x output) apply to the whole request; like the other OpenAI rows, these are the
  // short-context rates.
  'gpt-6.3-astra':      { input: 8.0,  output: 40.0, cache_read: 0.4,  cache_write: 10.0 },
  'gpt-6.2-astra':      { input: 8.0,  output: 40.0, cache_read: 0.4,  cache_write: 10.0 },
  'gpt-6.2-sol':        { input: 2.0,  output: 10.0, cache_read: 0.1,  cache_write: 2.5 },
  'gpt-6-astra':        { input: 10.0, output: 50.0, cache_read: 1.0,  cache_write: 12.5 },
  'gpt-6.1-sol':        { input: 2.0,  output: 10.0, cache_read: 0.1,  cache_write: 2.5 },
  'gpt-6-sol':          { input: 2.0,  output: 10.0, cache_read: 0.2,  cache_write: 2.5 },
  'gpt-6-luna':         { input: 0.10, output: 0.50, cache_read: 0.01, cache_write: 0.125 },
  // GPT-6.1 Terra: in Codex's model catalog from 0.165.0; read from the pricing page
  // (platform.openai.com/docs/pricing, the .md table) on 2026-11-07.
  'gpt-6.1-terra':      { input: 1.00, output: 5.00, cache_read: 0.05, cache_write: 1.25 },
  // GPT-5.6. The bare `gpt-5.6` id is an alias that "routes requests to GPT-5.6 Sol"
  // (its model page, read 2026-09-23), so it carries Sol's row. Sol's $4/$20 was
  // promotional "at least through November 21, 2026"; the page lists $5/$30 again (read
  // 2026-12-15). Rows booked during the promotion keep the cost they were booked at.
  'gpt-5.6':            { input: 5.0,  output: 30.0, cache_read: 0.5,  cache_write: 6.25 },
  'gpt-5.6-sol':        { input: 5.0,  output: 30.0, cache_read: 0.5,  cache_write: 6.25 },
  'gpt-5.6-terra':      { input: 2.0,  output: 12.0, cache_read: 0.2,  cache_write: 2.5 },
  'gpt-5.6-luna':       { input: 0.20, output: 1.20, cache_read: 0.02, cache_write: 0.25 },
  // Priced only in the page's separate "Cyber models" table, not in the Standard tiers.
  'gpt-5.6-cyber':      { input: 12.5, output: 75.0, cache_read: 1.25, cache_write: 15.625 },
  'gpt-5.5':            { input: 5.0,  output: 30.0, cache_read: 0.5,  cache_write: 5.0 },

  // Google Gemini — ai.google.dev/gemini-api/docs/pricing, paid tier, text input,
  // the ≤200K-token prompt tier where the page splits by length, read 2026-09-23.
  // cache_read is the page's "context caching" price: 0.1× input on every row but
  // Gemini 4 Argon (0.05×), not
  // the 0.25× this block carried until 2026-09-22 (cache reads 2.5× high, R26). The
  // tokens that CREATE a cache bill at the standard input price (Google Cloud's
  // context-cache overview; the Gemini API pages list only cached-token and storage
  // charges), so cache_write = input. Cache STORAGE bills per million tokens per
  // HOUR, which a per-token table cannot carry: PAN's Gemini totals exclude it.
  // The 3.6/3.7/3.8 Flash prices run "through December 31, 2026" and double from
  // January 1, 2027 (the page states both) — re-read them after that date.
  // Gemini 4 Argon (paid tier only; one price at every prompt length; implicit caching
  // only): these rates run "through November 30, 2026" and double from December 1,
  // 2026 (input $4.00, output $20.00, caching $0.20; read 2026-10-19) — change the row
  // on that date.
  'gemini-4-argon':         { input: 2.00, output: 10.0, cache_read: 0.10,  cache_write: 2.00 },
  'gemini-3.8-flash':      { input: 0.75, output: 3.75, cache_read: 0.075, cache_write: 0.75 },
  'gemini-3.7-flash':       { input: 0.75, output: 3.75, cache_read: 0.075, cache_write: 0.75 },
  'gemini-3.6-flash':       { input: 0.75, output: 3.75, cache_read: 0.075, cache_write: 0.75 },
  'gemini-3.5-flash':       { input: 1.50, output: 9.00, cache_read: 0.15,  cache_write: 1.50 },
  'gemini-3.5-flash-lite':  { input: 0.30, output: 2.50, cache_read: 0.03,  cache_write: 0.30 },
  // Shutdown announced for 2027-05-07 (deprecations page); replacement gemini-3.5-flash-lite.
  'gemini-3.1-flash-lite':  { input: 0.25, output: 1.50, cache_read: 0.025, cache_write: 0.25 },
  'gemini-3-flash-preview': { input: 0.50, output: 3.00, cache_read: 0.05,  cache_write: 0.50 },
  // The page lists 3.1 Pro only as gemini-3.1-pro-preview; the bare id keeps the
  // preview's row so records written under it stay priced.
  'gemini-3.1-pro':         { input: 2.00, output: 12.0, cache_read: 0.20,  cache_write: 2.00 },
  'gemini-3.1-pro-preview': { input: 2.00, output: 12.0, cache_read: 0.20,  cache_write: 2.00 },
  // The 2.5 family is "not deprecated", but the models page limits access to users
  // who have used it before — new projects cannot count on it (PAN's Google routing
  // tiers moved off it, R28). Rows kept for the ledgers that recorded it.
  'gemini-2.5-pro':         { input: 1.25, output: 10.0, cache_read: 0.125, cache_write: 1.25 },
  'gemini-2.5-flash':       { input: 0.30, output: 2.50, cache_read: 0.03,  cache_write: 0.30 },
  'gemini-2.5-flash-lite':  { input: 0.10, output: 0.40, cache_read: 0.01,  cache_write: 0.10 },
  // (gemini-1.5-pro removed 2026-06: retired model; records for it fall back to tier rates.)

  // Tier fallbacks when the model id is unknown: reasoning tracks the default Opus
  // (Opus 5.5 since 2026-09-22 — the model the inherit tier runs on for most users),
  // mid the Sonnet the `sonnet` alias resolves to on the Anthropic API (Sonnet 5),
  // fast Haiku 4.5. Since 2026-11-07 mid and fast track Sonnet 5.5 and Haiku 5.5, the
  // models the `sonnet` and `haiku` aliases resolve to on the Anthropic API
  // (code.claude.com/docs/en/model-config, read 2026-11-07).
  'reasoning': { input: 4.0,  output: 20.0, cache_read: 0.20, cache_write: 5.0, cache_write_1h: 8.0 },
  'mid':       { input: 2.0,  output: 10.0, cache_read: 0.10, cache_write: 2.50, cache_write_1h: 4.0 },
  'fast':      { input: 0.10, output: 0.50, cache_read: 0.01, cache_write: 0.125, cache_write_1h: 0.20 },
};

function metricsDir(cwd) {
  return path.join(planningPath(cwd), METRICS_DIR);
}

function tokensFile(cwd) {
  return path.join(metricsDir(cwd), TOKENS_FILE);
}

// Longest-prefix family match against a rates table. Transcript/hook-captured
// ids are versioned ("claude-opus-4-8-20260301", "claude-fable-5[1m]") while
// rate tables use family keys — match the longest key the model starts with so
// the most specific family wins.
function familyPrefixRate(rates, model) {
  const families = Object.keys(rates)
    .filter(k => model.startsWith(k))
    .sort((a, b) => b.length - a.length);
  return families.length > 0 ? rates[families[0]] : null;
}

// ─── Claude Code `modelPricing` as a rate source (2026-09) ──────────────────
//
// Claude Code ≥2.1.242 lets an organisation report spend at contracted rates
// through a MANAGED setting, and prices its own /usage, status line and
// telemetry with it. Honouring the same block keeps PAN's ledger on the numbers
// the organisation actually pays. The documented shape (settings-reference
// `modelPricing`, read raw 2026-09-26):
//
//   modelPricing: {
//     multiplier: 0.85,                      // optional, > 0 and ≤ 10
//     overrides: {                           // optional
//       "claude-sonnet-4-6": { input, output, cacheRead, cacheWrite }  // $/1M, each 0–10000, all four required
//     }
//   }
//
// `multiplier` "scales every cost Claude Code computes, whether or not an
// overrides row covers it" — below 1 a discount, above 1 a chargeback markup
// (2.1.271). It is applied on top of an override row's rates, and to the list
// price of every model no row covers. Claude Code drops a row or a multiplier it
// cannot parse and keeps the rest; PAN does the same.
//
// Until 2026-09-26 PAN parsed a different shape — `{ "<modelId>":
// { inputCostPer1MTokens, outputCostPer1MTokens } }` with cache rates derived —
// that the documentation does not describe; a real policy file matched nothing
// and PAN priced at list price. (Market-ideas queue M2 found it while adding the
// multiplier.)

const round6 = (n) => Number(n.toFixed(6));

const MODEL_PRICING_MAX_MULTIPLIER = 10;
const MODEL_PRICING_MAX_RATE = 10000;

// resolveRate reads this off a rates map to scale its built-in fallback. A
// symbol, so Object.keys (the family-prefix match, `models check`) never sees it.
const BUILTIN_MULTIPLIER = Symbol('pan.builtinRateMultiplier');

/** The block's multiplier when it is a valid one, otherwise null. */
function modelPricingMultiplier(modelPricing) {
  if (!modelPricing || typeof modelPricing !== 'object' || !('multiplier' in modelPricing)) return null;
  const raw = modelPricing.multiplier;
  if (raw === null || raw === '' || typeof raw === 'boolean') return null;
  const m = Number(raw);
  return Number.isFinite(m) && m > 0 && m <= MODEL_PRICING_MAX_MULTIPLIER ? m : null;
}

const scaleRate = (rate, m) => ({
  input: round6(rate.input * m),
  output: round6(rate.output * m),
  cache_read: round6(rate.cache_read * m),
  cache_write: round6(rate.cache_write * m),
  ...(typeof rate.cache_write_1h === 'number' ? { cache_write_1h: round6(rate.cache_write_1h * m) } : {}),
  ...(rate.long && typeof rate.long === 'object' ? { long: { above: rate.long.above, ...scaleRate(rate.long, m) } } : {}),
});

/**
 * PAN rate rows for a managed `modelPricing` block's `overrides`, with the
 * block's multiplier applied. A row missing any of the four rates, or holding
 * one outside 0–10000, is dropped.
 * @param {object|null} modelPricing - `{ multiplier?, overrides? }`
 * @returns {Object<string, {input:number, output:number, cache_read:number, cache_write:number}>}
 */
function ratesFromModelPricing(modelPricing) {
  const out = {};
  if (!modelPricing || typeof modelPricing !== 'object' || Array.isArray(modelPricing)) return out;
  const overrides = modelPricing.overrides;
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return out;
  const m = modelPricingMultiplier(modelPricing) || 1;
  const valid = (v) => v !== null && v !== '' && typeof v !== 'boolean'
    && Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= MODEL_PRICING_MAX_RATE;
  for (const [id, p] of Object.entries(overrides)) {
    if (!p || typeof p !== 'object') continue;
    // Claude Code 2.1.334 added cacheWrite5m and cacheWrite1h (the old cacheWrite "covers
    // both" and still works): each falls back to cacheWrite, so a row written with only the
    // new keys is priced instead of dropped, and a distinct one-hour rate is kept.
    // `longPrompt` (Haiku 5.5's long-context tier) is not read until its shape is documented.
    const write5m = p.cacheWrite5m !== undefined ? p.cacheWrite5m : p.cacheWrite;
    const write1h = p.cacheWrite1h !== undefined ? p.cacheWrite1h : p.cacheWrite;
    if (![p.input, p.output, p.cacheRead, write5m, write1h].every(valid)) continue;
    out[id] = scaleRate({
      input: Number(p.input), output: Number(p.output),
      cache_read: Number(p.cacheRead), cache_write: Number(write5m), cache_write_1h: Number(write1h),
    }, m);
  }
  return out;
}

// Where Claude Code reads managed settings (code.claude.com/docs/en/managed-settings,
// read 2026-09-10): macOS `/Library/Application Support/ClaudeCode`, Linux and WSL
// `/etc/claude-code`, Windows `C:\Program Files\ClaudeCode`. Claude Code does NOT
// read the legacy Windows path `C:\ProgramData\ClaudeCode` — so neither does PAN.
// `managed-settings.json` is merged first, then every `*.json` in
// `managed-settings.d/` in alphabetical order (hidden files skipped), later
// files winning. `PAN_MANAGED_SETTINGS_DIR` redirects the lookup (tests, and
// hosts that relocate the directory).
function managedSettingsDir(platform = process.platform, env = process.env) {
  if (env.PAN_MANAGED_SETTINGS_DIR) return env.PAN_MANAGED_SETTINGS_DIR;
  // `path.win32.join`, not `path.join`: the platform is an argument, so a POSIX
  // host asked for the win32 directory must still get backslashes. On Windows the
  // two are the same function.
  if (platform === 'win32') return path.win32.join(env.ProgramFiles || 'C:\\Program Files', 'ClaudeCode');
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode';
  return '/etc/claude-code';
}

function loadManagedModelPricing(dir = managedSettingsDir()) {
  const files = [path.join(dir, 'managed-settings.json')];
  try {
    const dropIns = path.join(dir, 'managed-settings.d');
    files.push(...fs.readdirSync(dropIns)
      .filter(f => !f.startsWith('.') && f.endsWith('.json'))
      .sort()
      .map(f => path.join(dropIns, f)));
  } catch { /* no drop-in directory */ }
  // Later files win: a later `multiplier` replaces an earlier one, and
  // `overrides` merge per model id.
  let merged = null;
  for (const f of files) {
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    const mp = parsed && typeof parsed === 'object' ? parsed.modelPricing : null;
    if (!mp || typeof mp !== 'object' || Array.isArray(mp)) continue;
    merged = merged || {};
    if ('multiplier' in mp) merged.multiplier = mp.multiplier;
    if (mp.overrides && typeof mp.overrides === 'object' && !Array.isArray(mp.overrides)) {
      merged.overrides = { ...(merged.overrides || {}), ...mp.overrides };
    }
  }
  return merged;
}

// The rate table a cost computation actually sees. Precedence, highest first:
//   1. `.planning/config.json → cost.rates` — PAN's explicit per-project override,
//      used exactly as written (the managed multiplier does not touch it)
//   2. managed `modelPricing.overrides` — contracted rates, × the multiplier
//   3. DEFAULT_RATES — resolveRate's own fallback, × the managed multiplier
// Returns undefined (not {}) when nothing overrides and no multiplier applies, so
// callers keep the exact pre-2026-09 behaviour of passing no config rates.
function effectiveRates(config, managedPricing = loadManagedModelPricing()) {
  const rates = { ...ratesFromModelPricing(managedPricing), ...(config?.cost?.rates || {}) };
  const m = modelPricingMultiplier(managedPricing);
  if (m !== null && m !== 1) rates[BUILTIN_MULTIPLIER] = m;
  return Object.keys(rates).length > 0 || rates[BUILTIN_MULTIPLIER] ? rates : undefined;
}

function resolveRate(model, tier, configRates, at = null) {
  // Config overrides win over the built-in table — including for versioned ids.
  // Without the family-prefix pass here, a cost.rates override keyed on a family
  // ("claude-opus-5") was silently ignored for the versioned id the hooks
  // actually record ("claude-opus-5-20260101"), which fell through to
  // DEFAULT_RATES instead.
  if (configRates) {
    if (model && configRates[model]) return configRates[model];
    if (model) {
      const fam = familyPrefixRate(configRates, model);
      if (fam) return fam;
    }
    if (tier && configRates[tier]) return configRates[tier];
  }
  const builtin = builtinRate(model, tier, at);
  const m = configRates ? configRates[BUILTIN_MULTIPLIER] : undefined;
  return builtin && m ? scaleRate(builtin, m) : builtin;
}

// Price changes a pricing page announces with a date. A record is priced at the row in
// force on its own day (UTC), so a ledger keeps its old totals and new records pick
// up the new price without anyone editing the table on the day.
const SCHEDULED_RATES = Object.freeze({
  // ai.google.dev/gemini-api/docs/pricing, read 2026-10-19 and 2026-11-07: "$2.00
  // through November 30, 2026. $4.00 starting December 1, 2026"; output $20, cache read
  // $0.20. Implicit caching only, so the write keeps the input price as the row does.
  'gemini-4-argon': [{ from: '2026-12-01', rate: { input: 4.00, output: 20.0, cache_read: 0.20, cache_write: 4.00 } }],
  // Same page: from January 1, 2027, $1.50 / $7.50 / cache read $0.15.
  'gemini-3.8-flash': [{ from: '2027-01-01', rate: { input: 1.50, output: 7.50, cache_read: 0.15, cache_write: 1.50 } }],
});

/** The scheduled row in force on `at` (an ISO time or YYYY-MM-DD), or null. Pure. */
function scheduledRate(key, at) {
  const list = SCHEDULED_RATES[key];
  if (!list || !at) return null;
  const day = String(at).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  let hit = null;
  for (const e of list) if (e.from <= day && (!hit || e.from > hit.from)) hit = e;
  return hit ? hit.rate : null;
}

/** The DEFAULT_RATES key a model id prices under (exact, then longest prefix). */
function builtinKey(model) {
  if (!model) return null;
  if (DEFAULT_RATES[model]) return model;
  let best = null;
  for (const k of Object.keys(DEFAULT_RATES)) if (model.startsWith(k) && (!best || k.length > best.length)) best = k;
  return best;
}

function builtinRate(model, tier, at = null) {
  if (model && DEFAULT_RATES[model]) return scheduledRate(model, at) || DEFAULT_RATES[model];
  if (model) {
    const fam = familyPrefixRate(DEFAULT_RATES, model);
    if (fam) return scheduledRate(builtinKey(model), at) || fam;
  }
  if (tier && DEFAULT_RATES[tier]) return DEFAULT_RATES[tier];
  return null;
}

/**
 * Compute cost in USD for a single record given known rates.
 * Returns null when rate is unknown.
 * @param {Object} rec - Cost record
 * @param {Object} [configRates] - Optional rate overrides
 * @returns {number|null}
 */
function computeCost(rec, configRates) {
  const rate = resolveRate(rec.model, rec.tier, configRates, rec.ts || new Date().toISOString());
  if (!rate) return null;
  const input = rec.input_tokens || 0;
  const output = rec.output_tokens || 0;
  const cacheRead = rec.cache_read_tokens || 0;
  const cacheWrite = rec.cache_write_tokens || 0;
  // The three input axes are DISJOINT as PAN records them. hooks/pan-cost-logger.js
  // copies Anthropic's `input_tokens`, `cache_read_input_tokens` and
  // `cache_creation_input_tokens` into separate fields, and Anthropic's
  // `input_tokens` already EXCLUDES both cache axes — so each token is counted once
  // and billed at its own rate.
  //
  // This previously subtracted cache_read from input, hedging that "cache_read is
  // already in input on some providers". That double-discounted: with a warm cache,
  // cache_read is far larger than input, so Math.max(0, …) zeroed the billed input
  // outright. On a realistic row (30k input / 5k output / 200k cache read / 12k
  // cache write on Opus-5 rates) it reported $0.30 against a true $0.45 — a 33%
  // understatement, always in the direction of looking cheaper.
  // The one-hour share of the writes, when the row recorded the lifetime split (M13),
  // bills at the one-hour rate; the rest — and every write on a row or rate without
  // the split — at `cache_write`.
  const write1h = Math.min(cacheWrite, Math.max(0, Number(rec.cache_write_1h_tokens) || 0));
  const tokens = { input, output, cacheRead, cacheWrite, write1h };
  // A long-prompt tier (Haiku 5.5): the row's `long_prompt` holds the tokens of the
  // requests whose prompt was over the threshold, and those bill at the long rates.
  // Measured at the same threshold only — a row split at another figure cannot be
  // re-cut here, so it prices at the base rates as before.
  const lp = rec.long_prompt;
  let usd = 0;
  if (rate.long && lp && typeof lp === 'object' && Number(lp.above) === Number(rate.long.above)) {
    const part = {
      input: Math.min(input, Number(lp.input_tokens) || 0),
      output: Math.min(output, Number(lp.output_tokens) || 0),
      cacheRead: Math.min(cacheRead, Number(lp.cache_read_tokens) || 0),
      cacheWrite: Math.min(cacheWrite, Number(lp.cache_write_tokens) || 0),
    };
    part.write1h = Math.min(part.cacheWrite, write1h, Number(lp.cache_write_1h_tokens) || 0);
    usd += priceTokens(part, rate.long);
    for (const k of Object.keys(part)) tokens[k] -= part[k];
  }
  usd += priceTokens(tokens, rate);
  return Math.round(usd * 10000) / 10000;
}

/** USD for disjoint token counts at one rate row (1-hour writes at their own rate). */
function priceTokens(t, rate) {
  const rate1h = typeof rate.cache_write_1h === 'number' ? rate.cache_write_1h : rate.cache_write;
  return (t.input * rate.input + t.output * rate.output + t.cacheRead * rate.cache_read
    + (t.cacheWrite - t.write1h) * rate.cache_write + t.write1h * rate1h) / 1_000_000;
}

/**
 * Append a cost record. Non-blocking — errors are swallowed so instrumentation
 * never breaks the caller.
 * @param {string} cwd - Project root
 * @param {Object} rec - Partial record; missing fields default to null/0.
 * @returns {{appended: boolean, file?: string, error?: string}}
 */
function appendRecord(cwd, rec) {
  const normalized = {
    ts: rec.ts || new Date().toISOString(),
    agent: rec.agent || null,
    command: rec.command || null,
    model: rec.model || null,
    tier: rec.tier || null,
    input_tokens: Number(rec.input_tokens) || 0,
    output_tokens: Number(rec.output_tokens) || 0,
    cache_read_tokens: Number(rec.cache_read_tokens) || 0,
    cache_write_tokens: Number(rec.cache_write_tokens) || 0,
    phase: rec.phase || null,
    session: rec.session || null,
  };
  // Allow caller-supplied cost override; otherwise compute at the user's
  // configured rates (config.cost.rates) — without this, CLI-appended rows froze
  // at DEFAULT_RATES while hook rows (cost_usd:null) got config rates at read
  // time, so the two producers priced identical tokens differently.
  normalized.cost_usd = typeof rec.cost_usd === 'number'
    ? rec.cost_usd
    : computeCost(normalized, effectiveRates(loadConfig(cwd)));

  try {
    fs.mkdirSync(metricsDir(cwd), { recursive: true });
    fs.appendFileSync(tokensFile(cwd), JSON.stringify(normalized) + '\n', 'utf-8');
    return { appended: true, file: tokensFile(cwd) };
  } catch (e) {
    return { appended: false, error: e.message || 'ledger_append_failed' };
  }
}

/**
 * Read all cost records from the log.
 * @param {string} cwd
 * @returns {Array<Object>}
 */
// Count of malformed (unparseable) rows dropped by the most recent readRecords
// call. A crash mid-append or interleaved concurrent appends can leave a torn
// row; surfacing the count (rather than swallowing it) mirrors the existing
// suspect_excluded contract. Module-level so aggregate() can read it without a
// breaking change to readRecords' bare-array return (consumed as an array by
// aggregate, memory.cjs, and hygiene.cjs).
let _lastReadMalformed = 0;

function readRecords(cwd) {
  _lastReadMalformed = 0;
  const raw = safeReadFile(tokensFile(cwd));
  if (!raw) return [];
  const records = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch { _lastReadMalformed += 1; }
  }
  return records;
}

/**
 * Aggregate records into totals + breakdowns.
 * @param {string} cwd
 * @param {Object} [opts] - {since, until, group_by}
 * @returns {Object} Aggregation
 */
/**
 * A record is "suspect" when its token counts are physically implausible for a
 * single subagent — the oversum signature: a session's cumulative usage booked
 * to one subagent row (billions of cache-read, cache-read dwarfing input, 100%
 * cache-hit). Written by pre-v3.12.4 hooks, and by the parent-transcript slice
 * path of every later hook up to v3.28 whenever a slice started at cursor 0 on a
 * long-lived session. Such records are quarantined from aggregates so a
 * poisoned ledger can't report millions of dollars.
 * See docs/FIELD-REPORT-army-2026-06.md.
 * @param {Object} r - a cost record
 * @returns {boolean}
 */
// No single subagent runs for six hours — the longest native-workflow phase runs
// measured in the harness finish inside an hour — while a parent-transcript slice
// that spans a working day, or the idle night between two stops, does. The hooks
// write the span as measured; only this reader applies the rule. Calibrated on
// eleven field ledgers (2026-09): of the timed rows the old ratio rule flagged,
// 55 spanned under three hours and 12 spanned six to twenty-four — the latter all
// parent slices booked to a `general-purpose` or workflow subagent.
const SUSPECT_MAX_DURATION_MS = 6 * 60 * 60 * 1000;

function isSuspectRecord(r) {
  if (!r || typeof r !== 'object') return false;
  // Rows measured from a transcript that belongs to exactly one actor — the
  // subagent's own file (v3.29 hooks, `cost rebuild`) or the main thread's
  // session file (`cost rebuild`) — cannot carry another actor's usage, so the
  // oversum signature does not apply to them: a 24-day main thread with
  // billions of cached reads is simply a long session, measured exactly.
  if (r.token_source === 'agent-transcript' || r.token_source === 'session-transcript') return false;
  const cr = r.cache_read_tokens || 0;
  const io = (r.input_tokens || 0) + (r.output_tokens || 0);
  if (cr > 5e8) return true;                        // no scoped subagent re-reads >500M cached tokens
  if ((r.output_tokens || 0) > 1e7) return true;    // ~10M output = cumulative oversum
  const dur = typeof r.duration_ms === 'number' ? r.duration_ms : null;
  if (dur != null && dur > SUSPECT_MAX_DURATION_MS) return true; // a six-hour-plus "subagent" is a session's history
  // Cache-read dwarfing input+output is the oversum signature ONLY for a row the
  // hook could not time (pre-v3.20 rows, unreadable transcripts). A timed row
  // with a plausible span is a real agent: under prompt caching every turn
  // re-reads the cached context, so a hundred-turn agent legitimately reads
  // 300× more cached tokens than it writes. Applied to timed rows, this rule
  // had excluded fifty sub-hour agents (~3 billion real cache-read tokens)
  // from eleven field ledgers (2026-09).
  if (dur == null && cr > 1e7 && cr > 100 * (io + 1)) return true;
  return false;
}

/**
 * A record is "empty" when it carries no tokens on any axis and no model: a
 * spawn the hook could not measure — a sibling stop that arrived before the
 * shared parent transcript had grown (the pre-v3.29 slice path), or a payload
 * with neither usage nor a readable transcript. It has no cost and no tokens;
 * counting it as a call inflated call counts by up to 2x in the field (480 of
 * 976 rows across eleven ledgers, 2026-09). A zero-token row that names a model
 * is NOT empty — that is a measured run that happened to use nothing.
 * @param {Object} r - a cost record
 * @returns {boolean}
 */
function isEmptyRecord(r) {
  if (!r || typeof r !== 'object') return false;
  if (r.model) return false;
  return !(r.input_tokens || r.output_tokens || r.cache_read_tokens || r.cache_write_tokens);
}

function aggregate(cwd, opts) {
  const records = readRecords(cwd);
  const malformedSkipped = _lastReadMalformed; // captured before any later read
  const since = opts?.since ? new Date(opts.since).getTime() : null;
  // A bare date is that day's first instant, so as an upper bound it left out the
  // whole day the docs call inclusive: read it as the day's last millisecond.
  const until = opts?.until
    ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(opts.until)) ? `${opts.until}T23:59:59.999Z` : opts.until).getTime()
    : null;
  const config = loadConfig(cwd);
  const configRates = effectiveRates(config);

  const filtered = records.filter(r => {
    if (!r.ts) return true;
    const t = new Date(r.ts).getTime();
    if (since !== null && t < since) return false;
    if (until !== null && t > until) return false;
    return true;
  });

  const totals = {
    calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_usd: 0,
    cost_unknown: 0,
    suspect_excluded: 0,
    empty_excluded: 0,
    malformed_skipped: malformedSkipped,
  };

  const byAgent = {};
  const byCommand = {};
  const byTier = {};
  const byDay = {};

  function bump(map, key, rec) {
    if (!key) return;
    if (!map[key]) map[key] = { calls: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, cost: 0 };
    map[key].calls += 1;
    map[key].input += rec.input_tokens || 0;
    map[key].output += rec.output_tokens || 0;
    map[key].cache_read += rec.cache_read_tokens || 0;
    map[key].cache_write += rec.cache_write_tokens || 0;
    const cost = typeof rec.cost_usd === 'number' ? rec.cost_usd : computeCost(rec, configRates);
    if (typeof cost === 'number') map[key].cost += cost;
  }

  for (const r of filtered) {
    // Quarantine physically-impossible records (the transcript-oversum
    // signature) so a poisoned ledger doesn't poison the totals / HUD / /pan:cost.
    if (isSuspectRecord(r)) { totals.suspect_excluded += 1; continue; }
    // Skip unmeasured spawns: no tokens, no model, nothing to price or count.
    if (isEmptyRecord(r)) { totals.empty_excluded += 1; continue; }
    totals.calls += 1;
    totals.input_tokens += r.input_tokens || 0;
    totals.output_tokens += r.output_tokens || 0;
    totals.cache_read_tokens += r.cache_read_tokens || 0;
    totals.cache_write_tokens += r.cache_write_tokens || 0;
    const cost = typeof r.cost_usd === 'number' ? r.cost_usd : computeCost(r, configRates);
    if (typeof cost === 'number') totals.cost_usd += cost;
    else totals.cost_unknown += 1;

    bump(byAgent, r.agent, r);
    bump(byCommand, r.command, r);
    bump(byTier, r.tier, r);
    const day = r.ts ? r.ts.slice(0, 10) : null;
    bump(byDay, day, r);
  }

  totals.cost_usd = Math.round(totals.cost_usd * 10000) / 10000;

  // Cache hit rate: cached input / all input read. Same disjoint-axes fact as
  // computeCost — input_tokens excludes the cache axes, so the denominator is simply
  // their sum. Subtracting cache_read from input here made the denominator collapse
  // to cache_read whenever the cache was warm (the normal case), pinning the metric
  // at exactly 100% and making it carry no information at all.
  const hitDenom = totals.cache_read_tokens + totals.input_tokens;
  const cacheHitRatePct = hitDenom > 0
    ? Math.round((totals.cache_read_tokens / hitDenom) * 1000) / 10
    : null;

  return {
    totals,
    cache_hit_rate_pct: cacheHitRatePct,
    by_agent: byAgent,
    by_command: byCommand,
    by_tier: byTier,
    by_day: byDay,
    window: {
      since: opts?.since || null,
      until: opts?.until || null,
    },
  };
}

// ─── Per-phase budget ───────────────────────────────────────────────────────
// `cost.phase_budget_usd`: a number of dollars, `0`/`false` = off, or `"auto"` (the
// default): no budget until the project has AUTO_BUDGET_MIN_PHASES phases with spend,
// then the p90 of those phases' totals. The fixed $20 default was below almost every
// phase in the field (field reports 2026-12-23, F13), so the warning was noise. It only WARNS: `near` from
// PHASE_BUDGET_WARN_PCT of the budget, `over` once spend reaches it. No run stops on it.
// On a subscription the dollars are API-equivalent: what the tokens would cost at the
// configured rates.

const PHASE_BUDGET_WARN_PCT = 80;
const AUTO_BUDGET_MIN_PHASES = 5;

/** The configured budget: a positive number, 0 (off), or 'auto' (unset, unreadable, "auto"). */
function phaseBudgetUsd(cwd, config) {
  let v;
  try { v = (config || loadConfig(cwd))?.cost?.phase_budget_usd; } catch { /* defaults */ }
  if (v === false || v === 0 || v === '0') return 0;
  const n = Number(v);
  return v != null && v !== '' && Number.isFinite(n) && n > 0 ? n : 'auto';
}

/** Spend per phase, the phase key to dollars, from the ledger rows. */
function spendByPhase(records, rates) {
  const by = new Map();
  for (const r of records) {
    if (r.phase == null || r.phase === '' || isSuspectRecord(r) || isEmptyRecord(r)) continue;
    const usd = typeof r.cost_usd === 'number' ? r.cost_usd : computeCost(r, rates);
    if (typeof usd !== 'number') continue;
    const k = samePhaseKey(r.phase);
    by.set(k, (by.get(k) || 0) + usd);
  }
  return by;
}

/**
 * A phase's spend against its budget.
 * @param {{records?: object[], config?: object}} [opts] records and config: the ledger and
 *   config.json already read (a caller that checks many phases)
 * @returns {{phase, budget_usd, spent_usd, pct, status: 'off'|'ok'|'near'|'over', mode: 'warn', warn_at_pct, unpriced}}
 */
function phaseBudget(cwd, phase, opts = {}) {
  const config = opts.config || loadConfig(cwd);
  const configured = phaseBudgetUsd(cwd, config);
  const rates = effectiveRates(config);
  const key = samePhaseKey(phase);
  const records = opts.records || readRecords(cwd);
  let budget = configured;
  let source = configured === 0 ? 'off' : 'config';
  let basedOn = null;
  if (configured === 'auto') {
    const others = [...spendByPhase(records, rates)].filter(([k, usd]) => k !== key && usd > 0).map(([, usd]) => usd);
    basedOn = others.length;
    if (others.length >= AUTO_BUDGET_MIN_PHASES) { budget = Math.round(quantiles(others).p90 * 100) / 100; source = 'forecast_p90'; }
    else { budget = 0; source = 'auto_insufficient'; }
  }
  let spent = 0;
  let unpriced = 0;
  for (const r of records) {
    if (samePhaseKey(r.phase) !== key || isSuspectRecord(r) || isEmptyRecord(r)) continue;
    const usd = typeof r.cost_usd === 'number' ? r.cost_usd : computeCost(r, rates);
    if (typeof usd === 'number') spent += usd;
    else unpriced++;
  }
  spent = round4(spent);
  const pct = budget > 0 ? Math.round((spent / budget) * 1000) / 10 : null;
  let status = 'off';
  if (budget > 0) status = pct >= 100 ? 'over' : pct >= PHASE_BUDGET_WARN_PCT ? 'near' : 'ok';
  return { phase: String(phase), budget_usd: budget, budget_source: source, ...(basedOn != null ? { based_on_phases: basedOn, min_phases: AUTO_BUDGET_MIN_PHASES } : {}), spent_usd: spent, pct, status, mode: 'warn', warn_at_pct: PHASE_BUDGET_WARN_PCT, unpriced };
}

function cmdCostBudget(cwd, phase, raw) {
  if (!phase) error('Usage: cost budget --phase <N>');
  const r = phaseBudget(cwd, phase);
  output(r, raw, r.status);
}

// ─── Cost forecast (program P6) ─────────────────────────────────────────────
// What a plan and a phase will cost, as p10/p50/p90 dollars, from what this project's
// agents have cost so far. Fewer than FORECAST_MIN_SAMPLES observations is no
// forecast: the result says `insufficient` rather than extrapolating from two runs.

const FORECAST_MIN_SAMPLES = 5;
const FORECAST_ITERATIONS = 2000;
const PLAN_AGENT = 'pan-executor';

const round4 = (x) => Math.round(x * 10000) / 10000;

/** Linear interpolation between the closest ranks (R type 7). */
function quantile(sorted, q) {
  const h = (sorted.length - 1) * q;
  const lo = Math.floor(h);
  return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (h - lo);
}

function quantiles(values) {
  const s = [...values].sort((a, b) => a - b);
  return { p10: round4(quantile(s, 0.1)), p50: round4(quantile(s, 0.5)), p90: round4(quantile(s, 0.9)) };
}

/** mulberry32: a seeded PRNG, so a forecast is reproducible. */
function prng(seed) {
  let a = (Number(seed) >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const samePhaseKey = (p) => String(p == null ? '' : p).replace(/^0+(?=\d)/, '');

/**
 * Forecast a plan and a phase.
 *
 * - Per plan: the cost of each pan-executor call at one tier (the tier the latest
 *   executor call ran at, unless `tier` is given). Tiers differ several-fold in price,
 *   so they are never pooled.
 * - Per phase: for each past phase, the cost of its other agents (planner, checkers,
 *   verifier, reviewer …); a phase is resampled as one of those plus one executor
 *   draw per plan, `FORECAST_ITERATIONS` times, seeded.
 *
 * @param {string} cwd
 * @param {{plans?: number, tier?: string, excludePhase?: string, seed?: number, records?: object[], config?: object}} [opts]
 *   records and config: the ledger and config.json already read (a caller that forecasts many phases)
 */
function costForecast(cwd, opts = {}) {
  const rates = effectiveRates(opts.config || loadConfig(cwd));
  const exclude = opts.excludePhase != null ? samePhaseKey(opts.excludePhase) : null;
  const rows = [];
  for (const r of opts.records || readRecords(cwd)) {
    if (isSuspectRecord(r) || isEmptyRecord(r)) continue;
    if (exclude != null && samePhaseKey(r.phase) === exclude) continue;
    const usd = typeof r.cost_usd === 'number' ? r.cost_usd : computeCost(r, rates);
    if (typeof usd === 'number') rows.push({ ...r, usd });
  }
  const executor = rows.filter((r) => r.agent === PLAN_AGENT);
  const tier = opts.tier || (executor.length ? executor[executor.length - 1].tier || null : null);
  const planCosts = executor.filter((r) => (r.tier || null) === tier).map((r) => r.usd);
  const parsedPlans = Number.parseInt(opts.plans, 10);
  const plans = Number.isFinite(parsedPlans) && parsedPlans >= 0 ? parsedPlans : 1;
  const insufficient = (n) => ({ status: 'insufficient', n, needed: FORECAST_MIN_SAMPLES });

  const perPlan = planCosts.length >= FORECAST_MIN_SAMPLES ? { status: 'ok', n: planCosts.length, ...quantiles(planCosts) } : insufficient(planCosts.length);

  // A past phase is one the executor ran in; its overhead is everything else it spent.
  const ranIn = new Set(executor.filter((r) => r.phase != null).map((r) => samePhaseKey(r.phase)));
  const overhead = new Map([...ranIn].map((p) => [p, 0]));
  for (const r of rows) {
    const p = samePhaseKey(r.phase);
    if (r.agent !== PLAN_AGENT && overhead.has(p)) overhead.set(p, overhead.get(p) + r.usd);
  }
  const overheads = [...overhead.values()];
  let phase;
  if (perPlan.status !== 'ok') phase = { ...insufficient(planCosts.length), n_phases: overheads.length, reason: 'too few executor calls at this tier' };
  else if (overheads.length < FORECAST_MIN_SAMPLES) phase = { ...insufficient(overheads.length), n_phases: overheads.length, reason: 'too few past phases' };
  else {
    const rand = prng(opts.seed == null ? 1 : opts.seed);
    const pick = (arr) => arr[Math.floor(rand() * arr.length)];
    const sims = [];
    for (let i = 0; i < FORECAST_ITERATIONS; i++) {
      let usd = pick(overheads);
      for (let k = 0; k < plans; k++) usd += pick(planCosts);
      sims.push(usd);
    }
    phase = { status: 'ok', n_phases: overheads.length, ...quantiles(sims) };
  }
  return { agent: PLAN_AGENT, tier, plans, min_samples: FORECAST_MIN_SAMPLES, per_plan: perPlan, phase };
}

/**
 * Render aggregation as a human-readable table.
 * @param {Object} agg - from aggregate()
 * @returns {string}
 */
function renderTable(agg) {
  const lines = [];
  lines.push('=== PAN Wizard Cost Dashboard ===');
  const window = agg.window.since || agg.window.until
    ? `  Window: ${agg.window.since || '(any)'} → ${agg.window.until || 'now'}`
    : '  Window: all time';
  lines.push(window);
  lines.push('');
  lines.push('Totals');
  const skipped = [
    agg.totals.suspect_excluded > 0 ? `${agg.totals.suspect_excluded} suspect` : null,
    agg.totals.empty_excluded > 0 ? `${agg.totals.empty_excluded} empty` : null,
    agg.totals.malformed_skipped > 0 ? `${agg.totals.malformed_skipped} malformed` : null,
  ].filter(Boolean);
  lines.push(`  Calls              : ${agg.totals.calls}${skipped.length ? ` (excluded: ${skipped.join(', ')})` : ''}`);
  lines.push(`  Input tokens       : ${agg.totals.input_tokens.toLocaleString()}`);
  lines.push(`  Output tokens      : ${agg.totals.output_tokens.toLocaleString()}`);
  lines.push(`  Cache read         : ${agg.totals.cache_read_tokens.toLocaleString()}`);
  lines.push(`  Cache write        : ${agg.totals.cache_write_tokens.toLocaleString()}`);
  lines.push(`  Estimated cost     : $${agg.totals.cost_usd.toFixed(4)}${agg.totals.cost_unknown > 0 ? ` (+${agg.totals.cost_unknown} unknown)` : ''}`);
  lines.push(`  Cache hit rate     : ${agg.cache_hit_rate_pct == null ? 'n/a' : `${agg.cache_hit_rate_pct}%`}`);

  function section(title, map) {
    const keys = Object.keys(map).sort((a, b) => (map[b].cost || 0) - (map[a].cost || 0));
    if (keys.length === 0) return;
    lines.push('');
    lines.push(title);
    lines.push('  ' + 'name'.padEnd(28) + 'calls'.padStart(7) + 'input'.padStart(11) + 'output'.padStart(9) + '  cost');
    for (const k of keys) {
      const row = map[k];
      lines.push('  ' + k.slice(0, 28).padEnd(28)
        + String(row.calls).padStart(7)
        + row.input.toLocaleString().padStart(11)
        + row.output.toLocaleString().padStart(9)
        + '  $' + row.cost.toFixed(4));
    }
  }
  section('By agent', agg.by_agent);
  section('By command', agg.by_command);
  section('By tier', agg.by_tier);
  section('By day', agg.by_day);

  return lines.join('\n');
}

/**
 * Render aggregation as an ASCII bar chart of cost per day.
 * @param {Object} agg
 * @returns {string}
 */
function renderChart(agg) {
  const days = Object.keys(agg.by_day).sort();
  if (days.length === 0) return 'No cost data in window.';
  const max = Math.max(...days.map(d => agg.by_day[d].cost || 0), 0.0001);
  const width = 30;
  const lines = ['=== Cost per day ==='];
  for (const day of days) {
    const cost = agg.by_day[day].cost || 0;
    const len = Math.round((cost / max) * width);
    const bar = '█'.repeat(len) + '░'.repeat(width - len);
    lines.push(`  ${day}  ${bar}  $${cost.toFixed(4)}`);
  }
  lines.push('');
  lines.push(`  Total window cost: $${agg.totals.cost_usd.toFixed(4)}`);
  return lines.join('\n');
}

// ─── CLI wrappers ───────────────────────────────────────────────────────────

function cmdCostReport(cwd, opts, raw) {
  const format = opts?.format || 'json';
  const agg = aggregate(cwd, opts);
  // `--format table|chart` asks for text, so it prints text with or without
  // `--raw`; without `--raw` it used to print the JSON report unchanged.
  if (format === 'table') {
    output(agg, true, renderTable(agg));
  } else if (format === 'chart') {
    output(agg, true, renderChart(agg));
  } else {
    output(agg, raw);
  }
}

function cmdCostAppend(cwd, rec, raw) {
  const result = appendRecord(cwd, rec);
  output(result, raw);
}

function cmdCostClear(cwd, raw) {
  try {
    // L6a: the ledger is the only record of what was spent; keep a copy before deleting it.
    const file = tokensFile(cwd);
    const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
    fs.copyFileSync(file, backup);
    fs.unlinkSync(file);
    output({ cleared: true, file, backup }, raw);
  } catch (e) {
    output({ cleared: false, error: e.message || 'ledger_clear_failed' }, raw);
  }
}

// ─── Host usage limits (Claude Code subscriptions) ───────────────────────────
//
// Claude Code's status-line payload carries `rate_limits.five_hour` and
// `rate_limits.seven_day` (`used_percentage`, `resets_at` in epoch seconds;
// code.claude.com/docs/en/statusline, read 2026-10-10). On a subscription those
// windows, not dollars, are what a long campaign runs out of. PAN's status line
// writes them, account-wide, to claude-limits.json in the per-user pan-hooks
// directory; campaigns read them here. Headless `claude -p` runs no status line, so
// there the file goes stale and nothing stops on it.

const HOST_LIMITS_FILE = 'claude-limits.json';
const HOST_LIMITS_FRESH_SECONDS = 15 * 60;
const DEFAULT_WEEKLY_LIMIT_STOP_PCT = 90;

/** The per-user pan-hooks directory when it is safe to read (ours, not a symlink, owner-only), else null. */
function hooksDirIfSafe(tmpDir) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : (process.env.USERNAME || 'win');
  const dir = path.join(tmpDir || require('os').tmpdir(), `pan-hooks-${uid}`);
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    if (typeof process.getuid === 'function' && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)) return null;
    return dir;
  } catch { return null; }
}

/**
 * The host's usage-limit windows as the status line last saw them, or null when no
 * status line has written them. A window whose `resets_at` has passed reads as reset
 * (used 0); the whole reading is `stale` past HOST_LIMITS_FRESH_SECONDS.
 * @param {{tmpDir?: string, now?: number}} [opts] - now in epoch seconds
 */
function readHostLimits(opts = {}) {
  const dir = hooksDirIfSafe(opts.tmpDir);
  if (!dir) return null;
  let raw;
  try { raw = JSON.parse(fs.readFileSync(path.join(dir, HOST_LIMITS_FILE), 'utf8')); } catch { return null; }
  if (!raw || typeof raw !== 'object') return null;
  const now = Number.isFinite(opts.now) ? opts.now : Math.floor(Date.now() / 1000);
  const win = (w) => {
    if (!w || typeof w !== 'object' || !Number.isFinite(Number(w.used_percentage))) return null;
    const resetsAt = Number.isFinite(Number(w.resets_at)) ? Number(w.resets_at) : null;
    const reset = resetsAt !== null && resetsAt <= now;
    return { used_pct: reset ? 0 : Math.max(0, Math.min(100, Number(w.used_percentage))), resets_at: resetsAt, reset_since_read: reset };
  };
  const age = Number.isFinite(Number(raw.timestamp)) ? now - Number(raw.timestamp) : null;
  return {
    five_hour: win(raw.five_hour),
    seven_day: win(raw.seven_day),
    age_seconds: age,
    stale: age === null || age > HOST_LIMITS_FRESH_SECONDS,
  };
}

/**
 * Whether a campaign should stop on the 7-day window: a fresh reading at or past
 * `cost.weekly_limit_stop_pct` (default 90; 0 or false turns it off).
 */
function weeklyLimitStop(cwd, limits = readHostLimits()) {
  let pct = DEFAULT_WEEKLY_LIMIT_STOP_PCT;
  try {
    const v = loadConfig(cwd)?.cost?.weekly_limit_stop_pct;
    if (v === false || v === 0) pct = 0;
    else if (Number.isFinite(Number(v)) && Number(v) > 0 && Number(v) <= 100) pct = Number(v);
  } catch { /* defaults */ }
  const used = limits && !limits.stale && limits.seven_day ? limits.seven_day.used_pct : null;
  return { stop: pct > 0 && used !== null && used >= pct, threshold_pct: pct, seven_day_used_pct: used };
}

function cmdCostLimits(cwd, raw) {
  const limits = readHostLimits();
  const stop = weeklyLimitStop(cwd, limits);
  output({
    available: !!limits,
    ...(limits || { five_hour: null, seven_day: null, age_seconds: null, stale: true }),
    weekly_limit_stop_pct: stop.threshold_pct,
    weekly_limit_reached: stop.stop,
  }, raw, stop.stop ? 'weekly_limit_reached' : (limits ? 'ok' : 'no_reading'));
}

// ─── Rate-table staleness ───────────────────────────────────────────────────

// Date DEFAULT_RATES was last verified against published provider pricing — ALL
// providers' pricing pages, not only Anthropic's (the 2026-09-10 bump covered the
// Anthropic rows alone, and the Gemini and OpenAI rows it vouched for had never
// matched their pages: reality check 2026-09-22, RC29). Bump it only when every
// row has been read against its page that day.
//
// `models check` flags the table once it is older than RATES_STALE_AFTER_DAYS.
// That window was half a year until 2026-09-22 (R38), which is longer than the
// interval at which the lineup now moves: the default Claude model changed on
// every plan inside twelve days of the last verification. Sixty days is the
// review cadence the ecosystem reviews settled on. The calendar still cannot see
// a default-model change inside the window — that is the job of the
// documented-default-ids fixture test (tests/fixtures/documented-default-models.json,
// R31), which fails the suite the day a documented default id has no exact row.
const RATES_VERIFIED_AT = '2026-12-02';
const RATES_STALE_AFTER_DAYS = 60;
const RATE_TIERS = ['reasoning', 'mid', 'fast'];

function checkRatesStaleness(now = new Date()) {
  const verified = new Date(RATES_VERIFIED_AT + 'T00:00:00Z');
  const ageDays = Math.floor((now.getTime() - verified.getTime()) / 86400000);
  return {
    rates_verified_at: RATES_VERIFIED_AT,
    age_days: ageDays,
    stale_after_days: RATES_STALE_AFTER_DAYS,
    stale: ageDays > RATES_STALE_AFTER_DAYS,
    models: Object.keys(DEFAULT_RATES).filter(k => !RATE_TIERS.includes(k)),
    tiers: RATE_TIERS,
  };
}

function cmdModelsCheck(raw) {
  // Surface the managed rates too: an organisation that pins `modelPricing`
  // should be able to see that PAN found the block, not infer it from totals.
  const managed = loadManagedModelPricing();
  const result = {
    ...checkRatesStaleness(),
    managed_model_pricing: Object.keys(ratesFromModelPricing(managed)),
    managed_pricing_multiplier: modelPricingMultiplier(managed),
  };
  // A multiplier PAN cannot apply is reported, not silently dropped.
  if (managed && 'multiplier' in managed && result.managed_pricing_multiplier === null) {
    result.managed_pricing_multiplier_ignored = managed.multiplier;
  }
  const human = result.stale
    ? `Rate table verified ${result.rates_verified_at} (${result.age_days} days ago) — STALE: re-verify provider pricing and bump RATES_VERIFIED_AT in cost.cjs`
    : `Rate table verified ${result.rates_verified_at} (${result.age_days} days ago) — OK`;
  output(result, raw, human);
}

module.exports = {
  computeCost,
  SCHEDULED_RATES,
  scheduledRate,
  phaseBudget,
  samePhaseKey,
  cmdCostBudget,
  AUTO_BUDGET_MIN_PHASES,
  costForecast,
  quantiles,
  FORECAST_MIN_SAMPLES,
  appendRecord,
  readRecords,
  aggregate,
  isSuspectRecord,
  isEmptyRecord,
  renderTable,
  renderChart,
  resolveRate,
  LONG_PROMPT_THRESHOLD,
  readHostLimits,
  weeklyLimitStop,
  cmdCostLimits,
  HOST_LIMITS_FILE,
  ratesFromModelPricing,
  managedSettingsDir,
  loadManagedModelPricing,
  effectiveRates,
  checkRatesStaleness,
  cmdCostReport,
  cmdCostAppend,
  cmdCostClear,
  cmdModelsCheck,
  METRICS_DIR,
  TOKENS_FILE,
  DEFAULT_RATES,
  RATES_VERIFIED_AT,
};

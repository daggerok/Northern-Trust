/// <reference types="bun" />
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  runOrder,
  CONTROL_NAMES,
  DIVIDEND_SCHEDULE_CAP,
  HOLDINGS_HEADERS,
  BOND_SHEET_HEADERS,
  HOLDINGS_GUARD_RELAX,
  holdingTickerFor,
  holdingsWeightCount,
  nportHoldingsSheet,
  nportIsFresh,
  nportTickers,
  parseNportFiling,
  parseSecCompanyNames,
  parseSecFundTickers,
  annualizedToTotal,
  chartUrl,
  compareHoldingRows,
  configureFetchForTests,
  decodeDividendFrequency,
  deriveCatalogMetrics,
  emptyMetrics,
  ensureMetricsContract,
  fetchWithRetry,
  fractionToPercent,
  indexRowFromMeta,
  withYieldBasis,
  yieldBasisFromKind,
  indicatedYield,
  inferDistributionFrequency,
  holdingsGuard,
  installSystemCa,
  isCertError,
  isoToEpoch,
  labelToIsoDate,
  navTotalReturnDays,
  northernTrustAllCsvUrl,
  northernTrustCikFor,
  northernTrustDistributionsCsvUrl,
  northernTrustEtfChartsJsonUrl,
  northernTrustFundPageUrl,
  northernTrustHoldingsCsvUrl,
  northernTrustPricingJsonUrl,
  numberOrNull,
  paceRequests,
  parseAumRange,
  parseChart,
  parseCsv,
  parseNorthernTrustCatalog,
  parseNorthernTrustDistributionsCsv,
  parseNorthernTrustFacts,
  parseNorthernTrustHoldings,
  parseUsListings,
  parseNorthernTrustPricing,
  parseRange,
  priceReturns,
  readConfig,
  reinvestmentCoverageStart,
  resolveControls,
  runUpdater,
  runtimeControls,
  setApiRootForTests,
  toIsoDate,
  totalToAnnualized,
  weightsSum,
  weightsAsPercent,
  cleanHoldingTicker,
  lastCompletedQuarterEnd,
  CLOSED_FUNDS,
  closedFund,
  cliFlags, CLI_FLAGS_HELP,
} from './update-data';

// ---------------------------------------------------------------------------
// Shared setup: every test starts from the same state and leaves nothing behind
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch;
// the seven 52-week keys withRange52w puts into every index row in front of returnsBasis and performanceAsOf (range-52w block)
const RANGE_KEYS = ['week52Low', 'week52High', 'range52w', 'range52wClose', 'range52wAsOf', 'range52wSince', 'range52wBasis'];
// the swing block puts its keys after the range keys, in front of returnsBasis and performanceAsOf
const SWING_KEYS = ['pctFrom52wHigh', 'athPrice', 'athDate', 'athBasis', 'pctFromAth', 'volatility1y', 'sigmaFromMean60d', 'high60d', 'low60d'];
const DIVIDEND_KEYS = ['dividendRate', 'dividendGrowth', 'dividendGrowth3y', 'dividendGrowth5y', 'dividendStreak', 'dividendCut10y', 'paymentsPerYear', 'payFrequency'];
// the benchmark block puts its 32 keys after the dividend ones
const BENCHMARK_KEYS = ['perf1y', 'perf3y', 'perf5y', 'perf10y', 'perfSi', 'maxDrawdown1y', 'maxDrawdown3y', 'maxDrawdown5y', 'maxDrawdown10y',
  'vsSpy1y', 'vsSpy3y', 'vsSpy5y', 'vsSpy10y', 'beta1ySpy', 'corr1ySpy', 'upCapture3ySpy', 'downCapture3ySpy', 'relStrength3mSpy', 'stressReturnSpy', 'stressBasisSpy',
  'vsQqq1y', 'vsQqq3y', 'vsQqq5y', 'vsQqq10y', 'beta1yQqq', 'corr1yQqq', 'upCapture3yQqq', 'downCapture3yQqq', 'relStrength3mQqq', 'stressReturnQqq', 'stressBasisQqq', 'benchmarkAsOf'];
const withRangeKeys = (keys: string[]): string[] => keys.flatMap((key) => (key === 'returnsBasis' ? [...RANGE_KEYS, ...SWING_KEYS, ...DIVIDEND_KEYS, ...BENCHMARK_KEYS, key] : [key]));
const rangeless = (metrics: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(metrics).filter(([key]) => !RANGE_KEYS.includes(key) && !SWING_KEYS.includes(key) && !DIVIDEND_KEYS.includes(key) && !BENCHMARK_KEYS.includes(key)));
const emptyIndexMetrics = (): Record<string, unknown> => ({ ...emptyMetrics(), ...Object.fromEntries([...RANGE_KEYS, ...SWING_KEYS, ...DIVIDEND_KEYS, ...BENCHMARK_KEYS].map((key) => [key, null])) });
// test doubles implement only the call signature, not fetch's extra members (preconnect)
const asFetch = (stub: unknown) => stub as typeof fetch;
const realLog = console.log;
const realNow = Date.now;
const realTz = process.env.TZ;

beforeEach(() => {
  process.env.TZ = 'UTC';
  console.log = () => {};
  configureFetchForTests({ timeoutMs: 45_000, sleepMs: 0, lanes: 1, deadlineMs: 25 * 60_000 });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.log = realLog;
  Date.now = realNow;
  if (realTz === undefined) delete process.env.TZ;
  else process.env.TZ = realTz;
  process.exitCode = 0;
  configureFetchForTests({ timeoutMs: 45_000, sleepMs: 0, lanes: 1, deadlineMs: 25 * 60_000 });
});

const read = (path: string) => readFileSync(new URL(`../${path}`, pathToFileURL(__filename).href), 'utf8');
const configFile = (): Record<string, string> => JSON.parse(read('scripts/update-data.config.json'));
const escapeAttr = (value: unknown): string => JSON.stringify(value).replace(/"/g, '&#34;');

// ---------------------------------------------------------------------------
// Fixtures (tiny, inline; shapes captured from the live provider 2026-09-27)
// ---------------------------------------------------------------------------

const GRID_KEYS = ['1-mo', 'qtd', 'ytd', '1-yr', '3-yr', '5-yr', '7-yr', '10-yr', 'since-inception'];
const grid = (dateKey: string, date: string, values: string[]) => ({
  [dateKey]: date,
  ...Object.fromEntries(GRID_KEYS.map((key, index) => [key, values[index]])),
});

// QLC: seasoned equity fund; GUNR: two asset-class tags; TXCA: days old, every
// performance cell "--"; TEST: synthetic edge row (no page path, minimal pricing).
const CATALOG_DOCUMENT = {
  fundList: [
    {
      ticker: 'QLC',
      assetClassTags: { equity: 'Equity' },
      investmentObjectiveTags: { 'capital-appreciation': 'Capital Appreciation' },
      pagePath: '/us/en/individual/funds/qlc',
      pricing: {
        'fund-name': 'Northern Trust US Quality Large Cap ETF',
        'closing-market-price': '$92.01',
        'as-of-date': '09/25/2026',
        'inception-date': '09/23/2015',
        'gross-expense-ratio': '0.26%',
        'net-expense-ratio': '0.25%',
      },
      'monthly-performance-nav': grid('month-end-as-of-date', '08/31/2026', ['2.01%', '2.61%', '14.50%', '24.89%', '23.97%', '14.34%', '17.19%', '14.73%', '14.31%']),
      'monthly-performance-market': grid('month-end-as-of-date', '08/31/2026', ['1.99%', '2.64%', '14.38%', '24.91%', '23.95%', '14.32%', '17.18%', '14.74%', '14.31%']),
      'quarterly-performance-nav': grid('quarter-end-as-of-date', '06/30/2026', ['.09%', '15.37%', '11.58%', '27.77%', '23.68%', '15.05%', '16.53%', '14.91%', '14.28%']),
    },
    {
      ticker: 'GUNR',
      assetClassTags: { 'real-assets': 'Real Assets', equity: 'Equity' },
      investmentObjectiveTags: { 'risk-management': 'Risk Management' },
      pagePath: '/us/en/individual/funds/gunr',
      pricing: { 'fund-name': 'Northern Trust Global Upstream Natural Resources ETF', 'inception-date': '09/16/2011' },
    },
    {
      ticker: 'TXCA',
      assetClassTags: { 'fixed-income': 'Fixed Income' },
      investmentObjectiveTags: {},
      pagePath: '/us/en/individual/funds/txca',
      pricing: { 'fund-name': 'Northern Trust California Tax-Exempt Bond ETF', 'inception-date': '09/22/2026', 'net-expense-ratio': '0.06%' },
      'monthly-performance-nav': grid('month-end-as-of-date', '--', GRID_KEYS.map(() => '--')),
    },
    { ticker: 'TEST', assetClassTags: {}, investmentObjectiveTags: {}, pricing: { 'fund-name': 'Synthetic Edge Fund' } },
  ],
};
const CATALOG_PAGE = `<html><body><div data-content="${escapeAttr({ title: 'FEATURED' })}"></div><div data-content="${escapeAttr(CATALOG_DOCUMENT)}"></div></body></html>`;

const FACTS_CSV = `Data as of 09/25/2026
Fund Facts
Inception,"09/23/2015"
Primary Exchange,"CBOE"
TICKER,"QLC"
Related Index,"NTUQVM"
CUSIP,"33939L746"
Shares Outstanding,""
Shares Outstanding,"12,275,001"
Gross Expense Ratio,".26"%
Net Expense Ratio,".25"%
No. of Holdings,"162.00"
Total Net Assets,$1129188730.60
SEC Subsidized Yield (as of 09/25/2026),".95"%
SEC Unsubsidized Yield (as of 09/25/2026),".94"%
Distribution Yield,".97"%
12-Month Dividend Yield,".95"%
Premium/Discount,".0208"
NAV Price,$91.99
Pricing
Market Price,$92.01
Month-End Performance (as of 08/31/2026),1 Month,QTD,YTD,1 Year,3 Year,5 Year,7 Year,10 Year,Since Inception
"Market Price","1.99","2.64","14.38","24.91","23.95","14.32","17.18","14.74","14.31"
"NAV","2.01","2.61","14.50","24.89","23.97","14.34","17.19","14.73","14.31"
Quarter-End Performance (as of 06/30/2026),1 Month,QTD,YTD,1 Year,3 Year,5 Year,7 Year,10 Year,Since Inception
"Market Price","-.05","15.27","11.44","27.49","23.66","15.01","16.54","14.90","14.27"
"NAV",".09","15.37","11.58","27.77","23.68","15.05","16.53","14.91","14.28"
Sector (%)
"Information Technology","36.20"`;

const ETFCHARTS = { Ticker: 'QLC', AsOfDate: '09/25/2026', FundName: 'Northern Trust US Quality Large Cap ETF', AssetType: 'Equity' };

const HOLDINGS_HEADER = 'Date,CUSIP,ISIN,SEDOL,Name,Ticker,Market Value-Local,Market Value-Base,Fund Weight %,Shares Held,Coupon,Maturity,Sector Type,Country';
const EQUITY_HOLDINGS_CSV = `${HOLDINGS_HEADER}
09/25/2026,67066G104,US67066G1040,2379504,NVIDIA CORP COMMON STOCK USD 0.001,NVDA,89170033.16,89170033.16,98.1140,396188,.000,,Information Technology,United States
09/25/2026,46625H100,US46625H1005,2190385,JPMORGAN CHASE &#38; CO COMMON STOCK USD 1,JPM,21522898.28,21522898.28,1.8860,62738,.000,,Financials,United States`;
const BOND_HOLDINGS_CSV = `${HOLDINGS_HEADER}
09/25/2026,USD_CCASH,,,CASH,,22393826.03,22393826.03,2.4820,22393826,.000,,,
09/25/2026,30303M8U9,US30303M8U95,BMWF4N7,META PLATFORMS INC CALLABLE NOTES FIXED 4.75%,,6603714.95,6603714.95,.7319,7130000,4.750,08/15/2034,Industrial,United States`;

// shuffled, with a repeated date and a bogus row
const PRICING_JSON = [
  { TICKER: 'QLC', AS_OF_DATE: '01/02/2020', NET_ASSET_VALUE: '37.03', CLOSING_MARKET_PRICE: '37.00', PREMIUM_DISCOUNT: '-.03' },
  { TICKER: 'QLC', AS_OF_DATE: '01/02/2019', NET_ASSET_VALUE: '30.34', CLOSING_MARKET_PRICE: '30.21', PREMIUM_DISCOUNT: '-.13' },
  { TICKER: 'QLC', AS_OF_DATE: '01/02/2020', NET_ASSET_VALUE: '37.04', CLOSING_MARKET_PRICE: '37.01', PREMIUM_DISCOUNT: '-.02' },
  { TICKER: 'QLC', AS_OF_DATE: 'bogus', NET_ASSET_VALUE: '1', CLOSING_MARKET_PRICE: '1', PREMIUM_DISCOUNT: '0' },
];

// a future ex-date and a zero row never enter the schedule
const DISTRIBUTIONS_CSV = `Ex-Date,Record Date,Payable Date,Income,Short-Term Capital Gains,Long-Term Capital Gains,Return of Capital,Total Distribution
12/18/2026,12/18/2026,12/24/2026,,,,,
09/18/2026,09/18/2026,09/24/2026,.224696,0,0,0,.224696
09/01/2026,09/01/2026,09/08/2026,0,0,0,0,0
06/18/2026,06/18/2026,06/25/2026,.2215,0,0,0,.2215`;

const navPoint = (date: string, nav: number) => ({ date, nav, marketPrice: nav, premiumDiscount: 0 });
const dividend = (exDate: string, amount = 0.067, reinvestNav: number | null = null) => ({
  epoch: isoToEpoch(exDate)!, amount, exDate, payDate: '', recordDate: '', reinvestNav, type: '',
});
const NO_RETURNS = { ytd: null, yr1: null, yr3: null, yr5: null, yr10: null, sinceInception: null };
const derivedReturns = (extra: Record<string, unknown> = {}) => ({
  asOfDate: '2026-09-25', ytd: null, yr1: null, cagr3y: null, cagr5y: null, cagr10y: null, siAnn: null, mo1: null, qtd: null, ...extra,
});

// ---------------------------------------------------------------------------
// controls
// ---------------------------------------------------------------------------

describe('controls', () => {
  test('precedence is file < advanced < nonblank input < env, with brand aliases', () => {
    const merged = resolveControls(
      { CONCURRENCY: 2, TICKERS: 'QLC' },
      { CONCURRENCY: 3, TICKERS: 'SKOR' },
      { CONCURRENCY: '4', TICKERS: '' },
      { CONCURRENCY: '6', NORTHERNTRUST_CONCURRENCY: '5' },
    );
    expect(merged.CONCURRENCY).toBe('5');
    expect(merged.TICKERS).toBe('SKOR');
    expect(resolveControls({ CONCURRENCY: 2 }, { CONCURRENCY: 3 }, { CONCURRENCY: '4' }).CONCURRENCY).toBe('4');
    expect(resolveControls({ CONCURRENCY: 2 }, { CONCURRENCY: 3 }).CONCURRENCY).toBe('3');
    expect(resolveControls({ SKIP_YAHOO: true }, {}, {}, { SKIP_YAHOO: 'false' }).SKIP_YAHOO).toBe('false');
    // blank input inherits, advanced may set empty, an explicitly empty env var clears
    expect(resolveControls({ CONCURRENCY: 2 }, {}, { CONCURRENCY: '' }).CONCURRENCY).toBe('2');
    expect(resolveControls({ TICKERS: 'QLC' }, { TICKERS: '' }, { TICKERS: '' }).TICKERS).toBe('');
    expect(resolveControls({ TICKERS: 'QLC' }, {}, { TICKERS: 'SKOR' }, { TICKERS: '' }).TICKERS).toBe('');
    expect(resolveControls({ TICKERS: 'QLC' }, {}, {}, { TICKERS: undefined }).TICKERS).toBe('QLC');
    // brand and legacy aliases
    expect(resolveControls({}, {}, {}, { NORTHERNTRUST_LIMIT: '7' }).MAX_FETCHES).toBe('7');
    expect(resolveControls({}, {}, {}, { NORTHERNTRUST_LIMIT: '7', MAX_FETCHES: '9' }).MAX_FETCHES).toBe('9');
    expect(resolveControls({}, {}, {}, { HISTORICAL_PAGE_SIZE: '500' }).HISTORY_PAGE_SIZE).toBe('500');
    expect(resolveControls({}, {}, {}, { NORTHERNTRUST_STORE_RAW_DOWNLOADS: 'true' }).STORE_RAW_DOWNLOADS).toBe('true');
    expect(readConfig(resolveControls({ TICKERS: 'QLC' }, {}, {}, { NORTHERNTRUST_TICKERS: '' })).tickers).toEqual([]);
  });

  test('the checked-in config matches CONTROL_NAMES and the scheduled path equals the defaults', async () => {
    const defaults = configFile();
    expect(Object.keys(defaults).sort()).toEqual([...CONTROL_NAMES].sort());
    expect(Object.values(defaults).every((value) => typeof value === 'string')).toBe(true);
    expect(defaults.SEC_UA).toBe('');
    expect(defaults.USE_SYSTEM_CA).toBe('auto');
    expect(resolveControls(defaults, {}, {}, {})).toEqual(defaults);
    const config = readConfig(defaults);
    expect(config).toMatchObject({ tickers: [], maxFetches: 0, concurrency: 2, maxRetries: 2, historyRange: 'max', edgarFallback: true, skipYahoo: false });
    expect(config.aumRange).toBeUndefined();
    expect(config.performanceRanges).toEqual({});
    expect(await runtimeControls({})).toEqual(defaults);
    const overridden = await runtimeControls({ TICKERS: 'QLC SKOR', MAX_RETRIES: '1' });
    expect(readConfig(overridden).tickers).toEqual(['QLC', 'SKOR']);
    expect(readConfig(overridden).maxRetries).toBe(1);
  });

  test('filters and ranges survive the resolver', () => {
    const config = readConfig(resolveControls(configFile(), { AUM: '1B:', TER: ':0.5', PERFORMANCE_1Y: '15:', TOTAL_RETURN_10Y: ':50' }, { TICKERS: 'qlc, skor' }));
    expect(config.aumRange).toEqual({ min: 1e9, max: undefined });
    expect(config.terRange).toEqual({ min: undefined, max: 0.5 });
    expect(config.performanceRanges['1Y']).toEqual({ min: 15, max: undefined });
    expect(config.totalReturnRanges['10Y']).toEqual({ min: undefined, max: 50 });
    expect(config.tickers).toEqual(['QLC', 'SKOR']);
    expect(parseRange(':', 'X')).toBeUndefined();
    expect(parseRange('0.1%:0.5%', 'X')).toEqual({ min: 0.1, max: 0.5 });
    expect(parseAumRange('10M:2B')).toEqual({ min: 10_000_000, max: 2_000_000_000 });
    expect(parseAumRange('large')).toEqual({ min: 10_000_000_000, max: undefined });
  });

  test('invalid values are errors, never silent fallbacks', () => {
    const bad: unknown[] = [
      { UNKNOWN: 1 }, { OUTPUT_DIR: '/tmp' }, { SEC_UA: 'x\nEVIL=yes' }, { TICKERS: 'QLC\r\nEVIL=1' }, { TICKERS: 'a\0b' },
      { CONCURRENCY: 0 }, { MAX_RETRIES: 0 }, { MAX_RETRIES: -1 }, { MAX_RETRIES: '1.5' }, { MAX_FETCHES: 1.5 }, { REQUEST_SLEEP: '-1' },
      { VERBOSE: 'maybe' }, { SKIP_YAHOO: 'sometimes' }, { USE_SYSTEM_CA: 'maybe' },
      { AUM: '5' }, { AUM: 'abc:' }, { AUM: '1B:2B:3B' }, { TER: '2:1' }, { PERFORMANCE_1Y: '10' }, { PERFORMANCE_1Y: '1:2:3' },
      { HISTORY_RANGE: 'garbage' }, { HISTORY_RANGE: '6mo' },
      { CATALOG_URL: 'ftp://example.com' }, { CATALOG_URL: 'http://etfs.ntam.northerntrust.com/x' }, { CATALOG_URL: 'not a url' },
      { TICKERS: ['QLC'] }, { TICKERS: { a: 1 } }, { TICKERS: null }, null, [], 'text',
    ];
    for (const value of bad) expect(() => resolveControls(value)).toThrow();
    expect(() => resolveControls({}, [])).toThrow();
    expect(() => resolveControls({}, { SEC_UA: 'x\rfoo' })).toThrow();
    expect(() => resolveControls({}, {}, { TICKERS: 'x\ny' })).toThrow();
    expect(() => resolveControls({}, {}, {}, { NORTHERNTRUST_SEC_UA: 'x\0bad' })).toThrow();
    expect(() => resolveControls({}, {}, {}, { HISTORY_RANGE: 'garbage' })).toThrow(/HISTORY_RANGE/);
    expect(() => parseRange('15', 'X')).toThrow(/colon is required/);
    expect(() => parseRange('5:1', 'X')).toThrow(/must not exceed/);
    expect(() => parseAumRange('42')).toThrow(/colon is required/);
    expect(resolveControls({}, {}, {}, { HISTORY_RANGE: '5y' }).HISTORY_RANGE).toBe('5y');
    expect(resolveControls({}, {}, {}, { CATALOG_URL: 'http://localhost:8080/funds' }).CATALOG_URL).toBe('http://localhost:8080/funds');
    for (const mode of ['auto', 'true', 'false', 'AUTO', 'True', 'FALSE']) {
      expect(resolveControls(configFile(), {}, {}, { USE_SYSTEM_CA: mode }).USE_SYSTEM_CA).toBe(mode.toLowerCase());
    }
  });
  test('cli flags set their env vars', () => { expect(cliFlags(['-l', '3', '-p', '2']).env).toEqual({ MAX_FETCHES: '3', CONCURRENCY: '2' }); expect(CLI_FLAGS_HELP).toContain('--limit'); expect(CLI_FLAGS_HELP).toContain('for tests'); });
});

// ---------------------------------------------------------------------------
// parsing
// ---------------------------------------------------------------------------

describe('parsing', () => {
  test('catalog: fields the hub reads, "--" cells become null, missing page path falls back', () => {
    const funds = parseNorthernTrustCatalog(CATALOG_PAGE);
    expect(funds.map((fund) => fund.ticker)).toEqual(['GUNR', 'QLC', 'TEST', 'TXCA']);
    const byTicker = (ticker: string) => funds.find((fund) => fund.ticker === ticker)!;
    const qlc = byTicker('QLC');
    expect(qlc).toMatchObject({
      name: 'Northern Trust US Quality Large Cap ETF', category: 'Equity', categoryPath: 'Equity / Capital Appreciation',
      inception: '2015-09-23', ter: 0.25, terGross: 0.26, close: 92.01, asOfDate: '2026-09-25', mo1: 2.01,
      returnsAsOfDate: '2026-08-31', quarterEndAsOfDate: '2026-06-30', source: 'northerntrust',
      fundPage: 'https://etfs.ntam.northerntrust.com/us/en/individual/funds/qlc',
    });
    expect(qlc.returns).toEqual({ ytd: 14.5, yr1: 24.89, yr3: 23.97, yr5: 14.34, yr10: 14.73, sinceInception: 14.31 });
    expect(qlc.marketReturns.ytd).toBe(14.38);
    expect(qlc.quarterEnd.ytd).toBe(11.58);
    expect(byTicker('GUNR').category).toBe('Equity / Real Assets');
    const txca = byTicker('TXCA');
    expect(txca.returns).toEqual(NO_RETURNS);
    expect(txca.returnsAsOfDate).toBeNull();
    expect(txca.mo1).toBeNull();
    expect(txca.nav).toBeNull();
    expect(byTicker('TEST').category).toBe('ETF');
    expect(byTicker('TEST').fundPage).toBe('https://etfs.ntam.northerntrust.com/us/en/individual/funds/test');
    expect(() => parseNorthernTrustCatalog('<html>no funds here</html>')).toThrow(/funds-list JSON not found/);
    for (const ticker of ['TIPA', 'TXCA', 'tipa']) expect(northernTrustCikFor(ticker)).toBe('0000916620');
    for (const ticker of ['QLC', 'GUNR']) expect(northernTrustCikFor(ticker)).toBe('0001491978');
  });

  test('fund facts: official grids, duplicate keys, young fund, N/A and empty download', () => {
    const facts = parseNorthernTrustFacts(FACTS_CSV, ETFCHARTS, 'QLC');
    expect(facts).toMatchObject({
      ticker: 'QLC', cusip: '33939L746', exchange: 'CBOE', assetClass: 'Equity', benchmark: 'NTUQVM', inception: '2015-09-23',
      grossExpense: 0.26, netExpense: 0.25, nav: 91.99, navDate: '2026-09-25', marketPrice: 92.01, premiumDiscount: 0.0208,
      netAssets: 1129188730.6, sharesOutstanding: 12275001, numberOfHoldings: 162, dividendYield: 0.95, secYield: 0.95,
      unsubsidizedSecYield: 0.94, holdings: null,
    });
    expect(facts.monthEnd).toEqual({ ytd: 14.5, yr1: 24.89, yr3: 23.97, yr5: 14.34, yr10: 14.73, sinceInception: 14.31, asOfDate: '2026-08-31', mo1: 2.01, mo3: null });
    expect(facts.monthEndMarket.ytd).toBe(14.38);
    expect(facts.quarterEnd).toMatchObject({ ytd: 11.58, asOfDate: '2026-06-30' });
    expect(parseNorthernTrustFacts(FACTS_CSV.replace('Related Index,"NTUQVM"', 'Related Index,"N/A"'), ETFCHARTS, 'QLC').benchmark).toBe('');
    const monthly = parseNorthernTrustFacts(FACTS_CSV.replace('Total Net Assets,', 'Income Distribution Frequency,"Monthly"\nTotal Net Assets,'), { ...ETFCHARTS, AssetType: 'Fixed Income' }, 'TIPA');
    expect(decodeDividendFrequency(monthly.frequencyCode)).toEqual({ frequency: 'Monthly', paymentsPerYear: 12 });
    const young = parseNorthernTrustFacts(
      'Data as of 09/25/2026\nFund Facts\nInception,"09/22/2026"\nTICKER,"TXCA"\nCUSIP,"66516K855"\nGross Expense Ratio,".06"%\nNet Expense Ratio,".06"%\nSEC Subsidized Yield (as of 09/25/2026),"NA"%\n12-Month Dividend Yield,"NA"%\nNAV Price,$49.46\nPricing\nMarket Price,$49.50',
      null,
      'TXCA',
    );
    expect(young.cusip).toBe('66516K855');
    expect(young.secYield).toBeNull();
    expect(young.dividendYield).toBeNull();
    expect(young.assetClass).toBe('ETF');
    expect(young.monthEnd.asOfDate).toBeNull();
    expect(young.monthEnd.ytd).toBeNull();
    expect(young.quarterEnd.asOfDate).toBeNull();
    expect(() => parseNorthernTrustFacts('', null, 'QLC')).toThrow(/full-data CSV is empty/);
    // a 200 error page or a download without filled facts is a failed source, never an all-null fund
    expect(() => parseNorthernTrustFacts('<html><body>Service unavailable, please try again</body></html>', ETFCHARTS, 'QLC')).toThrow(/no Fund Facts/);
    expect(() => parseNorthernTrustFacts('Data as of 09/25/2026\nFund Facts\nCUSIP,""\nSector (%)\n"Information Technology","36.20"', ETFCHARTS, 'QLC')).toThrow(/no Fund Facts/);
  });

  test('holdings: equity columns, bond columns, canonical order, missing header', () => {
    const equity = parseNorthernTrustHoldings(EQUITY_HOLDINGS_CSV, 'QLC')!;
    expect(equity.headers).toEqual(HOLDINGS_HEADERS);
    expect(equity.headers).not.toContain('Coupon');
    expect(equity).toMatchObject({ asOfDate: '2026-09-25', container: 'holdings.csv' });
    expect(equity.rows[0]).toEqual({
      Name: 'NVIDIA CORP COMMON STOCK USD 0.001', Ticker: 'NVDA', Identifier: '67066G104', Weight: '98.114',
      'Market Value': '89170033.16', 'Shares Held': '396188', 'Asset Category': 'Information Technology',
    });
    expect(equity.rows[1].Name).toBe('JPMORGAN CHASE & CO COMMON STOCK USD 1');
    expect(weightsSum(equity.rows)).toBe(100);
    // fractions near 1 become percent, percent sheets stay, a broken total is left for the guard to reject
    const weights = (values: string[]) => weightsAsPercent(values.map((Weight) => ({ Name: 'X', Weight }))).map((row) => row.Weight);
    expect(weights(['0.6', '0.400006'])).toEqual(['60', '40.0006']);
    expect(weights(['0.55', '0.4'])).toEqual(['55', '40']);
    expect(weights(['60', '40.0006'])).toEqual(['60', '40.0006']);
    expect(weights(['0.004', '0.003'])).toEqual(['0.004', '0.003']);
    expect(holdingsGuard(['Name', 'Weight'], weightsAsPercent([{ Name: 'X', Weight: '0.004' }, { Name: 'Y', Weight: '0.003' }]), 2)).toContain('outside 50..150');
    const bonds = parseNorthernTrustHoldings(BOND_HOLDINGS_CSV, 'SKOR')!;
    expect(bonds.headers).toEqual(BOND_SHEET_HEADERS);
    expect(bonds.rows[0]).toMatchObject({ Name: 'CASH', Ticker: '-', Identifier: 'USD_CCASH' });
    expect(bonds.rows[1]).toMatchObject({ Ticker: '-', Coupon: '4.75', Maturity: 'Aug 15 2034', 'Asset Category': 'Industrial' });
    expect(compareHoldingRows({ Weight: '1', 'Market Value': '2', Name: 'B' }, { Weight: '2', 'Market Value': '1', Name: 'A' })).toBeGreaterThan(0);
    expect(compareHoldingRows({ Weight: '1', 'Market Value': '1', Name: 'A' }, { Weight: '1', 'Market Value': '1', Name: 'B' })).toBeLessThan(0);
    expect(parseNorthernTrustHoldings('Date,CUSIP,Name,Ticker,Market Value-Local,Market Value-Base,Fund Weight %,Shares Held', 'QLC')).toBeNull();
    expect(() => parseNorthernTrustHoldings('Fund Name,Price\nX,1', 'QLC')).toThrow(/header row not found/);
  });

  test('holdings guard: header-only, renamed weight column, broken weights, a bad weight sum and a halved sheet are rejected', () => {
    const headers = ['Name', 'Ticker', 'Weight'];
    const rows = [{ Name: 'A', Ticker: 'A', Weight: '60%' }, { Name: 'B', Ticker: 'B', Weight: '40%' }];
    expect(holdingsGuard(headers, rows, 2)).toBeNull();
    expect(holdingsGuard(headers, [['A', 'A', '60'], ['B', 'B', '40']], null)).toBeNull();
    expect(holdingsGuard([], [], 0)).toBeNull(); // nothing published before: an empty sheet is honest
    expect(holdingsGuard(headers, [], 505)).toContain('no holdings rows');
    expect(holdingsGuard(['Name', 'Ticker', 'Wt'], rows, 2)).toContain('no weight column');
    expect(holdingsGuard(headers, rows.map((row) => ({ ...row, Weight: '6​0' })), 2)).toContain('numeric weight');
    const allocation = [{ Name: 'Cash&Collateral', Ticker: '-', Weight: '100' }, { Name: 'Equities', Ticker: '-', Weight: '476' }];
    expect(holdingsGuard(headers, allocation, 2)).toContain('outside 50..150');
    expect(holdingsGuard(headers, allocation, 2, ['sum'])).toBeNull();
    expect(holdingsGuard(headers, rows, 5)).toContain('less than half');
  });

  test('pricing and distributions: ascending, last duplicate wins, future and zero rows skipped', () => {
    const points = parseNorthernTrustPricing(PRICING_JSON, 'QLC');
    expect(points).toEqual([
      { date: '2019-01-02', nav: 30.34, marketPrice: 30.21, premiumDiscount: -0.13 },
      { date: '2020-01-02', nav: 37.04, marketPrice: 37.01, premiumDiscount: -0.02 },
    ]);
    expect(() => parseNorthernTrustPricing({ AS_OF_DATE: '01/02/2020' }, 'QLC')).toThrow(/not a daily list/);
    const dividends = parseNorthernTrustDistributionsCsv(DISTRIBUTIONS_CSV, 'QLC');
    expect(dividends.map((entry) => entry.exDate)).toEqual(['2026-06-18', '2026-09-18']);
    expect(dividends[0]).toEqual({ epoch: isoToEpoch('2026-06-18')!, amount: 0.2215, exDate: '2026-06-18', payDate: '2026-06-25', recordDate: '2026-06-18', reinvestNav: null, type: '' });
    expect(dividends[1].amount).toBe(0.224696);
    expect(() => parseNorthernTrustDistributionsCsv('Fund Name,Price\nX,1', 'QLC')).toThrow(/header row not found/);
  });
});

describe('parsing 2', () => {
  test('csv and number helpers: quotes, CRLF, BOM, placeholders become null, never 0', () => {
    expect(parseCsv('﻿a,"b,c","d ""e"""\r\n1,2,3\r\n\r\n')).toEqual([['a', 'b,c', 'd "e"'], ['1', '2', '3']]);
    for (const placeholder of ['--', '-', 'N/A', 'NA', '', '  ', null, undefined]) expect(numberOrNull(placeholder)).toBeNull();
    expect(numberOrNull('1,234.5')).toBe(1234.5);
    expect(numberOrNull('0')).toBe(0);
    expect(toIsoDate('09/25/2026')).toBe('2026-09-25');
    expect(toIsoDate('2026-09-25')).toBe('2026-09-25');
    expect(fractionToPercent('0.1')).toBe(10);
    expect(fractionToPercent(null)).toBeNull();
    expect(fractionToPercent('--')).toBeNull();
  });

  test('holdings tickers (NT-1): a bare ticker only for a U.S. listing; local codes, debt, preferreds, futures and cash publish "-"', () => {
    // rows of the live TLTE, GUNR, TILT and BNDC downloads (2026-10-23): `000100` is Yuhan (Korea) and TCL Technology (China),
    // PG and PEP are Procter & Gamble Hygiene (India) and PPB Group (Malaysia), CIN a GDR traded in euros
    const csv = [HOLDINGS_HEADER,
      '10/23/2026,,KR7000100008,6988337,YUHAN CORP COMMON STOCK KRW 1000,000100,70131600.00,52949.49,.0154,828,.000,,Health Care,Korea Republic Of',
      '10/23/2026,Y8549C107,CNE000001GL8,BD5CP28,TCL TECHNOLOGY GROUP CORP COMMON STOCK CNY 1,000100,162082.20,24296.72,.0071,36260,.000,,Information Technology,China',
      '10/23/2026,Y7089A117,INE179A01014,6135995,PROCTER &#38; GAMBLE HYGIENE &#38; HEALTH CARE LTD COMMON,PG,627900.00,6613.39,.0019,92,.000,,Consumer Staples,India',
      '10/23/2026,Y70879104,MYL4065OO008,6681669,PPB GROUP BHD COMMON STOCK MYR 1,PEP,83234.40,20373.12,.0059,9480,.000,,Consumer Staples,Malaysia',
      '10/23/2026,201712205,US2017122050,B11Y0Q2,COMMERCIAL INTERNATIONAL BANK - EGYPT (CIB) GDR,CIN,4000.00,4650.00,.0010,100,.000,,Financials,Germany',
      '10/23/2026,D94523103,DE0007664039,5497168,VOLKSWAGEN AG PREFERENCE EUR 0,VOW3,9000.00,10400.00,.0030,80,.000,,Consumer Discretionary,Germany',
      '10/23/2026,G9001E144,BMG9001E1443,BYZ5W33,LIBERTY LATIN AMERICA LTD CALLABLE PREFERRED STOCK,LILAK,5000.00,5000.00,.0020,700,.000,,Communication Services,United States',
      '10/23/2026,,,,SP500 MIC EMIN FUT EQUITY INDEX 18/DEC/2026 HWAZ6,HWAZ6,0,0,.0000,1,.000,,Cash/and or Derivatives,',
      '10/23/2026,,,,US 10YR NOTE (CBT) BOND 21/DEC/2026 TYZ6 COMDTY,TYZ6,0,0,.0000,1,.000,12/21/2026,,',
      '10/23/2026,G54950103,IE000S9YS762,BNZHB81,LINDE PLC COMMON STOCK EUR 0.001,LIN,5352382.77,5352382.77,.2432,10519,.000,,Materials,United States',
      '10/23/2026,037833100,US0378331005,2046251,APPLE INC COMMON STOCK USD 0.00001,AAPL,114262782.70,114262782.70,5.1919,328601,.000,,Information Technology,United States',
      '10/23/2026,44332N106,US44332N1063,BMFYQK8,H WORLD GROUP LTD ADR USD,HTHT,90000.00,90000.00,.0400,2400,.000,,Consumer Discretionary,China',
    ].join('\n');
    const tickers = new Map(parseNorthernTrustHoldings(csv, 'TLTE')!.rows.map((row) => [row.Name, row.Ticker]));
    expect(Array.from(tickers.values()).filter((ticker) => ticker !== '-').sort()).toEqual(['AAPL', 'HTHT', 'LIN']);
    expect(tickers.get('YUHAN CORP COMMON STOCK KRW 1000')).toBe('-');
    expect(tickers.get('PROCTER & GAMBLE HYGIENE & HEALTH CARE LTD COMMON')).toBe('-');
    // the U.S. sample of the parsing test keeps every ticker; no market value columns (unknown currency) keeps a U.S. one
    expect(parseNorthernTrustHoldings(EQUITY_HOLDINGS_CSV, 'QLC')!.rows.map((row) => row.Ticker)).toEqual(['NVDA', 'JPM']);
    expect(holdingTickerFor({ Ticker: 'MSFT', ISIN: 'US5949181045', Country: 'United States' })).toBe('MSFT');
    expect(holdingTickerFor({ Ticker: 'BHP', ISIN: 'AU000000BHP4', Country: 'Australia' })).toBe('-');
    // Q33: a U.S.-listed foreign issuer keeps its ticker when the Nasdaq Trader directories list it for the same company; the
    // Toronto line of Shopify (CAD) and Telenor's local TEL (TE Connectivity in the U.S.) never get one
    const foreign = [HOLDINGS_HEADER,
      '10/23/2026,N6596X109,NL0009538784,B505PN7,NXP SEMICONDUCTORS NV COMMON STOCK USD 0.2,NXPI,239618.40,239618.40,.1747,1020,.000,,Information Technology,Netherlands',
      '10/23/2026,82509L107,CA82509L1076,BX865C7,SHOPIFY INC COMMON STOCK,SHOP,1400.00,1000.00,.0100,10,.000,,Information Technology,Canada',
      '10/23/2026,R21882106,NO0010063308,4732495,TELENOR ASA COMMON STOCK NOK 6,TEL,1000.00,1000.00,.0100,10,.000,,Communication Services,Norway',
    ].join('\n');
    const listings = parseUsListings(['Symbol|Security Name|Test Issue|ETF\nNXPI|NXP Semiconductors N.V. - Common Stock|N|N\nSHOP|Shopify Inc. - Class A Subordinate Voting Shares|N|N\nFile Creation Time: 1026202614:01|||', 'ACT Symbol|Security Name|Exchange|ETF|Test Issue\nTEL|TE Connectivity plc Ordinary Shares|N|N|N\nFile Creation Time: 1026202614:01||||']);
    expect(parseNorthernTrustHoldings(foreign, 'TLTE', listings)!.rows.map((row) => row.Ticker)).toEqual(['NXPI', '-', '-']);
    expect(parseNorthernTrustHoldings(foreign, 'TLTE')!.rows.map((row) => row.Ticker)).toEqual(['-', '-', '-']);
  });

  test('frequency decoding and download URLs', () => {
    expect(decodeDividendFrequency('MDEC')).toEqual({ frequency: 'Monthly', paymentsPerYear: 12 });
    expect(decodeDividendFrequency('Semi-annually')).toEqual({ frequency: 'Semi-annually', paymentsPerYear: 2 });
    expect(decodeDividendFrequency('DACC')).toEqual({ frequency: 'Daily', paymentsPerYear: null });
    for (const none of ['', null, 'ZZZ', 'N/A']) expect(decodeDividendFrequency(none)).toBeNull();
    const base = 'https://etfs.ntam.northerntrust.com';
    expect(northernTrustFundPageUrl('qlc')).toBe(`${base}/us/en/individual/funds/qlc`);
    expect(northernTrustAllCsvUrl('QLC')).toBe(`${base}/content/dam/ntflexshares/fund/qlc/qlc-all.csv`);
    expect(northernTrustHoldingsCsvUrl('SKOR')).toBe(`${base}/content/dam/ntflexshares/fund/skor/skor-holdings.csv`);
    expect(northernTrustDistributionsCsvUrl('TIPA')).toBe(`${base}/content/dam/ntflexshares/fund/tipa/tipa-distributions.csv`);
    expect(northernTrustPricingJsonUrl('QLC')).toBe(`${base}/content/dam/ntflexshares/fund/qlc/qlc_pricing.json`);
    expect(northernTrustEtfChartsJsonUrl('QLC')).toBe(`${base}/content/dam/ntflexshares/fund/qlc/qlc_etfcharts.json`);
  });

  test('SEC EDGAR fallback (shared nport-reader): ticker map, N-PORT sheet with empty missing numbers, own identifiers, tickers only for U.S. common stock', () => {
    const map = parseSecFundTickers({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [[1491978, 'S000050614', 'C000159758', 'QLC'], [916620, 'S000093510', 'C000261798', 'MUNA']] });
    expect(map.get('QLC')).toEqual({ cik: '0001491978', seriesId: 'S000050614', classId: 'C000159758' });
    const xml = `<edgarSubmission><genInfo><seriesName>Northern Trust US Quality Large Cap ETF</seriesName><seriesId>S000050614</seriesId><repPdDate>2026-07-31</repPdDate></genInfo><fundInfo><netAssets>1129188730.60</netAssets></fundInfo>
<invstOrSecs><invstOrSec><name>NVIDIA CORP</name><cusip>67066G104</cusip><identifiers><isin value="US67066G1040"/></identifiers><balance>396188.00000000</balance><curCd>USD</curCd><valUSD>89170033.16</valUSD><pctVal>7.9</pctVal><assetCat>EC</assetCat></invstOrSec>
<invstOrSec><name>WELLS FARGO &amp; CO</name><cusip>949746804</cusip><identifiers><ticker value="WFC"/></identifiers><balance>10</balance><curCd>USD</curCd><valUSD>12000</valUSD><pctVal>0.01</pctVal><assetCat>EP</assetCat></invstOrSec>
<invstOrSec><name>UNITED STATES TREASURY NOTE</name><cusip>91282CJL6</cusip><identifiers><ticker value="T"/></identifiers><balance>1000000</balance><curCd>USD</curCd><valUSD>990000</valUSD><assetCat>DBT</assetCat><debtSec><maturityDt>2028-01-31</maturityDt><annualizedRt>3.5</annualizedRt></debtSec></invstOrSec>
<invstOrSec><name>S&amp;P500 EMINI FUT</name><cusip>000000000</cusip><identifiers><other otherDesc="Bloomberg Identifier" value="BBG01VKPGXL9"/></identifiers><curCd>USD</curCd><valUSD>4913771.74</valUSD><pctVal>0.005</pctVal><assetCat>DE</assetCat><derivativeInfo><futrDeriv derivCat="FUT"><descRefInstrmnt><otherRefInst><identifiers><cusip value="78462F103"/><ticker value="SPY"/></identifiers></otherRefInst></descRefInstrmnt></futrDeriv></derivativeInfo></invstOrSec></invstOrSecs></edgarSubmission>`;
    const filing = parseNportFiling(xml);
    expect([filing.seriesId, filing.repPdDate, filing.netAssets, filing.positions.length]).toEqual(['S000050614', '2026-07-31', 1_129_188_730.6, 4]);
    const sheet = nportHoldingsSheet(filing, nportTickers(filing.positions, parseSecCompanyNames({ 0: { ticker: 'NVDA', title: 'NVIDIA CORP' }, 1: { ticker: 'T', title: 'AT&T INC.' } })));
    expect(sheet.headers).toEqual(BOND_SHEET_HEADERS);
    expect(sheet.rows[0]).toEqual({ Name: 'NVIDIA CORP', Ticker: 'NVDA', Identifier: '67066G104', Weight: '7.9', 'Market Value': '89170033.16', 'Shares Held': '396188', 'Asset Category': 'EC', Coupon: '', Maturity: '' });
    // the preferred keeps no ticker (SEC files it under the common's WFC), the Treasury note no "T" and an empty weight (never 0),
    // the future its own id (not SPY's)
    expect(sheet.rows.slice(1).map((row) => [row.Name, row.Ticker, row.Identifier, row.Weight, row.Coupon, row.Maturity])).toEqual([
      ['WELLS FARGO & CO', '-', '949746804', '0.01', '', ''],
      ['S&P500 EMINI FUT', '-', 'BBG01VKPGXL9', '0.005', '', ''],
      ['UNITED STATES TREASURY NOTE', '-', '91282CJL6', '', '3.5', 'Jan 31 2028'],
    ]);
    expect(nportHoldingsSheet({ ...filing, positions: filing.positions.slice(0, 1) }, ['NVDA']).headers).toEqual(HOLDINGS_HEADERS);
  });
});

describe('parsing 3', () => {
  test('N-PORT freshness: a report replaces published holdings only when strictly newer; nothing published accepts any report', () => {
    expect(nportIsFresh('2026-07-31', '2026-10-23', 162)).toBe(false); // the daily CSV is newer than any N-PORT report
    expect(nportIsFresh('2026-10-23', '2026-10-23', 162)).toBe(false);
    expect(nportIsFresh('2026-07-31', '2026-04-30', 162)).toBe(true);
    expect(nportIsFresh('', '2026-04-30', 162)).toBe(false);
    expect(nportIsFresh('2026-07-31', null, 0)).toBe(true);
    expect(nportIsFresh('2026-07-31', null, 162)).toBe(false); // published rows without a date cannot be compared: keep them
  });

  test('dates: U.S., ISO and month-name dates are the same calendar day in every time zone', () => {
    for (const tz of ['Asia/Tokyo', 'America/Los_Angeles', 'UTC']) {
      process.env.TZ = tz;
      expect(['09/25/2026', '9/25/2026', '2026-09-25', '2026-09-25T00:00:00Z', 'Sep 25 2026', 'September 25, 2026'].map((raw) => toIsoDate(raw))).toEqual(Array(6).fill('2026-09-25'));
      expect(toIsoDate('not a date')).toBe('not a date');
      expect(labelToIsoDate('Aug 31 2026')).toBe('2026-08-31');
    }
  });

  test('Yahoo chart and holding tickers: null closes skipped, adjclose fallback, class markers kept', () => {
    const start = Date.UTC(2020, 0, 2) / 1000;
    const chart = (closes: (number | null)[], adj: (number | null)[] | null, dividends: Record<string, { date: number; amount: number }> = {}) => ({
      chart: { result: [{
        meta: { fullExchangeName: 'NasdaqGS', navPrice: 706.3 },
        timestamp: closes.map((_, index) => start + index * 86_400),
        indicators: { quote: [{ close: closes, volume: closes.map(() => 1000) }], ...(adj ? { adjclose: [{ adjclose: adj }] } : {}) },
        events: { dividends },
      }] },
    });
    const parsed = parseChart(chart([100, null, 110], [90, null, 99]));
    expect(parsed.days.map((day) => day.close)).toEqual([100, 110]);
    expect(parsed.days.map((day) => day.adjClose)).toEqual([90, 99]);
    expect(parsed.navPrice).toBe(706.3);
    expect(parseChart(chart([100, 101], null)).days.map((day) => day.adjClose)).toEqual([100, 101]);
    const dividends = parseChart(chart([100], [100], {
      2: { date: Date.UTC(2026, 5, 15) / 1000, amount: 0.7 }, 1: { date: Date.UTC(2026, 2, 15) / 1000, amount: 0.65 }, 0: { date: Date.UTC(2025, 11, 15) / 1000, amount: -1 },
    })).dividends;
    expect(dividends.map((entry) => entry.amount)).toEqual([0.65, 0.7]);
    expect(() => parseChart({ chart: { result: [] } })).toThrow(/empty result/);
    expect(cleanHoldingTicker('brk-b')).toBe('BRK-B');
    expect(cleanHoldingTicker('N/A')).toBe('');
  });
});

// ---------------------------------------------------------------------------
// Mocked provider + temp feed (shared by metrics, pipeline and network)
// ---------------------------------------------------------------------------

type MockFund = { ticker: string; young?: boolean };
const MOCK_FUNDS: MockFund[] = ['AAA', 'BBB', 'CCC'].map((ticker) => ({ ticker }));

function mockCatalogPage(funds: MockFund[]): string {
  const fundList = funds.map((fund) => {
    const entry = structuredClone(CATALOG_DOCUMENT.fundList[0]) as Record<string, any>;
    entry.ticker = fund.ticker;
    entry.pagePath = `/us/en/individual/funds/${fund.ticker.toLowerCase()}`;
    entry.pricing['fund-name'] = `Northern Trust ${fund.ticker} ETF`;
    if (fund.young) {
      for (const block of ['monthly-performance-nav', 'monthly-performance-market', 'quarterly-performance-nav']) {
        for (const key of Object.keys(entry[block])) if (!/as-of-date/.test(key)) entry[block][key] = '--';
      }
    }
    return entry;
  });
  return `<html><body><div data-content="${escapeAttr({ fundList })}"></div></body></html>`;
}

function mockFacts(fund: MockFund): string {
  let text = FACTS_CSV.replace('TICKER,"QLC"', `TICKER,"${fund.ticker}"`).replace('CUSIP,"33939L746"', `CUSIP,"33939${fund.ticker}"`);
  if (fund.young) text = text.split('\n').map((line) => (/^"(NAV|Market Price)"/.test(line) ? line.replace(/"[-\d.]+"/g, '"--"') : line)).join('\n');
  return text;
}

function mockPricing(fund: MockFund): unknown[] {
  const rows: unknown[] = [];
  const add = (date: string, nav: number) => rows.push({ TICKER: fund.ticker, AS_OF_DATE: date, NET_ASSET_VALUE: String(nav), CLOSING_MARKET_PRICE: String(nav + 0.01), PREMIUM_DISCOUNT: '0.01' });
  if (!fund.young) for (const [i, year] of Array.from([2019, 2020, 2021, 2022, 2023, 2024, 2025].entries())) add(`01/02/${year}`, 30 + i * 3);
  for (let day = 10; day <= 25; day++) add(`09/${String(day).padStart(2, '0')}/2026`, 90 + (day - 10) * 0.1);
  return rows;
}

type MockOptions = { delayMs?: number; failAll?: string[]; failPricing?: string[]; failDistributions?: Record<string, number>; emptyPricing?: string[]; funds?: MockFund[]; yahoo?: boolean; adjclose?: number[]; onRequest?: () => void };

// the swing block's daily chart (period1=0): 300 closes rising 0.1 a day from 2025-01-02
const SWING_CHART_URL = /query1\.finance\.yahoo\.com\/v8\/finance\/chart\/[^?]+\?period1=0&period2=\d+&interval=1d&includePrePost=false/;
const swingChart = () => ({ chart: { result: [{ meta: { dataGranularity: '1d', firstTradeDate: Date.UTC(2025, 0, 2) / 1000 }, events: { dividends: { [Date.UTC(2025, 9, 20) / 1000]: { amount: 0.25, date: Date.UTC(2025, 9, 20) / 1000 } } }, timestamp: Array.from({ length: 300 }, (_, i) => Date.UTC(2025, 0, 2) / 1000 + i * 86_400), indicators: { quote: [{ close: Array.from({ length: 300 }, (_, i) => Math.round((40 + i / 10) * 100) / 100) }], adjclose: [{ adjclose: Array.from({ length: 300 }, (_, i) => Math.round((40 + i / 10) * 100) / 100) }] } }] } });

function installMockFetch(options: MockOptions = {}): { urls: string[]; peak: () => number } {
  const urls: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const funds = options.funds ?? MOCK_FUNDS;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    urls.push(url);
    options.onRequest?.();
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      const ok = (body: string, type = 'text/plain') => new Response(body, { status: 200, headers: { 'content-type': type } });
      if (/\/individual\/funds$/.test(url)) return ok(mockCatalogPage(funds), 'text/html');
      const match = /\/fund\/([a-z]+)\/\1([-_])([a-z]+)\.(csv|json)$/.exec(url);
      const fund = match ? funds.find((item) => item.ticker.toLowerCase() === match[1]) : undefined;
      if (match && fund) {
        const kind = match[3];
        if (kind === 'all') return options.failAll?.includes(fund.ticker) ? new Response('boom', { status: 500 }) : ok(mockFacts(fund));
        if (kind === 'etfcharts') return ok(JSON.stringify({ ...ETFCHARTS, Ticker: fund.ticker, FundName: `Northern Trust ${fund.ticker} ETF` }), 'application/json');
        if (kind === 'holdings') return ok(EQUITY_HOLDINGS_CSV);
        if (kind === 'pricing') {
          if (options.failPricing?.includes(fund.ticker)) return new Response('boom', { status: 500 });
          return ok(JSON.stringify(options.emptyPricing?.includes(fund.ticker) ? [] : mockPricing(fund)), 'application/json');
        }
        if (kind === 'distributions') {
          const status = options.failDistributions?.[fund.ticker];
          return status ? new Response('boom', { status }) : ok(DISTRIBUTIONS_CSV);
        }
      }
      if (SWING_CHART_URL.test(url)) return ok(JSON.stringify(swingChart()), 'application/json');
      if (/query1\.finance\.yahoo\.com/.test(url) && options.yahoo) {
        return ok(JSON.stringify({ chart: { result: [{ meta: { exchangeName: 'PCX', regularMarketPrice: 50 }, timestamp: [1780000000, 1780086400], indicators: { quote: [{ close: [50, 51], volume: [1, 2] }], adjclose: [{ adjclose: options.adjclose ?? [50, 51] }] } }] } }), 'application/json');
      }
      return new Response('not found', { status: 404 });
    } finally {
      inFlight -= 1;
    }
  }) as typeof fetch;
  return { urls, peak: () => peak };
}

// REQUEST_SLEEP and CONCURRENCY are set explicitly: nothing leaks in from the environment
const pipelineControls = (extra: Record<string, string> = {}) =>
  readConfig(resolveControls({}, {}, {}, { REQUEST_SLEEP: '0', CONCURRENCY: '1', SKIP_YAHOO: 'true', EDGAR_FALLBACK: 'false', ...extra }));

async function withTempFeed<T>(run: (root: URL) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'nt-feed-'));
  setApiRootForTests(pathToFileURL(`${dir}/`));
  try {
    return await run(pathToFileURL(`${dir}/`));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const readJson = async (root: URL, path: string) => JSON.parse(await Bun.file(new URL(path, root)).text());
const readIndex = async (root: URL): Promise<{ funds: Record<string, any>[]; counts: Record<string, number> }> => readJson(root, 'index.json');
const readText = (root: URL, path: string) => Bun.file(new URL(path, root)).text();

function snapshot(dir: string): Record<string, { mtime: number; text: string }> {
  const out: Record<string, { mtime: number; text: string }> = {};
  const walk = (path: string): void => {
    for (const name of readdirSync(path).sort()) {
      const full = join(path, name);
      if (statSync(full).isDirectory()) walk(full);
      else out[full] = { mtime: statSync(full).mtimeMs, text: readFileSync(full, 'utf8') };
    }
  };
  walk(dir);
  return out;
}

// ---------------------------------------------------------------------------
// metrics
// ---------------------------------------------------------------------------

describe('metrics', () => {
  test('young funds: horizons the fund is too young for stay null, never invented', () => {
    const day = (date: string, adjClose: number) => ({ date, close: adjClose, adjClose, volume: 1 });
    const now = new Date(Date.UTC(2026, 7, 21));
    const young = priceReturns([day('2026-08-20', 10)], now);
    expect(young.asOfDate).toBe('2026-08-20');
    expect([young.ytd, young.yr1, young.cagr3y, young.siAnn]).toEqual([null, null, null, null]);
    expect(priceReturns([], now).asOfDate).toBe('');
    const sinceInception = (first: string, last: string, value: number) => priceReturns([day(first, 100), day(last, value)], new Date('2026-09-26T00:00:00Z')).siAnn;
    expect(sinceInception('2025-11-25', '2026-09-25', 110)).toBeNull();
    expect(sinceInception('2024-09-25', '2026-09-25', 121)).toBeCloseTo(10, 1);
    expect(annualizedToTotal(null, 3)).toBeNull();
    expect(annualizedToTotal(10, 0)).toBeNull();
    expect(totalToAnnualized('n/a' as any, 5)).toBeNull();
    expect(totalToAnnualized(annualizedToTotal(12.5, 5), 5)).toBeCloseTo(12.5, 1);
    expect(indicatedYield(null, 4, 10)).toBeNull();
    expect(indicatedYield(0.5, 4, 0)).toBeNull();
    expect(indicatedYield(0.65, 12, 41.72)).toBe(18.7);
  });

  test('derived returns: anchors, reinvestment coverage and quarter ends', () => {
    const days = [
      { date: '2015-01-02', close: 100, adjClose: 100, volume: 1 },
      { date: '2022-01-03', close: 200, adjClose: 195, volume: 1 },
      { date: '2023-01-03', close: 220, adjClose: 214, volume: 1 },
      { date: '2026-01-02', close: 300, adjClose: 290, volume: 1 },
      { date: '2026-07-01', close: 322, adjClose: 312, volume: 1 },
      { date: '2026-08-21', close: 340, adjClose: 330, volume: 1 },
    ];
    const now = new Date(Date.UTC(2026, 7, 21));
    const returns = priceReturns(days, now);
    expect(returns.asOfDate).toBe('2026-08-21');
    expect(returns.ytd).toBeCloseTo(54.21, 2);
    expect(returns.cagr3y).toBeCloseTo(15.53, 2);
    expect(returns.mo1).toBeCloseTo(5.77, 2);
    const covered = priceReturns(days, now, '2026-06-29');
    expect([covered.siAnn, covered.ytd, covered.yr1, covered.cagr3y]).toEqual([null, null, null, null]);
    expect(covered.qtd).toBeCloseTo(((330 - 312) / 312) * 100, 2);
    expect(priceReturns(days, now, '2015-01-02')).toEqual(returns);
    const iso = (date: Date) => date.toISOString().slice(0, 10);
    expect(iso(lastCompletedQuarterEnd(new Date(Date.UTC(2026, 7, 21))))).toBe('2026-06-30');
    expect(iso(lastCompletedQuarterEnd(new Date(Date.UTC(2026, 0, 15))))).toBe('2025-12-31');

    const points = [navPoint('2025-12-10', 100.06), navPoint('2026-09-18', 100.11)];
    expect(DIVIDEND_SCHEDULE_CAP).toBe(12);
    expect(reinvestmentCoverageStart(points, [dividend('2026-05-01')])).toBe('2025-12-10');
    const weekly = ['07-06', '07-10', '07-17', '07-24', '07-31', '08-07', '08-14', '08-21', '08-28', '09-04', '09-11', '09-18'].map((md) => dividend(`2026-${md}`));
    expect(reinvestmentCoverageStart(points, weekly)).toBe('2026-06-29');
    expect(reinvestmentCoverageStart([], weekly)).toBeNull();
    const monthly = Array.from({ length: 12 }, (_, i) => dividend(`2026-${String(i + 1).padStart(2, '0')}-01`));
    expect(reinvestmentCoverageStart([navPoint('2026-06-15', 50), points[1]], monthly)).toBe('2026-06-15');

    const reinvested = navTotalReturnDays([navPoint('2026-08-29', 56.3), navPoint('2026-09-01', 55.9), navPoint('2026-09-17', 56.4101)], [dividend('2026-09-01', 0.37421, 55.9)]);
    const factor = 1 + 0.37421 / 55.9;
    expect(reinvested[0].adjClose).toBe(56.3);
    expect(reinvested[1].adjClose).toBeCloseTo(55.9 * factor, 6);
    expect(reinvested[2].adjClose).toBeCloseTo(56.4101 * factor, 6);
    const exNav = navTotalReturnDays([navPoint('2026-09-01', 50), navPoint('2026-09-02', 51)], [dividend('2026-08-01', 1), dividend('2026-09-01', 0.5)]);
    expect(exNav[0].adjClose).toBeCloseTo(50.5, 6);
    expect(navTotalReturnDays([], [dividend('2026-09-01')])).toEqual([]);

    expect(inferDistributionFrequency([0, 1, 2, 3].map((i) => ({ epoch: Date.UTC(2026, i * 3, 15) / 1000, amount: 1 }))).frequency).toBe('Quarterly');
    expect(inferDistributionFrequency(Array.from({ length: 6 }, (_, i) => ({ epoch: Date.UTC(2026, i, 15) / 1000, amount: 1 })))).toEqual({ frequency: 'Monthly', paymentsPerYear: 12 });
    expect(inferDistributionFrequency([])).toEqual({ frequency: 'None', paymentsPerYear: null });
  });

  test('returnsBasis and performanceAsOf travel together; null, never 0', () => {
    const keys = ['ytd', 'tr1y', 'tr3y', 'tr5y', 'tr10y', 'cagr3y', 'cagr5y', 'cagr10y', 'siAnn', 'dividendYield', 'dividendYieldText', 'dividendYieldBasis', 'secYield', 'secYieldText', 'returnsBasis', 'performanceAsOf'];
    expect(Object.keys(emptyMetrics())).toEqual(keys);
    expect(Object.values(emptyMetrics()).includes(0)).toBe(false);
    expect(emptyMetrics().returnsBasis).toBeTruthy();

    const official = deriveCatalogMetrics(
      { ytd: 15.97, yr1: 18.34, yr3: 20.15, yr5: 17.42, yr10: 16.88, sinceInception: 19.44 },
      derivedReturns({ asOfDate: '2026-08-21', ytd: 13.79, yr1: 54.21, cagr3y: 18.99, siAnn: 10, mo1: 1, qtd: 2 }),
      0.44, null, null, null, 706.32, null, '2026-08-31',
    );
    expect(official).toMatchObject({ ytd: 15.97, tr1y: 18.34, cagr3y: 20.15, dividendYield: 0.44, secYield: null, performanceAsOf: '2026-08-31' });
    expect(official.tr3y).toBe(annualizedToTotal(20.15, 3));
    expect(official.returnsBasis).toContain('official Northern Trust NAV total returns');
    expect(Object.keys(official).slice(-2)).toEqual(['returnsBasis', 'performanceAsOf']);

    const filled = deriveCatalogMetrics({ ...NO_RETURNS, ytd: 1, yr1: 2 }, derivedReturns({ ytd: 9, yr1: 9, cagr3y: 5 }), null, null, null, null, null, null, '2026-08-31');
    expect(filled.cagr3y).toBe(5);
    expect(filled.returnsBasis).toContain('missing figure filled');
    expect(filled.performanceAsOf).toBe('2026-08-31');

    // official returns without a table date: never fall back to the NAV date
    expect(deriveCatalogMetrics({ ...NO_RETURNS, ytd: 1 }, derivedReturns(), null, null, null, null, null).performanceAsOf).toBeNull();
    // no return figure at all: no date either
    const none = deriveCatalogMetrics(NO_RETURNS, derivedReturns({ mo1: 0.5, qtd: 0.4 }), null, null, null, null, null);
    expect(none.performanceAsOf).toBeNull();
    expect(none.returnsBasis).toBeTruthy();
    expect(none.ytd).toBeNull();

    const derived = deriveCatalogMetrics(NO_RETURNS, derivedReturns({ ytd: 13.79, yr1: 54.21, cagr3y: 18.99 }), null, null, 0.65, 12, 41.72);
    expect(derived).toMatchObject({ ytd: 13.79, tr1y: 54.21, cagr5y: null, dividendYield: 18.7, dividendYieldText: '18.70%', performanceAsOf: '2026-09-25' });
    expect(derived.returnsBasis).toContain('not official NAV returns');

    const cumulative = deriveCatalogMetrics(
      { ytd: 5.36, yr1: 9.05, yr3: 9.51, yr5: 10.02, yr10: null, sinceInception: 11.25 },
      derivedReturns({ ytd: 3.7, yr1: 9, cagr3y: 9.4 }), 8.42, 7.59, 0.37421, 12, 56.24,
      { yr1: 9.05, yr3: 31.33, yr5: 61.17, yr10: null, sinceInception: 95.24 },
    );
    expect([cumulative.tr3y, cumulative.tr5y, cumulative.tr10y, cumulative.secYield, cumulative.secYieldText]).toEqual([31.33, 61.17, null, 7.59, '7.59%']);

    const backfilled = ensureMetricsContract({ metrics: { ytd: 1, returnsBasis: 'official Northern Trust NAV total returns (x)', secYield: 2 }, returns: { monthEnd: { asOfDate: 'Aug 31 2026' } } }).metrics as Record<string, unknown>;
    expect(backfilled.performanceAsOf).toBe('2026-08-31');
    expect(Object.keys(backfilled)).toEqual(['ytd', 'secYield', 'returnsBasis', 'performanceAsOf']);
    const unknown = ensureMetricsContract({ metrics: { returnsBasis: '-' } }).metrics as Record<string, unknown>;
    expect(unknown.returnsBasis).not.toBe('-');
    expect(unknown.performanceAsOf).toBeNull();
    const noReturns = ensureMetricsContract({ metrics: { returnsBasis: 'derived from the daily NAV history (old text)', performanceAsOf: '2026-09-25' } }, '2026-09-25').metrics as Record<string, unknown>;
    expect(noReturns.performanceAsOf).toBeNull();
    expect(labelToIsoDate('Feb 30 2026')).toBeNull();
  });
});

describe('metrics 2', () => {
  test('dividendYieldBasis: a code per yield source, null exactly when the yield is null', () => {
    const basis = (published: number | null, latest: number | null, retained: any = null) =>
      deriveCatalogMetrics(NO_RETURNS, derivedReturns(), published, null, latest, 12, 41.72, null, null, retained);
    // official CSV yield
    expect(basis(0.95, null, 'official-trailing-12m')).toMatchObject({ dividendYield: 0.95, dividendYieldBasis: 'official-trailing-12m' });
    // no published yield: indicated from the latest distribution
    expect(basis(null, 0.65)).toMatchObject({ dividendYield: 18.7, dividendYieldBasis: 'indicated' });
    // a retained indicated yield keeps its code, never the official one
    expect(basis(18.7, null, 'indicated').dividendYieldBasis).toBe('indicated');
    // published yield without a known code: provider-published, definition unknown
    expect(basis(1.2, null).dividendYieldBasis).toBe('official-other');
    // no yield: null code
    expect(basis(null, null)).toMatchObject({ dividendYield: null, dividendYieldBasis: null });
    expect(basis(null, null, 'official-trailing-12m').dividendYieldBasis).toBeNull();
    // stored kind text -> code
    expect(yieldBasisFromKind('12-month dividend yield (official Northern Trust full-data CSV), as of Sep 25 2026')).toBe('official-trailing-12m');
    expect(yieldBasisFromKind('indicated (latest distribution x payments per year / market price)')).toBe('indicated');
    expect(yieldBasisFromKind('not published: no distributions yet')).toBeNull();
    // legacy metrics without a code get one from the kind, or null with a null yield
    const meta = { yields: { dividendYieldKind: 'indicated (latest distribution x payments per year / market price)' } };
    expect(withYieldBasis({ dividendYield: 3 }, meta).dividendYieldBasis).toBe('indicated');
    expect(withYieldBasis({ dividendYield: null, dividendYieldBasis: 'indicated' }).dividendYieldBasis).toBeNull();
    expect(withYieldBasis({ dividendYield: 3, dividendYieldBasis: 'bogus' }).dividendYieldBasis).toBe('official-other');
  });

  test('every index row has the same metrics key set; TER is net with gross beside it; dates stay honest', async () => {
    installMockFetch({ funds: [{ ticker: 'AAA' }, { ticker: 'BBB' }, { ticker: 'CCC', young: true }] });
    await withTempFeed(async (root) => {
      await runUpdater(pipelineControls());
      const { funds } = await readIndex(root);
      expect(funds.map((fund) => fund.ticker)).toEqual(['AAA', 'BBB', 'CCC']);
      for (const fund of funds) {
        expect(Object.keys(fund.metrics)).toEqual(withRangeKeys(Object.keys(emptyMetrics())));
        expect(Object.values(fund.metrics).includes(0)).toBe(false);
        expect(fund.metrics.returnsBasis).toBeTruthy();
      }
      const [seasoned, , young] = funds;
      // the mock CSV publishes a 12-month yield for every fund: official code, never null next to a yield
      for (const fund of funds) expect([fund.metrics.dividendYield !== null, fund.metrics.dividendYieldBasis]).toEqual([true, 'official-trailing-12m']);
      expect([seasoned.terValue, seasoned.terGrossValue, seasoned.ter]).toEqual([0.25, 0.26, '0.25%']);
      const meta = await readJson(root, 'funds/AAA/meta.json');
      expect(meta.expenseRatio).toMatchObject({ value: 0.25, gross: 0.26, net: 0.25 });
      // official month-end table keeps its own date, the later price-return date is reported separately
      expect(seasoned.returns.monthEnd).toMatchObject({ asOfDate: 'Aug 31 2026', priceReturnsAsOf: 'Sep 25 2026' });
      expect(seasoned.metrics.performanceAsOf).toBe('2026-08-31');
      expect(seasoned.metrics.ytd).toBe(14.5);
      // a fund too young for any return: null figures, no performanceAsOf
      expect(young.metrics.ytd).toBeNull();
      expect(young.metrics.tr1y).toBeNull();
      expect(young.metrics.performanceAsOf).toBeNull();
      expect(young.returns.monthEnd.priceReturnsAsOf).toBe('Sep 25 2026');
    });
  });

  test('a fund younger than a horizon publishes no return for it, official or derived, in the metrics and both tables (anniversary inclusive)', async () => {
    const run = async (inception: string) => {
      installMockFetch({ funds: [{ ticker: 'AAA' }] });
      const mocked = globalThis.fetch;
      globalThis.fetch = asFetch(async (input: unknown, init?: RequestInit) => {
        const response = await mocked(input as string, init);
        return String(input).endsWith('/aaa/aaa-all.csv') ? new Response((await response.text()).replace('Inception,"09/23/2015"', `Inception,"${inception}"`)) : response;
      });
      return withTempFeed(async (root) => {
        await runUpdater(pipelineControls());
        return (await readIndex(root)).funds[0];
      });
    };
    // started 2026-01-15: as of the 2026-08-31 month end only YTD; the daily NAV history (since 2019 in the mock) fills nothing
    const young = await run('01/15/2026');
    expect([young.metrics.ytd, young.metrics.tr1y, young.metrics.cagr3y, young.metrics.tr3y, young.metrics.siAnn, young.metrics.performanceAsOf]).toEqual([14.5, null, null, null, null, '2026-08-31']);
    expect([young.returns.monthEnd.ytd, young.returns.monthEnd.yr1, young.returns.monthEnd.yr3, young.returns.monthEnd.sinceInception]).toEqual([14.5, null, null, null]);
    expect([young.returns.quarterEnd.ytd, young.returns.quarterEnd.yr1, young.returns.quarterEnd.sinceInception]).toEqual([11.58, null, null]);
    // one year old on the month end itself: 1-year and since inception stay, 3 years do not
    const oneYear = await run('08/31/2025');
    expect([oneYear.metrics.tr1y, oneYear.metrics.siAnn, oneYear.metrics.cagr3y, oneYear.returns.monthEnd.yr1, oneYear.returns.monthEnd.yr3]).toEqual([24.89, 14.31, null, 24.89, null]);
  });
});

// ---------------------------------------------------------------------------
// pipeline (mocked fetch, temporary api root, no network)
// ---------------------------------------------------------------------------

describe('pipeline', () => {
  test('a one-ticker run keeps every published row', async () => {
    installMockFetch();
    await withTempFeed(async (root) => {
      await runUpdater(pipelineControls());
      expect((await readIndex(root)).funds.length).toBe(3);
      const mock = installMockFetch();
      await runUpdater(pipelineControls({ TICKERS: 'CCC', SKIP_YAHOO: 'false' }));
      const index = await readIndex(root);
      expect(index.funds.map((fund) => fund.ticker)).toEqual(['AAA', 'BBB', 'CCC']);
      expect(index.counts.funds).toBe(3);
      for (const fund of index.funds) expect(Object.keys(fund.metrics)).toEqual(expect.arrayContaining(RANGE_KEYS));
      // the swing keys from the Yahoo daily closes (period1=0) of the fund the run updated (swing block); the kept ones stay null
      for (const fund of index.funds) expect(Object.keys(fund.metrics).slice(-51, -42)).toEqual(SWING_KEYS);
      for (const fund of index.funds) expect(Object.keys(fund.metrics).slice(-42, -34)).toEqual(DIVIDEND_KEYS);
      // the benchmark keys against SPY and QQQ from the same chart (benchmark block, tap mode)
      for (const fund of index.funds) expect(Object.keys(fund.metrics).slice(-34, -2)).toEqual(BENCHMARK_KEYS);
      // one request per updated fund feeds swing, dividends and benchmark; SPY and QQQ are read once as the benchmarks
      expect(mock.urls.filter((url) => SWING_CHART_URL.test(url)).map((url) => /chart\/([^?]+)/.exec(url)?.[1]).sort()).toEqual(['CCC', 'QQQ', 'SPY']);
      expect([index.funds[2].metrics.athBasis, index.funds[2].metrics.athPrice, index.funds[2].metrics.high60d, index.funds[2].metrics.volatility1y, index.funds[0].metrics.athPrice]).toEqual(['daily closes since 2025-01-02', 69.9, 69.9, expect.any(Number), null]);
      // the dividend keys of the updated fund: 0.25 in the last year, the rest null; the kept funds stay null
      expect(DIVIDEND_KEYS.map((key) => index.funds[2].metrics[key])).toEqual([0.25, null, null, null, null, null, 1, null]);
      expect(DIVIDEND_KEYS.map((key) => index.funds[0].metrics[key])).toEqual(DIVIDEND_KEYS.map(() => null));
      // the mock gives every ticker the same 300 bars, so the fund equals the benchmarks: under a year of calendar history (horizons null), beta and correlation 1
      const updated = index.funds[2].metrics;
      expect([updated.perf1y, updated.vsSpy1y, updated.beta1ySpy, updated.corr1ySpy, updated.relStrength3mQqq, updated.stressReturnSpy, updated.benchmarkAsOf]).toEqual([null, null, 1, 1, 0, null, '2025-10-28']);
      expect(BENCHMARK_KEYS.map((key) => index.funds[0].metrics[key])).toEqual(BENCHMARK_KEYS.map(() => null));
      // ranges.json (price-ranges block, tap mode) from the same chart, no extra request: the 300 mocked daily closes cover 1W to 6M, 1Y and longer are null
      const ranges = await readJson(root, 'ranges.json');
      expect([ranges.windows, ranges.counts, Object.keys(ranges.ranges)]).toEqual([['1W', '1M', '1Q', '6M', '1Y', '2Y', '3Y', '5Y', '10Y'], { symbols: 1 }, ['CCC']]);
      expect(ranges.ranges.CCC).toEqual({ asOf: '2025-10-28', close: 69.9, since: '2025-01-02', low: [69.2, 66.9, 60.7, 51.6, null, null, null, null, null], high: [69.9, 69.9, 69.9, 69.9, null, null, null, null, null] });
      // candles.json (candles block, tap mode) from the same chart: the 300 mocked daily closes rise 0.1 a calendar day from 40 on 2025-01-02 to 69.9 on 2025-10-28 (a Tuesday)
      const candles = await readJson(root, 'candles.json');
      expect([candles.timeframes, candles.counts, Object.keys(candles.candles)]).toEqual([['D', 'W', 'M', 'Q', 'Y'], { symbols: 1 }, ['CCC']]);
      expect(candles.candles.CCC).toEqual({ asOf: '2025-10-28', close: 69.9, since: '2025-01-02', D: [['2025-10-26', 69.7, 69.7, 69.7], ['2025-10-27', 69.8, 69.8, 69.8], ['2025-10-28', 69.9, 69.9, 69.9]], W: [['2025-10-13', 68.4, 69, 69], ['2025-10-20', 69.1, 69.7, 69.7], ['2025-10-27', 69.8, 69.9, 69.9]], M: [['2025-08-01', 61.1, 64.1, 64.1], ['2025-09-01', 64.2, 67.1, 67.1], ['2025-10-01', 67.2, 69.9, 69.9]], Q: [['2025-04-01', 48.9, 57.9, 57.9], ['2025-07-01', 58, 67.1, 67.1], ['2025-10-01', 67.2, 69.9, 69.9]], Y: [null, null, ['2025-01-01', 40, 69.9, 69.9]], ath: [[64.1, '2025-08-31'], [67.1, '2025-09-30']] });
      expect(mock.urls.some((url) => url.includes('/ccc/'))).toBe(true);
      expect(mock.urls.some((url) => url.includes('/aaa/'))).toBe(false);
      expect(readdirSync(fileURLToPath(new URL('funds/', root))).sort()).toEqual(['AAA', 'BBB', 'CCC']);
    });
  });

  test('a second identical run writes nothing: same bytes, same mtimes, no temp files', async () => {
    installMockFetch();
    await withTempFeed(async (root) => {
      await runUpdater(pipelineControls());
      const dir = fileURLToPath(root);
      const first = snapshot(dir);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await runUpdater(pipelineControls());
      expect(snapshot(dir)).toEqual(first);
      expect(Object.keys(first).some((name) => name.endsWith('.tmp'))).toBe(false);
    });
  });

  test('a failed source keeps the fund exactly as published', async () => {
    installMockFetch();
    await withTempFeed(async (root) => {
      await runUpdater(pipelineControls());
      const before = { meta: await readText(root, 'funds/BBB/meta.json'), row: (await readIndex(root)).funds[1] };
      installMockFetch({ failAll: ['BBB'] });
      await runUpdater(pipelineControls({ MAX_RETRIES: '1' }));
      expect(await readText(root, 'funds/BBB/meta.json')).toBe(before.meta);
      expect((await readIndex(root)).funds[1]).toEqual(before.row);

      // pricing or distributions failing (500) keeps the fund; a missing distributions file (404) is an honest none
      const ccc = await readText(root, 'funds/CCC/meta.json');
      for (const failing of [{ failPricing: ['CCC'] }, { failDistributions: { CCC: 500 } }]) {
        installMockFetch(failing);
        await expect(runUpdater(pipelineControls({ TICKERS: 'CCC', MAX_RETRIES: '1' }))).rejects.toThrow(/every examined fund failed/);
        expect(await readText(root, 'funds/CCC/meta.json')).toBe(ccc);
      }
      // a 200 HTML error page instead of the full-data CSV keeps the fund too (no null yields next to fresh holdings)
      installMockFetch();
      const mocked = globalThis.fetch;
      globalThis.fetch = asFetch(async (input: unknown, init?: RequestInit) => (String(input).endsWith('/ccc/ccc-all.csv') ? new Response('<html><body>Error</body></html>') : mocked(input as string, init)));
      await expect(runUpdater(pipelineControls({ TICKERS: 'CCC' }))).rejects.toThrow(/every examined fund failed/);
      expect(await readText(root, 'funds/CCC/meta.json')).toBe(ccc);
      installMockFetch({ failDistributions: { CCC: 404 } });
      await runUpdater(pipelineControls({ TICKERS: 'CCC' }));
      expect((await readJson(root, 'funds/CCC/meta.json')).ticker).toBe('CCC');

      // nothing fresh anywhere: the run fails instead of exiting green and the index stays whole
      globalThis.fetch = asFetch(async () => new Response('', { status: 404 }));
      await expect(runUpdater(pipelineControls())).rejects.toThrow(/every examined fund failed/);
      expect((await readIndex(root)).funds.length).toBe(3);
    });
  });

  test('holdings that fail the guard keep the fund exactly as published and report it failed', async () => {
    installMockFetch();
    await withTempFeed(async (root) => {
      await runUpdater(pipelineControls());
      const dir = fileURLToPath(root);
      const summary = join(dir, 'step-summary.md');
      const feedFiles = () => Object.fromEntries(Object.entries(snapshot(dir)).filter(([name]) => name !== summary));
      const first = feedFiles();
      // the BBB download keeps its header but every weight cell turns into "--"
      const broken = EQUITY_HOLDINGS_CSV.replace(/,(98\.1140|1\.8860),/g, ',--,');
      const good = installMockFetch();
      const mocked = globalThis.fetch;
      globalThis.fetch = asFetch(async (input: unknown, init?: RequestInit) => (String(input).endsWith('/bbb/bbb-holdings.csv') ? new Response(broken) : mocked(input as string, init)));
      process.env.GITHUB_STEP_SUMMARY = summary;
      try {
        await runUpdater(pipelineControls());
        expect(feedFiles()).toEqual(first);
        expect(good.urls.some((url) => url.includes('/bbb/bbb-all.csv'))).toBe(true);
        expect(await Bun.file(summary).text()).toContain('- failed: 1\n');
      } finally {
        delete process.env.GITHUB_STEP_SUMMARY;
      }
    });
  });

  test('a new fund whose holdings fail the guard is reported failed and gets a catalog-only row that the next run does not treat as published', async () => {
    installMockFetch();
    await withTempFeed(async (root) => {
      await runUpdater(pipelineControls());
      const dir = fileURLToPath(root);
      const summary = join(dir, 'step-summary.md');
      const feedFiles = () => Object.fromEntries(Object.entries(snapshot(dir)).filter(([name]) => name !== summary));
      // DDD is new in the catalog (young, no pricing rows) and its download keeps the header but every weight cell turns into "--"
      const broken = EQUITY_HOLDINGS_CSV.replace(/,(98\.1140|1\.8860),/g, ',--,');
      const withNewFund = (holdings: string) => {
        installMockFetch({ funds: [...MOCK_FUNDS, { ticker: 'DDD', young: true }], emptyPricing: ['DDD'] });
        const mocked = globalThis.fetch;
        globalThis.fetch = asFetch(async (input: unknown, init?: RequestInit) => (String(input).endsWith('/ddd/ddd-holdings.csv') ? new Response(holdings) : mocked(input as string, init)));
      };
      const lines: string[] = [];
      console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
      process.env.GITHUB_STEP_SUMMARY = summary;
      try {
        withNewFund(broken);
        await runUpdater(pipelineControls());
        expect(lines.some((line) => /\] DDD\s+failed\b/.test(line))).toBe(true);
        expect(await Bun.file(summary).text()).toContain('- failed: 1\n');
        const index = await readIndex(root);
        expect(index.funds.map((fund) => fund.ticker)).toEqual(['AAA', 'BBB', 'CCC', 'DDD']);
        const row = index.funds.find((fund) => fund.ticker === 'DDD')!;
        expect(row).toMatchObject({ dataFile: null, holdings: 0, history: 0, navValue: null, aumValue: null });
        expect(row.metrics).toEqual(emptyIndexMetrics());
        expect(readdirSync(join(dir, 'funds')).sort()).toEqual(['AAA', 'BBB', 'CCC']);
        // the next run reads the catalog-only row as no published data: still failed, same row, zero diff
        const first = feedFiles();
        withNewFund(broken);
        await runUpdater(pipelineControls());
        expect(feedFiles()).toEqual(first);
        // a one-ticker run of only that fund fails the run (exit code 1 in the CLI) and keeps the row
        withNewFund(broken);
        await expect(runUpdater(pipelineControls({ TICKERS: 'DDD' }))).rejects.toThrow(/every examined fund failed/);
        expect(feedFiles()).toEqual(first);
        // good holdings publish the fund in full
        withNewFund(EQUITY_HOLDINGS_CSV);
        await runUpdater(pipelineControls({ TICKERS: 'DDD' }));
        const published = (await readIndex(root)).funds.find((fund) => fund.ticker === 'DDD')!;
        expect(published.dataFile).toBe('./funds/DDD/meta.json');
        expect(published.holdings).toBeGreaterThan(0);
        // nothing of the catalog-only row is carried over as published data (DDD is young: no returns at all)
        expect((await readJson(root, 'funds/DDD/meta.json')).returns).toBeNull();
      } finally {
        delete process.env.GITHUB_STEP_SUMMARY;
      }
    });
  });
});

describe('pipeline 2', () => {
  test('a new fund that no source answers is reported failed with a catalog-only row and no files', async () => {
    installMockFetch();
    await withTempFeed(async (root) => {
      await runUpdater(pipelineControls());
      const lines: string[] = [];
      console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
      installMockFetch({ funds: [...MOCK_FUNDS, { ticker: 'DDD' }] });
      const mocked = globalThis.fetch;
      globalThis.fetch = asFetch(async (input: unknown, init?: RequestInit) => (String(input).includes('/ddd/') ? new Response('gone', { status: 404 }) : mocked(input as string, init)));
      await runUpdater(pipelineControls());
      expect(lines.some((line) => /\] DDD\s+failed\b/.test(line))).toBe(true);
      const row = (await readIndex(root)).funds.find((fund) => fund.ticker === 'DDD')!;
      expect(row).toMatchObject({ dataFile: null, holdings: 0, history: 0 });
      expect(row.metrics).toEqual(emptyIndexMetrics());
      expect(readdirSync(fileURLToPath(new URL('funds/', root))).sort()).toEqual(['AAA', 'BBB', 'CCC']);
    });
  });

  test('a closed fund is never fetched or reported failed: its files stay as published, its index row says closed, a rerun writes nothing', async () => {
    const entry = { ticker: 'BBB', closed: '2026-10-01', source: 'https://www.sec.gov/Archives/edgar/data/1/notice.htm' };
    expect(() => closedFund([{ ...entry, closed: 'soon' }], 'BBB')).toThrow('CLOSED_FUNDS');
    expect(closedFund([entry], 'bbb')).toEqual(entry);
    installMockFetch();
    await withTempFeed(async (root) => {
      await runUpdater(pipelineControls());
      const dir = fileURLToPath(root);
      const first = snapshot(dir);
      const before = (await readIndex(root)).funds.find((fund) => fund.ticker === 'BBB')!;
      // the BBB holdings would now fail the guard
      const broken = EQUITY_HOLDINGS_CSV.replace(/,(98\.1140|1\.8860),/g, ',--,');
      const mock = installMockFetch();
      const mocked = globalThis.fetch;
      globalThis.fetch = asFetch(async (input: unknown, init?: RequestInit) => (String(input).endsWith('/bbb/bbb-holdings.csv') ? new Response(broken) : mocked(input as string, init)));
      CLOSED_FUNDS.push(entry);
      try {
        await runUpdater(pipelineControls({ TICKERS: 'BBB' }));
        expect(mock.urls.filter((url) => /\/bbb\//.test(url))).toEqual([]);
        expect(process.exitCode).not.toBe(1);
        const closed = snapshot(dir);
        for (const path of Object.keys(first)) if (!path.endsWith('index.json')) expect([path, closed[path]]).toEqual([path, first[path]]);
        const rows = (await readIndex(root)).funds;
        expect(rows.map((row) => row.ticker)).toEqual(['AAA', 'BBB', 'CCC']);
        expect(rows.find((row) => row.ticker === 'BBB')).toEqual({ ...before, status: 'closed', closedDate: '2026-10-01', closedSource: entry.source });
        expect(rows.filter((row) => row.status === 'closed')).toHaveLength(1);
        // a full rerun writes nothing, also when the live catalog no longer lists the closed fund
        await runUpdater(pipelineControls());
        expect(snapshot(dir)).toEqual(closed);
        installMockFetch({ funds: [{ ticker: 'AAA' }, { ticker: 'CCC' }] });
        await runUpdater(pipelineControls());
        expect(snapshot(dir)).toEqual(closed);
      } finally {
        CLOSED_FUNDS.splice(CLOSED_FUNDS.indexOf(entry), 1);
      }
    });
  });

  test('without the Northern Trust catalog the run covers only the published feed, never the mutual funds of the SEC registrants', async () => {
    installMockFetch();
    await withTempFeed(async (root) => {
      await runUpdater(pipelineControls());
      // the SEC fund ticker table lists AAA and a Northern Funds mutual fund class of the same registrant
      const secTable = { fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [[916620, 'S000001', 'C000001', 'AAA'], [916620, 'S000002', 'C000002', 'NOSIX']] };
      // a failed catalog download refreshes the published funds; SKIP_NORTHERNTRUST keeps them as published
      const variants: Array<Record<string, string>> = [{}, { SKIP_NORTHERNTRUST: 'true' }];
      for (const extra of variants) {
        const run = () => runUpdater(pipelineControls({ EDGAR_FALLBACK: 'true', MAX_RETRIES: '1', ...extra }));
        const mock = installMockFetch();
        const mocked = globalThis.fetch;
        globalThis.fetch = asFetch(async (input: unknown, init?: RequestInit) => {
          const url = String(input);
          if (/\/individual\/funds$/.test(url)) return new Response('down', { status: 503 });
          if (url.endsWith('company_tickers_mf.json')) return new Response(JSON.stringify(secTable), { headers: { 'content-type': 'application/json' } });
          return mocked(input as string, init);
        });
        await run();
        expect(mock.urls.some((url) => /nosix/i.test(url))).toBe(false);
        expect((await readIndex(root)).funds.map((fund) => fund.ticker)).toEqual(['AAA', 'BBB', 'CCC']);
        expect(readdirSync(fileURLToPath(new URL('funds/', root))).sort()).toEqual(['AAA', 'BBB', 'CCC']);
      }
    });
  });

  test('an official NAV history is never replaced by the Yahoo schema', async () => {
    installMockFetch();
    await withTempFeed(async (root) => {
      await runUpdater(pipelineControls());
      const headers = (await readJson(root, 'funds/AAA/history/001.json')).headers;
      expect(headers).toContain('NAV');
      installMockFetch({ emptyPricing: ['AAA'], yahoo: true });
      await runUpdater(pipelineControls({ SKIP_YAHOO: 'false', TICKERS: 'AAA' }));
      expect((await readJson(root, 'funds/AAA/history/001.json')).headers).toEqual(headers);
      expect((await readJson(root, 'funds/AAA/meta.json')).history.source).toBe('previous run');
    });
  });

  test('two Yahoo runs on the same source data write zero changes even when the adjusted close jitters across a cent boundary', async () => {
    // Yahoo float32 noise seen live: SPDV 2024-11-12 came back as 31.544998 and 31.545001 a minute apart
    const yahoo = (adjclose: number[]) => installMockFetch({ emptyPricing: ['AAA', 'BBB', 'CCC'], yahoo: true, adjclose });
    const controls = pipelineControls({ SKIP_YAHOO: 'false' });
    await withTempFeed(async (root) => {
      yahoo([49.915001, 50.984999]);
      await runUpdater(controls);
      const dir = fileURLToPath(root);
      const first = snapshot(dir);
      expect((await readJson(root, 'funds/AAA/history/001.json')).rows.map((row: Record<string, string>) => row['Adj Close'])).toEqual(['49.92', '50.98']);
      await new Promise((resolve) => setTimeout(resolve, 20));
      yahoo([49.914998, 50.985002]);
      await runUpdater(controls);
      expect(snapshot(dir)).toEqual(first);
      // a real change beyond the noise is still written
      yahoo([49.9, 50.97]);
      await runUpdater(controls);
      expect((await readJson(root, 'funds/AAA/history/001.json')).rows.map((row: Record<string, string>) => row['Adj Close'])).toEqual(['49.9', '50.97']);
    });
  });
});

describe('pipeline 3', () => {
  test('a lost index row is rebuilt from meta.json; a row without meta has dataFile null and full metrics', async () => {
    installMockFetch();
    await withTempFeed(async (root) => {
      await runUpdater(pipelineControls());
      const index = await readIndex(root);
      // BBB is a legacy row without the code: kept rows get it back from the stored meta kind
      const legacy = index.funds.map((fund) => (fund.ticker === 'BBB' ? { ...fund, metrics: Object.fromEntries(Object.entries(fund.metrics).filter(([key]) => key !== 'dividendYieldBasis')) } : fund));
      const trimmed = { ...index, funds: legacy.filter((fund) => fund.ticker !== 'CCC').concat([{ ticker: 'ZZZ', name: 'Ghost' }]) };
      await writeFile(new URL('index.json', root), JSON.stringify(trimmed), 'utf8');
      // ZZZ is listed by the live catalog but has no published data yet
      installMockFetch({ funds: [...MOCK_FUNDS, { ticker: 'ZZZ' }] });
      await runUpdater(pipelineControls({ TICKERS: 'AAA' }));
      const after = await readIndex(root);
      expect(after.funds.map((fund) => fund.ticker)).toEqual(['AAA', 'BBB', 'CCC', 'ZZZ']);
      const rebuilt = after.funds.find((fund) => fund.ticker === 'CCC')!;
      expect(rebuilt.dataFile).toBe('./funds/CCC/meta.json');
      expect(rebuilt.metrics.ytd).toBe(14.5);
      expect(rebuilt.metrics.dividendYieldBasis).toBe('official-trailing-12m');
      expect(after.funds.find((fund) => fund.ticker === 'BBB')!.metrics.dividendYieldBasis).toBe('official-trailing-12m');
      expect(rebuilt.holdings).toBeGreaterThan(0);
      const ghost = after.funds.find((fund) => fund.ticker === 'ZZZ')!;
      expect(ghost.dataFile).toBeNull();
      expect(Object.keys(ghost.metrics)).toEqual(withRangeKeys(Object.keys(emptyMetrics())));
      expect(ghost.metrics.returnsBasis).toBeTruthy();
      expect(ghost.metrics.dividendYieldBasis).toBeNull();
      // the offline rebuild equals the row the updater wrote (the 52-week keys are added later, from the history pages)
      const written = after.funds[0];
      const again = indexRowFromMeta(await readJson(root, 'funds/AAA/meta.json'));
      expect(again.metrics).toEqual(rangeless(written.metrics));
      for (const key of ['ticker', 'name', 'cusip', 'ter', 'terValue', 'terGrossValue', 'navValue', 'aumValue', 'holdings', 'history', 'dataFile', 'asOfDate', 'inceptionDate']) {
        expect(again[key]).toEqual(written[key]);
      }
    });
  });

  test('MAX_FETCHES batches resume with a wrapping cursor that a different filter set ignores', async () => {
    installMockFetch();
    await withTempFeed(async (root) => {
      const cursors: string[] = [];
      for (let run = 0; run < 4; run++) {
        await runUpdater(pipelineControls({ MAX_FETCHES: '1' }));
        cursors.push((await readJson(root, 'update-state.json')).cursor);
      }
      expect(cursors).toEqual(['AAA', 'BBB', 'CCC', 'AAA']);
      // a TICKERS run never reads, writes or deletes the cursor: update-state.json stays byte-identical
      const stateBefore = readFileSync(new URL('update-state.json', root), 'utf8');
      await runUpdater(pipelineControls({ MAX_FETCHES: '1', TICKERS: 'CCC' }));
      expect(readFileSync(new URL('update-state.json', root), 'utf8')).toBe(stateBefore);
      expect((await readIndex(root)).funds.length).toBe(3);
    });
  });

  test('filters are working: SEC_YIELD out of range fetches no fund data and keeps all rows', async () => {
    await withTempFeed(async (root) => {
      installMockFetch();
      await runUpdater(pipelineControls());
      const mock = installMockFetch();
      await runUpdater(pipelineControls({ SEC_YIELD: '20:' }));
      expect(mock.urls.some((url) => /-all\.csv|_pricing\.json/.test(url))).toBe(false);
      expect((await readIndex(root)).funds.length).toBe(3);
    });
  });

  test('the soft deadline stops taking funds, still writes the full index and resumes where it stopped', async () => {
    // a fake clock that advances 1 s per request: deterministic, no real waiting
    let clock = realNow();
    Date.now = () => clock;
    installMockFetch({ onRequest: () => { clock += 1000; } });
    await withTempFeed(async (root) => {
      await runUpdater(pipelineControls());
      configureFetchForTests({ deadlineMs: 3000 });
      await runUpdater(pipelineControls());
      const state = await readJson(root, 'update-state.json');
      expect(state.partial).toBe(true);
      expect(state.cursor).not.toBeNull();
      expect(state.cursor).not.toBe('CCC');
      expect((await readIndex(root)).funds.length).toBe(3);
      configureFetchForTests({ deadlineMs: 25 * 60_000 });
      await runUpdater(pipelineControls());
      expect(await readJson(root, 'update-state.json')).toMatchObject({ partial: false, cursor: null });
    });
  });

  test('SKIP_NORTHERNTRUST keeps a published fund exactly as published and the run passes', async () => {
    installMockFetch();
    await withTempFeed(async (root) => {
      await runUpdater(pipelineControls());
      const dir = fileURLToPath(root);
      const first = snapshot(dir);
      // the published meta carries fields the index row lacks: they must survive the skip run
      const meta = await readJson(root, 'funds/BBB/meta.json');
      expect(meta.distributions.rows.length).toBeGreaterThan(0);
      expect(meta.expenseRatio.net).not.toBeNull();
      const mock = installMockFetch({ yahoo: true });
      // Yahoo stays on and EDGAR off, as in the reported MUNA run: no fresh source, so nothing may change
      await runUpdater(pipelineControls({ SKIP_NORTHERNTRUST: 'true', SKIP_YAHOO: 'false', TICKERS: 'BBB' }));
      expect(snapshot(dir)).toEqual(first);
      expect(mock.urls).toEqual([]);
    });
  });
});

describe('pipeline 4', () => {
  test('a HISTORY_RANGE run after a full Yahoo run keeps the older history and writes nothing (Q25)', async () => {
    const start = Date.UTC(2024, 0, 2) / 1000;
    let shape: "full" | "short" | "lone" = "full";
    const yahoo = (): void => {
      installMockFetch({ funds: [{ ticker: 'AAA' }], emptyPricing: ['AAA'] });
      const mocked = globalThis.fetch;
      globalThis.fetch = asFetch(async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input));
        if (!url.hostname.includes('yahoo')) return mocked(input as string, init);
        const all = Array.from({ length: 500 }, (_, day) => start + day * 86_400);
        // a window answers only its last days
        let timestamp = Number(url.searchParams.get('period1')) > 0 ? all.slice(-200) : all;
        if (shape === 'short') timestamp = all.slice(-2);
        if (shape === 'lone') timestamp = [start + 600 * 86_400];
        const close = timestamp.map((epoch) => 50 + ((epoch - start) / 86_400) * 0.01);
        return Response.json({ chart: { result: [{ meta: { exchangeName: 'PCX', regularMarketPrice: 55 }, timestamp, indicators: { quote: [{ close, volume: close.map(() => 100) }], adjclose: [{ adjclose: close }] } }] } });
      });
    };
    await withTempFeed(async (root) => {
      yahoo();
      await runUpdater(pipelineControls({ SKIP_YAHOO: 'false' }));
      const dir = fileURLToPath(root);
      const first = snapshot(dir);
      expect((await readJson(root, 'funds/AAA/meta.json')).history.totalRows).toBe(500);
      yahoo();
      await runUpdater(pipelineControls({ SKIP_YAHOO: 'false', HISTORY_RANGE: '1y' }));
      expect(snapshot(dir)).toEqual(first);
      // a truncated `max` answer (Yahoo served 2 bars for some funds on 2026-10-29) never shrinks the history either:
      // one that joins the published days keeps them all, one that does not join keeps the fund as published
      shape = 'short';
      yahoo();
      await runUpdater(pipelineControls({ SKIP_YAHOO: 'false' }));
      expect(snapshot(dir)).toEqual(first);
      shape = 'lone';
      yahoo();
      await runUpdater(pipelineControls({ SKIP_YAHOO: 'false' }));
      expect((await readJson(root, 'funds/AAA/meta.json')).history.totalRows).toBe(500);
    });
  });

  test('a relaxed guard still keeps numeric published weights from an all-dash sheet (Q24)', async () => {
    installMockFetch();
    await withTempFeed(async (root) => {
      await runUpdater(pipelineControls());
      const dir = fileURLToPath(root);
      const first = snapshot(dir);
      const broken = EQUITY_HOLDINGS_CSV.replace(/,(98\.1140|1\.8860),/g, ',--,');
      installMockFetch();
      const mocked = globalThis.fetch;
      globalThis.fetch = asFetch(async (input: unknown, init?: RequestInit) => (String(input).endsWith('/bbb/bbb-holdings.csv') ? new Response(broken) : mocked(input as string, init)));
      const lines: string[] = [];
      console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
      HOLDINGS_GUARD_RELAX.BBB = ['numeric', 'sum'];
      try {
        await runUpdater(pipelineControls());
      } finally {
        delete HOLDINGS_GUARD_RELAX.BBB;
      }
      expect(snapshot(dir)).toEqual(first);
      expect(lines.some((line) => /\] BBB\s+failed\b.*no row has a numeric weight/.test(line))).toBe(true);
      expect(holdingsWeightCount(['Name', 'Weight'], [['A', '-'], ['B', '2']])).toBe(1);
    });
  });

  test('TICKERS outside the live catalog stops the run before any fund request; a stale catalog-only row is dropped (Q27)', async () => {
    installMockFetch();
    await withTempFeed(async (root) => {
      await runUpdater(pipelineControls());
      const index = await readIndex(root);
      // a catalog-only row of an old mistyped TICKERS entry
      await writeFile(new URL('index.json', root), JSON.stringify({ ...index, funds: [...index.funds, { ticker: 'NOPE', name: 'NOPE', dataFile: null, metrics: emptyMetrics(), holdings: 0, history: 0 }] }), 'utf8');
      const dir = fileURLToPath(root);
      const before = snapshot(dir);
      const mock = installMockFetch();
      await expect(runUpdater(pipelineControls({ TICKERS: 'NOPE' }))).rejects.toThrow('TICKERS: NOPE not in the Northern Trust catalog or published feed; nothing was fetched or written');
      expect(mock.urls.filter((url) => !/\/individual\/funds$/.test(url))).toEqual([]);
      expect(snapshot(dir)).toEqual(before);
      installMockFetch();
      await runUpdater(pipelineControls());
      expect((await readIndex(root)).funds.map((fund) => fund.ticker)).toEqual(['AAA', 'BBB', 'CCC']);
    });
  });

  test('NEW FUNDS announces a fund on its first successful publish, a failed new fund as not published yet (Q28)', async () => {
    installMockFetch({ funds: [{ ticker: 'AAA' }, { ticker: 'BBB' }] });
    await withTempFeed(async (root) => {
      await runUpdater(pipelineControls());
      const summary = join(fileURLToPath(root), 'step-summary.md');
      const lines: string[] = [];
      console.log = (...args: unknown[]) => { const line = args.join(' '); if (/^NEW FUNDS/.test(line)) lines.push(line); };
      const withNewFunds = (dddFails: boolean): void => {
        installMockFetch({ funds: [...MOCK_FUNDS, { ticker: 'DDD' }] });
        const mocked = globalThis.fetch;
        globalThis.fetch = asFetch(async (input: unknown, init?: RequestInit) => (dddFails && String(input).includes('/ddd/') ? new Response('gone', { status: 404 }) : mocked(input as string, init)));
      };
      process.env.GITHUB_STEP_SUMMARY = summary;
      try {
        withNewFunds(true);
        await runUpdater(pipelineControls());
        expect(lines).toEqual(['NEW FUNDS: CCC', 'NEW FUNDS (not published yet): DDD']);
        expect(await Bun.file(summary).text()).toContain('### NEW FUNDS\n\nNEW FUNDS: CCC\nNEW FUNDS (not published yet): DDD\n');
        lines.length = 0;
        withNewFunds(true);
        await runUpdater(pipelineControls());
        expect(lines).toEqual([]);
        withNewFunds(false);
        await runUpdater(pipelineControls());
        expect(lines).toEqual(['NEW FUNDS: DDD']);
      } finally {
        delete process.env.GITHUB_STEP_SUMMARY;
      }
    });
  });

  test('N-PORT fallback: the series path and the name path of a fund SEC does not list yet, only a strictly newer report replaces the sheet', async () => {
    const position = (name: string, cusip: string, ids: string, weight: number, cat: string) => `<invstOrSec><name>${name}</name><cusip>${cusip}</cusip><identifiers>${ids}</identifiers><balance>10</balance><curCd>USD</curCd><valUSD>${weight * 10}</valUSD><pctVal>${weight}</pctVal><assetCat>${cat}</assetCat></invstOrSec>`;
    const nportXml = (seriesId: string, name: string, period: string) => `<edgarSubmission><genInfo><seriesName>${name}</seriesName><seriesId>${seriesId}</seriesId><repPdDate>${period}</repPdDate></genInfo><fundInfo><netAssets>1000</netAssets></fundInfo><invstOrSecs>${position('NVIDIA CORP', '67066G104', '<isin value="US67066G1040"/>', 60, 'EC')}${position('WELLS FARGO &amp; CO', '949746804', '<ticker value="WFC"/>', 40, 'EP')}</invstOrSecs></edgarSubmission>`;
    const accession = (n: number) => `0001752724-26-${String(n).padStart(6, '0')}`;
    // FlexShares Trust files many series per period: BBB (not in SEC's fund ticker table) is the 15th newest filing
    const filings = [{ n: 1, filed: '2026-09-30' }, ...Array.from({ length: 13 }, (_, i) => ({ n: 101 + i, filed: `2026-09-${String(29 - i).padStart(2, '0')}` })), { n: 114, filed: '2026-09-01' }];
    let aaaPeriod = '2026-07-31';
    const sec = (): void => {
      installMockFetch({ funds: [{ ticker: 'AAA' }, { ticker: 'BBB' }] });
      const mocked = globalThis.fetch;
      globalThis.fetch = asFetch(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (/\/(aaa|bbb)-holdings\.csv$/.test(url)) return new Response('gone', { status: 404 });
        if (url.endsWith('company_tickers_mf.json')) return Response.json({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [[1491978, 'S000000001', 'C000000001', 'AAA']] });
        if (url.endsWith('company_tickers.json')) return Response.json({ 0: { ticker: 'NVDA', title: 'NVIDIA CORP' } });
        if (url.includes('browse-edgar') && url.includes('CIK=S000000001')) return new Response(`<feed><entry><content><accession-number>${accession(1)}</accession-number><filing-type>NPORT-P</filing-type><filing-date>2026-09-30</filing-date><filing-href>https://www.sec.gov/Archives/edgar/data/1491978/${accession(1).replace(/-/g, '')}/${accession(1)}-index.htm</filing-href></content></entry></feed>`);
        if (url.endsWith('/submissions/CIK0001491978.json')) return Response.json({ cik: '1491978', filings: { recent: { form: filings.map(() => 'NPORT-P'), accessionNumber: filings.map((f) => accession(f.n)), filingDate: filings.map((f) => f.filed), reportDate: filings.map(() => '2026-07-31') } } });
        const doc = /\/Archives\/edgar\/data\/1491978\/0001752724260+(\d+)\/primary_doc\.xml$/.exec(url);
        if (doc) {
          const n = Number(doc[1]);
          return new Response(n === 1 ? nportXml('S000000001', 'Northern Trust AAA ETF', aaaPeriod) : n === 114 ? nportXml('S000000099', 'Northern Trust BBB ETF', '2026-07-31') : nportXml(`S0000002${n}`, `Northern Trust Other ${n} ETF`, '2026-07-31'));
        }
        return mocked(input as string, init);
      });
    };
    await withTempFeed(async (root) => {
      const controls = pipelineControls({ EDGAR_FALLBACK: 'true' });
      sec();
      await runUpdater(controls);
      const aaa = await readJson(root, 'funds/AAA/meta.json');
      expect(aaa.holdings).toMatchObject({ asOfDate: '2026-07-31', totalRows: 2, source: `SEC EDGAR Form N-PORT-P (accession ${accession(1)}, report period 2026-07-31)` });
      expect(aaa.source.holdingsDownload).toBe(`https://www.sec.gov/Archives/edgar/data/1491978/${accession(1).replace(/-/g, '')}/primary_doc.xml`);
      const sheet = await readJson(root, 'funds/AAA/holdings/001.json');
      expect(sheet.headers).toEqual(HOLDINGS_HEADERS);
      expect(sheet.rows.map((row: Record<string, string>) => [row.Name, row.Ticker, row.Weight])).toEqual([['NVIDIA CORP', 'NVDA', '60'], ['WELLS FARGO & CO', '-', '40']]);
      expect((await readJson(root, 'funds/BBB/meta.json')).holdings.source).toContain(accession(114));
      // the same report again is not newer: nothing changes (the kept sheet keeps its N-PORT source line)
      const dir = fileURLToPath(root);
      const first = snapshot(dir);
      sec();
      await runUpdater(controls);
      expect(snapshot(dir)).toEqual(first);
      aaaPeriod = '2026-10-31';
      sec();
      await runUpdater(controls);
      expect((await readJson(root, 'funds/AAA/meta.json')).holdings.asOfDate).toBe('2026-10-31');
    });
  });
});

// ---------------------------------------------------------------------------
// network
// ---------------------------------------------------------------------------

describe('pipeline 5', () => {
  test('a chart that does not join is asked once more from the last published day minus 10 days: not joined twice keeps the history and updates the fund', async () => {
    const start = Date.UTC(2024, 0, 2) / 1000;
    const urls: string[] = [];
    // every Yahoo history request answers `days` (indexes from the start); the issuer net expense ratio is `net`
    const yahoo = (days: number[], net: string): void => {
      installMockFetch({ funds: [{ ticker: 'AAA' }], emptyPricing: ['AAA'] });
      const mocked = globalThis.fetch;
      globalThis.fetch = asFetch(async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input));
        urls.push(url.href);
        if (!url.hostname.includes('yahoo')) {
          const response = await mocked(input as string, init);
          return /aaa[-_]all\.csv$/.test(url.pathname) ? new Response((await response.text()).replace('Net Expense Ratio,".25"%', `Net Expense Ratio,"${net}"%`), { status: 200 }) : response;
        }
        const timestamp = days.map((day) => start + day * 86_400);
        const close = days.map((day) => 50 + day * 0.01);
        return Response.json({ chart: { result: [{ meta: { exchangeName: 'PCX', regularMarketPrice: 55 }, timestamp, indicators: { quote: [{ close, volume: close.map(() => 100) }], adjclose: [{ adjclose: close }] } }] } });
      });
    };
    await withTempFeed(async (root) => {
      yahoo(Array.from({ length: 500 }, (_, day) => day), '.25');
      await runUpdater(pipelineControls({ SKIP_YAHOO: 'false' }));
      const dir = fileURLToPath(root);
      const published = readFileSync(join(dir, 'funds/AAA/history/001.json'), 'utf8');
      const meta = readFileSync(join(dir, 'funds/AAA/meta.json'), 'utf8');
      // Yahoo answers ONE bar 13 days after the last published day, the retry too: no overlap twice; the issuer net expense ratio changes
      urls.length = 0;
      yahoo([499 + 13], '.20');
      const warned: string[] = [];
      const warn = console.warn;
      console.warn = (...args: unknown[]) => { warned.push(args.join(' ')); };
      process.exitCode = 0;
      try {
        await runUpdater(pipelineControls({ SKIP_YAHOO: 'false' }));
      } finally {
        console.warn = warn;
      }
      expect(process.exitCode ?? 0).toBe(0);
      expect(readFileSync(join(dir, 'funds/AAA/history/001.json'), 'utf8')).toBe(published);
      expect(readFileSync(join(dir, 'funds/AAA/meta.json'), 'utf8')).not.toBe(meta);
      expect(urls.some((url) => url.includes('/v8/finance/chart/AAA?') && url.includes(`period1=${start + 489 * 86_400}&`))).toBe(true); // last published day minus 10 days
      const lines = warned.filter((line) => line.startsWith('[ chart     ] AAA:'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('kept the published history');
    });
  });
});

describe('network', () => {
  test('a hanging request times out, is retried a bounded number of times, then fails', async () => {
    configureFetchForTests({ timeoutMs: 50 });
    let calls = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      const signal = init?.signal;
      if (!signal) { await new Promise((resolve) => setTimeout(resolve, 200)); return new Response('late', { status: 200 }); } // no timeout signal: the request would succeed late
      return new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
    }) as typeof fetch;
    await expect(fetchWithRetry('https://example.test/x', 't', {}, 1)).rejects.toThrow(/network error/);
    expect(calls).toBe(2);
    // a plain 404 is final: one attempt, no retries
    calls = 0;
    globalThis.fetch = asFetch(async () => { calls += 1; return new Response('', { status: 404 }); });
    await expect(fetchWithRetry('https://example.test/x', 't', {}, 5)).rejects.toThrow(/HTTP 404/);
    expect(calls).toBe(1);
  });

  test('pacing reserves lane slots up front: 6 simultaneous requests on 2 lanes wait 0,0,S,S,2S,2S', async () => {
    // fake clock and timer: the requested waits are exact, nothing really sleeps
    const waits: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    Date.now = () => 1_000_000;
    (globalThis as any).setTimeout = (callback: () => void, ms: number) => { waits.push(ms); return realSetTimeout(callback, 0); };
    try {
      configureFetchForTests({ sleepMs: 200, lanes: 2 });
      await Promise.all([0, 1, 2, 3, 4, 5].map(() => paceRequests()));
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(waits.sort((a, b) => a - b)).toEqual([200, 200, 400, 400]);
  });

  test('CONCURRENCY runs funds in parallel: peak in-flight 1 at c=1, N at c=N', async () => {
    for (const [concurrency, expected] of [[1, 1], [3, 3]] as const) {
      const mock = installMockFetch({ delayMs: 15 });
      await withTempFeed(async () => {
        await runUpdater(pipelineControls({ CONCURRENCY: String(concurrency) }));
      });
      expect(mock.peak()).toBe(expected);
    }
  });

  test('HISTORY_RANGE shrinks the Yahoo request: explicit period1/period2, never range=', () => {
    const now = Date.UTC(2026, 8, 25);
    const max = new URL(chartUrl('QLC', { historyRange: 'max' }, now));
    const five = new URL(chartUrl('QLC', { historyRange: '5y' }, now));
    expect(max.searchParams.get('period1')).toBe('0');
    expect(Number(five.searchParams.get('period1'))).toBe(Math.floor(now / 1000 - 5 * 365.25 * 86_400));
    expect(five.searchParams.get('period2')).toBe(String(Math.floor(now / 1000)));
    expect(five.searchParams.has('range')).toBe(false);
  });

  test('USE_SYSTEM_CA: certificate errors restart once, only in auto mode', async () => {
    expect(isCertError({ code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' })).toBe(true);
    expect(isCertError(new Error('fetch failed', { cause: new Error('unable to get local issuer certificate') }))).toBe(true);
    expect(isCertError({ code: 'ECONNRESET' })).toBe(false);
    expect(isCertError(null)).toBe(false);
    let restarts = 0;
    const reexec = (() => { restarts++; return undefined as never; }) as () => never;
    const original = globalThis.fetch;
    installSystemCa('false', reexec, false);
    expect(globalThis.fetch).toBe(original);
    installSystemCa('true', reexec, false);
    expect(restarts).toBe(1);
    globalThis.fetch = original;
    let next: () => Promise<Response> = async () => new Response('ok');
    const stub = (async () => next()) as unknown as typeof fetch;
    globalThis.fetch = stub;
    installSystemCa('auto', reexec, false);
    expect(globalThis.fetch).not.toBe(stub);
    expect(await (await globalThis.fetch('https://example.invalid/')).text()).toBe('ok');
    next = async () => { throw new Error('ECONNRESET'); };
    await expect(globalThis.fetch('https://example.invalid/')).rejects.toThrow('ECONNRESET');
    expect(restarts).toBe(1);
    const realError = console.error;
    console.error = () => {};
    try {
      next = async () => { throw new Error('fetch failed', { cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } }); };
      await globalThis.fetch('https://example.invalid/');
    } finally {
      console.error = realError;
    }
    expect(restarts).toBe(2);
  });
});

describe('runOrder', () => {
  const universe = ['AAA', 'BBB', 'CCC', 'DDD'].map((ticker) => ({ ticker }));
  test('TICKERS narrows the run before the worker pool', () => {
    expect(runOrder(universe, ['DDD', 'BBB'], null).map((fund) => fund.ticker)).toEqual(['BBB', 'DDD']);
  });
  test('an empty TICKERS walks the whole catalog and the cursor rotates it', () => {
    expect(runOrder(universe, [], null).map((fund) => fund.ticker)).toEqual(['AAA', 'BBB', 'CCC', 'DDD']);
    expect(runOrder(universe, [], 'BBB').map((fund) => fund.ticker)).toEqual(['CCC', 'DDD', 'AAA', 'BBB']);
  });
});

# Progress — final product (one app on `main`)

Started 2026-11-19. This file is the checklist for merging the two paper-trading apps
(v1 = `roadmap-v1`, v2 = `roadmap-v2`) into one final product. Tick a line when its
change is merged to `main`. The earlier phase history (Phases 0–8) is in
[archive/progress-phases-0-8.md](archive/progress-phases-0-8.md).

## Where we are going

- One app, built on the v2 code, with v1's Dhan real-money layer, Telegram digests and
  landing page brought over.
- Deployed at `trading.pseo.cloud` from `main`. All other branches are removed at cutover.
- Starts with a fresh database, then 3–6 months of paper trading before any real money.
- Strategies keep running in paper. Only the three worst are removed.

## Why (live data, 2026-11-19)

Both apps were checked against their live databases (v1: 4,066 closed paper trades,
v2: 337). The queries are in `infra/scripts/analysis/` and can be re-run at any time.

| Finding | Evidence |
|---|---|
| A good backtest did not mean a good live result | v1: correlation between backtest ROI and live result = −0.06 (53 cells). v2: 58 cells picked for a strong backtest (about 12 backtest trades each) went from 55% wins in backtest to 17% live |
| Too many combinations tested on too few trades | 1,832 stock × strategy combinations backtested; 110 added to the live roster on 2026-07-27 |
| Swing trades only buy, and the market fell | Median stock: Aug −1.1%, Sep −5.6%, Oct −1.3%. v2 swing: −₹13,740 on 110 closed trades. Nothing checks the market before buying |
| v1 does not charge costs | About ₹174 of charges per intraday trade, about ₹6.9 lakh in total, none of it booked |
| No limit on re-entry | `EMA20_Pullback` traded about 3 times per stock per day: 1,557 trades, −₹6.56 lakh. The rest of v1 made about +₹5.05 lakh before costs |
| Nothing switches a losing cell off | No automatic deactivation in either app |
| Paper fills are not real fills | Entry is booked at an old candle's close; stops are booked at exactly the stop price; the backtest enters at the next bar's open |
| Live results repeat | 22 cells with 20+ trades in each half of the period: correlation 0.84; all 9 positive cells stayed positive |
| Trading with the market works better | v1 intraday: 0.215R per trade with the market (361 trades) vs 0.049R against it (306 trades) |

Positive after costs so far: `MACD_Zero`, `SMC_FVG`, `RVOL_ORB`, `VWAP_MACD_RSI`,
`Inside_Bar`, `PDH_PDL_Breakout`.

## Phase 0 — Safety and baseline

- [x] Back up both databases on work-pc (`~/backups/smart_trading-v{1,2}-pre-final-merge-20261119.sql.gz`)
- [x] Save the analysis queries in `infra/scripts/analysis/`
- [x] New progress tracker (this file); old one archived
- [x] `main` fast-forwarded to `roadmap-v2` and pushed
- [ ] Owner: rotate the Telegram bot token that is committed in `docker-compose.prod.yml` on `roadmap-v1`

## Phase 1 — Truthful fills, and backtest = live

- [x] Live entry booked at the live price when the signal is found, not an old candle close
- [x] Stop-outs booked at the worse of the stop and the live price; targets at the target level
- [x] Backtest: a stop that price gaps through fills at the open, not at the stop
- [x] Exit order reviewed: live checks one price per poll, so a stop and a profit level cannot both be true in the same check; no code change needed. The bar-versus-poll difference that remains is listed under "Not yet verified"
- [x] Cooldown (30 min) and maximum trades per day (2) for each intraday cell, in both scanner and backtest
- [x] Scanner dedupe key includes the strategy
- [x] A trade that cannot be sized inside the risk cap is skipped, not forced to 1 share
- [x] A strategy with too little data is reported (scanner warning, backtest flag) instead of quietly giving no signal
- [x] One shared settings file (`config/trading.json`) for fund size, leverage, risk cap and costs, read by engine and API
- [x] Engine dependencies pinned; database driver named explicitly (a fresh image build would otherwise have broken)
- [ ] Parity test: one day of stored candles gives the same trades in scanner and backtest (not started; needs the scanner's exit decisions pulled into a function that can be replayed)

## Phase 2 — Strategy cleanup and fresh backtest

- [x] Remove `EMA20_Pullback`, `Volume_Profile_POC`, `VWAP_Supertrend`
- [x] Fix `Gap_And_Go` (could not fire live)
- [x] Fix `Fibonacci_Golden_Zone` (did not check trend direction)
- [x] Fix `RSI_Divergence` (fired on every bar while true)
- [x] Fix `BB_Squeeze` (measured the squeeze on the breakout bar)
- [x] Fix `MTF_Alignment` (crashed in backtest)
- [ ] `Bollinger_Mean_Reversion`, `Channel_Oscillation`: measure own target against the 4R override before changing anything (the July measurement said the override helps)
- [x] `docs/strategies.md`: one rule sheet per strategy with its status and evidence
- [ ] Price-jump check on stored history: the backtest tool now flags them (16 of 60 stocks); reviewing and quarantining them is still to do
- [x] Walk-forward folds get warm-up data (one shared implementation)
- [x] Re-run all backtests on latest data with the corrected engine (read-only tool `apps/engine/tools/backtest_all.py`; results in `docs/strategies.md`)
- [x] Cost rule: a trade is skipped when costs are more than 25% of its risk (engine and API)
- [x] Scanner acts on signals from candles completed between polls
- [ ] Fresh roster on a fixed list of liquid stocks

### What the fresh backtest showed (2026-11-19)

With honest fills and costs at ₹10,000 per cell, **every intraday strategy is negative on
average** across the 60 stocks (−0.35R per trade; −0.14R with the cost rule). The best four
are near break-even on the most volatile stocks. Swing, re-run that evening with the rules
live actually uses (see the correction in strategies.md): 14 of 17 strategies are positive
and six are positive in both halves of 5.5 years, on a stock list that flatters them. Detail and limits:
[strategies.md](strategies.md). This is the baseline the 3–6 months of paper trading starts
from; it is not a reason to expect profit.

## Phase 3 — Cell lifecycle and scorecard

- [x] Cell status: `TESTING` → `PROVEN` → `PAUSED`, with the reason stored (API; rules in `config/trading.json`)
- [x] Automatic pause for cells that keep losing; paused cells continue in a test book (`Trade.cellStatusAtEntry`)
- [x] `GET /api/configs/scorecard` and an end-to-end check (`infra/scripts/e2e-smoke.sh`)
- [ ] Portfolio totals split into main book and test book
- [x] Scorecard page (`/scorecard`): status and reason, live result against the backtest, first and second half, net after costs, main and test book totals

## Phase 4 — Market condition ("smart switching")

- [x] Stage A: every trade stamped with the market condition at entry
- [ ] Stage B: rule table (strategy × condition); Portfolio shows "all trades" and "switch-approved" books
- [ ] Stage C: weekly/monthly analyst report that proposes rule changes and new strategies

## Phase 5 — Bring over v1's parts

- [ ] Dhan service and its tables (mode stays `off`)
- [ ] Telegram daily and weekly digests
- [x] Landing page at `/`
- [ ] Dhan fixes: risk-cap settings passed through compose; `off` must not block exits on open positions; token failure alert

## Phase 6 — Cutover

- [x] Final stack on work-pc from `main`, fresh database, served at `trading.pseo.cloud` (2026-11-19, 387 cells in testing)
- [x] Both earlier stacks stopped (their volumes, images and files are kept on work-pc for now)
- [x] Old second-stack folder removed on work-pc. Kept on purpose: both old database volumes, the old images, the dumps in `~/backups`, and `infra/_archive-before-merge-20261119/` (holds the Dhan settings needed for the port)
- [x] Owner: removed the `trading-v2.pseo.cloud` hostname in Cloudflare (2026-11-19)
- [x] Old branch tips tagged `archive/*`, then all branches except `main` deleted (the Dhan code to port is at tag `archive/roadmap-v1`)
- [x] Second local project folder removed; one folder on `main`
- [ ] README rewritten; old docs moved to `docs/archive/`; single `docs/HANDOFF.md`

## Phase 7 — New strategies (each discussed first)

- [ ] Opening-range breakout only in the market's direction
- [ ] Relative-strength long / relative-weakness short against NIFTY
- [ ] EMA20 pullback rebuilt (first pullback after a breakout, once a day)
- [ ] First VWAP reclaim or rejection of the day, with volume
- [ ] Swing: 52-week-high breakout with volume, only when the market is up
- [ ] Swing: relative-strength momentum basket

## After go-live: adding what is still missing (plan of 2026-11-19)

Everything useful from the first app (git tag `archive/roadmap-v1`), the second app and the
July rebuild goes into this one product. Six packages, in this order.

### 1. Telegram digests
- [x] Daily (15:45 IST), weekly and since-the-start (Fridays) digests, after costs, main book and test book reported apart, with the day's status changes
- [x] `GET /api/reports/digest-preview?period=DAILY|WEEKLY|OVERALL` shows what would be sent
- [x] Deployed to work-pc (2026-11-19)

Also done that day, from issues seen on the live app: dashboard prices are fetched six at a
time (61 quotes in about 8 seconds, was about 30) and all AI analysis goes through the AI
router (`apps/engine/ai_client.py`); the direct OpenRouter and Gemini calls are gone.

### 2. Data you can trust
- [x] Candle data checks where candles are written (`apps/engine/data_checks.py`); rows left out are counted and reported
- [x] Price-jump check with a reviewed list (`config/known_price_actions.json`); unreviewed stocks get `Stock.dataFlag`
- [x] Reviewed demergers are scaled out when history is loaded (backtests and scanner)
- [x] Flag shown on the Scorecard
- [x] Whole series replaced when the data source has re-scaled its prices (split or dividend)
- [x] The 27 flagged moves reviewed: 24 real market moves and 2 demergers listed. The last two were confirmed from news reports: KAYNES 2026-05-14 was a real fall after results; TRENT's step is its 1-for-2 bonus issue, which the data source carried back only to 2026-01-01 (listed as kind `bonus` and scaled out). No stock is flagged now

### 3. Honest numbers
- [x] Slippage per share = the larger of one tick (₹0.05) and 5 basis points, in the engine and the API cost rule
- [x] Luck-correction statistics and a trials ledger (`research_stats.py`, `research_trials.py`; the backtest tool writes a per-strategy table). Result: three long-term trend strategies pass the first test, none passes the stricter one
- [x] NIFTY buy-and-hold comparison (`GET /api/engine/benchmark`), shown on the Portfolio page since the first trade
- [x] Portfolio totals split into main book and test book (all Portfolio figures are the main book)

### 4. Market condition and switching
- [x] Stage A: every trade stamped with the market condition at entry (NIFTY regime, the day's direction across the roster, breadth, and whether the trade goes with the market). Nothing is blocked
- [ ] Stage B: rule table and a "switch-approved" book next to "all trades"
- [ ] Stage C: weekly/monthly analyst report

### 5. Real-money layer (Dhan), switched off
- [x] Service, tables and settings ported from the first app. Fixed while porting: exits keep working when entries are off or halted; sizing limits reach the service and default to the paper book's; the token is cached in the database, respects Dhan's two-minute limit and alerts on failure; the list of tradable pairs is no longer in the source code
- [x] Two locks: a cell must be `PROVEN` and switched on by the owner (`POST /api/configs/:id/live`); `GET /api/dhan/status`
- [x] The switch and the real-money status shown on the Scorecard page
- [x] Runbook and "what live can and cannot do" rewritten for this product (`docs/real-money-trading.md`, `docs/live-capabilities.md`)
- [x] Deployed to work-pc with the mode `off` (2026-11-19; log shows `DhanService mode=off`)

### 6. Finish and retire
- [x] Manual close needs a price (the live quote, or one typed in; never the entry price); planned stop shown in the journal; journal lists all trades
- [x] README rewritten; plain-language user guide (`docs/user-guide.md`); documents from the two earlier apps moved to `docs/archive/old-apps/`
- [x] July rebuild: useful pieces in; the left-out code, tests and decision documents copied to `docs/archive/july-rebuild/`
- [x] Replay test (backtest against the scanner on the same candles): entries now identical; it found and fixed three one-sided rules (late-day entries, stale next-morning signals, the cost rule's inputs)
- [x] Full backtest re-run on the corrected engine (`2026.11.19-parity2`); `docs/strategies.md` refreshed. Correction: the morning's swing figures used a time-stop that live does not have; with live rules 14 of 17 swing strategies are positive, six in both halves. Intraday unchanged: all negative after costs
- [x] Phone menu: below 1200px the links fold into a menu opened by one button; the desktop bar fits from 1200px up
- [x] Luck check shown on the Backtesting page: stored per run (`LuckCheckRun`), refreshed by the scheduler after each daily fetch, and on demand from the page
- [x] Owner's decision (2026-11-19): `~/workspace/stock-trading` stays as it is. It is not used by the product; a full copy of its history is also in `~/backups/stock-trading-2026-11-19.bundle`

## Not yet verified

- Whether the 2% risk-cap setting is correct on work-pc today. (From the next deploy a wrong value stops the service at start-up instead of silently disabling the cap.)
- Live polls every 100 seconds, so a stop can be noticed after price has moved past it; the backtest books the stop level. Size of this gap is not measured yet.
- The scanner's database read for entry limits and a real scanner-to-API rejection have not been exercised against a running stack.
- The market-direction result covers about 940 trades; 1,485 had no 15-minute data.

## Owner's changes, 2026-11-19 (evening)

- [x] Intraday risk per trade is 2% of the ₹50,000 a trade may hold (₹1,000), not 2% of the ₹10,000 fund. Swing unchanged (₹200). A cell is now paused when ₹5,000 is left of its ₹10,000 fund (this replaces "lost 15% in the last 20 trades"); the average-R pause rule is unchanged. Backtest and live use the same rule; engine `2026.11.19-risk5x`. Real-money orders keep their separate ₹200 limit
- [x] Portfolio: profit factor shows "—" until there is a losing trade; flat trades are counted and named
- [x] Validate: the engine's real reason is shown (it was replaced by "internal server error")
- [x] Fresh start (owner's decision): all 390 cells and all 10 trades of the first day deleted; the roster is now 100 cells chosen from the backtest on engine `2026.11.19-risk5x` (rule and list in `infra/scripts/seed-starting-roster.sql`): 7 intraday, 93 swing. Paper trading restarts on 2026-11-20 with every cell at ₹10,000

## Owner's changes, 2026-11-23

- [x] Auto-select runs in the background with a status the page follows (it timed out at the public address's 120-second limit while the run carried on unseen)
- [x] One live rule everywhere (`apps/engine/selection_rule.py`, thresholds in `config/trading.json`): the roster rule gained three checks (profit factor 1.5, profit at least twice the worst drawdown, total return 10%) after the owner found cells live with a small profit and a large drawdown. Auto-select, the per-strategy result rows and the Set Live warning all use it
- [x] Roster pruned to the cells that meet the three new checks
- [x] Stock lists by measurement (`apps/engine/universe.py`, `tools/universe.py`): a swing list (daily candles) and an intraday list (`Stock.intraday`); the Dashboard opens on the stocks in use
- [x] NIFTY 500 loaded for swing (471 stocks above ₹10 crore a day); intraday list re-chosen by measurement (38 stocks); long-hold strategies need 4 trades; roster rebuilt from the rule: 359 pairs on 187 stocks (4 intraday, 355 swing)
- [x] Scanner reuses daily candles for 30 minutes (a few hundred swing pairs made every pass re-download the same history); Dashboard has three views (intraday list, on the roster, all)
- [x] "Where each strategy works" on the Backtesting page (`strategy_map.py`): broad, some stocks, or nowhere, with a per-stock lookup; the daily luck check stores every cell's backtest

## 2026-11-24

- [x] Dashboard header and AI card fit a phone; the three Dashboard views checked in a browser
- [x] Exchange holidays: on 24 November 2026 (a holiday) the scanner opened four paper trades at the previous day's prices, because it only knew weekdays. It now asks a maintained exchange calendar and also requires a fresh index candle from today (`market_calendar.py`). The navbar shows "HOLIDAY"
- [x] Market-condition switching, stage B: rule table from the backtest (`switch_rules.py`, `SwitchRule`), every new trade stamped (`Trade.switchApproved`), switch-approved book on the Portfolio, rule table on the Backtesting page. Nothing is blocked yet
- [ ] Stage C: a weekly or monthly report on whether the switch-approved book is ahead, and what to change
- [x] Exchange-holiday trades removed (four trades opened on 24 November at the previous day's prices)
- [x] New strategies researched before building: Trend_Pullback rejected (all eight variants lose after costs); momentum basket plausible but unproven. Both written up in `docs/strategies.md`

## Parked by the owner (2026-11-24): no new strategies for now

The owner's decision: stop adding strategies until the ones already paper trading have
proved themselves. There are 28 strategies and 359 pairs on the roster; let the paper
record decide first.

What to come back to, and when:

- **When:** once pairs start reaching Proven on the Scorecard (40 trades, average above
  +0.10R, profit factor 1.3, both halves positive), or after about three months of paper
  trading, whichever comes first. Look at the Scorecard, the switch-approved total on the
  Portfolio and the Friday Telegram summary before deciding.
- **Momentum basket:** the design is ready and the research is in `docs/strategies.md`
  ("Researched, not yet built"). Up to 20 stocks at ₹10,000 each, picked monthly from the 200
  most traded by their rise over the past 12 months, sold when they leave the top 40, with a
  NIFTY 200-day filter shown beside it. It needs its own basket engine; the July rebuild's
  code is in `docs/archive/july-rebuild/`. Its backtest cannot prove it, because the stock
  list is today's index members.
- **Not worth revisiting:** quick swing trades with a small target (delivery costs take
  about 0.09R a trade), and more intraday strategies at ₹10,000 a pair.
- **Still to build when there is data:** the periodic report on whether the switch-approved
  book is ahead of the main book (stage C of market-condition switching).


## Audit of the live paper book, 2026-12-18

Read from the live database after four weeks of paper trading: intraday 23 closed trades,
−₹3,262; swing 17 closed trades, all losses, −₹3,402, with 56 still open at about +₹3,670.
Swing trades have no time limit, so losers close within days and winners stay open for
weeks: the closed list alone looks far worse than the book is.

The owner's decisions that day: protect swing profit and add a time limit for trades that
go nowhere (both measured in the backtest before they are switched on); pause the intraday
pairs; show India VIX and record it on each trade without blocking anything; add an Indexes
page (Indian and global).

- [x] The best price of a swing trade is stored on every pass and recovered from the daily
  candles since entry. It was stored only when the stop moved, so the trailing stop could
  start from a lower price than the trade had reached (ENDURANCE: stored 2,583.6, real high
  3,067.4)
- [x] A swing target is the planned multiple (3R, 4R, 5R) of the price actually paid. It was
  measured from the signal candle's close, which made live targets anything from 2R to 10R.
  Backtest and live use the same rule (`TARGET_FROM_ENTRY`, on)
- [x] Profit protection (stop to entry once ahead) and an exit for trades that go nowhere:
  built, switched off, and measured in nine backtest runs. No version beats leaving the exits
  alone, so both stay off. Table and reading in `docs/strategies.md`, "Swing exit rules
  tested, 2026-12-18"
- [x] Portfolio and the Telegram summaries show the open trades' result and closed and open
  together; each open trade shows its days open; the Test book says why it is empty
- [x] Indexes page (39 rows: India, sectors, United States, Europe, Asia, oil, gold, rupee,
  rates) and India VIX stored on every new trade (`Trade.vixAtEntry`, migration
  `20261218100000_trade_vix_at_entry`)
- [x] Deployed to work-pc on 2026-12-20 (a Sunday): backup
  `~/backups/smart_trading-pre-deploy-20261220.sql.gz`, previous images tagged
  `pre-20261218`, migration applied, engine `2026.12.18-entry-target`
- [x] The five intraday pairs are paused (2026-12-20): IFCI CPR_Breakout, COFORGE Inside_Bar,
  ATGL and ZEEL VWAP_MACD_RSI, KALYANKJIL RVOL_ORB. There is no pause button, so the status
  was set in the database. They keep trading into the test book and resume by the usual
  rule (20 new trades averaging above +0.05R)
- [ ] Re-run the roster rule (Auto-select on the Backtesting page): the target change moves
  every swing backtest a little, so a few pairs may enter or leave the roster
- [ ] Monday 21 December, first session on the new version: check that the stored best
  price of open swing trades has caught up, that a new trade's target is its planned
  multiple, and that `vixAtEntry` is filled
- [ ] Review report, about mid February 2027

Found on the way, not fixed:

- The "with or against the market" label is empty on every trade. It needs at least eight
  stocks on 15-minute or 5-minute candles in a scan and only five intraday pairs are on the
  roster, so the day's direction is never worked out.
- Sizes are small by design: a swing trade risks ₹200 and holds ₹1,400 to ₹4,900, and 21 of
  the 56 open trades are one share. The paper book measures; it cannot earn. Money follows
  only pairs that reach Proven.
- A later idea from the owner: an AI agent that supervises the rule system (reviews, pauses,
  vetoes on news) with its own paper book, and real money only after it proves itself.
  Designed and decided the same day; see below.

## AI supervisor agent: design decided, 2026-12-18

The decision and its reasons are in
[decisions/0001-ai-supervisor-agent.md](decisions/0001-ai-supervisor-agent.md). In short: the
agent checks each new entry against the news and writes a weekly review; it can only veto,
propose a pause or nominate a pair, never open a trade; its vetoes are stamped on the trade
and nothing is blocked; real money only after three months and 50 vetoed trades with its
book ahead.

- [x] Weekly written review with pause proposals and nominations (2026-12-20): Fridays at
  16:05 and on request; an Agent page to read it and accept or refuse each proposal; a
  short Telegram note. Code checks every proposal before it is stored. Deployed to work-pc
  on 2026-12-20 (backup `~/backups/smart_trading-pre-agent-20261220.sql.gz`, previous
  images tagged `pre-agent-20261220`, migration `20261220100000_agent_review` applied)
- [x] First real review, asked for by hand the same day: no proposals, which is right, but
  it came from a small model as one block of text and misread the test book. Fixed: the
  agent's instructions now explain the words in the facts and ask for separate paragraphs
  (instructions version `2026-12-20.2`), and the router is asked with `auto` instead of the
  extraction alias. Tried on the same facts, one answer each: `auto` wrote five accurate
  paragraphs; the two task aliases wrote one block
- [ ] Not yet seen: the Friday Telegram note (first scheduled review: 25 December 2026,
  16:05 IST; it runs on any Friday, exchange holiday or not)
- [x] Decision record and stamp on every new entry (built 2026-12-20, PR #67): within ten
  minutes of an entry the agent reads the stock's headlines of the last three days and
  answers allow or veto with a reason; no headlines or no answer is "no opinion". The
  verdict is stamped on the trade; nothing is blocked
- [x] Result-date rule in code, with its own stamp (PR #68): dates read daily from the NSE
  board-meeting feed, Yahoo's estimate where NSE has no date yet; each trade is stamped
  "entered near results" (three days ahead, one day behind) or "not known"
- [x] The agent's book, the comparison with 1,000 random-veto books and the five gates, on
  the Agent page (PR #69). It is on the Agent page, not the Portfolio
- [x] Real money for swing trades (PR #70): delivery orders with a Forever order as the
  overnight stop, behind `DHAN_SWING_ENABLED` (off). Tested with a stand-in broker only
- [x] PRs #67 to #71 merged and deployed to work-pc on 2026-12-20 (backup
  `~/backups/smart_trading-pre-agent2-20261220.sql.gz`, previous images tagged
  `pre-agent2-20261220`, three migrations applied by psql, compose file copied; the old one
  is `docker-compose.yml.pre-20261220c`)
- [x] NSE answers from work-pc: the first refresh read all 205 roster stocks. Only one had
  an announced date ahead; 107 more have a Yahoo estimate
- [ ] Not yet seen: a real verdict on a real entry, and the record section with real
  trades (first session after the deploy: Monday 21 December 2026)
- [ ] Before any real swing trade: DDPI on the Dhan account, then the sandbox checks listed
  in [real-money-trading.md](real-money-trading.md#swing-trades-delivery)
- [ ] Not built: a check BEFORE the order. The verdict comes after the entry, which is
  enough for a paper book. Letting a veto stop a real order needs the check moved in
  front of the order, and is a decision for when the gates are met

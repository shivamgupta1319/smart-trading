# Smart Trading: user guide

This guide is for the owner. It explains what the app does, what each screen is for and
how to read the numbers. No trading or coding background is assumed.

## 1. What the app is

Smart Trading tests trading strategies with pretend money ("paper trading") on Indian
stocks. Its job is to answer one question honestly: **which strategy, on which stock,
keeps making money after all costs?**

It does not promise profit. A computer cannot create an edge. It can only find one that
exists, or show that there is none. Expect most of what is tested to fail. That is the
app working, not the app broken.

## 2. Why earlier backtests looked good and live trading lost

Five reasons were found and fixed in the app:

1. **Picking winners from a huge list.** About 1,800 stock-and-strategy pairs were
   backtested and the best were chosen. With that many tries, many look good by luck.
   In the old data the backtest rank did not predict the live result at all.
2. **Costs.** Brokerage, taxes and slippage are small per trade and large over hundreds
   of trades. On a ₹10,000 cell with a tight stop, costs can eat a third of the risk
   before the trade starts.
3. **Fills that were too kind.** The backtest assumed you always got your stop price.
   When a stock opens below the stop, the real fill is worse.
4. **No limit on repeat trades.** Live, a strategy could re-enter the same stock again
   and again in one bad day.
5. **Trading against the market.** Trades in the market's direction did better than
   trades against it.

What changed: every number is after costs, fills are pessimistic, repeat entries are
limited, a trade is skipped when its costs are more than a quarter of its risk, and the
backtest is treated as a first filter only. **The live paper record decides.**

## 3. Words used in the app

| Word | Meaning |
|---|---|
| **Cell** | One stock with one strategy, for example ATGL with VWAP_MACD_RSI. Each cell is tested on its own. |
| **Fund** | Each cell starts with ₹10,000 of pretend money. Profits and losses stay in that cell. |
| **Leverage** | Intraday trades may hold shares worth up to 5 times the fund. Swing trades use the fund only. |
| **Stop** | The price at which a losing trade is closed. |
| **Target** | The price at which a winning trade is closed. |
| **Risk** | The rupees lost if the stop is hit. No trade may risk more than 2% of what it may hold: ₹200 for a swing trade (2% of ₹10,000) and ₹1,000 for an intraday trade (2% of ₹50,000). |
| **R** | The result divided by the risk. +1R: made what it risked. −1R: lost the full risk. An average above 0 over many trades is what matters. |
| **After costs** | Brokerage, taxes and slippage are already taken off. Every figure in the app is after costs. |
| **Profit factor** | Total won divided by total lost. Above 1 is profitable; 1.3 or more is the bar for Proven. |
| **Intraday** | Opened and closed the same day. Everything is closed by 15:15. |
| **Swing** | Held for days or weeks on daily candles. Buy only. |
| **Backtest** | The strategy replayed on past prices. A promise, not a result. |

## 4. The status of a cell

The app sets the status itself from the cell's own closed paper trades.

| Status | Meaning | Rule |
|---|---|---|
| **Testing** | Still collecting evidence | Where every cell starts |
| **Paused** | It kept losing | Last 20 trades average below −0.15R, or only ₹5,000 is left of the cell's ₹10,000 fund |
| **Proven** | It has earned trust | 40 or more trades, average above +0.10R, profit factor 1.3 or more, and positive in both the first and second half of its history |

A paused cell keeps paper trading so it can recover. Those trades go into the **test
book** and are not counted in the main results. It returns to Testing after 20 new
trades that average above +0.05R, provided its fund is back above ₹5,000.

- **Main book:** trades from cells that were Testing or Proven when the trade opened.
  This is the result to judge the app by.
- **Test book:** trades from cells that were Paused. Kept apart on purpose.

Proven takes time. At a few trades a week, a cell needs months to reach 40 trades.

## 4b. What it takes to go live (paper)

One rule decides whether a stock and strategy pair is good enough to start paper trading.
On its backtest, after costs, it needs all of:

1. an average per trade above +0.10R;
2. a profit in both halves of its history, so it is not one lucky stretch;
3. enough trades: 30 for intraday, 10 for swing, 4 for the long-hold strategies
   (Golden_Cross, MTF_Alignment, EMA_10_50_Cross), which signal only a few times per stock;
4. a profit factor of 1.5 or more (total won ÷ total lost);
5. a profit at least twice its worst drawdown;
6. a total return of at least 10% of the fund;
7. for swing: a strategy that passes the luck check.

The same rule is used by Auto-select, by the roster, and by the Set Live button, which
tells you what a row misses and asks before putting it live anyway. Each strategy's result
page lists the stocks that meet the rule first.

Passing the rule only earns a place. From then on the pair's own paper trades decide
(section 4).

## 4c. Which stocks are tested

- **Swing:** the NIFTY 500, minus stocks that trade too little each day for a backtest
  price to be believable. Daily prices only.
- **Intraday:** a short list of liquid stocks that move the most in a day, because intraday
  only pays where the move is large against the costs. Only these get 5- and 15-minute
  prices.

Both lists are chosen from measured figures, not by hand. The more stocks are tested, the
more pairs look good by luck alone, so a pair still has to pass the live rule and then
prove itself in paper trading.

The Dashboard opens on the **intraday list**. "On the roster" shows every stock with a pair
paper trading, and "All stocks" and the search box show the rest. Live prices are shown for
up to 80 stocks at a time.

## 5. The screens

**Dashboard.** The stock list with live prices. Click a stock for its chart, its
strategies and an AI research note.

**Live Scanner.** Open trades and new signals as they happen. The second tab lists every
monitored cell with its latest backtest, where a cell can be re-tested or removed.

**Portfolio.** Totals after costs, split into main book and test book, with a line
showing what simply holding NIFTY did over the same days. Next to the closed result it
shows what the open trades are worth at the latest prices, and the two together: swing
losers close within days and winners stay open for weeks, so the closed figure alone looks
worse than the book is. The test book is empty until a pair is paused; a pair with the
status "Testing" trades in the main book. Each open trade shows how many days it has been
open. A swing trade has no time limit: it ends at its stop or its target. Below it: the best cells, risk
in use, and the journal of every trade. If a stop has been moved, the planned stop is
shown under it.

**Scorecard.** The most important screen. One row per cell: status and the reason, the
live record, and the live result next to what the backtest promised. A stock with a
price-data problem is marked. The real-money line and switch are here too.

**Agent.** A weekly review written by an AI. Every Friday at 16:05 it is given the week's
figures (the two books, the open trades, each pair that has closed a trade) and writes what
it sees in plain words. It may propose that a pair is paused, or nominate a Proven pair for
real money, and it must give its reason. Each proposal has two buttons: accept or refuse.
Accepting a pause pauses the pair, exactly as the app's own rule would. Accepting a
nomination only records it; you still switch real money on at the Scorecard. The agent
cannot open or close a trade, change a size or change a limit. Code checks every proposal
first: a pause needs five closed trades on the pair, a nomination needs a Proven pair, and
there are five proposals at most. "Write a review now" asks for one outside the Friday
schedule. If the AI does not answer, the page says so and gives the reason.

The same page has **the agent's record**. Within ten minutes of every new trade the agent
reads the stock's headlines of the last three days and says whether it would have skipped
the trade, with its reason. Nothing is blocked. The record sets three books side by side,
over the trades opened since its first verdict: the plain book (every trade), the agent's
book (without the trades it would skip and without trades on pairs it proposed to pause)
and the result-date rule's book (without trades entered from one day after a company's
results to three days before them). Closed trades count after costs, open trades at today's
prices. "What was left out" shows how the skipped trades ended: if they lost, skipping them
was right. "Before real money" lists the five conditions the agent must meet and where each
stands; one of them compares the agent with 1,000 books that skip the same number of trades
at random. "The latest verdicts" lists each verdict with its reason.

**Indexes.** The Indian indexes and sectors, the main markets of the United States,
Europe and Asia, and oil, gold, the rupee and the US 10-year yield. Each row gives the last
value, the change over a day, a week, a month and a year, and how far it is below its
one-year high. India VIX is here with a plain reading (below 13 calm, 13 to 20 normal,
above 20 nervous). The app records India VIX on every new trade so its effect can be
measured later; it does not block any trade.

**News** and **Sectors.** Market news and sector write-ups from the AI router. They are
reading material; no trade depends on them.

**Backtesting.** Run a strategy on past prices. At the top, "Is any of it more than
luck?" lists the strategies with a positive average and, for each, the chance that its
result is luck. With many strategies tested together some always look good by chance, so
a good row is a reason to watch a strategy, not proof. It refreshes each trading day
after the close.

Below it, "Where each strategy works" shows, for every strategy, how many stocks it was
tested on, how many it was profitable on, and which stocks meet the live rule. A strategy
that is profitable on most stocks has a general edge; one that passes on a few may only
have been lucky there. Type a stock in the box to see which strategies suit it.

**Builder.** Compose a strategy from indicators and backtest it.

**Settings.** Stocks, strategies and app settings.

## 6. Closing a trade yourself

Use **Close** on the Portfolio or Live Scanner page. The app books the live price. If
there is no live price at that moment, it asks you for the price you exited at. It never
closes a trade without a real price.

## 7. Telegram messages

The bot sends:

- an alert when a trade opens, when part of it is booked, when a stop is moved and when
  it closes;
- a **daily summary at 15:45** on trading days;
- on **Fridays**, the week at 15:50 and everything since the start at 15:55;
- on **Fridays at 16:05**, a short note from the agent's weekly review: its opening
  paragraph and the proposals waiting for your answer on the Agent page.

Summaries are after costs, show the main book and the test book separately, and list the
cells that changed status. They also give what the open trades are worth at today's prices,
and the Friday "since the start" message adds closed and open together. Messages can be switched off with `TELEGRAM_ENABLED=false` in
the settings file on work-pc (see the deployment runbook).

## 8. Real money

Real-money trading through Dhan is built in and **switched off**. Nothing can place a
real order today.

When it is turned on, a real order needs two locks:

1. the cell is **Proven**, and
2. you switched that cell on, on the Scorecard page.

A cell that drops out of Proven stops opening new real trades. A real position that is
already open is always managed to its exit, even when entries are off. A daily loss
limit stops new entries for the day. Intraday only.

Read [real-money-trading.md](real-money-trading.md) and
[live-capabilities.md](live-capabilities.md) before turning anything on. The plan is
three to six months of paper trading first.

## 9. Does a good number mean anything?

Three checks before trusting a result:

- **Enough trades.** Under 20 trades a result is noise. Under 40 it is a hint.
- **Both halves positive.** A cell that won early and lost later is not proven.
- **Better than doing nothing.** Compare with the NIFTY line on the Portfolio page.

As of 2026-11-19 the honest backtest says: every intraday strategy loses after costs at
₹10,000 per cell, mostly because costs are large against small stops. Most swing
strategies are positive, six of them in both halves of five years, on a stock list that
flatters them. None passes the strictest luck test yet. See [strategies.md](strategies.md) for the detail.

## 10. A weekly routine

1. Open the **Scorecard**. Look for cells that changed status and read the reason.
2. Open the **Portfolio**. Compare the main book with NIFTY.
3. Read the Friday Telegram summary.
4. Open the **Agent** page, read the review and answer its proposals. Refusing is a fine
   answer: the agent is on trial too.
5. Do not switch strategies on a few days of results. Decide on months, not days.

## 11. What the app does not do yet

- It does not yet let market conditions block a trade. It works out, from the backtest,
  which strategies lose in which kind of market (Backtesting page, "Which market suits each
  strategy"), marks every new trade with what those rules say, and shows a
  "Switch-approved" total on the Portfolio beside the main book. The rules take control only
  if that total stays ahead.
- Real money for swing signals is built but switched off, and has not been run against
  Dhan yet (`docs/real-money-trading.md`).
- The agent's verdict comes after the trade is opened, so it cannot stop a trade. That is
  enough to judge it on paper. Its record needs three months before it means anything.
- It checks open trades about every 100 seconds, so a stop can be noticed after the
  price has moved past it. The loss is then booked at the worse price.
- Prices come from a free source that can be late or briefly unavailable.

## 12. When something looks wrong

| You see | What to do |
|---|---|
| Prices not loading | The price source is slow or down. Wait a few minutes and reload. |
| An AI note says the service is busy | The AI router has no free model right now. Try again later. |
| No Telegram summary after 15:45 | Follow "Check that it is healthy" in [work-pc-deployment.md](work-pc-deployment.md). |
| A stock is marked with a data warning | Its price history has a jump nobody has reviewed. Its results are not reliable until it is. |
| No trades all day | Normal on a quiet day or a market holiday. The scanner only opens trades between 09:30 and 15:00. |

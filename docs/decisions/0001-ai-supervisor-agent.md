# 0001. An AI agent that supervises the rule-based system

- **Status:** accepted (design only; nothing is built)
- **Date:** 2026-12-18
- **Decided by:** the owner

## Context

About 360 stock and strategy pairs paper-trade on rules alone. No person and no AI takes
part in a trade. The AI router is used only to write analysis text
(`apps/engine/ai_client.py`, model `auto`).

The owner wants an AI agent that supervises this system and, if its own paper record proves
it, takes part in real-money trading through Dhan later.

Facts that shaped the design (from the audit of 2026-12-18 in [progress.md](../progress.md)
and from the code):

- **Volume is small.** Four weeks gave 73 swing entries, about 4 a day, and 23 intraday
  entries. The five intraday pairs are being paused. An agent that vetoes one entry in six
  produces about 40 vetoed trades in three months.
- **The plain book is not in profit yet.** Closed trades: −₹6,664. Open trades: about
  +₹3,670.
- **Real money refuses swing trades today.** `apps/api/src/dhan/dhan.service.ts` skips any
  real order that is not intraday and sends every order as an intraday order. The agent's
  record will be almost all swing.
- **There is no result-date data in the app.** Headlines exist (`headlines_for` in
  `apps/engine/routers/analysis.py`: Yahoo first, the app's RSS feeds second).
- **The AI router costs ₹0.** It uses free tiers only. The real cost is calls against
  quotas shared with other projects, and answers that sometimes do not come. The quotas
  have not been measured.
- **`auto` changes the model without notice.** A record made over months is the record of
  several models.
- **The agent cannot be backtested.** There is no dated archive of headlines, and a model
  already knows the past. Paper trading is the only evidence.

## Decision

Build **option B: an entry check plus a weekly review.** A full supervisor that acts on
each open trade is the later goal; see "Later stage".

### What the agent may do

- Veto a new entry, with a written reason.
- Propose that a pair is paused, with a written reason.
- Nominate a PROVEN pair for real money, with a written reason. The owner still switches
  the pair on.

It can only take trades away. It never opens a trade, changes a size, moves a stop or a
target, or changes a limit. With real money its worst case is a missed trade.

### What it reads

- The Scorecard and each pair's results.
- Open trades at today's price, and closed trades.
- The market-condition labels on each trade (regime, breadth, India VIX) and the
  switch-approved book.
- For each new signal: recent headlines for the stock.

### What it writes

- **One decision record per entry:** allow, veto or no opinion; a category; the reason; the
  model that answered; the inputs it was given; the time, which must be before the entry.
- **A stamp on the trade,** in the pattern of `Trade.switchApproved`. It is set once at
  entry and never changed. Nothing is blocked in paper trading.
- **A weekly review** in plain words, with its pause proposals and nominations.

### Result dates are a code rule, not the agent's

"No entry within N days of a company's results" needs no AI. It gets its own stamp and its
own book. The agent is then judged only on what a rule could not do.

### How its book is measured

- **The agent's book** is the plain book without the trades it vetoed and without the
  trades of pairs it proposed to pause. Open trades count at today's price.
- It is shown beside the plain book.
- **Against chance:** it is compared with 1,000 books that veto the same number of trades
  at random. The report says how many of them the agent beats.
- The average result of the vetoed trades is reported on its own. If the agent has skill,
  it is below the average of the trades it allowed.
- **Changes are marked.** Any change to the agent's instructions is written in the decision
  log with its date, because a changed agent is partly a new one.

### Cost

₹0 through the AI router. About 4 calls a day at today's volume and up to 20 on a busy day,
plus 1 to 10 calls for the weekly review.

### When the AI does not answer

No answer in time is recorded as "no opinion" and the trade goes ahead on the rules. The
pairs are judged without the agent, so the rules alone are the tested behaviour.

### Safety

- Loss limits per day and per trade and the kill switch stay in code. The agent has no way
  to change them.
- Headlines are text written by strangers. The agent answers in a fixed form (allow or
  veto, a category, a reason) and has no tools, so a headline cannot make it do anything
  else.
- Every AI call goes through the owner's AI router, never to a provider directly.

## Options considered

| | A. Weekly reviewer | B. Entry check + weekly review | C. Full supervisor |
|---|---|---|---|
| Reads | Scorecard, pair results, open trades, market condition | A, plus headlines for each new signal | B, plus every open trade each day |
| Writes | Weekly review; pause proposals and nominations | A, plus allow or veto with a reason on each entry | B, plus exit and stop advice, and a size per pair |
| AI calls | 1 to 10 a week | About 4 a day, up to 20 | 60 to 100 a day |
| Evidence in 3 months | A handful of pause calls | About 40 vetoes plus the pause calls | Many decisions of four kinds that cannot be told apart |
| Main risk | Never reaches a verdict | Outages leave trades with no opinion | Exit advice is close to picking trades; most ways to look good by luck |

**Why B:** A is cheap but cannot be judged within a few months. C makes the agent a trader
before it has shown it can do the smaller job, and leans hardest on free quotas.

## Gates before real money

All of these must be true:

1. **Time and count:** the later of three months of stamping and 50 vetoed trades closed.
   At today's volume that is likely four to five months.
2. **Ahead:** the agent's book is ahead of the plain book, and ahead of 90% of the
   random-veto books.
3. **The plain book is in profit after costs.** Taking trades away cannot make a losing
   book worth trading.
4. **The pair is PROVEN and switched on by the owner.** The agent is a third lock beside
   those two, not a replacement.
5. **The record is complete:** every decision in the period has its inputs, model, reason
   and a time before the entry.
6. **Real money supports every kind of trade that is paper traded** (the owner's decision).
   Swing trades need delivery orders and stops that stay at the broker overnight. That is
   built and tested first.
7. **The usual steps:** `log` mode, then `sandbox`, then `live` at the smallest size, as in
   [real-money-trading.md](../real-money-trading.md).

## Later stage: a full supervisor

The owner's goal is an agent that acts on each trade, open positions and exits included.
It is not part of this decision. It needs:

- stage B to have passed its gates first;
- its own decision record, because it changes what "does not pick trades" means;
- its own paper book and its own proof, separate from the veto book.

## Consequences

- A verdict takes four to five months at today's volume. More pairs or more entries
  shorten it; nothing else does.
- The record covers several models. If results differ sharply by model, the router's
  `auto` choice becomes a question of its own.
- The weekly review reads the same data as stage C of market-condition switching (is the
  switch-approved book ahead). One report can cover both.
- Real money for swing trades is new work in the Dhan layer whether or not the agent
  passes.

## Not included

- A connection to Rocky, the owner's voice assistant. Considered on 2026-12-18 and left out
  for now; to be looked at again once the agent has a few weeks of record.

## Open items

- Result dates: tested on 2026-12-20 on 20 stocks. The NSE board-meeting feed answered for
  19 and gave 144 result dates over two years; Yahoo matched 126 of them within a day and
  missed small stocks (IFCI and ATGL: 0 of 8 each). NSE knows the next date only once the
  company announces it; Yahoo gives a next date for 14 of 20, as an estimate. Proposed: NSE
  as the source, read once a day, with Yahoo's estimate only where NSE has none. Still to
  check: whether NSE answers from work-pc.
- How many calls a day the AI router can give this app.
- Whether NSE's feed answers from work-pc (it did from the development PC).
- Real money for swing trades has not been run against Dhan, and needs DDPI on the account.

## As built (2026-12-20)

All four parts are built. Where the build differs from the text above, this section holds.

- **The verdict comes after the entry, not before it.** The rules open the trade; within
  ten minutes the agent is shown the stock's headlines of the last three days and answers
  ALLOW or VETO with a category and a reason. No headlines, no answer or a late check is
  NO_OPINION. For a paper book this is the same measurement. A veto that stops a real
  order needs the check in front of the order; that is not built and is to be decided
  when the gates are met.
- **Trades on pairs the agent proposed to pause** are left out of its book for 56 days
  from the proposal, whatever the owner answered.
- **Result dates:** NSE's board-meeting feed once a day, Yahoo's estimate only where NSE
  has no date ahead. "Near results" is from one day after the results to three days before
  them, in calendar days. The stamp is "not known" when the dates are older than a week.
- **The books** count trades opened since the agent's first verdict that belong to the main
  book, plus trades on pairs it proposed to pause. Closed trades after costs, open trades
  at today's prices before exit costs.
- **Random comparison:** 1,000 books, each leaving out as many trades as the agent did,
  picked at random with a fixed seed. A tie counts as not ahead.
- **Gate 3, plain book in profit,** is judged on closed trades after costs over the same
  period.
- **Swing real money:** delivery orders, buys only, a Forever order as the overnight stop,
  refused unless DDPI is active. Behind `DHAN_SWING_ENABLED`, off. Tested with a stand-in
  broker only.

## Decisions since

- 2026-12-20, the owner: the weekly review reaches him by Telegram and on a page; with no
  answer from the AI a trade goes ahead on the rules, with real money too.

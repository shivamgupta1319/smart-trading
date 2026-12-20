import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import axios from 'axios';
import { PrismaService } from '../prisma/prisma.service';
import { LifecycleService } from '../configs/lifecycle.service';
import { ReportsService } from '../reports/reports.service';
import { TelegramService } from '../telegram/telegram.service';
import { istClock, periodLabel, startOfIstWeek, summariseBook } from '../reports/digest';
import { lifecycleRules } from '../common/lifecycle';
import { toNum } from '../common/money';
import { buildAgentBook, type BookTrade } from './agent-book';
import {
  checkProposals,
  formatReviewMessage,
  MAX_PROPOSALS,
  pairsForReview,
  PAUSE_MIN_TRADES,
  readEngineAnswer,
  reviewDue,
} from './agent-review';
import {
  checkable,
  ENTRY_CHECKS_PER_TICK,
  ENTRY_SWEEP_MS,
  formatVetoMessage,
  readEntryAnswer,
  stampFor,
  type EntryDecision,
} from './agent-entry';

export type ReviewTrigger = 'SCHEDULED' | 'MANUAL';
export type OwnerDecision = 'ACCEPTED' | 'REFUSED';

/** A review still WRITING after this long was cut off (a restart); it is closed as not written. */
const WRITING_LIMIT_MS = 10 * 60_000;
const ENGINE_TIMEOUT_MS = 150_000;
const ENTRY_TIMEOUT_MS = 100_000;

/**
 * The supervisor agent's weekly review (docs/decisions/0001-ai-supervisor-agent.md).
 *
 * Fridays at 16:05 IST, or when the owner asks, the facts of the week are gathered here in
 * code and sent to the engine, which asks the AI router for a review in a fixed form. The
 * review and the proposals that pass the checks are stored. Nothing changes until the
 * owner accepts a proposal: accepting a pause pauses the pair; accepting a nomination only
 * records it (the owner switches real money on at the Scorecard, as before).
 *
 * The Friday review also sends a short Telegram message. One the owner asks for does not:
 * he is on the page already.
 */
@Injectable()
export class AgentService implements OnModuleInit {
  private readonly logger = new Logger(AgentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly lifecycle: LifecycleService,
    private readonly reports: ReportsService,
    private readonly telegram: TelegramService,
  ) {}

  onModuleInit() {
    this.closeCutOff().catch((e) => this.logger.error(`closing cut-off reviews failed: ${msg(e)}`));
    setInterval(() => {
      this.tick().catch((e) => this.logger.error(`agent review tick failed: ${msg(e)}`));
      this.checkEntries().catch((e) => this.logger.error(`agent entry check failed: ${msg(e)}`));
    }, 60_000);
    this.logger.log('Agent started: weekly review (Friday 16:05 IST) and a check of each new entry');
  }

  /** The scheduled review, once per week: claimed in SentDigest so a restart never repeats it. */
  private async tick(now: Date = new Date()) {
    const weekKey = reviewDue(istClock(now));
    if (!weekKey) return;
    try {
      await this.prisma.sentDigest.create({ data: { period: 'AGENT_REVIEW', periodKey: weekKey } });
    } catch (e: unknown) {
      if (typeof e === 'object' && e && (e as { code?: string }).code === 'P2002') return;
      throw e;
    }
    await this.start('SCHEDULED', now);
  }

  private async closeCutOff() {
    await this.prisma.agentReview.updateMany({
      where: { status: 'WRITING', createdAt: { lt: new Date(Date.now() - WRITING_LIMIT_MS) } },
      data: { status: 'NOT_WRITTEN', failure: 'The review was cut off before it finished.' },
    });
  }

  /**
   * Start a review and answer at once; the writing carries on in the background, because
   * the AI can take longer than the public address allows a request to last. A review
   * already being written is returned instead of starting a second one.
   */
  async start(trigger: ReviewTrigger, now: Date = new Date()) {
    await this.closeCutOff();
    const writing = await this.prisma.agentReview.findFirst({ where: { status: 'WRITING' }, select: { id: true } });
    if (writing) return { id: writing.id, status: 'WRITING', alreadyRunning: true };

    const weekKey = istClock(startOfIstWeek(istClock(now))).dateKey;
    const review = await this.prisma.agentReview.create({ data: { weekKey, trigger }, select: { id: true } });
    void this.write(review.id, now, trigger).catch(async (e) => {
      this.logger.error(`agent review ${review.id} failed: ${msg(e)}`);
      await this.prisma.agentReview
        .update({
          where: { id: review.id },
          data: { status: 'NOT_WRITTEN', failure: 'The review could not be prepared.' },
        })
        .catch(() => undefined);
    });
    return { id: review.id, status: 'WRITING', alreadyRunning: false };
  }

  /** Everything the agent is given, gathered in code. Public so it can be read without a review. */
  async facts(now: Date = new Date()) {
    const [week, overall, rows, closed] = await Promise.all([
      this.reports.build('WEEKLY', now),
      this.reports.build('OVERALL', now),
      this.lifecycle.scorecard(),
      this.prisma.trade.findMany({
        where: { status: 'CLOSED' },
        select: { strategyName: true, pnl: true, riskAmount: true, cellStatusAtEntry: true, switchApproved: true },
      }),
    ]);
    const { pairs, notShown } = pairsForReview(rows);
    const mainBook = closed
      .filter((t) => t.cellStatusAtEntry !== 'PAUSED')
      .map((t) => ({
        strategyName: t.strategyName,
        pnl: toNum(t.pnl),
        riskAmount: toNum(t.riskAmount),
        cellStatusAtEntry: t.cellStatusAtEntry,
        switchApproved: t.switchApproved,
      }));
    const rules = lifecycleRules();
    const facts = {
      week: week.label,
      thisWeek: { mainBook: week.main, testBook: week.test, byStrategy: week.byStrategy },
      sinceStart: { mainBook: overall.main, testBook: overall.test, byStrategy: overall.byStrategy },
      openTrades: overall.open ?? { trades: overall.openTrades, valued: 0, unrealised: null, oldestDays: null },
      pairsByStatus: overall.cells,
      statusChangesThisWeek: week.statusChanges,
      // Main-book trades split by what the market-condition table said at entry.
      switchBook: {
        approved: summariseBook(mainBook.filter((t) => t.switchApproved !== false)),
        switchedOff: summariseBook(mainBook.filter((t) => t.switchApproved === false)),
      },
      pairs,
      pairsNotShown: notShown,
      rules: {
        maxProposals: MAX_PROPOSALS,
        pauseNeedsClosedTrades: PAUSE_MIN_TRADES,
        provenNeedsTrades: rules.provenMinTrades,
        provenNeedsAvgR: rules.provenAvgR,
        provenNeedsProfitFactor: rules.provenProfitFactor,
      },
    };
    return { facts: rounded(facts), pairs };
  }

  private async write(id: number, now: Date, trigger: ReviewTrigger) {
    const { facts, pairs } = await this.facts(now);
    await this.prisma.agentReview.update({ where: { id }, data: { facts } });

    let body: unknown;
    try {
      const res = await axios.post(
        `${process.env.ENGINE_URL || 'http://localhost:8000'}/api/engine/agent/weekly-review`,
        { facts },
        { timeout: ENGINE_TIMEOUT_MS, headers: process.env.API_KEY ? { 'x-api-key': process.env.API_KEY } : {} },
      );
      body = res.data;
    } catch (e: unknown) {
      this.logger.warn(`agent review ${id}: engine call failed: ${msg(e)}`);
      body = { status: 'unavailable', reason: 'The engine did not answer.' };
    }

    const answer = readEngineAnswer(body);
    if (answer.status === 'unavailable') {
      await this.prisma.agentReview.update({
        where: { id },
        data: { status: 'NOT_WRITTEN', failure: answer.reason, model: answer.model, promptVersion: answer.promptVersion },
      });
      this.logger.warn(`agent review ${id} not written: ${answer.reason}`);
      await this.tell(trigger, now, { status: 'NOT_WRITTEN', summary: null, failure: answer.reason, proposals: [] });
      return;
    }

    const { kept, dropped } = checkProposals(answer.proposals, pairs);
    await this.prisma.$transaction([
      this.prisma.agentProposal.createMany({ data: kept.map((p) => ({ ...p, reviewId: id })) }),
      this.prisma.agentReview.update({
        where: { id },
        data: {
          status: 'WRITTEN',
          summary: answer.summary,
          model: answer.model,
          promptVersion: answer.promptVersion,
          dropped: dropped.length ? asJson(dropped) : undefined,
        },
      }),
    ]);
    await this.tell(trigger, now, { status: 'WRITTEN', summary: answer.summary, failure: null, proposals: kept });
    this.logger.log(`agent review ${id} written by ${answer.model ?? 'an unnamed model'}: ${kept.length} proposals, ${dropped.length} refused by the checks`);
  }

  private checkingEntries = false;

  /**
   * Give every new trade the agent's verdict. Runs each minute: trades younger than ten
   * minutes and still open are sent to the engine, a few per run; older ones without a
   * verdict get a "no opinion" row, so the record has one row per trade. The verdict is
   * stamped on the trade and never changed. Nothing is blocked.
   */
  async checkEntries(now: Date = new Date()): Promise<{ checked: number; noOpinion: number }> {
    if (this.checkingEntries) return { checked: 0, noOpinion: 0 };
    this.checkingEntries = true;
    try {
      const recent = await this.prisma.trade.findMany({
        where: { createdAt: { gte: new Date(now.getTime() - ENTRY_SWEEP_MS) } },
        orderBy: { id: 'asc' },
        select: {
          id: true, signalId: true, symbol: true, strategyName: true, signalType: true, holdDuration: true,
          entryPrice: true, regimeAtEntry: true, vixAtEntry: true, status: true, createdAt: true, entryTime: true,
        },
      });
      if (recent.length === 0) return { checked: 0, noOpinion: 0 };
      const done = new Set(
        (
          await this.prisma.agentDecision.findMany({
            where: { tradeId: { in: recent.map((t) => t.id) } },
            select: { tradeId: true },
          })
        ).map((d) => d.tradeId),
      );
      let checked = 0;
      let noOpinion = 0;
      for (const trade of recent.filter((t) => !done.has(t.id))) {
        const can = checkable(trade, new Date());
        if (!can.ok) {
          await this.storeDecision(trade, { verdict: 'NO_OPINION', category: null, reason: can.reason, model: null, promptVersion: null, headlines: [] });
          noOpinion += 1;
          continue;
        }
        if (checked >= ENTRY_CHECKS_PER_TICK) continue; // the next run takes it, while it is still young
        checked += 1;
        const company = await this.prisma.nseStock.findUnique({ where: { symbol: trade.symbol }, select: { companyName: true } });
        let body: unknown;
        try {
          const res = await axios.post(
            `${process.env.ENGINE_URL || 'http://localhost:8000'}/api/engine/agent/entry-check`,
            {
              trade: {
                symbol: trade.symbol,
                strategy: trade.strategyName,
                side: trade.signalType,
                holdDuration: trade.holdDuration,
                entryPrice: toNum(trade.entryPrice),
                marketRegime: trade.regimeAtEntry ?? undefined,
                indiaVix: trade.vixAtEntry ?? undefined,
              },
              company: company?.companyName,
            },
            { timeout: ENTRY_TIMEOUT_MS, headers: process.env.API_KEY ? { 'x-api-key': process.env.API_KEY } : {} },
          );
          body = res.data;
        } catch (e: unknown) {
          this.logger.warn(`agent entry check for trade ${trade.id}: engine call failed: ${msg(e)}`);
          body = { status: 'unavailable', reason: 'The engine did not answer.' };
        }
        const decision = readEntryAnswer(body);
        const stored = await this.storeDecision(trade, decision);
        if (stored && decision.verdict === 'VETO') {
          this.logger.warn(`agent veto: ${trade.signalType} ${trade.symbol} ${trade.strategyName}. ${decision.reason}`);
          await this.telegram
            .sendText(formatVetoMessage({ symbol: trade.symbol, strategyName: trade.strategyName, signalType: trade.signalType, reason: decision.reason }))
            .catch(() => false);
        }
      }
      return { checked, noOpinion };
    } finally {
      this.checkingEntries = false;
    }
  }

  /** One row per trade and the stamp on the trade, together. False if a row already existed. */
  private async storeDecision(
    trade: { id: number; signalId: number; symbol: string; strategyName: string; entryTime: Date },
    d: EntryDecision,
  ): Promise<boolean> {
    try {
      await this.prisma.$transaction([
        this.prisma.agentDecision.create({
          data: {
            tradeId: trade.id,
            signalId: trade.signalId,
            symbol: trade.symbol,
            strategyName: trade.strategyName,
            verdict: d.verdict,
            category: d.category,
            reason: d.reason,
            model: d.model,
            promptVersion: d.promptVersion,
            inputs: asJson({ headlines: d.headlines }),
            tradeOpenedAt: trade.entryTime,
          },
        }),
        this.prisma.trade.update({ where: { id: trade.id }, data: { agentApproved: stampFor(d.verdict) } }),
      ]);
      return true;
    } catch (e: unknown) {
      if (typeof e === 'object' && e && (e as { code?: string }).code === 'P2002') return false; // already decided
      throw e;
    }
  }

  /** The latest verdicts, newest first, with how each trade ended if it has. */
  async decisions(limit = 50) {
    const rows = await this.prisma.agentDecision.findMany({
      orderBy: { id: 'desc' },
      take: Math.min(Math.max(limit, 1), 200),
    });
    const trades = await this.prisma.trade.findMany({
      where: { id: { in: rows.map((r) => r.tradeId) } },
      select: { id: true, signalType: true, status: true, pnl: true, riskAmount: true },
    });
    const byId = new Map(trades.map((t) => [t.id, t]));
    return rows.map((r) => {
      const t = byId.get(r.tradeId);
      const risk = t ? toNum(t.riskAmount) : 0;
      return {
        ...r,
        signalType: t?.signalType ?? null,
        tradeStatus: t?.status ?? null,
        pnl: t && t.status === 'CLOSED' ? toNum(t.pnl) : null,
        r: t && t.status === 'CLOSED' && risk > 0 ? toNum(t.pnl) / risk : null,
      };
    });
  }

  /**
   * The agent's book beside the plain book and the result-rule book, with the gates of
   * ADR 0001. Counts trades opened since the agent's first stamp that belong to the main
   * book, plus those on pairs the agent proposed to pause (which may sit in the test book
   * because the owner accepted the pause).
   */
  async book(now: Date = new Date()) {
    const first = await this.prisma.agentDecision.findFirst({ orderBy: { tradeOpenedAt: 'asc' }, select: { tradeOpenedAt: true } });
    const since = first?.tradeOpenedAt ?? null;
    if (!since) return buildAgentBook([], { allow: 0, veto: 0, noOpinion: 0 }, null, now);
    const rows = await this.prisma.trade.findMany({
      where: {
        entryTime: { gte: since },
        OR: [{ cellStatusAtEntry: null }, { cellStatusAtEntry: { not: 'PAUSED' } }, { agentPaused: true }],
      },
      select: {
        id: true, symbol: true, signalType: true, status: true, pnl: true, riskAmount: true, entryPrice: true,
        remainingQty: true, quantity: true, realizedPnl: true, agentApproved: true, agentPaused: true, nearResults: true,
      },
    });
    const open = rows.filter((t) => t.status !== 'CLOSED');
    const [prices, verdicts] = await Promise.all([
      this.reports.latestPrices([...new Set(open.map((t) => t.symbol))]),
      this.prisma.agentDecision.groupBy({ by: ['verdict'], where: { tradeId: { in: rows.map((t) => t.id) } }, _count: { _all: true } }),
    ]);
    const trades: BookTrade[] = rows.map((t) => {
      const closed = t.status === 'CLOSED';
      const price = prices[t.symbol];
      const entry = toNum(t.entryPrice);
      const move = typeof price === 'number' && price > 0 ? (t.signalType === 'SELL' ? entry - price : price - entry) : null;
      return {
        id: t.id,
        closed,
        result: closed ? toNum(t.pnl) : move === null ? null : move * (t.remainingQty ?? t.quantity) + toNum(t.realizedPnl),
        riskAmount: toNum(t.riskAmount),
        agentApproved: t.agentApproved,
        agentPaused: t.agentPaused,
        nearResults: t.nearResults,
      };
    });
    const count = (v: string) => verdicts.find((r) => r.verdict === v)?._count._all ?? 0;
    return buildAgentBook(trades, { allow: count('ALLOW'), veto: count('VETO'), noOpinion: count('NO_OPINION') }, since, now);
  }

  /** The Telegram message for a Friday review. Never throws: the review is stored either way. */
  private async tell(trigger: ReviewTrigger, now: Date, review: Omit<Parameters<typeof formatReviewMessage>[0], 'weekLabel'>) {
    if (trigger !== 'SCHEDULED') return;
    try {
      await this.telegram.sendText(formatReviewMessage({ ...review, weekLabel: periodLabel('WEEKLY', istClock(now)) }));
    } catch (e: unknown) {
      this.logger.warn(`agent review message not sent: ${msg(e)}`);
    }
  }

  /** Newest first, with proposals. The facts are left out: they are large; see `one`. */
  list(limit = 10) {
    return this.prisma.agentReview.findMany({
      orderBy: { id: 'desc' },
      take: Math.min(Math.max(limit, 1), 52),
      select: {
        id: true, createdAt: true, weekKey: true, trigger: true, status: true, summary: true,
        failure: true, model: true, promptVersion: true, dropped: true,
        proposals: { orderBy: { id: 'asc' } },
      },
    });
  }

  async one(id: number) {
    const review = await this.prisma.agentReview.findUnique({
      where: { id },
      include: { proposals: { orderBy: { id: 'asc' } } },
    });
    if (!review) throw new NotFoundException(`There is no review ${id}.`);
    return review;
  }

  /**
   * The owner's answer to one proposal, given once. Accepting a pause pauses the pair, with
   * the agent's reason, exactly as the lifecycle rule pauses one (its trades go to the test
   * book and it resumes by the usual rule). Accepting a nomination changes nothing else.
   */
  async decide(proposalId: number, decision: OwnerDecision) {
    if (decision !== 'ACCEPTED' && decision !== 'REFUSED') {
      throw new BadRequestException('decision must be ACCEPTED or REFUSED');
    }
    return this.prisma.$transaction(async (tx) => {
      const proposal = await tx.agentProposal.findUnique({ where: { id: proposalId } });
      if (!proposal) throw new NotFoundException(`There is no proposal ${proposalId}.`);
      if (proposal.decision) {
        throw new ConflictException(`This proposal was already ${proposal.decision.toLowerCase()}.`);
      }
      let effect = 'Recorded. Nothing else changed.';
      if (decision === 'ACCEPTED' && proposal.kind === 'PAUSE') {
        const pair = await tx.activeConfiguration.findUnique({ where: { id: proposal.configId } });
        if (!pair) {
          effect = 'Recorded. The pair is no longer on the roster, so there was nothing to pause.';
        } else if (pair.status === 'PAUSED') {
          effect = 'Recorded. The pair was already paused.';
        } else {
          await tx.activeConfiguration.update({
            where: { id: pair.id },
            data: {
              status: 'PAUSED',
              statusReason: `Paused on the agent's proposal, accepted by the owner. ${proposal.reason}`,
              statusChangedAt: new Date(),
            },
          });
          effect = `${proposal.symbol} · ${proposal.strategyName} is paused. Its trades now go to the test book.`;
        }
      } else if (decision === 'ACCEPTED') {
        effect = 'Recorded. Real money is still off for this pair until you switch it on at the Scorecard.';
      }
      const saved = await tx.agentProposal.update({
        where: { id: proposalId },
        data: { decision, decidedAt: new Date() },
      });
      return { proposal: saved, effect };
    });
  }
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A plain JSON copy (dates become text), which is what a Json column stores. */
const asJson = (value: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

/** The same facts with every number rounded to two decimals: the agent needs no more. */
function rounded(value: unknown): Prisma.InputJsonObject {
  return JSON.parse(
    JSON.stringify(value, (_k, v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : v)),
  ) as Prisma.InputJsonObject;
}

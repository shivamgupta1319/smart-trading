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
import {
  checkProposals,
  formatReviewMessage,
  MAX_PROPOSALS,
  pairsForReview,
  PAUSE_MIN_TRADES,
  readEngineAnswer,
  reviewDue,
} from './agent-review';

export type ReviewTrigger = 'SCHEDULED' | 'MANUAL';
export type OwnerDecision = 'ACCEPTED' | 'REFUSED';

/** A review still WRITING after this long was cut off (a restart); it is closed as not written. */
const WRITING_LIMIT_MS = 10 * 60_000;
const ENGINE_TIMEOUT_MS = 150_000;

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
    }, 60_000);
    this.logger.log('Agent weekly review scheduler started (Friday 16:05 IST)');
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

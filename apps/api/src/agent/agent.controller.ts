import { BadRequestException, Body, Controller, Get, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { AgentService, type OwnerDecision } from './agent.service';

@Controller('api/agent')
export class AgentController {
  constructor(private readonly agent: AgentService) {}

  /** The latest reviews with their proposals, newest first. */
  @Get('reviews')
  reviews(@Query('limit') limit?: string) {
    const n = limit === undefined ? 10 : Number.parseInt(limit, 10);
    if (!Number.isInteger(n) || n < 1) throw new BadRequestException('limit must be a whole number above 0');
    return this.agent.list(n);
  }

  /** One review with the facts the agent was given. */
  @Get('reviews/:id')
  review(@Param('id', ParseIntPipe) id: number) {
    return this.agent.one(id);
  }

  /** The agent's verdicts on new entries, newest first. */
  @Get('decisions')
  decisions(@Query('limit') limit?: string) {
    const n = limit === undefined ? 50 : Number.parseInt(limit, 10);
    if (!Number.isInteger(n) || n < 1) throw new BadRequestException('limit must be a whole number above 0');
    return this.agent.decisions(n);
  }

  /** The agent's book beside the plain book, and where it stands against the gates. */
  @Get('book')
  book() {
    return this.agent.book();
  }

  /** Start a review now. Answers at once; read `GET reviews` for the result. */
  @Post('reviews/run')
  run() {
    return this.agent.start('MANUAL');
  }

  /** The owner's answer to a proposal. Body: { decision: "ACCEPTED" | "REFUSED" } */
  @Post('proposals/:id/decision')
  decide(@Param('id', ParseIntPipe) id: number, @Body() body: { decision?: unknown }) {
    if (body?.decision !== 'ACCEPTED' && body?.decision !== 'REFUSED') {
      throw new BadRequestException('decision must be ACCEPTED or REFUSED');
    }
    const decision: OwnerDecision = body.decision;
    return this.agent.decide(id, decision);
  }
}

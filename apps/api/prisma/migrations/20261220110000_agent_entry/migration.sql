-- The supervisor agent's verdict on each new entry, and its stamps on the trade
-- (docs/decisions/0001-ai-supervisor-agent.md). Safe to run twice.
CREATE TABLE IF NOT EXISTS "AgentDecision" (
    "id" SERIAL NOT NULL,
    "tradeId" INTEGER NOT NULL,
    "signalId" INTEGER NOT NULL,
    "symbol" TEXT NOT NULL,
    "strategyName" TEXT NOT NULL,
    "verdict" TEXT NOT NULL,
    "category" TEXT,
    "reason" TEXT NOT NULL,
    "model" TEXT,
    "promptVersion" TEXT,
    "inputs" JSONB,
    "tradeOpenedAt" TIMESTAMP(3) NOT NULL,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AgentDecision_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "AgentDecision_tradeId_key" ON "AgentDecision"("tradeId");
CREATE INDEX IF NOT EXISTS "AgentDecision_decidedAt_idx" ON "AgentDecision"("decidedAt");
CREATE INDEX IF NOT EXISTS "AgentDecision_verdict_idx" ON "AgentDecision"("verdict");
ALTER TABLE "Trade" ADD COLUMN IF NOT EXISTS "agentApproved" BOOLEAN;
ALTER TABLE "Trade" ADD COLUMN IF NOT EXISTS "agentPaused" BOOLEAN NOT NULL DEFAULT false;

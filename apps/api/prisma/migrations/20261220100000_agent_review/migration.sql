-- The supervisor agent's weekly review and its proposals
-- (docs/decisions/0001-ai-supervisor-agent.md). Safe to run twice.
CREATE TABLE IF NOT EXISTS "AgentReview" (
    "id" SERIAL NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "weekKey" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'WRITING',
    "summary" TEXT,
    "failure" TEXT,
    "model" TEXT,
    "promptVersion" TEXT,
    "facts" JSONB,
    "dropped" JSONB,
    CONSTRAINT "AgentReview_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "AgentReview_createdAt_idx" ON "AgentReview"("createdAt");

CREATE TABLE IF NOT EXISTS "AgentProposal" (
    "id" SERIAL NOT NULL,
    "reviewId" INTEGER NOT NULL,
    "configId" INTEGER NOT NULL,
    "symbol" TEXT NOT NULL,
    "strategyName" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "decision" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AgentProposal_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AgentProposal_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "AgentReview"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "AgentProposal_reviewId_idx" ON "AgentProposal"("reviewId");
CREATE INDEX IF NOT EXISTS "AgentProposal_configId_idx" ON "AgentProposal"("configId");

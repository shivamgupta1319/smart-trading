-- When each company announces results, and the plain "entered near results" stamp on the
-- trade (docs/decisions/0001-ai-supervisor-agent.md). Safe to run twice.
CREATE TABLE IF NOT EXISTS "ResultDate" (
    "id" SERIAL NOT NULL,
    "symbol" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "source" TEXT NOT NULL,
    "purpose" TEXT,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ResultDate_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "ResultDate_symbol_date_key" ON "ResultDate"("symbol", "date");
CREATE TABLE IF NOT EXISTS "ResultDateCheck" (
    "symbol" TEXT NOT NULL,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "nseAnswered" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "ResultDateCheck_pkey" PRIMARY KEY ("symbol")
);
ALTER TABLE "Trade" ADD COLUMN IF NOT EXISTS "nearResults" BOOLEAN;

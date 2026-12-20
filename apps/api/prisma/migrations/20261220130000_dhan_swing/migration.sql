-- Real money for swing trades: a delivery (CNC) position beside the intraday ones, and
-- the account's DDPI flag kept with the login token. Safe to run twice.
ALTER TABLE "DhanPosition" ADD COLUMN IF NOT EXISTS "product" TEXT NOT NULL DEFAULT 'INTRADAY';
ALTER TABLE "DhanToken" ADD COLUMN IF NOT EXISTS "ddpi" BOOLEAN;

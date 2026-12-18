-- India VIX when a trade was opened, sent by the scanner with each signal.
-- A label only: nothing is blocked on it. Idempotent.
ALTER TABLE "Trade"
  ADD COLUMN IF NOT EXISTS "vixAtEntry" DOUBLE PRECISION;

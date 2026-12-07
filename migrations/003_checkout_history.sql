BEGIN;
CREATE TABLE IF NOT EXISTS churchpay_payment_history (
  id uuid PRIMARY KEY,
  domain text NOT NULL,
  group_id text NOT NULL,
  person_id text NOT NULL,
  order_id text,
  payment jsonb NOT NULL,
  reason text NOT NULL,
  archived_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS churchpay_payment_history_registration ON churchpay_payment_history (domain,group_id,person_id);
ALTER TABLE churchpay_payments ADD COLUMN IF NOT EXISTS review_reason text;
-- Revisit pre-upgrade reviews that never requested a capture. The service will
-- check PayPal before archiving them; genuine capture reviews stay untouched.
UPDATE churchpay_payments SET status=CASE WHEN order_id IS NULL THEN 'creating' ELSE 'created' END, checked_at=NULL
WHERE status='review' AND review_reason IS NULL AND NOT capture_requested AND capture_id IS NULL AND paid_at IS NULL;
COMMIT;

ALTER TABLE upload_budget_claims
  ADD COLUMN cleanup_claim_id TEXT CHECK (
    cleanup_claim_id IS NULL OR (
      typeof(cleanup_claim_id) = 'text'
      AND length(cleanup_claim_id) BETWEEN 16 AND 128
    )
  );

CREATE INDEX upload_budget_claims_cleanup_idx
  ON upload_budget_claims (settled_at, expires_at, cleanup_claim_id, claim_id);

CREATE INDEX upload_budget_claims_settled_window_idx
  ON upload_budget_claims (settled_at, window_end, claim_id);

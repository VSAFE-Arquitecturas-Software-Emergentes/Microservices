ALTER TABLE audit_records
  ADD COLUMN pending_tx_hash text,
  ADD COLUMN pending_signed_tx text,
  ADD COLUMN pending_chain_instance text,
  ADD COLUMN pending_at timestamptz,
  ADD COLUMN retry_at timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT audit_submission_is_complete CHECK (
    num_nonnulls(pending_tx_hash, pending_signed_tx, pending_chain_instance, pending_at) IN (0, 4)
  );

CREATE INDEX audit_records_pending_instance
  ON audit_records(pending_chain_instance, pending_at)
  WHERE pending_tx_hash IS NOT NULL;

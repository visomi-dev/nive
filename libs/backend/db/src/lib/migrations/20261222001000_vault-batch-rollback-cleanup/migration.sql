-- Protocol-1 gateways delete only the primary object before removing an expired reservation.
CREATE FUNCTION vault_remember_abandoned_batch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO vault_backup_reclamation (tenant_id, scope_id, domain, id)
  SELECT OLD.tenant_id, OLD.scope_id, 'private-resources', id
  FROM unnest(OLD.additional_ids) AS ids(id)
  ON CONFLICT DO NOTHING;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER vault_remember_abandoned_batch BEFORE DELETE ON vault_backup_staging
FOR EACH ROW WHEN (cardinality(OLD.additional_ids) > 0)
EXECUTE FUNCTION vault_remember_abandoned_batch();
--> statement-breakpoint
-- Vault deletion collects reclamation rows before clearing the reservation. Queue these IDs in
-- the transaction that freezes writes. The gateway still waits for the reservation to expire.
CREATE FUNCTION vault_queue_deleting_batch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  WITH reserved AS (
    UPDATE vault_backup_staging SET additional_ids = '{}'
    FROM vault_backup_staging AS staged
    WHERE vault_backup_staging.scope_id = NEW.id AND staged.scope_id = NEW.id
      AND cardinality(staged.additional_ids) > 0
    RETURNING staged.additional_ids
  )
  INSERT INTO vault_backup_reclamation (tenant_id, scope_id, domain, id)
  SELECT NEW.tenant_id, NEW.id, 'private-resources', id
  FROM reserved CROSS JOIN LATERAL unnest(reserved.additional_ids) AS ids(id)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER vault_queue_deleting_batch AFTER UPDATE OF deleting_backup ON persistence_scopes
FOR EACH ROW WHEN (NEW.deleting_backup)
EXECUTE FUNCTION vault_queue_deleting_batch();

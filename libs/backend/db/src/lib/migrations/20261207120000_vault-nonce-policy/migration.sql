ALTER TABLE "vault_key_devices" ADD COLUMN "write_generation" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "vault_key_devices" ADD COLUMN "accepted_writes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "vault_key_scopes" ADD COLUMN "accepted_writes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "vault_key_scopes" ADD COLUMN "nonce_rotation_required" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
-- Retained events identify their generation. Compaction floors retain only the
-- total through that cursor, so charge the whole floor to the active generation.
WITH RECURSIVE stream_ancestry AS (
  SELECT stream.tenant_id, stream.scope_id, stream.domain, stream.floor_cursor, scope.id AS ancestor, scope.parent_id
  FROM vault_opaque_streams AS stream
  JOIN persistence_scopes AS scope ON (scope.tenant_id, scope.id) = (stream.tenant_id, stream.scope_id)
  UNION ALL
  SELECT stream.tenant_id, stream.scope_id, stream.domain, stream.floor_cursor, parent.id, parent.parent_id
  FROM stream_ancestry AS stream
  JOIN persistence_scopes AS parent ON (parent.tenant_id, parent.id) = (stream.tenant_id, stream.parent_id)
),
backfill AS (
  SELECT registry.tenant_id, registry.scope_id, registry.domain,
    LEAST(1073741824, SUM(stream.floor_cursor + (
      SELECT COUNT(*) FROM vault_opaque_events AS event
      WHERE (event.tenant_id, event.scope_id, event.domain) = (stream.tenant_id, stream.scope_id, stream.domain)
        AND event.cursor > stream.floor_cursor
        AND COALESCE(event.envelope #>> '{context,key,generation}', event.envelope ->> 'generation')
          = registry.generation::text
    ))) AS accepted
  FROM vault_key_scopes AS registry
  JOIN stream_ancestry AS stream ON (stream.tenant_id, stream.ancestor, stream.domain)
    = (registry.tenant_id, registry.scope_id, registry.domain)
  GROUP BY registry.tenant_id, registry.scope_id, registry.domain
)
UPDATE vault_key_scopes AS registry
SET accepted_writes = backfill.accepted::integer, nonce_rotation_required = backfill.accepted >= 1073741824
FROM backfill
WHERE (registry.tenant_id, registry.scope_id, registry.domain) = (backfill.tenant_id, backfill.scope_id, backfill.domain);

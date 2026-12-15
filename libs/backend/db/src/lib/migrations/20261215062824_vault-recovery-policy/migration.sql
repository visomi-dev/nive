-- The existing Nive adapter already allowed recovery on object-backed scopes.
-- Adopt the manifest that declares this grant without changing any vault data.
UPDATE "persistence_tenants"
SET "policy_hash" = '1530ad93957cca4c31c8c3e33c50d502def6706f956a44cb423b6582aa0803de'
WHERE "product" = 'synthetic-example'
  AND "policy_hash" = '41d00d066bad86fcb83843c0ea7976cb0acd8d41bb5b5585c75604af0eb4362e';

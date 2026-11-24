-- 0015_orders.sql
-- Phase 5, milestone 2: orders and products for customer-care bots (D-013, D-015, D-048).
-- Where an account's orders come from (Shopify, an order CSV, or its own API), the orders a
-- CSV brought in, and the product catalog. Orders never go into the search index (D-013).
-- Design: ARCHITECTURE.md §6 "Order connectors" · D-082 – D-085.

-- One order source per account; its bots share it. The Shopify token or the API's signing
-- secret is envelope-encrypted and bound to this row (D-044): order_connectors.secret:<id>.
CREATE TABLE order_connectors (
  id                 uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  kind               text NOT NULL CHECK (kind IN ('shopify', 'csv', 'api')),
  -- Shopify: the shop's domain (kurta-corner.myshopify.com). api: the base URL, https.
  endpoint           text CHECK (length(endpoint) <= 300),
  secret_ciphertext  bytea,
  key_version        integer,
  -- failing: the source refused us (a revoked token); the tools say they can't check.
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'failing')),
  last_error         text CHECK (length(last_error) <= 200),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id),
  CHECK ((kind = 'csv') = (endpoint IS NULL)),
  CHECK ((kind = 'csv') = (secret_ciphertext IS NULL)),
  CHECK ((secret_ciphertext IS NULL) = (key_version IS NULL))
);

CREATE TRIGGER order_connectors_set_updated_at BEFORE UPDATE ON order_connectors
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Orders from the owner's CSV, as of the last upload. Who an order belongs to is kept only as
-- keyed hashes of its phone and email (D-083): enough to match the verified customer, useless
-- in a leaked dump. No addresses, no amounts: only what the tools tell a customer.
CREATE TABLE imported_orders (
  id               uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  -- As the shop writes it ("#1042"), and its letters and digits only ("1042", "ORD1042").
  display_number   text NOT NULL CHECK (length(display_number) BETWEEN 1 AND 64),
  order_key        text NOT NULL CHECK (order_key ~ '^[A-Z0-9]{1,64}$'),
  -- The digits alone, so "1042" finds "ORD-1042".
  order_digits     text CHECK (order_digits ~ '^[0-9]{1,64}$'),
  phone_hash       bytea CHECK (length(phone_hash) = 32),
  email_hash       bytea CHECK (length(email_hash) = 32),
  status           text NOT NULL CHECK (length(status) BETWEEN 1 AND 64),
  tracking_url     text CHECK (tracking_url ~ '^https?://' AND length(tracking_url) <= 2000),
  tracking_number  text CHECK (length(tracking_number) <= 64),
  carrier          text CHECK (length(carrier) <= 64),
  eta              date,
  items            text[] NOT NULL DEFAULT '{}' CHECK (cardinality(items) <= 20),
  placed_at        timestamptz,
  imported_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, order_key),
  CHECK (phone_hash IS NOT NULL OR email_hash IS NOT NULL)
);

CREATE INDEX imported_orders_digits_idx ON imported_orders (tenant_id, order_digits);
CREATE INDEX imported_orders_phone_idx ON imported_orders (tenant_id, phone_hash)
  WHERE phone_hash IS NOT NULL;
CREATE INDEX imported_orders_email_idx ON imported_orders (tenant_id, email_hash)
  WHERE email_hash IS NOT NULL;

-- The account's product catalog, from a products CSV: prices come from these rows, never from
-- text (D-013), in paise (EC-E12). Searched by the search_products tool (D-084).
CREATE TABLE products (
  id           uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  sku          text CHECK (length(sku) BETWEEN 1 AND 64),
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description  text CHECK (length(description) <= 2000),
  price_paise  bigint NOT NULL CHECK (price_paise >= 0),
  -- How many are left, when the CSV says; in_stock either way.
  stock        integer CHECK (stock >= 0),
  in_stock     boolean NOT NULL DEFAULT true,
  url          text CHECK (url ~ '^https?://' AND length(url) <= 2000),
  search       tsvector GENERATED ALWAYS AS (
                 to_tsvector('simple', name || ' ' || coalesce(sku, '') || ' ' || coalesce(description, ''))
               ) STORED,
  imported_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, sku)
);

CREATE INDEX products_search_idx ON products USING gin (search);
CREATE INDEX products_name_trgm_idx ON products USING gin (name gin_trgm_ops);

ALTER TABLE order_connectors ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_connectors FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_connectors TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON order_connectors TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE imported_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE imported_orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON imported_orders TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON imported_orders TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON products TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON products TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

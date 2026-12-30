-- ERC-20 metadata, fetched once per token the first time a stream uses it.
-- Any field can be NULL: symbol(), name() and decimals() are optional in ERC-20.
CREATE TABLE tokens (
  address    text PRIMARY KEY,
  symbol     text,
  name       text,
  decimals   smallint CHECK (decimals BETWEEN 0 AND 255),
  fetched_at timestamptz NOT NULL DEFAULT now()
);

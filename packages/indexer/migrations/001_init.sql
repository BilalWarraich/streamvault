-- One row: which chain and contract this database indexes, and how far.
CREATE TABLE indexer_state (
  id          smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  chain_id    bigint   NOT NULL,
  contract    text     NOT NULL,
  last_block  bigint   NOT NULL
);

-- Block hashes we have committed to. Used to detect reorgs and find the
-- common ancestor. Blocks that carry events are kept; others are pruned.
CREATE TABLE blocks (
  number     bigint PRIMARY KEY,
  hash       text   NOT NULL,
  parent_hash text  NOT NULL,
  timestamp  bigint NOT NULL
);

-- Append-only event log: the source of truth. Everything else is derived.
CREATE TABLE events (
  block_number bigint        NOT NULL REFERENCES blocks (number) ON DELETE CASCADE,
  log_index    integer       NOT NULL,
  tx_hash      text          NOT NULL,
  stream_id    numeric(78,0) NOT NULL,
  kind         text          NOT NULL,
  args         jsonb         NOT NULL,
  PRIMARY KEY (block_number, log_index)
);
CREATE INDEX events_stream_idx ON events (stream_id, block_number, log_index);

-- Read model: a fold over each stream's events. Rebuilt per stream, so a
-- rollback is "delete events, re-fold the streams they touched".
CREATE TABLE streams (
  id            numeric(78,0) PRIMARY KEY,
  sender        text          NOT NULL,
  recipient     text          NOT NULL,
  token         text          NOT NULL,
  deposited     numeric(78,0) NOT NULL,
  withdrawn     numeric(78,0) NOT NULL,
  start_time    bigint        NOT NULL,
  cliff_time    bigint        NOT NULL,
  end_time      bigint        NOT NULL,
  cancelable    boolean       NOT NULL,
  canceled      boolean       NOT NULL,
  burned        boolean       NOT NULL,
  created_block bigint        NOT NULL,
  created_tx    text          NOT NULL,
  updated_block bigint        NOT NULL
);
CREATE INDEX streams_recipient_idx ON streams (recipient);
CREATE INDEX streams_sender_idx ON streams (sender);

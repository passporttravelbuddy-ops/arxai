-- A broker ticket is unique only within one trading account. Two LIVE accounts
-- of one trader can hold the same ticket; the old (user_id, broker_ticket) key
-- made the second account's snapshot overwrite the first one's position row.
-- Widens two unique keys. No row is changed or removed, and every existing row
-- satisfies the wider keys. Not applied by this change: owner runbook.
-- Order: apply BEFORE deploying the code. The previous code also works with
-- these keys. The new code on the old keys refuses the second account's row and
-- reports it; it never overwrites the first.

BEGIN;
CREATE UNIQUE INDEX IF NOT EXISTS arx_live_positions_account_ticket_uq
  ON arx_live_positions (user_id, bridge_connection_id, (coalesce(account_login, '')), broker_ticket);
CREATE INDEX IF NOT EXISTS arx_live_positions_user_ticket_idx
  ON arx_live_positions (user_id, broker_ticket);
DROP INDEX IF EXISTS arx_live_positions_user_ticket_uq;

CREATE UNIQUE INDEX IF NOT EXISTS trade_pool_allocations_user_ticket_position_uidx
  ON trade_pool_allocations (user_id, broker_ticket, (coalesce(broker_position_id, 0)));
DROP INDEX IF EXISTS trade_pool_allocations_user_ticket_uidx;
COMMIT;

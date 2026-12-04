-- Restores the (user_id, broker_ticket) keys. It fails, and changes nothing, when
-- one trader already holds one ticket on two accounts: those rows cannot both
-- exist under the old key and must not be deleted to make it fit.

BEGIN;
CREATE UNIQUE INDEX arx_live_positions_user_ticket_uq ON arx_live_positions (user_id, broker_ticket);
DROP INDEX IF EXISTS arx_live_positions_account_ticket_uq;
DROP INDEX IF EXISTS arx_live_positions_user_ticket_idx;
CREATE UNIQUE INDEX trade_pool_allocations_user_ticket_uidx ON trade_pool_allocations (user_id, broker_ticket);
DROP INDEX IF EXISTS trade_pool_allocations_user_ticket_position_uidx;
COMMIT;

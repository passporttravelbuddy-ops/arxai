// Which connection may receive an operation on something that already exists
// at a broker (a working pending order, an open position).
//
// Broker tickets are unique per trading account only, and the EA acts on the
// ticket alone. With two live terminals, the freshest heartbeat may belong to
// the other account: the operation would be refused there, or would hit a
// different order or position with the same number.
//
// Pure: no DB, no network.

export interface OpsTargetAccount {
  bridgeConnectionId: number | null;
  accountLogin: string | null;
  brokerServer: string | null;
}
interface PoolConnection { id: number; accountNumber: string | null; brokerName: string | null }

const text = (v: string | null | undefined) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);

/**
 * The connections on the target's own account. A re-paired terminal has a new
 * connection id but the same account, so the account decides when both sides
 * state it; the connection id decides only when an account is not known.
 * A target with neither known leaves the pool as it was.
 */
export function connectionsForOpsTarget<T extends PoolConnection>(
  pool: readonly T[], target: OpsTargetAccount | null,
): { ok: true; pool: T[] } | { ok: false; pool: [] } {
  const login = text(target?.accountLogin);
  if (!target || (login == null && target.bridgeConnectionId == null)) return { ok: true, pool: [...pool] };
  const broker = text(target.brokerServer);
  const matched = pool.filter((c) => {
    const account = text(c.accountNumber);
    if (login == null || account == null) return c.id === target.bridgeConnectionId;
    if (account !== login) return false;
    const name = text(c.brokerName);
    return broker == null || name == null || name === broker;
  });
  if (matched.length > 0) return { ok: true, pool: matched };
  // No connection at all: later gates report the missing bridge themselves.
  return pool.length === 0 ? { ok: true, pool: [] } : { ok: false, pool: [] };
}

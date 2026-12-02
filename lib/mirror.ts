import type { Action, ExOrder, Position } from "./exec.js";

export type MirrorPort = {
  balanceUsd(): Promise<number>;
  state(coin: string): Promise<{ position: Position; orders: ExOrder[]; openPositions: number; /** all positions on the account together, USD (optional: the safety check is skipped without it) */ totalNotionalUsd?: number }>;
  mid(coin: string): Promise<number | undefined>;
  szDecimals(coin: string): number | undefined;
  /** `ctx.callId`: the call these actions belong to (customer accounts tag every order with it) */
  apply(actions: Action[], ctx?: { callId: number }): Promise<string[]>;
  /** What Mark itself owns for this call, from fills of orders that carry Mark's id. Required for customer accounts (skipForeign). */
  markNet?(callId: number, sinceMs: number, recover?: boolean): Promise<number>;
  /** Optional safety inputs. Missing = 0 (the owner's own account behaves exactly as before). Customer accounts MUST provide both. */
  dayPnlUsd?(): Promise<number>;
  ordersLastHour?(): Promise<number>;
};

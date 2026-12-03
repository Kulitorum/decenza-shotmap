// In-process replacement for the ws-connections DynamoDB table. Records keep
// the WsConnection shape; the live socket for each id is held alongside, so a
// closed socket removes its record and nothing goes stale.
import type { WsConnection } from './types.js';

/** Minimal socket surface used by broadcast.ts; satisfied by ws's WebSocket. */
export interface ConnectionSocket {
  readonly readyState: number;
  send(data: string | Buffer, cb?: (err?: Error) => void): void;
}

const records = new Map<string, WsConnection>();
const sockets = new Map<string, ConnectionSocket>();

export function attachSocket(connectionId: string, socket: ConnectionSocket): void {
  sockets.set(connectionId, socket);
}

export function getSocket(connectionId: string): ConnectionSocket | undefined {
  return sockets.get(connectionId);
}

/** Called when the socket closes: forget both the socket and its record. */
export function forgetConnection(connectionId: string): void {
  sockets.delete(connectionId);
  records.delete(connectionId);
}

export function connectionCount(): number {
  return sockets.size;
}

// The functions below keep dynamo.ts's signatures. A put replaces the whole
// record, as a DynamoDB PutCommand did (subscribe drops relay fields).

export async function putConnection(connectionId: string, filters?: { country_code?: string }): Promise<void> {
  records.set(connectionId, { connection_id: connectionId, connected_at: Date.now(), ttl: 0, filters });
}

export async function deleteConnection(connectionId: string): Promise<void> {
  records.delete(connectionId);
}

export async function getAllConnections(): Promise<WsConnection[]> {
  return [...records.values()];
}

/** Liveness is tracked by the socket itself; kept for the ping handler. */
export async function updateConnectionTtl(_connectionId: string): Promise<void> {}

export async function putConnectionWithDevice(
  connectionId: string,
  deviceId: string,
  role: 'device' | 'controller',
  pairingTokenHash: string
): Promise<void> {
  records.set(connectionId, {
    connection_id: connectionId,
    connected_at: Date.now(),
    ttl: 0,
    device_id: deviceId,
    role,
    pairing_token_hash: pairingTokenHash,
  });
}

export async function getConnectionsByDeviceId(
  deviceId: string,
  role?: string
): Promise<WsConnection[]> {
  return [...records.values()].filter(c => c.device_id === deviceId && (!role || c.role === role));
}

export async function getConnection(connectionId: string): Promise<WsConnection | null> {
  return records.get(connectionId) ?? null;
}

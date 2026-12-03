import { getAllConnections, getConnection, getConnectionsByDeviceId, getSocket } from './connections.js';
import type { ShotBroadcast, WsConnection } from './types.js';

const OPEN = 1;

function send(connectionId: string, data: string | Buffer): Promise<boolean> {
  const socket = getSocket(connectionId);
  if (!socket || socket.readyState !== OPEN) {
    return Promise.resolve(false);
  }
  return new Promise(resolve => {
    socket.send(data, err => {
      if (err) console.error(`Failed to send to ${connectionId}:`, err);
      resolve(!err);
    });
  });
}

/** Broadcast a shot event to all connected WebSocket clients */
export async function broadcastShot(shot: ShotBroadcast): Promise<{
  sent: number;
  failed: number;
  stale: number;
}> {
  const connections = await getAllConnections();
  const message = JSON.stringify(shot);

  let sent = 0;
  let failed = 0;

  await Promise.all(connections.map(async (conn: WsConnection) => {
    // Tablets and phones (relay roles) never read shots; only the website's map does.
    if (conn.role) {
      return;
    }
    // Check filters
    if (conn.filters?.country_code && shot.country_code !== conn.filters.country_code) {
      return;
    }
    if (await send(conn.connection_id, message)) sent++; else failed++;
  }));

  // Closed sockets drop their record on close, so there is nothing stale to clean up.
  return { sent, failed, stale: 0 };
}

/** Send a message to a specific connection */
export async function sendToConnection(connectionId: string, message: unknown): Promise<boolean> {
  return send(connectionId, JSON.stringify(message));
}

/** Relay a binary WebSocket frame to the paired device/controller */
export async function relayBinary(senderConnectionId: string, binaryData: Buffer): Promise<{ sent: number; failed: number }> {
  const conn = await getConnection(senderConnectionId);
  if (!conn?.device_id || !conn?.role) {
    return { sent: 0, failed: 0 };
  }

  const targetRole = conn.role === 'device' ? 'controller' : 'device';
  const targets = await getConnectionsByDeviceId(conn.device_id, targetRole);

  let sent = 0;
  let failed = 0;
  await Promise.all(targets.map(async (target) => {
    const ok = await sendBinaryToConnection(target.connection_id, binaryData);
    if (ok) sent++; else failed++;
  }));

  return { sent, failed };
}

/** Send binary data to a specific connection */
export async function sendBinaryToConnection(connectionId: string, data: Buffer): Promise<boolean> {
  return send(connectionId, data);
}

/**
 * Tell a device's tablet connection(s) how many phones watch it. The Decenza
 * tablet stops its periodic status push while the count is 0 (still pushing
 * isAwake changes); a tablet that predates this ignores the message.
 */
export async function announceControllers(deviceId: string, toConnectionId?: string): Promise<void> {
  const count = (await getConnectionsByDeviceId(deviceId, 'controller')).length;
  const targets = toConnectionId
    ? [toConnectionId]
    : (await getConnectionsByDeviceId(deviceId, 'device')).map(c => c.connection_id);
  await Promise.all(targets.map(id => sendToConnection(id, { type: 'controllers', count })));
}

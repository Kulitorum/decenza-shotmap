import type { APIGatewayProxyWebsocketEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { deleteConnection, getConnection } from '../shared/db.js';
import { announceControllers } from '../shared/broadcast.js';

export async function handler(event: APIGatewayProxyWebsocketEventV2): Promise<APIGatewayProxyResultV2> {
  const connectionId = event.requestContext.connectionId;

  console.log(`WebSocket disconnect: ${connectionId}`);

  try {
    const conn = await getConnection(connectionId);
    await deleteConnection(connectionId);
    if (conn?.role === 'controller' && conn.device_id) {
      await announceControllers(conn.device_id);
    }
    return { statusCode: 200, body: 'Disconnected' };
  } catch (error) {
    console.error('Failed to delete connection:', error);
    // Return success anyway - connection will be cleaned up by TTL
    return { statusCode: 200, body: 'Disconnected' };
  }
}

import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { deleteLibraryEntry, logLibraryDeletion } from '../shared/db.js';
import { deleteThumbnails } from '../shared/storage.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': process.env.CORS_ORIGIN || '*',
  'Access-Control-Allow-Methods': 'DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Device-Id',
  'Content-Type': 'application/json',
};


export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  if (event.requestContext.http.method === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS };
  }

  const deviceId = event.headers['x-device-id'];
  if (!deviceId || deviceId.trim().length === 0) {
    return {
      statusCode: 401,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: 'X-Device-Id header is required' }),
    };
  }

  const id = event.pathParameters?.id;
  if (!id) {
    return {
      statusCode: 400,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: 'Missing entry id' }),
    };
  }

  try {
    const deleted = await deleteLibraryEntry(id, deviceId);
    if (!deleted) {
      return {
        statusCode: 403,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: 'Entry not found or you are not the owner' }),
      };
    }

    // Log deletion for incremental sync
    await logLibraryDeletion(id);

    // Fire-and-forget: delete thumbnails
    deleteThumbnails(id).catch(err => console.error('Failed to delete thumbnails:', err));

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({ success: true }),
    };
  } catch (error) {
    console.error('Failed to delete library entry:', error);
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: 'Failed to delete library entry' }),
    };
  }
}

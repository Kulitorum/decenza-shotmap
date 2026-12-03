import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { readFile } from 'fs/promises';
import { basename } from 'path';
import { listTranslationFiles } from '../shared/storage.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': process.env.CORS_ORIGIN || '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
  'Cache-Control': 'max-age=60',
};


interface TranslationMeta {
  language?: string;
  displayName?: string;
  nativeName?: string;
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  if (event.requestContext.http.method === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS };
  }

  try {
    const keys = await listTranslationFiles();

    const languages = [];
    for (const key of keys) {
      try {
        const body = await readFile(key, 'utf-8');
        const data = JSON.parse(body) as TranslationMeta;
        languages.push({
          code: data.language || basename(key, '.json'),
          name: data.displayName || '',
          nativeName: data.nativeName || '',
        });
      } catch (e) {
        console.error(`Failed to fetch ${key}:`, e);
      }
    }

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({ languages }),
    };
  } catch (error) {
    console.error('Failed to list translations:', error);
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: 'Failed to list translations' }),
    };
  }
}

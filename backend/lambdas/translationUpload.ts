import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { createHmac, timingSafeEqual } from 'crypto';
import { putTranslation } from '../shared/storage.js';

// Target of the URL translationUploadUrl hands out, replacing the S3 presigned
// PUT. The app PUTs the JSON body to whatever URL it was given.
const PUBLIC_API_BASE = process.env.PUBLIC_API_BASE || 'https://api.decenza.coffee';
const LANG_CODE_RE = /^[a-z]{2,3}(-[a-z]{2})?$/;
const MAX_BYTES = 5 * 1024 * 1024;

function signature(code: string, expires: number): string {
  const key = process.env.UPLOAD_SIGNING_KEY;
  if (!key) throw new Error('UPLOAD_SIGNING_KEY not configured');
  return createHmac('sha256', key).update(`${code}\n${expires}`).digest('hex');
}

export function signTranslationUpload(code: string, ttlSeconds: number): string {
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  return `${PUBLIC_API_BASE}/v1/translations/upload/${code}?expires=${expires}&sig=${signature(code, expires)}`;
}

function reply(statusCode: number, error?: string): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(error ? { error } : { success: true }),
  };
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const code = event.pathParameters?.code || '';
  const expires = Number(event.queryStringParameters?.expires);
  const sig = event.queryStringParameters?.sig || '';
  if (!LANG_CODE_RE.test(code) || !Number.isInteger(expires) || !/^[0-9a-f]{64}$/.test(sig)) {
    return reply(400, 'Invalid upload URL');
  }
  if (expires < Math.floor(Date.now() / 1000)) {
    return reply(403, 'Upload URL expired');
  }
  if (!timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(signature(code, expires), 'hex'))) {
    return reply(403, 'Invalid signature');
  }

  const body = Buffer.from(event.body || '', event.isBase64Encoded ? 'base64' : 'utf-8');
  if (body.length === 0 || body.length > MAX_BYTES) {
    return reply(400, 'Body must be 1 byte to 5 MB');
  }
  try {
    JSON.parse(body.toString('utf-8'));
  } catch {
    return reply(400, 'Body must be JSON');
  }

  await putTranslation(code, body.toString('utf-8'));
  console.log(`Translation uploaded: ${code} (${body.length} bytes)`);
  return reply(200);
}

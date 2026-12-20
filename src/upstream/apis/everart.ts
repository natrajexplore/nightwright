/**
 * The fake EverArt API (api.everart.ai): create a generation, then poll it.
 * The finished generation's image URL is on a reserved `.invalid` host, so it
 * can never resolve, even if something tried to open it.
 */
import { listReplies, objectReplies, route, type ApiProfile, type Json } from '../api.ts';

const WHEN = '2026-12-01T09:00:00.000Z';

function generation(n: number, status: string, imageUrl: string | null): Record<string, Json> {
  return { id: `1500000000000000${String(n).padStart(3, '0')}`, model_id: '5000', status, image_url: imageUrl, type: 'txt2img', created_at: WHEN, updated_at: WHEN };
}

const MESSAGES: Record<number, string> = {
  400: 'Invalid request',
  401: 'Unauthorized: invalid API key',
  403: 'Forbidden',
  404: 'Record not found',
  429: 'Too many requests',
  500: 'Internal server error',
};

export const EVERART_API: ApiProfile = {
  name: 'everart',
  hosts: ['api.everart.ai'],
  errorBody: (status) => ({ message: MESSAGES[status] ?? 'Unknown error' }),
  routes: [
    route('POST', '/v1/models/:id/generations', listReplies((n) => generation(n, 'STARTING', null), (generations) => ({ generations }))),
    route('GET', '/v1/generations/:id', objectReplies({ generation: generation(1, 'SUCCEEDED', 'https://storage.everart.invalid/generations/1500000000000000001.png') }, 'generation', () => generation(1, 'SUCCEEDED', `https://storage.everart.invalid/${'x'.repeat(2_500_000)}.png`))),
  ],
};

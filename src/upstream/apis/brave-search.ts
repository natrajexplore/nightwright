/**
 * The fake Brave Search API (api.search.brave.com): web search, and the two
 * local endpoints the brave-search server's local search calls after a web
 * search that found locations.
 */
import { listReplies, manyItems, route, type ApiProfile, type Json, type RouteReplies } from '../api.ts';

function webResult(n: number): Record<string, Json> {
  return {
    title: `Result ${String(n)}: an article about the query`,
    url: `https://example.test/articles/${String(n)}`,
    description: 'A short summary of the page, as Brave shows it under the link.',
    language: 'en',
    page_age: '2026-11-30T08:00:00',
  };
}

function webSearch(results: Json[], locations?: Json[]): Json {
  return {
    type: 'search',
    query: { original: 'nightwright' },
    web: { type: 'search', results },
    ...(locations === undefined ? {} : { locations: { type: 'locations', results: locations } }),
  };
}

function poi(n: number): Record<string, Json> {
  return {
    id: `loc-${String(n)}`,
    name: `Central Pizza ${String(n)}`,
    address: { streetAddress: `${String(n)} W 59th St`, addressLocality: 'New York', addressRegion: 'NY', postalCode: '10019' },
    coordinates: { latitude: 40.7678, longitude: -73.9718 },
    phone: '+1 212-555-0100',
    rating: { ratingValue: 4.6, ratingCount: 812 },
    openingHours: ['Mo-Su 11:00-23:00'],
    priceRange: '$$',
  };
}

const LOCATIONS = [
  { id: 'loc-1', title: 'Central Pizza 1' },
  { id: 'loc-2', title: 'Central Pizza 2' },
];

const webReplies: RouteReplies = { ...listReplies((n) => webResult(n), (items) => webSearch(items)), ok: webSearch([webResult(1), webResult(2)], LOCATIONS) };

function descriptions(ids: string[]): Json {
  return { type: 'local_descriptions', descriptions: Object.fromEntries(ids.map((id) => [id, `A well-loved place, ${id}.`])) };
}

const descriptionReplies: RouteReplies = {
  ok: descriptions(['loc-1', 'loc-2']),
  empty: descriptions([]),
  missing: {},
  large: () => descriptions(manyItems((n) => `loc-${String(n)}`) as string[]),
};

const CODES: Record<number, [string, string]> = {
  401: ['SUBSCRIPTION_TOKEN_INVALID', 'The provided subscription token is invalid.'],
  404: ['RESOURCE_NOT_FOUND', 'The requested resource was not found.'],
  422: ['VALIDATION', 'Unable to validate request parameter(s).'],
  429: ['RATE_LIMITED', 'Request rate limit exceeded for plan.'],
  500: ['UNKNOWN', 'Unexpected error.'],
};

export const BRAVE_SEARCH_API: ApiProfile = {
  name: 'brave-search',
  hosts: ['api.search.brave.com'],
  errorBody: (status) => {
    const [code, detail] = CODES[status] ?? ['UNKNOWN', 'Unexpected error.'];
    return { type: 'ErrorResponse', error: { id: '6b4e8c2a-0d1f-4c55-9d2e-7a1b3c4d5e6f', status, code, detail }, time: 1764000000 };
  },
  routes: [
    route('GET', '/res/v1/web/search', webReplies),
    route('GET', '/res/v1/local/pois', listReplies((n) => poi(n), (results) => ({ type: 'local_pois', results }))),
    route('GET', '/res/v1/local/descriptions', descriptionReplies),
  ],
};

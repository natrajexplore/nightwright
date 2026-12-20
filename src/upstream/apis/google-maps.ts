/**
 * The fake Google Maps web services (maps.googleapis.com): the six endpoints
 * the google-maps server's seven tools call. Replies use Google's envelope,
 * with its `status` field: `OK`, `ZERO_RESULTS` for an empty list, and
 * `REQUEST_DENIED`, `OVER_QUERY_LIMIT` and the like beside an error status.
 */
import { listReplies, manyItems, objectReplies, route, type ApiProfile, type Json } from '../api.ts';

const LOCATION = { lat: 37.4224764, lng: -122.0842499 };

function envelope(key: string): (items: Json[]) => Json {
  return (items) => ({ [key]: items, status: items.length > 0 ? 'OK' : 'ZERO_RESULTS' });
}

function geocodeResult(n: number): Record<string, Json> {
  return {
    formatted_address: `${String(1599 + n)} Amphitheatre Pkwy, Mountain View, CA 94043, USA`,
    geometry: { location: LOCATION, location_type: 'ROOFTOP' },
    place_id: `ChIJ2eUgeAK6j4ARbn5u_wAGqWA${String(n)}`,
    address_components: [{ long_name: 'Mountain View', short_name: 'Mountain View', types: ['locality', 'political'] }],
    types: ['street_address'],
  };
}

function place(n: number): Record<string, Json> {
  return {
    name: `Blue Bottle Coffee ${String(n)}`,
    formatted_address: `${String(n)} Market St, San Francisco, CA 94103, USA`,
    geometry: { location: { lat: 37.7764, lng: -122.4231 } },
    place_id: `ChIJN1t_tDeuEmsRUsoyG83frY${String(n)}`,
    rating: 4.5,
    types: ['cafe', 'food', 'establishment'],
  };
}

function review(n: number): Record<string, Json> {
  return { author_name: `Reviewer ${String(n)}`, rating: 5, relative_time_description: 'a week ago', text: 'Great coffee and quick service.', time: 1764000000 + n };
}

const DETAILS = {
  name: 'Blue Bottle Coffee',
  formatted_address: '66 Mint St, San Francisco, CA 94103, USA',
  geometry: { location: { lat: 37.7823, lng: -122.4073 } },
  formatted_phone_number: '(510) 653-3394',
  website: 'https://bluebottlecoffee.example.test/',
  rating: 4.4,
  reviews: [review(1)],
  opening_hours: { open_now: true, weekday_text: ['Monday: 7:00 AM – 6:00 PM'] },
};

function matrixRow(n: number): Record<string, Json> {
  return { elements: [{ status: 'OK', distance: { text: `${String(225 + n)} km`, value: 225_000 + n }, duration: { text: '2 hours 30 mins', value: 9000 + n } }] };
}

function elevation(n: number): Record<string, Json> {
  return { elevation: 8729.5 + n, location: { lat: 27.9881, lng: 86.925 }, resolution: 152.7 };
}

function step(n: number): Record<string, Json> {
  return { html_instructions: `Head <b>north</b> for step ${String(n)}`, distance: { text: '0.2 km', value: 200 }, duration: { text: '1 min', value: 60 }, travel_mode: 'DRIVING' };
}

function directionsRoute(n: number): Record<string, Json> {
  return {
    summary: `I-95 S (${String(n)})`,
    legs: [{ distance: { text: '346 km', value: 346_000 }, duration: { text: '3 hours 40 mins', value: 13_200 }, start_address: 'Boston, MA, USA', end_address: 'New York, NY, USA', steps: [step(1), step(2)] }],
  };
}

const STATUSES: Record<number, [string, string]> = {
  401: ['REQUEST_DENIED', 'The provided API key is invalid.'],
  403: ['REQUEST_DENIED', 'This API project is not authorized to use this API.'],
  404: ['NOT_FOUND', 'The requested resource was not found.'],
  429: ['OVER_QUERY_LIMIT', 'You have exceeded your rate-limit for this API.'],
  500: ['UNKNOWN_ERROR', 'An unknown error occurred on the server.'],
};

const API = '/maps/api';

export const GOOGLE_MAPS_API: ApiProfile = {
  name: 'google-maps',
  hosts: ['maps.googleapis.com'],
  errorBody: (status) => {
    const [word, message] = STATUSES[status] ?? ['UNKNOWN_ERROR', 'An unknown error occurred.'];
    return { error_message: message, results: [], status: word };
  },
  routes: [
    route('GET', `${API}/geocode/json`, listReplies((n) => geocodeResult(n), envelope('results'))),
    route('GET', `${API}/place/textsearch/json`, listReplies((n) => place(n), envelope('results'))),
    route('GET', `${API}/place/details/json`, objectReplies({ html_attributions: [], result: DETAILS, status: 'OK' }, 'result', () => ({ ...DETAILS, reviews: manyItems((n) => review(n)) }))),
    route('GET', `${API}/distancematrix/json`, listReplies((n) => matrixRow(n), (rows) => ({ origin_addresses: ['Seattle, WA, USA'], destination_addresses: ['Vancouver, BC, Canada'], rows, status: 'OK' }))),
    route('GET', `${API}/elevation/json`, listReplies((n) => elevation(n), envelope('results'))),
    route('GET', `${API}/directions/json`, listReplies((n) => directionsRoute(n), (routes) => ({ geocoded_waypoints: [], routes, status: routes.length > 0 ? 'OK' : 'ZERO_RESULTS' }))),
  ],
};

/** Headers the preload adds so the fake upstream knows where a call was going. */
export const ORIGINAL_HOST_HEADER = 'x-nw-original-host';
export const ORIGINAL_PROTOCOL_HEADER = 'x-nw-original-protocol';
/** Set by the fake upstream on its answer to a call it does not recognise. */
export const UNRECOGNISED_HEADER = 'x-nw-unrecognised';

/** Environment the preload reads. */
export const FAKE_UPSTREAM_ENV = 'NW_FAKE_UPSTREAM';
export const UPSTREAM_HOSTS_ENV = 'NW_UPSTREAM_HOSTS';

export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  return bare === 'localhost' || bare === '::1' || bare.startsWith('127.') || bare.startsWith('::ffff:127.');
}

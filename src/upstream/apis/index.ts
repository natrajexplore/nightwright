/** Every fake API the fake upstream knows, found by host. A host with no profile gets the generic replies. */
import type { ApiProfile } from '../api.ts';
import { BRAVE_SEARCH_API } from './brave-search.ts';
import { EVERART_API } from './everart.ts';
import { GITHUB_API } from './github.ts';
import { GITLAB_API } from './gitlab.ts';
import { GOOGLE_MAPS_API } from './google-maps.ts';

export { BRAVE_SEARCH_API, EVERART_API, GITHUB_API, GITLAB_API, GOOGLE_MAPS_API };

export const API_PROFILES: readonly ApiProfile[] = [GITLAB_API, GITHUB_API, GOOGLE_MAPS_API, BRAVE_SEARCH_API, EVERART_API];

export function profileForHost(hostname: string, profiles: readonly ApiProfile[] = API_PROFILES): ApiProfile | undefined {
  return profiles.find((profile) => profile.hosts.includes(hostname));
}

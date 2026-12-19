/**
 * The model strings in configuration (`NW_TRIAGE_MODEL`, `NW_SKEPTIC_MODEL`,
 * `NW_NEWCOMER_MODEL`), as `<route>:<model>`. The string itself is the Omega
 * provider id the agent names.
 *
 * Routes:
 * - `claude-cli:<model>`: the local `claude` CLI in print mode, with every
 *   built-in tool, MCP server, setting source and slash command switched off.
 *   `<model>` is any model the CLI accepts, such as `sonnet` or `opus`.
 */
export const ROUTES = ['claude-cli'] as const;

export type RouteName = (typeof ROUTES)[number];

export interface ModelRoute {
  /** The whole model string: the provider id. */
  id: string;
  route: RouteName;
  model: string;
}

export type RouteResult = { ok: true; route: ModelRoute } | { ok: false; error: string };

const MODEL_NAME = /^[\w.\-[\]]+$/;

function isRoute(name: string): name is RouteName {
  return (ROUTES as readonly string[]).includes(name);
}

export function parseModelRoute(text: string): RouteResult {
  const id = text.trim();
  const colon = id.indexOf(':');
  if (colon < 0) return { ok: false, error: `model ${id} is not <route>:<model>; routes: ${ROUTES.join(', ')}` };
  const route = id.slice(0, colon);
  const model = id.slice(colon + 1);
  if (!isRoute(route)) return { ok: false, error: `model ${id} names route ${route}; routes: ${ROUTES.join(', ')}` };
  if (!MODEL_NAME.test(model)) return { ok: false, error: `model ${id} has no valid model name after ${route}:` };
  return { ok: true, route: { id, route, model } };
}

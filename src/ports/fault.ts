/**
 * An infrastructure fault: an external service (GitHub, SonarQube) or the
 * network on the way to it failed. It is not a verdict on the repair, so a
 * step that meets one retries with backoff, then defers the ticket to a later
 * run (`src/ticket/infra-retry.ts`). Adapters throw it, or a subclass, for
 * every failure of the service they wrap.
 */
export interface InfrastructureErrorOptions {
  /** False when trying again at once cannot help, such as a gate that already waited out its deadline. Default true. */
  retryable?: boolean;
}

export class InfrastructureError extends Error {
  /** The service that failed, such as `GitHub`. */
  readonly service: string;
  readonly retryable: boolean;

  constructor(service: string, message: string, options: InfrastructureErrorOptions = {}) {
    super(message);
    this.name = 'InfrastructureError';
    this.service = service;
    this.retryable = options.retryable ?? true;
  }
}

export function isInfrastructureError(error: unknown): error is InfrastructureError {
  return error instanceof InfrastructureError;
}

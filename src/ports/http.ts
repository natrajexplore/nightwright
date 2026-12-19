/**
 * Reading a web API over HTTP: SonarQube's. Every such call goes through this
 * port, so tests use fakes or a local server.
 */
export interface HttpResponse {
  /** The HTTP status, or 0 when no answer came (network fault, timeout). */
  status: number;
  /** The body as text, or what went wrong when `status` is 0. */
  body: string;
}

export interface HttpPort {
  /** Never throws for a fault on the way: the response says so. */
  get(url: string, headers: Readonly<Record<string, string>>): Promise<HttpResponse>;
}

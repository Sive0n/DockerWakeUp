import type { ClientRequest, IncomingMessage, ServerResponse } from "http";
import { touchLastAccess } from "./lastAccess";

export const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS = 120_000;

// Keep live requests in memory, so a proxy restart always starts at zero.
const uploads = new Map<string, Set<ServerResponse>>();
const stopping = new Set<string>();
const transferState = new WeakMap<
  IncomingMessage,
  {
    setUpstream(request: ClientRequest): void;
    observeResponse(response: IncomingMessage): void;
  }
>();

export function trackUpload(
  route: string,
  req: IncomingMessage,
  res: ServerResponse,
  idleTimeoutMs = DEFAULT_UPLOAD_IDLE_TIMEOUT_MS,
): boolean {
  const { headers } = req;
  if (!(Number(headers["content-length"]) > 0) && !headers["transfer-encoding"]) return true;

  if (stopping.has(route)) {
    res.writeHead(503, { "Retry-After": "5" });
    res.end("Service is stopping. Retry the upload shortly.");
    return false;
  }

  let active = uploads.get(route);
  if (!active) {
    active = new Set();
    uploads.set(route, active);
  }
  const requests = active;
  requests.add(res);

  // Node's HTTP server already answered this hop's 100-continue request.
  // Forward the body without a second handshake so http-proxy exposes the upstream request.
  if (headers.expect?.toLowerCase() === "100-continue") delete headers.expect;

  let upstream: ClientRequest | undefined;
  let upstreamResponse: IncomingMessage | undefined;
  const timer = setTimeout(() => {
    console.warn(`Closing stalled upload for ${route} after ${idleTimeoutMs} ms without progress`);
    res.destroy();
  }, idleTimeoutMs);
  timer.unref();
  const progress = () => timer.refresh();

  // The proxy will resume the request when it pipes the body upstream.
  req.pause();
  req.on("data", progress);
  transferState.set(req, {
    setUpstream: (request) => {
      upstream = request;
    },
    observeResponse: (response) => {
      upstreamResponse = response;
      progress();
      response.pause();
      response.on("data", progress);
    },
  });

  const release = () => {
    clearTimeout(timer);
    req.off("data", progress);
    upstreamResponse?.off("data", progress);
    transferState.delete(req);
    res.off("finish", release);
    res.off("close", release);
    if (!requests.delete(res)) return;
    if (requests.size === 0) uploads.delete(route);
    touchLastAccess(route);
    if (!res.writableFinished) {
      upstream?.destroy();
      upstreamResponse?.destroy();
    }
  };
  res.once("finish", release);
  res.once("close", release);
  return true;
}

export function observeUploadUpstream(req: IncomingMessage, upstream: ClientRequest): void {
  transferState.get(req)?.setUpstream(upstream);
}

export function observeUploadResponse(req: IncomingMessage, response: IncomingMessage): void {
  transferState.get(req)?.observeResponse(response);
}

export function hasInFlightUploads(route: string): boolean {
  return (uploads.get(route)?.size ?? 0) > 0;
}

export function claimIdleStop(route: string): boolean {
  if (hasInFlightUploads(route) || stopping.has(route)) return false;
  stopping.add(route);
  return true;
}

export function releaseIdleStop(route: string): void {
  stopping.delete(route);
}

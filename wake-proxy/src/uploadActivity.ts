import type { IncomingMessage, ServerResponse } from "http";
import { touchLastAccess } from "./lastAccess";

// Keep live requests in memory, so a proxy restart always starts at zero.
const uploads = new Map<string, Set<ServerResponse>>();
const stopping = new Set<string>();

export function trackUpload(route: string, req: IncomingMessage, res: ServerResponse): boolean {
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
  const release = () => {
    res.off("finish", release);
    res.off("close", release);
    if (!requests.delete(res)) return;
    if (requests.size === 0) uploads.delete(route);
    touchLastAccess(route);
  };
  res.once("finish", release);
  res.once("close", release);
  return true;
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

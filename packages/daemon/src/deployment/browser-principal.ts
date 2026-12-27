import type { IncomingMessage } from "node:http";
import type { DeploymentActor } from "./actor";

type BrowserActor = Extract<DeploymentActor, { source: "browser" }>;
// An in-process proof set by the browser gateway after cookie verification.
// No request header, proxy address or serialized client field can create it.
const principals = new WeakMap<IncomingMessage, BrowserActor>();
export function setBrowserPrincipal(request: IncomingMessage, actor: BrowserActor) {
  principals.set(request, actor);
}
export function browserPrincipal(request: IncomingMessage) {
  return principals.get(request);
}

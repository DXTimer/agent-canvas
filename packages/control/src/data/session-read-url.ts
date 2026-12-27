/** Older daemons ignore this opt-in; older clients keep receiving full checkpoints.
 * Only clients that understand replay fences should request compact read evidence. */
export function sessionReadUrl(path: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}runtime_state=read`;
}

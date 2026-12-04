let gatewayTurn: Promise<unknown> = Promise.resolve();

/**
 * One lens labelling call at a time across both meaning and whole-note roles.
 * Each call is already three gateway requests, and rapid edits or scrolling
 * would otherwise hit Engine Room's per-minute limit.
 */
export function inTurn<T>(task: () => Promise<T>): Promise<T> {
  const run = gatewayTurn.then(task, task);
  gatewayTurn = run.catch(() => undefined);
  return run;
}

/** Resets the shared gateway queue (intended for tests). */
export function resetGatewayQueue(): void {
  gatewayTurn = Promise.resolve();
}

export function formatLensError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return String(error);
}

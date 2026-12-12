let gatewayTurn: Promise<unknown> = Promise.resolve();
let localTurn: Promise<unknown> = Promise.resolve();

/**
 * Keep provider calls serialized across meaning and whole-note roles. A
 * CPU-only batch can run while an earlier gateway request winds down.
 */
export function inTurn<T>(task: () => Promise<T>, target: "local" | "gateway" = "gateway"): Promise<T> {
  const run = (target === "local" ? localTurn : gatewayTurn).then(task, task);
  const done = run.then(() => undefined, () => undefined);
  if (target === "local") localTurn = done;
  else gatewayTurn = done;
  return run;
}

/** Resets the shared gateway queue (intended for tests). */
export function resetGatewayQueue(): void {
  gatewayTurn = Promise.resolve();
  localTurn = Promise.resolve();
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

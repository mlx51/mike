/** The local supervisor sets this marker on its backend and workers. */
export function isDesktopBackend(): boolean {
  return process.env.MIKE_DESKTOP_BACKEND === "1";
}

export function usesDesktopPi(): boolean {
  return isDesktopBackend() && process.env.MIKE_DESKTOP_MODEL_LAYER !== "ai-sdk";
}

export async function preloadDesktopModelTransport(): Promise<void> {
  if (usesDesktopPi()) await (await import("./pi/models.js")).preloadPiProvider();
}

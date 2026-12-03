export function runDurationMs(
  start: Date | null,
  end: Date | null,
): number | null {
  if (!start || !end) return null;
  const duration = end.getTime() - start.getTime();
  return Number.isFinite(duration) && duration >= 0 ? duration : null;
}

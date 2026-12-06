export function durationLabel(ms: number) {
  if (ms < 1000) return Math.round(ms) + " ms";
  if (ms < 60_000) return (ms / 1000).toFixed(2) + " s";
  if (ms < 3_600_000) return (ms / 60_000).toFixed(1) + " min";
  return (ms / 3_600_000).toFixed(1) + " h";
}

const routingMilliseconds = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

export function routingDurationLabel(microseconds: number) {
  if (microseconds === 0) return "<1 µs";
  if (microseconds < 1000) return microseconds + " µs";
  if (microseconds < 1_000_000) return routingMilliseconds.format(microseconds / 1000) + " ms";
  return durationLabel(microseconds / 1000);
}

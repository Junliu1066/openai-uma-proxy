// Both quota reads and generation requests accept the upstream clock hint,
// never a local-date interpretation or an overflowing millisecond deadline.
export const validTime = value => Number.isFinite(value) && value >= 0 && value <= 8.64e15;

export function retryTime(value, now) {
  if (value == null) {
    return null;
  }
  const seconds = /^\d+(\.\d+)?$/.test(String(value));
  const time = seconds ? now + Math.ceil(Number(value) * 1000) : Date.parse(value);
  if (!seconds && new Date(time).toUTCString() !== value) {
    return null;
  }
  return validTime(time) ? Math.max(now, time) : null;
}

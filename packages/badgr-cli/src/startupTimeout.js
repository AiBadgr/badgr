/** --startup-timeout is in minutes; the API accepts 1-60. Returns an error message, or null when valid/unset. */
export function startupTimeoutError(value) {
  if (value === undefined) return null;
  if (!Number.isInteger(value) || value < 1 || value > 60) {
    return 'startup-timeout must be between 1 and 60 minutes';
  }
  return null;
}

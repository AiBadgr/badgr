// Best-effort redaction for evidence lines pulled from user logs/URLs before
// they're echoed back in the report. Not a guarantee — callers should still
// avoid piping untrusted logs to shared output — but it strips the common
// cases: API tokens, Authorization headers, credentials embedded in URLs,
// home directory usernames, and email addresses.

const PATTERNS = [
  [/\bhf_[A-Za-z0-9]{10,}\b/g, 'hf_[REDACTED]'],
  [/\bsk-[A-Za-z0-9]{10,}\b/g, 'sk-[REDACTED]'],
  [/\bghp_[A-Za-z0-9]{10,}\b/g, 'ghp_[REDACTED]'],
  [/\bAKIA[0-9A-Z]{12,}\b/g, 'AKIA[REDACTED]'],
  [/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]'],
  [/(Authorization:\s*)\S+/gi, '$1[REDACTED]'],
  [/(api[_-]?key["'=:\s]+)[A-Za-z0-9\-._]{8,}/gi, '$1[REDACTED]'],
  [/(token["'=:\s]+)[A-Za-z0-9\-._]{8,}/gi, '$1[REDACTED]'],
  [/(password["'=:\s]+)\S+/gi, '$1[REDACTED]'],
  [/:\/\/([^:@/\s]+):([^:@/\s]+)@/g, '://[REDACTED]:[REDACTED]@'],
  [/\/(home|Users)\/([^/\s]+)/g, '/$1/[user]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
];

export function redactLine(line) {
  if (typeof line !== 'string' || !line) return line;
  let out = line;
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

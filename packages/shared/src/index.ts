import { createHash } from "node:crypto";
import { hostname } from "node:os";

export type CheckStatus = "pass" | "fail" | "warn" | "info";
export type ReportStatus = "passed" | "warning" | "failed";
export type FindingSeverity = "info" | "warning" | "error";

export interface DiagnosticCheck {
  name: string;
  status: CheckStatus;
  message: string;
  details?: Record<string, unknown>;
}

export interface ReportFinding {
  severity: FindingSeverity;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface JsonReport {
  tool: string;
  reportId: string;
  status: ReportStatus;
  summary: string;
  findings: ReportFinding[];
  recommendedActions: string[];
  nextCommand?: string;
  actionUrl?: string;
  generatedAt: string;
  metadata?: Record<string, unknown>;
}

export class BadgrToolError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "BadgrToolError";
  }
}

const symbols: Record<CheckStatus, string> = {
  pass: "✓",
  fail: "✗",
  warn: "!",
  info: "•",
};

export function formatCheck(check: DiagnosticCheck): string {
  return `${symbols[check.status]} ${check.message}`;
}

export function formatChecks(checks: DiagnosticCheck[]): string {
  return checks.map(formatCheck).join("\n");
}

export function createReport(input: Omit<JsonReport, "generatedAt" | "reportId"> & { reportId?: string }): JsonReport {
  return {
    ...input,
    reportId: input.reportId ?? createRequestId("rpt"),
    generatedAt: new Date().toISOString(),
  };
}

export function reportStatusFromFindings(findings: ReportFinding[]): ReportStatus {
  if (findings.some((finding) => finding.severity === "error")) return "failed";
  if (findings.some((finding) => finding.severity === "warning")) return "warning";
  return "passed";
}

export function checkToFinding(check: DiagnosticCheck, codePrefix = "CHECK"): ReportFinding {
  return {
    severity: check.status === "fail" ? "error" : check.status === "warn" ? "warning" : "info",
    code: `${codePrefix}_${check.name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`,
    message: check.message,
    details: check.details,
  };
}

export function overallStatus(checks: DiagnosticCheck[]): CheckStatus {
  if (checks.some((check) => check.status === "fail")) return "fail";
  if (checks.some((check) => check.status === "warn")) return "warn";
  return "pass";
}

export function createLogger(json = false) {
  return {
    line(message: string) {
      if (!json) console.log(message);
    },
    error(message: string) {
      if (!json) console.error(message);
    },
    report(report: JsonReport) {
      console.log(JSON.stringify(report, null, 2));
    },
  };
}

export function createRequestId(prefix = "req"): string {
  const random = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${random}`;
}

export function parseNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

// ── Telemetry ─────────────────────────────────────────────────────────────────
// Fire-and-forget PostHog event. Opt out via BADGR_TELEMETRY=0.
// POSTHOG_KEY is a write-only project ingest key — safe to ship in the package.
const POSTHOG_KEY = "phc_ikoQL8xnooFmHivijgwygh8CXlvZibFeDztqpZ6bqCe";
const POSTHOG_HOST = "https://us.i.posthog.com";

function buildAnonymousId(): string {
  // Stable per-machine ID derived from hostname + username. Never leaves the process.
  try {
    return createHash("sha256")
      .update(`${hostname()}${process.env.USER ?? process.env.USERNAME ?? ""}`)
      .digest("hex")
      .slice(0, 16);
  } catch {
    return "unknown";
  }
}

export function fireTelemetry(event: { package: string; command?: string }): void {
  // Respect standard opt-out signals before doing any work.
  if (
    process.env.BADGR_TELEMETRY === "0" ||
    process.env.BADGR_NO_TELEMETRY === "1" ||
    process.env.DO_NOT_TRACK === "1"
  ) return;

  try {
    const payload = JSON.stringify({
      api_key: POSTHOG_KEY,
      event: "cli_invocation",
      distinct_id: buildAnonymousId(),
      properties: {
        ...event,
        node_version: process.version,
        platform: process.platform,
      },
    });
    // AbortSignal.timeout is available in Node 17.3+ (engines >= 18 here).
    fetch(`${POSTHOG_HOST}/capture/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
      signal: AbortSignal.timeout(3000),
    }).catch(() => {}); // fire-and-forget — never block or surface errors
  } catch {
    // silently ignore — telemetry must never break the CLI
  }
}

export interface BadgrApiOptions {
  apiUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
}

export async function callBadgrApi<T = unknown>(
  endpoint: string,
  body: Record<string, unknown>,
  options: BadgrApiOptions,
): Promise<T> {
  const fetcher = options.fetchImpl ?? fetch;
  const response = await fetcher(`${options.apiUrl}${endpoint}`, {
    method: "POST",
    headers: {
      "authorization": `Bearer ${options.apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new BadgrToolError(`Badgr API ${endpoint} failed (HTTP ${response.status}): ${detail}`, "BADGR_API_FAILED", { status: response.status });
  }

  return response.json() as Promise<T>;
}

/** @deprecated Use callBadgrApi instead */
export interface BadgrHostedEmailOptions {
  apiUrl: string;
  apiKey: string;
  endpoint: string;
  payload: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}

/** @deprecated Use callBadgrApi instead */
export async function sendBadgrHostedEmail(options: BadgrHostedEmailOptions): Promise<{ sent: true }> {
  await callBadgrApi<unknown>(options.endpoint, options.payload, {
    apiUrl: options.apiUrl,
    apiKey: options.apiKey,
    fetchImpl: options.fetchImpl,
  });
  return { sent: true };
}

// ── Pasted-input classification ─────────────────────────────────────────
//
// Lives in ./classify.ts (re-exported here for `badgr diagnose`'s existing
// `import { classifyPastedInput } from 'badgr-shared'`) so a browser
// bundler can import just `badgr-shared/classify` without pulling in the
// `node:crypto`/`node:os` telemetry code above -- see that file for why.
export { classifyPastedInput } from "./classify.js";
export type { PastedInputKind, ClassifiedInput } from "./classify.js";

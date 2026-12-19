import { createHash } from "node:crypto";
import { hostname } from "node:os";
export class BadgrToolError extends Error {
    code;
    details;
    constructor(message, code, details) {
        super(message);
        this.code = code;
        this.details = details;
        this.name = "BadgrToolError";
    }
}
const symbols = {
    pass: "✓",
    fail: "✗",
    warn: "!",
    info: "•",
};
export function formatCheck(check) {
    return `${symbols[check.status]} ${check.message}`;
}
export function formatChecks(checks) {
    return checks.map(formatCheck).join("\n");
}
export function createReport(input) {
    return {
        ...input,
        reportId: input.reportId ?? createRequestId("rpt"),
        generatedAt: new Date().toISOString(),
    };
}
export function reportStatusFromFindings(findings) {
    if (findings.some((finding) => finding.severity === "error"))
        return "failed";
    if (findings.some((finding) => finding.severity === "warning"))
        return "warning";
    return "passed";
}
export function checkToFinding(check, codePrefix = "CHECK") {
    return {
        severity: check.status === "fail" ? "error" : check.status === "warn" ? "warning" : "info",
        code: `${codePrefix}_${check.name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`,
        message: check.message,
        details: check.details,
    };
}
export function overallStatus(checks) {
    if (checks.some((check) => check.status === "fail"))
        return "fail";
    if (checks.some((check) => check.status === "warn"))
        return "warn";
    return "pass";
}
export function createLogger(json = false) {
    return {
        line(message) {
            if (!json)
                console.log(message);
        },
        error(message) {
            if (!json)
                console.error(message);
        },
        report(report) {
            console.log(JSON.stringify(report, null, 2));
        },
    };
}
export function createRequestId(prefix = "req") {
    const random = Math.random().toString(36).slice(2, 10);
    return `${prefix}_${Date.now().toString(36)}_${random}`;
}
export function parseNumber(value) {
    if (value === undefined)
        return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
}
// ── Telemetry ─────────────────────────────────────────────────────────────────
// Fire-and-forget PostHog event. Opt out via BADGR_TELEMETRY=0.
// POSTHOG_KEY is a write-only project ingest key — safe to ship in the package.
const POSTHOG_KEY = "phc_ikoQL8xnooFmHivijgwygh8CXlvZibFeDztqpZ6bqCe";
const POSTHOG_HOST = "https://us.i.posthog.com";
function buildAnonymousId() {
    // Stable per-machine ID derived from hostname + username. Never leaves the process.
    try {
        return createHash("sha256")
            .update(`${hostname()}${process.env.USER ?? process.env.USERNAME ?? ""}`)
            .digest("hex")
            .slice(0, 16);
    }
    catch {
        return "unknown";
    }
}
export function fireTelemetry(event) {
    // Respect standard opt-out signals before doing any work.
    if (process.env.BADGR_TELEMETRY === "0" ||
        process.env.BADGR_NO_TELEMETRY === "1" ||
        process.env.DO_NOT_TRACK === "1")
        return;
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
        }).catch(() => { }); // fire-and-forget — never block or surface errors
    }
    catch {
        // silently ignore — telemetry must never break the CLI
    }
}
export async function callBadgrApi(endpoint, body, options) {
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
    return response.json();
}
/** @deprecated Use callBadgrApi instead */
export async function sendBadgrHostedEmail(options) {
    await callBadgrApi(options.endpoint, options.payload, {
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
//# sourceMappingURL=index.js.map
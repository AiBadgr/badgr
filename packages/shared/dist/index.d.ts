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
export declare class BadgrToolError extends Error {
    readonly code: string;
    readonly details?: Record<string, unknown> | undefined;
    constructor(message: string, code: string, details?: Record<string, unknown> | undefined);
}
export declare function formatCheck(check: DiagnosticCheck): string;
export declare function formatChecks(checks: DiagnosticCheck[]): string;
export declare function createReport(input: Omit<JsonReport, "generatedAt" | "reportId"> & {
    reportId?: string;
}): JsonReport;
export declare function reportStatusFromFindings(findings: ReportFinding[]): ReportStatus;
export declare function checkToFinding(check: DiagnosticCheck, codePrefix?: string): ReportFinding;
export declare function overallStatus(checks: DiagnosticCheck[]): CheckStatus;
export declare function createLogger(json?: boolean): {
    line(message: string): void;
    error(message: string): void;
    report(report: JsonReport): void;
};
export declare function createRequestId(prefix?: string): string;
export declare function parseNumber(value: string | undefined): number | undefined;
export declare function fireTelemetry(event: {
    package: string;
    command?: string;
}): void;
export interface BadgrApiOptions {
    apiUrl: string;
    apiKey: string;
    fetchImpl?: typeof fetch;
}
export declare function callBadgrApi<T = unknown>(endpoint: string, body: Record<string, unknown>, options: BadgrApiOptions): Promise<T>;
/** @deprecated Use callBadgrApi instead */
export interface BadgrHostedEmailOptions {
    apiUrl: string;
    apiKey: string;
    endpoint: string;
    payload: Record<string, unknown>;
    fetchImpl?: typeof fetch;
}
/** @deprecated Use callBadgrApi instead */
export declare function sendBadgrHostedEmail(options: BadgrHostedEmailOptions): Promise<{
    sent: true;
}>;
export { classifyPastedInput } from "./classify.js";
export type { PastedInputKind, ClassifiedInput } from "./classify.js";
//# sourceMappingURL=index.d.ts.map
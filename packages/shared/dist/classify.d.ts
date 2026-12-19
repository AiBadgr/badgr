export type PastedInputKind = "existing_case" | "github_issue" | "repo_url" | "docker_image" | "command" | "text";
export interface ClassifiedInput {
    kind: PastedInputKind;
    body: Record<string, string>;
}
export declare function classifyPastedInput(raw: string): ClassifiedInput;
//# sourceMappingURL=classify.d.ts.map
import { describe, expect, it } from "vitest";
import { classifyPastedInput, formatCheck, overallStatus } from "../src/index.js";

describe("shared", () => {
  it("formats checks and computes aggregate status", () => {
    expect(formatCheck({ name: "connection", status: "pass", message: "connection established" })).toBe("✓ connection established");
    expect(overallStatus([{ name: "timeout", status: "fail", message: "timed out" }])).toBe("fail");
  });
});

describe("classifyPastedInput", () => {
  it("classifies a bare existing-case id", () => {
    expect(classifyPastedInput("repro_abc123")).toEqual({
      kind: "existing_case", body: { case_id: "repro_abc123" },
    });
  });

  it("classifies a case link with a /repro/<id> path", () => {
    expect(classifyPastedInput("https://aibadgr.com/repro/repro_abc123")).toEqual({
      kind: "existing_case", body: { case_id: "repro_abc123" },
    });
  });

  it("classifies a case link with a ?case_id= query param", () => {
    expect(classifyPastedInput("https://aibadgr.com/run-issue?case_id=repro_abc123")).toEqual({
      kind: "existing_case", body: { case_id: "repro_abc123" },
    });
  });

  it("classifies a GitHub issue URL", () => {
    expect(classifyPastedInput("https://github.com/org/repo/issues/42")).toEqual({
      kind: "github_issue", body: { github_url: "https://github.com/org/repo/issues/42" },
    });
  });

  it("classifies a GitHub repository URL (not an issue)", () => {
    expect(classifyPastedInput("https://github.com/huggingface/speech-to-speech")).toEqual({
      kind: "repo_url", body: { repo_url: "https://github.com/huggingface/speech-to-speech" },
    });
  });

  it("classifies a bare Docker image reference", () => {
    expect(classifyPastedInput("vllm/vllm-openai:latest")).toEqual({
      kind: "docker_image", body: { docker_image: "vllm/vllm-openai:latest" },
    });
  });

  it("classifies a single-segment image name", () => {
    expect(classifyPastedInput("python:3.11-slim")).toEqual({
      kind: "docker_image", body: { docker_image: "python:3.11-slim" },
    });
  });

  it("classifies an explicit launch command", () => {
    const raw = "vllm serve facebook/opt-125m";
    expect(classifyPastedInput(raw)).toEqual({ kind: "command", body: { text: raw } });
  });

  it("falls back to text for free-form conversation/prose", () => {
    const raw = "vllm serve crashes with CUDA OOM when I set --gpu-memory-utilization 0.95";
    expect(classifyPastedInput(raw)).toEqual({ kind: "text", body: { text: raw } });
  });

  it("falls back to text for a non-GitHub URL (not a Docker image shape)", () => {
    const raw = "https://example.com/some/error/log";
    expect(classifyPastedInput(raw)).toEqual({ kind: "text", body: { text: raw } });
  });

  it("falls back to text for multi-line pasted content", () => {
    const raw = "Traceback (most recent call last):\n  File \"main.py\", line 1\nRuntimeError: CUDA OOM";
    expect(classifyPastedInput(raw)).toEqual({ kind: "text", body: { text: raw } });
  });

  it("truncates very long text to 50k chars", () => {
    const raw = "x".repeat(60_000);
    expect(classifyPastedInput(raw).body.text.length).toBe(50_000);
  });

  // Locked /run auto-detect spec (Path A vs. Path B routing) -- these
  // command-shaped inputs must classify as "command" so they skip
  // diagnosis and go straight to the shared Check Command flow.
  it("classifies an SGLang launch command", () => {
    const raw = "python -m sglang.launch_server --model-path Qwen/Qwen3-8B --tp 2";
    expect(classifyPastedInput(raw)).toEqual({ kind: "command", body: { text: raw } });
  });

  it("classifies a torchrun command", () => {
    const raw = "torchrun --nproc-per-node=4 train.py";
    expect(classifyPastedInput(raw)).toEqual({ kind: "command", body: { text: raw } });
  });

  it("classifies a custom ./binary invocation with no recognized interpreter", () => {
    const raw = "./my_gpu_app --workers 8";
    expect(classifyPastedInput(raw)).toEqual({ kind: "command", body: { text: raw } });
  });

  it("classifies an absolute-path custom binary invocation", () => {
    const raw = "/opt/app/run.sh --foo bar";
    expect(classifyPastedInput(raw)).toEqual({ kind: "command", body: { text: raw } });
  });

  it("does not classify a bare relative path with no arguments as a command", () => {
    // No argument at all -- indistinguishable from someone just naming a
    // file, not invoking it.
    const raw = "./my_gpu_app";
    expect(classifyPastedInput(raw)).toEqual({ kind: "text", body: { text: raw } });
  });
});

#!/usr/bin/env node
// Embedding Nexus through NexusClient: connect, run one task gated by an authoritative verifier,
// verify receipt_id and receipt() consistency, report provider-reported usage only when present,
// optionally verify the receipt hash chain when NEXUS_EXPERIMENTAL=1, and exit 0 only on VERIFIED.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { NexusClient } = await import(process.env.NEXUS_LIB ?? "local-code-harness");

const here = path.dirname(fileURLToPath(import.meta.url));
const work = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sdk-example-"));
const experimental = process.env.NEXUS_EXPERIMENTAL === "1";
let client;

try {
  fs.cpSync(path.join(here, "project"), work, { recursive: true });
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=example", "-c", "user.email=example@example.invalid", ...args], {
      cwd: work,
      stdio: "ignore",
    });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "start");

  const extraArgs = (process.env.NEXUS_ARGS ?? "").split(/\s+/).filter(Boolean);
  if (experimental && !extraArgs.includes("--record-flight")) extraArgs.push("--record-flight");
  client = new NexusClient({
    workspace: work,
    mode: "review",
    authoritativeVerifier: "node --test",
    deliverableFiles: ["add.js"],
    ...(process.env.NEXUS_ENDPOINT ? { endpoint: process.env.NEXUS_ENDPOINT } : {}),
    ...(process.env.NEXUS_MODEL ? { model: process.env.NEXUS_MODEL } : {}),
    ...(experimental ? { experimental: true } : {}),
    ...(extraArgs.length ? { extraArgs } : {}),
  });

  await client.connect();

  // Only allow normal edits/commands and the operator-configured verifier; deny model-declared verifiers.
  const result = await client.runTask("Fix add() in add.js so that the test in test/add.test.js passes.", {
    onApproval: (request) => {
      if (["run_command", "write_file", "edit_file"].includes(request.tool)) return "approve";
      if (
        request.tool === "verifier" &&
        request.review.kind === "verifier" &&
        request.review.command === "node --test" &&
        request.review.detail === "configured"
      ) {
        return "approve";
      }
      return "deny";
    },
  });

  const receiptEvent = await client.receipt();
  const validationSection = receiptEvent.sections.find((section) => section.title === "Validation receipt");
  const recordedReceiptId = validationSection?.rows.find(([label]) => label === "receipt")?.[1] ?? null;
  const receiptMatches = result.receiptId === recordedReceiptId;
  const receiptMatch = receiptMatches ? "yes" : "no";

  console.log(`outcome: ${result.outcome}`);
  console.log(`execution: ${result.execution}`);
  console.log(`receipt_id: ${result.receiptId ?? "none"}`);
  console.log(`receipt_match: ${receiptMatch}`);
  if (result.usage) {
    const cost = result.usage.costUsd === undefined ? "" : ` cost=${result.usage.costUsd}`;
    console.log(`usage: input=${result.usage.inputTokens} output=${result.usage.outputTokens}${cost}`);
  }
  if (experimental) {
    const chain = await client.verifyReceiptChain();
    console.log(`chain: ${chain.status}`);
  }
  if (!receiptMatches) {
    console.error(`receipt mismatch: turn receipt_id=${result.receiptId ?? "none"} recorded=${recordedReceiptId ?? "none"}`);
  }
  if (result.outcome !== "VERIFIED") {
    console.error(`verification did not pass: outcome=${result.outcome}`);
  }
  process.exitCode = result.outcome === "VERIFIED" && receiptMatches ? 0 : 1;
} finally {
  await client?.close();
  fs.rmSync(work, { recursive: true, force: true });
}

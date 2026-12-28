// T0 inner-loop tier: pure-logic tests that need no network, no real provider and no special host fixtures.
// This is a smoke tier, not a completeness claim: `npm test` remains the PR-required suite.
// `node scripts/test_tiers.mjs --list` prints the file list for CI artefact/metrics reporting.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runner = path.join(cli, "scripts", "run_tests.mjs");

export const UNIT_FILES = [
  "test/expected_errors.test.ts",
  "test/no_ignored_errors.test.ts",
  "test/file_guard.test.ts",
  "test/abort_quiet_stream.test.ts",
  "test/protocol.test.ts",
  "test/run_failure_reason.test.ts",
  "test/delegation_snapshot.test.ts",
  "test/session_bound_resume_save.test.ts",
  "test/protocol_golden.test.ts",
  "test/tui_titles.test.ts",
  "test/provider_recovery_agent.test.ts",
  "test/sdk_bypass_inventory.test.ts",
  "test/sandbox_network_proxy.test.ts",
  "test/diff_coverage.test.ts",
  "test/no_new_any.test.ts",
  "test/security.test.ts",
  "test/tool_grammar.test.ts",
  "test/approval_policy.test.ts",
  "test/remote_execution_discovery.test.ts",
  "test/remote_execution_binding.test.ts",
  "test/remote_execution_client.test.ts",
  "test/remote_execution_store.test.ts",
  "test/remote_execution_authority.test.ts",
  "test/xerj_feedback_privacy.test.ts",
  "test/remote_candidate_plan.test.ts",
  "test/client_tool_grammar.test.ts",
  "test/sdk1_client_resume.test.ts",
  "test/sdk2_library_api.test.ts",
  "test/flight_sanitization.test.ts",
  "test/flight_exclude.test.ts",
  "test/test_shards.test.ts",
  "test/capabilities.test.ts",
  "test/sandbox_profiles.test.ts",
  "test/sandbox_git_settings.test.ts",
  "test/host_git_trust.test.ts",
  "test/keychain.test.ts",
  "test/sandbox_network_allowlist.test.ts",
  "test/rules_discovery.test.ts",
  "test/rules_config.test.ts",
  "test/rules_resolution.test.ts",
  "test/project_rules_imports.test.ts",
  "test/stop_reason.test.ts",
  "test/rules_imports.test.ts",
  "test/rules_scope.test.ts",
  "test/goal_options.test.ts",
  "test/goal_command_wiring.test.ts",
  "test/goal_check_evidence.test.ts",
  "test/goal_verification.test.ts",
  "test/evaluator.test.ts",
  "test/audit_publication_durability.test.ts",
  "test/audit_flight_health.test.ts",
  "test/checkpoint_identity.test.ts",
  "test/memory_schema.test.ts",
  "test/memory_store.test.ts",
  "test/memory_admission.test.ts",
  "test/memory_command.test.ts",
  "test/session_fork.test.ts",
  "test/upgrade_semver.test.ts",
  "test/engine_handshake.test.ts",
  "test/upgrade_safety.test.ts",
  "test/uninstall.test.ts",
  "test/schedule.test.ts",
  "test/session_diff_hunk_payload.test.ts",
  "test/retention_startup.test.ts",
  "test/retention_ack.test.ts",
  "test/retention_scope.test.ts",
  "test/retention_report.test.ts",
  "test/durable_private_writers.test.ts",
  "test/session_export_escaping.test.ts",
  "test/worktrunk_core.test.ts",
  "test/trace.test.ts",
  "test/validation_log_capture.test.ts",
];

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (process.argv.includes("--list")) {
    process.stdout.write(`${UNIT_FILES.join("\n")}\n`);
  } else {
    const child = spawn(process.execPath, [runner, ...UNIT_FILES], {
      cwd: cli,
      stdio: "inherit",
      env: { ...process.env, NEXUS_TEST_TIER: "unit" },
    });
    child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
  }
}

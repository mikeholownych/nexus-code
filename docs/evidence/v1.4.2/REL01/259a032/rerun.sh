#!/usr/bin/env bash
# Reruns the 22 test files that started source files, on the published JavaScript only.
# Usage, in a clean checkout of 259a0328191d23ce80d7ebd0f9abacd53e2069c4 after `npm ci --prefix cli`:
#   bash rerun.sh <directory with the unpacked Linux x86-64 archive>
set -euo pipefail
package=$(realpath "$1")
test "$(git rev-parse HEAD)" = 259a0328191d23ce80d7ebd0f9abacd53e2069c4
rm -rf cli/dist
cp -a "$package/lib/cli/dist" cli/dist
# Each source file now holds the published file of the same name, so no process can load the source.
find cli/src -name '*.ts' ! -name '*.d.ts' | while read -r file; do
  published=${file/#cli\/src/cli\/dist}
  cp "${published%.ts}.js" "$file"
done
# Some tests start the command without NEXUS_CORE_BIN. It then looks where a build puts the worker.
install -D "$package/lib/core/harness-core" core/target/release/harness-core
export NEXUS_CORE_BIN="$package/lib/core/harness-core" NEXUS_TUI_BIN="$package/lib/core/nexus-tui"
# The session bus reaches the keyring of whoever runs this, whatever HOME says.
unset DBUS_SESSION_BUS_ADDRESS
cd cli
status=0
for name in audit_command config inference_transport managed_policy_startup managed_policy_verify \
  operator_config_startup p10_job_stop_crash_recovery p10_process_crash_recovery p10_provider_crash_recovery \
  p10_real_worker_process_crash_recovery plain_output policy_cli provider_cli provider_connect provider_wait_resume \
  quality_change_store retention_startup run_failure_reason session_archive_bounds suspend_resume_acceptance \
  v132_02_acceptance_closure v132_03_acceptance_closure; do
  log=$(mktemp)
  code=0
  home=$(mktemp -d)
  HOME=$home XDG_CONFIG_HOME=$home/.config XDG_DATA_HOME=$home/.local/share XDG_STATE_HOME=$home/.local/state \
    XDG_CACHE_HOME=$home/.cache node --import tsx --test --test-reporter=tap "test/$name.test.ts" > "$log" 2>&1 || { code=$?; status=1; }
  echo "$(node --version) $name exit=$code$(grep -E '^# (pass|fail|skipped) ' "$log" | tr -d '#\n')"
done
exit $status

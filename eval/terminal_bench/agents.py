"""Harbor agents for the head-to-head benchmark (see README.md).

Both agents are installed from release files that the host downloaded and checked against a pinned SHA-256, receive the
same endpoint, limits and turn budget, and append their trial name to the run token so that the host proxy can
attribute tokens and cost. Goose otherwise runs exactly as Harbor's own adapter runs it.
"""

import json
import shlex
from pathlib import Path
from typing import Any, override

import certifi
from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.agents.installed.goose import Goose, GooseOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from pydantic import Field

NEXUS_ROOT = "/opt/nexus-bench"
NEXUS_REPORT = "nexus-report.json"
NEXUS_EXIT = "nexus-exit-code"


def trial_name(logs_dir: Path) -> str:
    """Harbor keeps an agent's logs in <job>/<trial>/agent."""
    return logs_dir.parent.name


async def ensure_ca_bundle(agent: BaseInstalledAgent, environment: BaseEnvironment) -> None:
    """Give both agents the same root certificates where an image has none.

    Goose cannot build its HTTP client without them. Harbor's adapter installs a package for this, which fails on
    images whose package mirror has moved on, and that would count against the competitor.
    """
    await environment.upload_file(Path(certifi.where()), "/tmp/bench-ca.crt")
    await agent.exec_as_root(
        environment,
        command=(
            "bundle=/etc/ssl/certs/ca-certificates.crt; "
            '[ -s "$bundle" ] || { mkdir -p "${bundle%/*}" && cp /tmp/bench-ca.crt "$bundle" && chmod 644 "$bundle"; }; '
            "rm -f /tmp/bench-ca.crt"
        ),
    )


class NexusAgent(BaseInstalledAgent):
    """Runs an installed Nexus release the way an operator would: `nexus run --yes --json`."""

    # The outcome is judged by the task's verifier, never by matching phrases in the agent's output.
    ERROR_PATTERNS = []

    def __init__(
        self,
        logs_dir: Path,
        package: str,
        node: str,
        endpoint: str,
        run_token: str,
        model: str,
        sandbox: str,
        max_turns: int,
        context_limit: int,
        temperature: float | None = None,
        *args: Any,
        **kwargs: Any,
    ):
        super().__init__(logs_dir, *args, **kwargs)
        self._package = Path(package)
        self._node = Path(node)
        self._endpoint = endpoint
        self._run_token = run_token
        self._model = model
        self._sandbox = sandbox
        self._max_turns = int(max_turns)
        self._context_limit = int(context_limit)
        self._temperature = temperature

    @staticmethod
    @override
    def name() -> str:
        return "nexus"

    @override
    def get_version_command(self) -> str | None:
        return f"{self._launcher()} --version"

    def _launcher(self) -> str:
        # Started through its own Node by absolute path: Node is not put on PATH, so the task environment the model
        # sees is the same one every other agent sees.
        return f"NEXUS_HOME={NEXUS_ROOT}/nexus {NEXUS_ROOT}/node/bin/node {NEXUS_ROOT}/nexus/lib/cli/dist/index.js"

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        await ensure_ca_bundle(self, environment)
        await self.exec_as_root(environment, command=f"mkdir -p {NEXUS_ROOT}/nexus {NEXUS_ROOT}/node")
        for source, target in ((self._package, "nexus"), (self._node, "node")):
            remote = f"{NEXUS_ROOT}/{target}.tar.gz"
            await environment.upload_file(source, remote)
            await self.exec_as_root(
                environment,
                command=f"tar -xzf {remote} -C {NEXUS_ROOT}/{target} --strip-components=1 --no-same-owner && rm {remote} && chmod -R a+rX {NEXUS_ROOT}",
            )

    @override
    @with_prompt_template
    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        flags = [
            "run", "--yes", "--json",
            "--sandbox", self._sandbox,
            "-e", self._endpoint,
            "-m", self._model,
            "--context-limit", str(self._context_limit),
            "--max-total-steps", str(self._max_turns),
        ]  # fmt: skip
        if self._temperature is not None:
            flags += ["-t", str(self._temperature)]
        # A turn that ends unverified exits non-zero by design. That is a result, so the code is recorded, and only a
        # run that produced no report counts as a crash.
        await self.exec_as_agent(
            environment,
            command=(
                f'{self._launcher()} {shlex.join(flags)} -w "$PWD" -- {shlex.quote(instruction)} '
                f"> /logs/agent/{NEXUS_REPORT} 2> /logs/agent/nexus-stderr.txt; code=$?; "
                f"echo $code > /logs/agent/{NEXUS_EXIT}; "
                f"[ -s /logs/agent/{NEXUS_REPORT} ] || exit $code"
            ),
            env={
                "LOCAL_LLM_ENDPOINT": self._endpoint,
                "LOCAL_LLM_API_KEY": f"{self._run_token}.{trial_name(self.logs_dir)}",
                "CI": "1",
                "TERM": "dumb",
            },
        )

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        try:
            report = json.loads((self.logs_dir / NEXUS_REPORT).read_text())
        except (OSError, ValueError):
            return
        turn = report.get("turn") or {}
        tokens = report.get("tokenStats") or {}
        context.n_input_tokens = tokens.get("prompt")
        context.n_output_tokens = tokens.get("completion")
        context.metadata = {
            "execution": turn.get("execution"),
            "outcome": turn.get("outcome"),
            "reason": turn.get("reason"),
            "steps": (turn.get("steps") or {}).get("used"),
            "exit_code": report.get("exitCode"),
        }


class PinnedGooseOptions(GooseOptions):
    package: str = Field(description="Host path of the Goose binary from the checked release file.")
    run_token: str = Field(description="Token of the host proxy; not a provider key.")


class PinnedGoose(Goose):
    """Harbor's Goose adapter, installed from a pinned release file instead of whatever the install script fetches."""

    ERROR_PATTERNS = []
    options_model = PinnedGooseOptions

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        # The release binary needs nothing beyond the C and C++ runtimes, so no packages are added to the task image.
        await ensure_ca_bundle(self, environment)
        await environment.upload_file(Path(self.options.package), "/tmp/goose")
        await self.exec_as_root(environment, command="chmod 755 /tmp/goose")
        await self.exec_as_agent(
            environment,
            command='mkdir -p "$HOME/.local/bin" && cp /tmp/goose "$HOME/.local/bin/goose" && "$HOME/.local/bin/goose" --version',
        )
        await self.exec_as_root(environment, command="rm -f /tmp/goose")

    @override
    async def exec_as_agent(self, environment: BaseEnvironment, command: str, env: dict[str, str] | None = None, **kwargs: Any) -> Any:
        if env and env.get("OPENAI_API_KEY"):
            env = {**env, "OPENAI_API_KEY": f"{self.options.run_token}.{trial_name(self.logs_dir)}", "GOOSE_DISABLE_KEYRING": "true"}
        return await super().exec_as_agent(environment, command, env=env, **kwargs)

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/nexus-logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/nexus-logo-light.svg" />
    <img alt="Nexus Code" src="docs/assets/nexus-logo-light.svg" width="360" height="72" />
  </picture>

  <p><strong>开源本地 AI 编程代理与 CLI，致力于让智能体工程在合并前可恢复、可隔离、可验证。</strong></p>

  <p>
    <a href="https://github.com/mikeholownych/nexus-code/releases"><img src="https://img.shields.io/github/v/release/mikeholownych/nexus-code?include_prereleases&style=flat-square&color=blue" alt="GitHub Release" /></a>
    <a href="https://github.com/mikeholownych/nexus-code/actions"><img src="https://img.shields.io/github/actions/workflow/status/mikeholownych/nexus-code/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" /></a>
    <a href="https://github.com/mikeholownych/nexus-code/discussions"><img src="https://img.shields.io/github/discussions/mikeholownych/nexus-code?style=flat-square&color=8957e5&label=Discussions" alt="GitHub Discussions" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT%20%7C%20Apache--2.0-yellow.svg?style=flat-square" alt="License" /></a>
    <a href="docs/DEVELOPMENT.md#release-package"><img src="https://img.shields.io/badge/Platform-Linux%20x86__64-orange?style=flat-square" alt="Platform" /></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%E2%89%A522-brightgreen?style=flat-square" alt="Node.js" /></a>
    <a href="https://www.rust-lang.org/"><img src="https://img.shields.io/badge/Rust-2024%20%7C%201.85%2B-red?style=flat-square" alt="Rust" /></a>
  </p>

  <p><a href="README.md">English</a> | <strong>简体中文</strong></p>
</div>

由原生 Rust Ratatui 终端界面、沙箱化 Rust 工作区工具、Git Worktree 隔离以及通用大模型支持（Ollama、vLLM、llama.cpp、LM Studio、Anthropic Claude、OpenAI、Gemini、Bedrock 与 MCP）共同驱动。

![Nexus Code Ratatui TUI 展示实时内联差异审查与回合控制](docs/reviews/evidence/tui_diff/screens/01-first-edit-wide-active.png)

> **发布状态：** 最新稳定版本为 [v1.4.0](https://github.com/mikeholownych/nexus-code/releases/tag/v1.4.0)。查看 [`docs/releases/v1.4.0.md`](docs/releases/v1.4.0.md) 了解实测验证证据、延后检查项与已知限制。

<details>
<summary><strong>目录</strong></summary>

- [为什么选择 Nexus Code？](#为什么选择-nexus-code)
  - [持久性与验证保障](#持久性与验证保障)
- [快速开始](#快速开始)
  - [1. 安装](#1-安装)
  - [2. 配置推理端点](#2-配置推理端点)
  - [3. 首次运行](#3-首次运行)
- [架构概览](#架构概览)
- [运行模式与工作流](#运行模式与工作流)
  - [交互式终端界面（TUI）](#交互式终端界面tui)
  - [命令行 REPL](#命令行-repl)
  - [非交互式自主执行](#非交互式自主执行)
  - [在 CI 中使用（GitHub Action）](#在-ci-中使用github-action)
- [核心能力](#核心能力)
  - [纵深防御沙箱](#纵深防御沙箱)
  - [Git Worktree 隔离](#git-worktree-隔离)
  - [人在回路（HITL）审批控制](#人在回路hitl审批控制)
  - [上下文预算与成本治理](#上下文预算与成本治理)
  - [通用模型生态与 MCP](#通用模型生态与-mcp)
- [常用命令与斜杠操作](#常用命令与斜杠操作)
- [从源码构建](#从源码构建)
- [仓库结构](#仓库结构)
- [文档索引](#文档索引)
- [参与贡献与社区](#参与贡献与社区)
- [许可证](#许可证)

</details>

---

## 为什么选择 Nexus Code？

Nexus 为受支持的工作流提供三项核心承诺：

- **可恢复的操作：** 长时间运行的任务会持久化执行进度，并可在中断后于有界恢复范围内继续。进程崩溃不会导致未决的外部操作被静默重放；不确定的外部状态会在恢复前先进行核对。详见 [运行器恢复机制](docs/RUNNER.md)。
- **隔离的变更：** 通过 `--worktree`（临时）或 `--worktree-branch <name>`（命名并保留），将代理的修改隔离在独立的 Git worktree 中，不污染当前工作目录。交互式运行中按需开启。详见 [Git Worktree 隔离](docs/WORKTREES.md)。
- **经验证的合并：** 验证结果与待合并的精确 Git 树绑定，验证回执携带 SHA-256 摘要。`nexus worktree merge` 要求该状态存在通过记录；如需绕过，必须显式传入 `--no-verify-receipt --reason` 并记录操作者理由。详见 [验证与合并行为](docs/WORKTREES.md)。

### 持久性与验证保障

| 故障 / 风险类别 | Nexus Code 保障机制 | 证据 / 参考 |
|---|---|---|
| 操作中途 / 流式输出中途 `SIGKILL` | 持久化状态恢复，零静默副作用重放；未决的进行中外部操作在恢复前先核对 | [`docs/RUNNER.md`](docs/RUNNER.md) |
| 未经验证的合并尝试 | 除非存在与当前精确 Git 树匹配的 SHA-256 验证回执，否则 `nexus worktree merge` 拒绝合并 | [`docs/WORKTREES.md`](docs/WORKTREES.md) |
| 故障注入测试套件（T4） | 精确发布产物 45/45 全部通过（9 类故障 × 5 次运行），0 次虚假 `VERIFIED` 声明 | [`docs/releases/v1.3.1.md`](docs/releases/v1.3.1.md) |
| 不可信命令 / 网络外联 | 默认启用沙箱：Linux 使用 `bwrap`，macOS 使用 Seatbelt，可选 Docker（默认禁网）+ 仅文件访问工作进程 + `--read-only` 外联与写入阻断 | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) |

---

## 快速开始

### 1. 安装

适用于 Linux x86-64（glibc 2.35+ 且 Node.js 22+）：

```sh
# 推荐：签名发布安装脚本（内置原生 Rust TUI 与工作区工具引擎）
curl -fsSL https://raw.githubusercontent.com/mikeholownych/nexus-code/main/install.sh | sh
```

请使用发布安装脚本，而不要使用 npm：npm 仓库中的包仍是 v1.3.2。

在 Linux 上还需要安装 [Bubblewrap](https://github.com/containers/bubblewrap)，Nexus 默认在该沙箱中运行命令；缺少它时，除非用 `--sandbox docker` 选择 Docker，或用 `--sandbox none` 在无沙箱保护下运行命令，否则会话不会启动（参见 [Linux 沙箱设置](docs/SANDBOX_PROFILES.md#linux-setup)）。安装脚本会先征求同意，再使用 `sudo` 安装它。也可以自行安装：

```sh
sudo apt-get update && sudo apt-get install -y bubblewrap
```

发布安装脚本会校验 SHA-256 摘要，将程序安装至 `~/.local/lib/nexus`，并在 `~/.local/bin/nexus` 创建符号链接。请确保 `~/.local/bin` 已加入 `PATH`：

```sh
export PATH="$HOME/.local/bin:$PATH"
```

> [!TIP]
> 传入 `--modify-path` 可自动将 `~/.local/bin` 写入 shell 配置文件；完整参数与环境变量（`--version`、`--prefix`、`--force`、`--binary`、`--verify-attestation` 等）请参阅 [安装器选项](quickstart.md#installer-options)。
>
> ```sh
> curl -fsSL https://raw.githubusercontent.com/mikeholownych/nexus-code/main/install.sh | sh -s -- --modify-path
> ```

> [!NOTE]
> 如需固定版本或安装预发布版，可将 `NEXUS_VERSION` 设为 [GitHub Releases](https://github.com/mikeholownych/nexus-code/releases) 中的标签：
> ```sh
> curl -fsSL https://raw.githubusercontent.com/mikeholownych/nexus-code/main/install.sh | NEXUS_VERSION=v1.4.0 sh
> ```

### 2. 配置推理端点

Nexus Code 可连接任意 OpenAI 兼容的本地服务（如 Ollama、llama.cpp、vLLM、LM Studio）或云端模型提供商。

在 `~/.config/nexus/config.env` 中配置端点：

```sh
mkdir -p "$HOME/.config/nexus"
chmod 700 "$HOME/.config/nexus"
cat > "$HOME/.config/nexus/config.env" <<'EOF'
LOCAL_LLM_ENDPOINT=http://localhost:1234/v1
LOCAL_LLM_MODEL=qwen2.5-coder-7b-instruct
LOCAL_LLM_API_KEY=local
EOF
chmod 600 "$HOME/.config/nexus/config.env"
```

如需配置云端模型提供商（Anthropic Claude 或 OpenAI 等），请参阅 [云端提供商指南](docs/CLOUD_PROVIDERS.md)。

### 3. 首次运行

进入任意 Git 仓库并启动 Nexus Code：

```sh
cd /path/to/your/project
nexus
```

---

## 架构概览

Nexus Code 采用混合解耦架构：
1. **前端与终端交互（`core/src/bin/nexus_tui`）：** 基于 Ratatui 与 crossterm 的原生 Rust 二进制，负责差异渲染、事件处理与终端管理。
2. **代理大脑与 Sidecar（`cli/`）：** TypeScript 驱动的执行循环，负责回合调度、大模型对话状态、工具调用、Model Context Protocol（MCP）及上下文压缩。
3. **工作区工具引擎（`core/src/` / `harness-core`）：** Rust 工具集，实现文件操作、统一差异（unified diff）生成、符号解析与命令执行。

```mermaid
graph TD
    User([开发者 / 终端]) <-->|按键输入 / ANSI 输出| TUI[nexus-tui\nRatatui / Rust]
    TUI <-->|stdio NDJSON| Sidecar[Agent Sidecar\nTypeScript / Node.js 22+]

    subgraph Agent Runtime
        Sidecar --> Context[上下文预算与压缩]
        Sidecar --> Approval[审批策略与外联防护]
        Sidecar --> Models[本地与云端大模型\nvLLM / Ollama / Anthropic / OpenAI]
        Sidecar --> MCP[Model Context Protocol 中心]
    end

    Sidecar <-->|CLI / NDJSON| CoreTools[harness-core\nRust 原生引擎]

    subgraph Workspace ["工作区（可选沙箱 / worktree）"]
        CoreTools --> Disk[(项目工作区)]
        CoreTools -.->|--sandbox| Sandbox[Linux bwrap / Docker]
        Sandbox -.-> Disk
        Worktrees[可选 git worktree\n.nexus/worktrees/branch] -.-> Disk
    end
```

---

## 运行模式与工作流

### 交互式终端界面（TUI）
在标准终端中运行 `nexus` 启动全屏交互式 TUI：
```sh
nexus
```
- 实时 Token 流式输出与语法高亮。
- 对 Shell 执行与文件修改提供可视化审批提示。
- 多行输入框与括号粘贴（bracketed paste）支持。
- 使用 `/help` 查看斜杠命令，`/model` 切换模型提供商，或按 `Esc` 取消当前回合。

### 命令行 REPL
适用于终端复用器、远程 SSH 会话或纯文本终端工作流：
```sh
nexus repl
```
提供完整的对话式代理以及基于行的交互审批提示。

### 非交互式自主执行
无需交互界面，直接执行指定目标并在完成后退出：
```sh
nexus run "Add unit tests for the token bucket rate limiter in src/rate_limiter.ts"
```
除非指定 `--mode auto` 或 `--yes`，否则审批提示依然生效；详见 [用户手册](docs/USER_MANUAL.md)。加上 `--worktree-branch <name>` 可在独立的命名 worktree 中运行并保留结果。

### 在 CI 中使用（GitHub Action）
通过 [`action/action.yml`](action/action.yml) 在 GitHub Actions 中直接运行受验证的 Nexus 任务——除非任务完成且通过你指定的 `authoritative-verifier`，否则工作流步骤将失败：

```yaml
- uses: mikeholownych/nexus-code/action@v1.4.0
  with:
    prompt: Fix the failing tests without changing the tests.
    authoritative-verifier: npm test
    provider: openrouter
    model: anthropic/claude-haiku-4.5
  env:
    OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
```

查看 [`examples/`](examples/README.md) 获取可直接运行的示例（受验证完成、worktree 隔离、带 `git.isolate` 的操作、钩子、库嵌入、沙箱配置文件、会话附加、受管运行器与完整 PR 工作流）。如需机器可读的事件流，请使用 `nexus run --output stream-json`（[Schema 说明](docs/STREAM_JSON.md)）。

---

## 核心能力

### 纵深防御沙箱
- **工作区路径隔离：** Rust 文件工具会拒绝工作区之外的路径，包括 `..` 与符号链接逃逸。
- **默认启用的命令沙箱：** 命令在 Linux 上于 Bubblewrap（`bwrap`）中运行，在 macOS 上于 Seatbelt 中运行；`--sandbox docker` 选择 Docker。引擎缺失或不可用时会话拒绝启动并说明修复方法，绝不会自动转为无沙箱运行；`--sandbox none` 显式关闭沙箱。写入模式下的 `bwrap` 会遮蔽 `$HOME`（`~/.ssh`、`~/.aws`、`~/.config/nexus`），仅以只读方式挂载工具链目录（可通过 `NEXUS_SANDBOX_HOME_READONLY` 扩展），默认禁网（除非显式传入 `--sandbox-network`，`--yes` 不会开启网络），并在运行器退出时一并终止子命令。启用 `bwrap` 时，原生工作进程（`harness-core`）本身也在同一沙箱内运行（`--sandbox bwrap` 拒绝在沙箱外启动）。Docker 模式以当前用户 UID 运行摘要固定镜像，丢弃全部 Linux capabilities、挂载只读根文件系统且默认禁网；在 Linux 上工作进程同样运行于容器内。启用沙箱工作进程时，文件工具会由第二个仅文件工作进程处理，它拒绝执行命令且即使启用 `--sandbox-network` 也无网络权限。不使用 `--sandbox` 时，宿主机命令以当前用户权限运行；`--read-only` 在 `bwrap` 可用时会遮蔽 `$HOME`。
- **清理后的命令环境：** `run_command` 不会继承模型密钥、令牌或 `config.env` 中的敏感值。如需透传指定环境变量，必须由操作者显式设置 `NEXUS_COMMAND_ENV_PASSTHROUGH`。
- **外联审批：** 网络工具（`fetch_web`、`search_web`、`browser_*`）在首次访问每个来源（origin）时均会请求确认（除非传入 `--yes`）。Shell 命令的外联由沙箱网络策略限制。

每项保障及其边界详见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)。

### Git Worktree 隔离
借助原生命名 worktree 避免未提交变更污染主工作区（详见 [docs/WORKTREES.md](docs/WORKTREES.md)）：
- 在 `.nexus/worktrees/<branch>`（或配置的同级目录）中运行探索性功能开发，不影响当前检出文件。
- `nexus worktree switch -c <branch>`（或会话内 `/worktree switch -c <branch>`）创建隔离分支检出；`nexus run --worktree-branch <branch> "<task>"` 在隔离 worktree 中运行任务。
- `nexus worktree merge` 将分支压缩、变基并快进合并至默认分支，随后清理 worktree。合并需要有效的通过验证回执（或 `--no-verify-receipt --reason`）；`--ai-message` 可使用已配置模型起草提交说明。
- `nexus worktree prune` 清理已合入默认分支的 worktree（建议先 `--dry-run`），`nexus worktree remove <branch>` 移除指定 worktree，`nexus worktree list --json` 查看列表。

### 人在回路（HITL）审批控制
始终掌控每一次变更：
- **`review` 模式（默认）：** 在文件写入、Shell 命令或网络调用前请求确认。`--yes` 跳过所有确认提示。
- **`auto` 模式（`--mode auto`）：** 写入与命令无需审批即可执行；网络工具首次访问每个来源时仍会询问（Shell 命令不受外联审批管辖）。
- **`read-only` 模式（`--read-only`）：** 仅探索代码，禁止文件修改与非只读命令。

### 上下文预算与成本治理
- 持续追踪模型上下文窗口的 Token 消耗。
- 在上下文余量不足时自动压缩较早的对话回合。
- 支持通过 `NEXUS_CLOUD_MAX_REQUESTS`、`NEXUS_CLOUD_MAX_TOKENS` 和 `NEXUS_CLOUD_MAX_COST_USD` 设置云端用量上限。

### 通用模型生态与 MCP
- 本地推理：原生支持 llama.cpp、Ollama 与 vLLM（详见 [docs/LOCAL_SERVERS.md](docs/LOCAL_SERVERS.md)）。
- 云端模型：内置密钥脱敏与可配置成本治理（详见 [docs/CLOUD_PROVIDERS.md](docs/CLOUD_PROVIDERS.md)）。
- MCP 客户端：通过 `.mcp.json` 或 `~/.config/nexus/mcp.json` 连接外部 MCP 服务器并暴露其工具（详见 [docs/MCP_GUIDE.md](docs/MCP_GUIDE.md)）。

---

## 常用命令与斜杠操作

| 命令 | 快捷键 | 说明 |
|---|---|---|
| `/help` | `/?` | 列出所有斜杠命令与快捷键 |
| `/model` | — | 从已连接的提供商中选择模型（在选择器中按 Ctrl+P 连接新提供商） |
| `/status` | — | 显示工作区、模型、模式、端点与会话信息 |
| `/worktree` | — | 管理探索性 worktree 与命名 worktree（`status`、`discard`、`list`、`path`、`switch`、`remove`、`copy-ignored`、`prune`、`merge`） |
| `/diff` | — | 以语法高亮的统一差异格式显示未提交变更 |
| `/commit` | — | 提交变更；未提供消息时建议 Conventional Commits 格式提交说明 |
| `/doctor` | — | 诊断配置、端点、引擎、Shell 与会话状态 |
| `/tokens` | — | 显示上下文窗口占用与会话 Token 总量 |
| `/receipt` | — | 查看回合结果、验证器证据与验证回执 |
| `/clear` | — | 重置对话上下文以开启全新任务回合 |
| `/exit` | `Ctrl+C` | 退出（运行中按 `Ctrl+C` 取消当前回合，连按两次退出；空闲且输入为空时直接退出） |

---

## 从源码构建

### 前置条件
- **Linux x86-64**（glibc 2.35+）
- **Node.js** 22.0.0 或更高版本及 `npm`
- **Rust** 2024 edition（MSRV 1.85.0+，`rust-toolchain.toml` 固定工具链 1.95.0）及 `cargo`
- **C 编译器与链接器**（`gcc` 或 `clang`）、`make`、`pkg-config`

### 构建步骤

```sh
# 1. 克隆仓库
git clone https://github.com/mikeholownych/nexus-code.git
cd nexus-code

# 2. 安装 CLI 依赖
npm ci --prefix cli

# 3. 构建原生 Rust 二进制与 TypeScript 产物
make build

# 4. 运行测试套件
make test
```

在本地运行完整 CI 测试套件（包含 bubblewrap 隔离测试夹具）：
```sh
sudo make test-ci
```

---

## 仓库结构

```
nexus-code/
├── cli/                   # TypeScript 代理大脑、REPL、斜杠路由与 Sidecar
│   ├── src/               # 代理循环、沙箱适配器、Token 统计与 Git 集成
│   └── test/              # 集成测试与单元测试
├── core/                  # Rust 工作区工具与 Ratatui 终端界面
│   ├── src/bin/nexus_tui/ # 实时 TUI：视图、差异卡片、输入框、Markdown 渲染
│   └── src/               # 文件操作、沙箱、统一差异与语法高亮
├── docs/                  # 架构规范、用户手册与模型提供商指南
├── experiments/           # 实验与度量记录（含 Cloudflare Artifacts 垂直切片）
├── scripts/               # 发布打包、CI 运行脚本与安全门禁
└── tasks/                 # 工作笔记：计划与经验记录
```

---

## 文档索引

浏览 [`docs/`](docs/) 目录中的完整指南：

- **[用户手册](docs/USER_MANUAL.md)：** 交互工作流、审批策略与会话管理完整指南。
- **[快速入门指南](quickstart.md)：** 安装、配置与运行首个任务。
- **[架构参考](docs/ARCHITECTURE.md)：** 深入解析进程模型、安全保障与执行循环。
- **[Worktree 操作指南](docs/WORKTREES.md)：** 隔离分支、回执门禁与受验证合并指南。
- **[本地推理服务指南](docs/LOCAL_SERVERS.md)：** Ollama、LM Studio、vLLM 与 llama.cpp 配置说明。
- **[云端提供商指南](docs/CLOUD_PROVIDERS.md)：** Anthropic、OpenAI、自定义端点配置与密钥脱敏。
- **[开发与发布指南](docs/DEVELOPMENT.md)：** 参与贡献、本地测试门禁、可复现构建与发布流程。
- **[诊断与故障排查](docs/DOCTOR_TROUBLESHOOTING.md)：** 常见环境、沙箱与提供商问题排查。

---

## 参与贡献与社区

欢迎参与贡献：

- **贡献指南：** 提交 Pull Request 前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。
- **行为准则：** 请遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) 中的社区准则。
- **安全披露：** 漏洞报告流程请参阅 [SECURITY.md](SECURITY.md)。
- **项目治理：** 治理与维护者政策记录于 [GOVERNANCE.md](GOVERNANCE.md)。
- **支持与交流：** 通过 [SUPPORT.md](SUPPORT.md) 与 [GitHub Discussions](https://github.com/mikeholownych/nexus-code/discussions) 获取帮助或参与讨论。

---

## 许可证

Nexus Code 采用双重开源许可证：
- TypeScript 代理、CLI、Sidecar（`cli/`）及仓库根目录文件采用 **[MIT 许可证](LICENSE)**。
- Rust 工作区工具与原生终端界面（`core/`）采用 **[Apache-2.0 许可证](https://www.apache.org/licenses/LICENSE-2.0)**（见 `core/Cargo.toml`）。

## Star 趋势

<a href="https://www.star-history.com/?repos=mikeholownych%2Fnexus-code&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=mikeholownych/nexus-code&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=mikeholownych/nexus-code&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=mikeholownych/nexus-code&type=date&legend=top-left" />
 </picture>
</a>

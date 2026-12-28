mod cst;
mod git_ops;
mod runner;
mod search;
mod trigram;

use harness_core::file_ops;

use clap::{Parser, Subcommand};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

#[derive(Parser, Debug)]
#[command(author, version, about = "High-performance Core Engine for Coding Harness", long_about = None)]
struct Cli {
    #[arg(short, long, default_value = ".")]
    workspace: PathBuf,

    /// CS-10 phase 2: serve file, search, parse and git tools only. Every method that starts or controls a command is
    /// refused, so this process never executes one on a request's say-so.
    #[arg(long, global = true)]
    files_only: bool,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Execute a single tool directly from CLI arguments
    Call {
        #[arg(short, long)]
        tool: String,
        #[arg(short, long)]
        args: String,
    },
    /// Start interactive JSON-RPC stdio server for TypeScript integration
    Rpc,
}

#[derive(Debug, Deserialize)]
struct RpcRequest {
    id: Option<Value>,
    method: String,
    params: Value,
}

#[derive(Debug, Serialize)]
struct RpcResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// Set once at startup from `--files-only`; read by every request.
static FILES_ONLY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The methods a files-only worker refuses: everything that starts, lists or ends a command.
const COMMAND_METHODS: [&str; 4] = ["run_command", "cancel", "end_background", "list_services"];

/// How long a cancelled or shut-down command group gets between SIGTERM and SIGKILL.
const CANCEL_GRACE: std::time::Duration = std::time::Duration::from_secs(2);

fn execute_tool(tool_name: &str, params: Value, base_dir: &Path) -> Result<Value, String> {
    execute_request(tool_name, params, base_dir, None)
}

/// `key` identifies the RPC request, so a later `cancel` can end the command it started.
fn execute_request(
    tool_name: &str,
    params: Value,
    base_dir: &Path,
    key: Option<String>,
) -> Result<Value, String> {
    let files_only = FILES_ONLY.load(std::sync::atomic::Ordering::Relaxed);
    if files_only && COMMAND_METHODS.contains(&tool_name) {
        return Err(format!(
            "'{tool_name}' is refused: this worker serves file tools only (--files-only) and runs no commands"
        ));
    }
    match tool_name {
        "hello" => Ok(serde_json::json!({
            "version": env!("CARGO_PKG_VERSION"),
            "protocol": 1,
            "files_only": files_only,
        })),
        "read_file" => {
            let args: file_ops::ReadFileArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid read_file arguments: {e}"))?;
            let res = file_ops::read_file(args, base_dir)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "write_file" => {
            let args: file_ops::WriteFileArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid write_file arguments: {e}"))?;
            let res = file_ops::write_file(args, base_dir)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "edit_file" => {
            let args: file_ops::EditFileArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid edit_file arguments: {e}"))?;
            let res = file_ops::edit_file(args, base_dir)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "list_dir" => {
            let args: search::ListDirArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid list_dir arguments: {e}"))?;
            let res = search::list_dir(args, base_dir)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "search_code" => {
            let args: search::SearchCodeArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid search_code arguments: {e}"))?;
            let res = search::search_code(args, base_dir)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "delete_file" => {
            let args: file_ops::DeleteFileArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid delete_file arguments: {e}"))?;
            let res = file_ops::delete_file(args, base_dir)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "find_files" => {
            let args: search::FindFilesArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid find_files arguments: {e}"))?;
            let res = search::find_files(args, base_dir)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "search_symbols" => {
            let args: search::SearchSymbolsArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid search_symbols arguments: {e}"))?;
            let res = search::search_symbols(args, base_dir)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "run_command" => {
            let args: runner::RunCommandArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid run_command arguments: {e}"))?;
            let res = runner::run_command_tracked(args, base_dir, key.as_deref())?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        // Ends the command started by request `request_id` (TERM, then KILL after a grace period).
        #[cfg(unix)]
        "cancel" => {
            let target = params
                .get("request_id")
                .cloned()
                .unwrap_or(Value::Null)
                .to_string();
            let found = runner::cancel_command(&target, CANCEL_GRACE);
            Ok(serde_json::json!({ "cancelled": found }))
        }
        // Ends background processes that earlier commands left running (`server &`).
        #[cfg(unix)]
        "end_background" => {
            let ended = runner::end_background_commands(CANCEL_GRACE);
            Ok(serde_json::json!({ "ended": ended }))
        }
        // Lists active background services.
        "list_services" => {
            let services = runner::list_services();
            serde_json::to_value(services).map_err(|e| e.to_string())
        }
        "file_info" => {
            let args: file_ops::FileInfoArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid file_info arguments: {e}"))?;
            let res = file_ops::file_info(args, base_dir)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "batch_read" => {
            let args: file_ops::BatchReadArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid batch_read arguments: {e}"))?;
            let res = file_ops::batch_read(args, base_dir)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "file_tree" => {
            let args: search::FileTreeArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid file_tree arguments: {e}"))?;
            let res = search::file_tree(args, base_dir)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "patch_file" => {
            let args: file_ops::PatchFileArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid patch_file arguments: {e}"))?;
            let res = file_ops::patch_file(args, base_dir)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "git_status" => {
            let res = git_ops::git_status(base_dir)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "git_diff" => {
            let args: git_ops::GitDiffArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid git_diff arguments: {e}"))?;
            let res = git_ops::git_diff(args, base_dir)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "git_log" => {
            let args: git_ops::GitLogArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid git_log arguments: {e}"))?;
            let res = git_ops::git_log(args, base_dir)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "cst_symbols" => {
            let args: cst::CstParseArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid cst_symbols arguments: {e}"))?;
            let res = cst::scan_workspace_cst(base_dir, args)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "outline_file" => {
            let args: cst::OutlineFileArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid outline_file arguments: {e}"))?;
            let res = cst::generate_file_outline(base_dir, args)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "trigram_search" => {
            let args: trigram::TrigramSearchArgs = serde_json::from_value(params)
                .map_err(|e| format!("Invalid trigram_search arguments: {e}"))?;
            let res = trigram::execute_trigram_search(args, base_dir)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        _ => Err(format!("Unknown tool: {tool_name}")),
    }
}

// Bound both input allocation and the number of requests awaiting execution or output.
const RPC_LINE_CAP: usize = 16 * 1024 * 1024;
const RPC_IN_FLIGHT: usize = 64;
// Covers cancellation notifications for the bounded CLI ordinary requests.
const RPC_CONTROL_IN_FLIGHT: usize = 64;
const RPC_RESPONSE_QUEUE: usize = 64;

fn admit_rpc(
    method: &str,
    ordinary: &std::sync::Arc<tokio::sync::Semaphore>,
    control: &std::sync::Arc<tokio::sync::Semaphore>,
) -> Result<tokio::sync::OwnedSemaphorePermit, tokio::sync::TryAcquireError> {
    let permits = if matches!(method, "cancel" | "end_background") {
        control
    } else {
        ordinary
    };
    std::sync::Arc::clone(permits).try_acquire_owned()
}

fn busy_response(id: Option<Value>) -> RpcResponse {
    RpcResponse {
        id,
        result: None,
        error: Some("RPC server busy; retry request".into()),
    }
}

// The single input reader must keep accepting cancellation even if stdout
// stalls. Once the bounded rejection lane is full, excess unaccepted requests
// receive no reply and must time out at the caller. Already queued replies keep
// their IDs. No accepted work is discarded.
fn queue_rejection(
    rejections: &tokio::sync::mpsc::Sender<RpcResponse>,
    response: RpcResponse,
) -> bool {
    match rejections.try_send(response) {
        Ok(()) | Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => true,
        Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => false,
    }
}

async fn read_rpc_line(
    reader: &mut (impl tokio::io::AsyncBufRead + Unpin),
    line: &mut Vec<u8>,
) -> std::io::Result<usize> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt};
    line.clear();
    let size = (&mut *reader)
        .take(RPC_LINE_CAP as u64 + 1)
        .read_until(b'\n', line)
        .await?;
    if size > RPC_LINE_CAP {
        // Consume the rest of this frame without allocating it. The next
        // request can still be processed after an oversized frame.
        if !line.ends_with(b"\n") {
            loop {
                let available = reader.fill_buf().await?;
                if available.is_empty() {
                    break;
                }
                let end = available.iter().position(|byte| *byte == b'\n');
                let consumed = end.map_or(available.len(), |index| index + 1);
                reader.consume(consumed);
                if end.is_some() {
                    break;
                }
            }
        }
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "RPC line exceeds byte limit",
        ));
    }
    Ok(size)
}

async fn run_rpc_async(workspace: &Path) {
    use std::sync::Arc;
    use tokio::io::{AsyncWriteExt, BufReader};
    use tokio::sync::{Semaphore, mpsc};

    let mut reader = BufReader::new(tokio::io::stdin());
    let ws = Arc::new(workspace.to_path_buf());
    let ordinary = Arc::new(Semaphore::new(RPC_IN_FLIGHT));
    let control = Arc::new(Semaphore::new(RPC_CONTROL_IN_FLIGHT));
    let (responses, mut output) = mpsc::channel::<RpcResponse>(RPC_RESPONSE_QUEUE);
    // Rejections have their own bounded lane so a full ordinary response queue
    // cannot terminate the daemon or prevent cancellation from being read.
    let (rejections, mut rejected) = mpsc::channel::<RpcResponse>(RPC_RESPONSE_QUEUE);
    let (control_responses, mut control_output) = mpsc::channel::<RpcResponse>(RPC_RESPONSE_QUEUE);
    tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        loop {
            let response = tokio::select! {
                response = output.recv() => response,
                response = rejected.recv() => response,
                response = control_output.recv() => response,
            };
            let Some(response) = response else { break };
            let Ok(mut json) = serde_json::to_vec(&response) else {
                shutdown_and_exit(1).await;
            };
            json.push(b'\n');
            if stdout.write_all(&json).await.is_err() || stdout.flush().await.is_err() {
                shutdown_and_exit(1).await;
            }
        }
    });

    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        for kind in [
            SignalKind::terminate(),
            SignalKind::hangup(),
            SignalKind::interrupt(),
        ] {
            if let Ok(mut stream) = signal(kind) {
                tokio::spawn(async move {
                    if stream.recv().await.is_some() {
                        shutdown_and_exit(143).await;
                    }
                });
            }
        }
    }

    let mut line = Vec::new();
    loop {
        match read_rpc_line(&mut reader, &mut line).await {
            Ok(0) => break,
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::InvalidData => {
                let response = RpcResponse {
                    id: None,
                    result: None,
                    error: Some(err.to_string()),
                };
                if !queue_rejection(&rejections, response) {
                    shutdown_and_exit(1).await;
                }
                continue;
            }
            Err(_) => shutdown_and_exit(1).await,
        }
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let req = match serde_json::from_slice::<RpcRequest>(&line) {
            Ok(req) => req,
            Err(err) => {
                let response = RpcResponse {
                    id: None,
                    result: None,
                    error: Some(format!("Invalid JSON-RPC request: {err}")),
                };
                if !queue_rejection(&rejections, response) {
                    shutdown_and_exit(1).await;
                }
                continue;
            }
        };
        // Cancellation has reserved capacity and never waits behind ordinary tool work.
        let permit = match admit_rpc(&req.method, &ordinary, &control) {
            Ok(permit) => permit,
            Err(_) => {
                let response = busy_response(req.id);
                if !queue_rejection(&rejections, response) {
                    shutdown_and_exit(1).await;
                }
                continue;
            }
        };
        let ws = Arc::clone(&ws);
        let responses = if matches!(req.method.as_str(), "cancel" | "end_background") {
            control_responses.clone()
        } else {
            responses.clone()
        };
        tokio::spawn(async move {
            let _permit = permit;
            let RpcRequest { id, method, params } = req;
            let notification = method == "cancel" && id.is_none();
            let key = id.as_ref().map(|v| v.to_string());
            let result =
                tokio::task::spawn_blocking(move || execute_request(&method, params, &ws, key))
                    .await;
            if notification {
                return;
            }
            let response = match result {
                Ok(Ok(result)) => RpcResponse {
                    id,
                    result: Some(result),
                    error: None,
                },
                Ok(Err(err)) => RpcResponse {
                    id,
                    result: None,
                    error: Some(err),
                },
                Err(err) => RpcResponse {
                    id,
                    result: None,
                    error: Some(format!("Task execution failed: {err}")),
                },
            };
            // Keep the permit while waiting for output capacity. The input loop remains free to cancel.
            if responses.send(response).await.is_err() {
                shutdown_and_exit(1).await;
            }
        });
    }
    shutdown_and_exit(0).await;
}

/// Ends every command group the engine started, then exits.
async fn shutdown_and_exit(code: i32) -> ! {
    #[cfg(unix)]
    {
        let _ = tokio::task::spawn_blocking(|| runner::end_all_commands(CANCEL_GRACE)).await;
    }
    std::process::exit(code);
}

fn parse_flexible_json(input: &str) -> Result<Value, String> {
    if let Ok(v) = serde_json::from_str::<Value>(input) {
        if let Value::String(ref s) = v
            && let Ok(nested) = serde_json::from_str::<Value>(s)
        {
            return Ok(nested);
        }
        return Ok(v);
    }
    let unescaped = input.replace(r#"\""#, "\"");
    if let Ok(v) = serde_json::from_str::<Value>(&unescaped) {
        return Ok(v);
    }
    let trimmed = input.trim_matches(|c| c == '\'' || c == '"');
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        return Ok(v);
    }
    Err(format!("Could not parse JSON arguments: {input}"))
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    FILES_ONLY.store(cli.files_only, std::sync::atomic::Ordering::Relaxed);
    let workspace = std::fs::canonicalize(&cli.workspace).unwrap_or(cli.workspace);

    match cli.command {
        Commands::Call { tool, args } => {
            let params = match parse_flexible_json(&args) {
                Ok(p) => p,
                Err(e) => {
                    eprintln!("Error: {e}");
                    std::process::exit(1);
                }
            };
            match execute_tool(&tool, params, &workspace) {
                Ok(res) => {
                    println!("{}", serde_json::to_string_pretty(&res).unwrap());
                }
                Err(e) => {
                    eprintln!("Error executing {tool}: {e}");
                    std::process::exit(1);
                }
            }
        }
        Commands::Rpc => {
            // If the client dies without closing stdin, the kernel delivers SIGTERM, which runs the same shutdown.
            #[cfg(target_os = "linux")]
            unsafe {
                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
            }
            run_rpc_async(&workspace).await;
        }
    }
}

#[cfg(test)]
mod rpc_limit_tests {
    use super::*;

    #[test]
    fn cancellation_keeps_reserved_capacity_when_ordinary_work_is_full() {
        let ordinary = std::sync::Arc::new(tokio::sync::Semaphore::new(1));
        let control = std::sync::Arc::new(tokio::sync::Semaphore::new(2));
        let permit = admit_rpc("run_command", &ordinary, &control).unwrap();
        assert!(admit_rpc("read_file", &ordinary, &control).is_err());
        let cancel = admit_rpc("cancel", &ordinary, &control).unwrap();
        let end = admit_rpc("end_background", &ordinary, &control).unwrap();
        assert!(admit_rpc("cancel", &ordinary, &control).is_err());
        drop((permit, cancel, end));
        assert!(admit_rpc("read_file", &ordinary, &control).is_ok());
        let response = busy_response(Some(serde_json::json!(42)));
        assert_eq!(response.id, Some(serde_json::json!(42)));
        assert!(response.error.unwrap().contains("busy"));
    }

    #[tokio::test]
    async fn saturated_output_lanes_do_not_prevent_control_admission() {
        let (ordinary, _receiver) = tokio::sync::mpsc::channel::<RpcResponse>(1);
        let (rejections, mut rejected) = tokio::sync::mpsc::channel::<RpcResponse>(1);
        ordinary.send(busy_response(None)).await.unwrap();
        assert!(queue_rejection(
            &rejections,
            busy_response(Some(serde_json::json!(7)))
        ));
        assert!(queue_rejection(
            &rejections,
            busy_response(Some(serde_json::json!(8)))
        ));
        let ordinary_permits = std::sync::Arc::new(tokio::sync::Semaphore::new(0));
        let control = std::sync::Arc::new(tokio::sync::Semaphore::new(1));
        assert!(admit_rpc("cancel", &ordinary_permits, &control).is_ok());
        assert_eq!(
            rejected.recv().await.unwrap().id,
            Some(serde_json::json!(7))
        );
        assert!(rejected.try_recv().is_err());
    }

    #[tokio::test]
    async fn rejects_oversized_rpc_lines_without_reading_the_remainder() {
        let data = vec![b'x'; RPC_LINE_CAP + 2];
        let mut reader = tokio::io::BufReader::new(data.as_slice());
        let mut line = Vec::new();
        let err = read_rpc_line(&mut reader, &mut line).await.unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        assert_eq!(line.len(), RPC_LINE_CAP + 1);
    }

    #[tokio::test]
    async fn oversized_frame_does_not_consume_the_next_request() {
        let mut data = vec![b'x'; RPC_LINE_CAP + 100];
        data.extend_from_slice(b"\n{\"id\":1}\n");
        let mut reader = tokio::io::BufReader::new(data.as_slice());
        let mut line = Vec::new();
        assert_eq!(
            read_rpc_line(&mut reader, &mut line)
                .await
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::InvalidData
        );
        read_rpc_line(&mut reader, &mut line).await.unwrap();
        assert_eq!(line, b"{\"id\":1}\n");
    }

    #[tokio::test]
    async fn accepts_complete_lines_at_the_limit() {
        let mut data = vec![b'x'; RPC_LINE_CAP - 1];
        data.push(b'\n');
        let mut reader = tokio::io::BufReader::new(data.as_slice());
        let mut line = Vec::new();
        assert_eq!(
            read_rpc_line(&mut reader, &mut line).await.unwrap(),
            RPC_LINE_CAP
        );
    }
}

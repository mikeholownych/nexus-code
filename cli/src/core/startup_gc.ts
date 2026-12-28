import pc from "picocolors";
import { SessionManager, latestWorkspaceSessionId } from "../session.js";
import { DEFAULT_AUTO_GC_TIME_BUDGET_MS, maybeRunDailyGc } from "./retention.js";

export interface StartupSessionOptions {
  resume?: string | boolean;
  continue?: boolean;
  workspace?: string;
  forkSession?: string;
}

/**
 * Test-only input: widens the start-up pass budget so a starved runner (coverage instrumentation, a loaded host) cannot
 * turn a correct bounded pass into a false failure. It is not an operator setting: only whole milliseconds from the
 * default budget up to two minutes are honoured, and anything else is ignored, so it can neither disable the bound
 * nor shorten it below the product default, and it is ignored unless NODE_ENV is exactly "test".
 */
export const STARTUP_BUDGET_ENV = "NEXUS_GC_STARTUP_BUDGET_MS";
const MAX_STARTUP_BUDGET_MS = 120_000;

export function startupBudgetMs(env: NodeJS.ProcessEnv = process.env): number | undefined {
  // Honoured only inside a test run (`NODE_ENV=test`, which the test helpers set): an inherited value in a production
  // or unset environment must never change how long a launch can wait on collection.
  if (env.NODE_ENV !== "test") return undefined;
  const raw = env[STARTUP_BUDGET_ENV];
  if (raw === undefined || !/^\d{1,7}$/.test(raw)) return undefined;
  const value = Number(raw);
  return value >= DEFAULT_AUTO_GC_TIME_BUDGET_MS && value <= MAX_STARTUP_BUDGET_MS ? value : undefined;
}

/**
 * The session a start-up is about to open (a resumed id, a unique prefix, the latest session, or the source of a fork),
 * resolved the way the REPL resolves it so the daily collection can leave it alone. `skip` means the request cannot be
 * resolved to one session (an ambiguous prefix or an unreadable store): collecting then could remove the very record the
 * operator is about to name, so that start runs no pass.
 */
export function startupSessionToProtect(options: StartupSessionOptions, sessions: SessionManager): { id?: string; skip?: true } {
  try {
    if (options.forkSession !== undefined) return { id: sessions.resolveResumeId(String(options.forkSession)) ?? undefined };
    if (options.continue) return { id: latestWorkspaceSessionId(sessions, options.workspace ?? process.cwd()) };
    if (!options.resume) return { id: undefined };
    if (options.resume === true || options.resume === "latest") return { id: sessions.listSessions()[0]?.id };
    return { id: sessions.resolveResumeId(options.resume) ?? undefined };
  } catch {
    return { skip: true };
  }
}

/**
 * The bounded daily collection for a start-up. Awaited by the caller before the viewer takes over the process: the
 * viewer launch is synchronous and ends in `process.exit`, so work scheduled behind it never ran (D215). The resumed
 * session is protected before anything is planned (D214).
 */
export async function runStartupGc(
  options: StartupSessionOptions,
  context: { home?: string; sessions?: SessionManager } = {},
): Promise<void> {
  try {
    const protect = startupSessionToProtect(options, context.sessions ?? new SessionManager());
    if (protect.skip) return;
    const res = await maybeRunDailyGc({ home: context.home, currentSessionId: protect.id, timeBudgetMs: startupBudgetMs() });
    if (res.status === "needs_acknowledgement" && res.notice) {
      console.error(pc.yellow(`\n[Notice] ${res.notice}\n`));
    }
  } catch {
    // Collection is best effort and must never block a start-up.
  }
}

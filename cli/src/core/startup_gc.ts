import * as os from "node:os";
import pc from "picocolors";
import { SessionManager } from "../session.js";
import { maybeRunDailyGc } from "./retention.js";

export interface StartupSessionOptions {
  resume?: string | boolean;
  forkSession?: string;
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
    const res = await maybeRunDailyGc({ home: context.home ?? os.homedir(), currentSessionId: protect.id });
    if (res.status === "needs_acknowledgement" && res.notice) {
      console.error(pc.yellow(`\n[Notice] ${res.notice}\n`));
    }
  } catch {
    // Collection is best effort and must never block a start-up.
  }
}

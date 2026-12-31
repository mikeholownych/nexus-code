import { DesktopError, sameScope, type Scope, type Method, type Input, type Output } from "./protocol.js";
import { RpcClient } from "./rpc.js";
import { parseWorkspaceUri } from "./uri.js";

export type ScopedMethod = Exclude<Method, "host.hello" | "workspace.open">;
/** A controller-side session binds calls to one host generation and negotiated capabilities. */
export class WorkspaceSession {
  private closed = false;
  constructor(private readonly rpc: RpcClient, readonly scope: Readonly<Scope>, private readonly capabilities: ReadonlySet<ScopedMethod>) {}
  request<M extends ScopedMethod>(method: M, input: Omit<Input<M>, keyof Scope>, signal?: AbortSignal): Promise<Output<M>> {
    if (this.closed || !this.capabilities.has(method)) throw new DesktopError("denied", "Operation unavailable");
    const params = { ...input, ...this.scope } as Input<M>;
    const data = params as unknown as Record<string, unknown>;
    for (const key of ["uri", "root", "cwd"]) if (typeof data[key] === "string") parseWorkspaceUri(data[key] as string, this.scope.workspaceId);
    return this.rpc.request(method, params, signal);
  }
  stream(id: string, scope: Scope, receive: (data: Buffer | null, terminal?: string) => void): void {
    if (this.closed || !sameScope(this.scope, scope)) throw new DesktopError("denied", "Foreign stream");
    this.rpc.registerStream(id, this.scope, receive);
  }
  close(): void { this.closed = true; }
}

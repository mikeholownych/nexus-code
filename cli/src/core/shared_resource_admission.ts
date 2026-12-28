/** Cross-operation, same-host admission for configured inference-resource slots. */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ensurePrivateDir, writeFileDurably } from "./durable_file.js";
import { acquireFileGuard, releaseFileGuard, releaseFileGuards, type FileGuard } from "./file_guard.js";
import type { ResourceDescriptor } from "./resources.js";
import { MAX_CONCURRENT_UNITS } from "./operation_schema.js";

/** Persistent lock files are never unlinked while other processes may hold their inodes. Bound unique identities. */
export const MAX_SHARED_RESOURCE_IDENTITIES = 1_024;
export const MAX_SHARED_RESOURCE_CAPACITY = MAX_CONCURRENT_UNITS;

interface CapacityRecord {
  format: "NEXUS_RESOURCE_ADMISSION";
  version: 1;
  capacity: number;
}

export interface ResourceSlotLease {
  /** Idempotently releases this unit's kernel-owned slot. */
  release(): void;
  /** Descriptor for a trusted child supervisor to inherit so the slot survives parent-process death. */
  readonly inheritedFd?: number;
}

export interface ExecutionResourceVector {
  cpuMilli: number;
  memoryBytes: number;
}

interface WeightedLeaseRecord {
  format: "NEXUS_WEIGHTED_RESOURCE_LEASE";
  version: 1;
  id: string;
  capacity: ExecutionResourceVector;
  request: ExecutionResourceVector;
}

function validateVector(value: ExecutionResourceVector, label: string): void {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== 2 || !Object.keys(value).includes("cpuMilli") || !Object.keys(value).includes("memoryBytes") ||
      !Number.isSafeInteger(value.cpuMilli) || value.cpuMilli < 1 || !Number.isSafeInteger(value.memoryBytes) || value.memoryBytes < 1) {
    throw new ResourceAdmissionConflictError(`${label} must contain positive safe-integer CPU and memory reservations; admission refused`);
  }
}

function readWeightedLease(file: string, expectedId: string): WeightedLeaseRecord {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) throw new ResourceAdmissionConflictError("weighted resource lease metadata is redirected or missing; admission refused");
  if ((typeof process.getuid === "function" && stat.uid !== process.getuid()) || (stat.mode & 0o077) !== 0 || stat.nlink !== 1) {
    throw new ResourceAdmissionConflictError("weighted resource lease metadata has unsafe ownership or permissions; admission refused");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { throw new ResourceAdmissionConflictError("weighted resource lease metadata is unreadable; admission refused"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ResourceAdmissionConflictError("weighted resource lease metadata is invalid; admission refused");
  const record = parsed as Partial<WeightedLeaseRecord>;
  if (
    record.format !== "NEXUS_WEIGHTED_RESOURCE_LEASE" || record.version !== 1 || record.id !== expectedId ||
    Object.keys(parsed).some((key) => !["format", "version", "id", "capacity", "request"].includes(key))
  ) throw new ResourceAdmissionConflictError("weighted resource lease metadata is invalid; admission refused");
  validateVector(record.capacity as ExecutionResourceVector, "stored weighted resource capacity");
  validateVector(record.request as ExecutionResourceVector, "stored weighted resource request");
  if (record.request!.cpuMilli > record.capacity!.cpuMilli || record.request!.memoryBytes > record.capacity!.memoryBytes) {
    throw new ResourceAdmissionConflictError("stored weighted resource request exceeds its capacity; admission refused");
  }
  return record as WeightedLeaseRecord;
}

export class ResourceAdmissionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResourceAdmissionConflictError";
  }
}

function canonicalEndpoint(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new ResourceAdmissionConflictError("resource endpoint is not a valid URL; shared admission refused");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ResourceAdmissionConflictError("resource endpoint must use HTTP or HTTPS; shared admission refused");
  }
  // Credentials and query strings can contain secrets. They are not part of the stored key material.
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.toString();
}

function resourceKey(resource: ResourceDescriptor): string {
  const identity = JSON.stringify({
    provider: resource.provider.trim().toLowerCase(),
    providerId: resource.providerId?.trim().toLowerCase() ?? "",
    endpoint: canonicalEndpoint(resource.endpoint),
    // A declared serving pool spans models, so it replaces the model component of the slot identity.
    model: resource.pool ? "" : resource.model,
    pool: resource.pool ?? "",
    // Account is a non-secret identity label/fingerprint in ResourceDescriptor; hash it before persistence.
    account: resource.account ?? "default",
  });
  return createHash("sha256").update(identity).digest("hex");
}

function capacityOf(resource: ResourceDescriptor, operatorMaximum: number): number {
  const declared = resource.maxConcurrentUnits ?? operatorMaximum;
  if (!Number.isSafeInteger(declared) || declared < 1 || declared > MAX_CONCURRENT_UNITS) {
    throw new ResourceAdmissionConflictError("resource maxConcurrentUnits is invalid; shared admission refused");
  }
  // A workspace operation spec may supply this descriptor. It can lower the operator-owned ceiling, never raise it.
  return Math.min(declared, operatorMaximum);
}

function ensureAdmissionDirectory(dir: string): void {
  ensurePrivateDir(dir);
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("resource admission directory is redirected");
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("resource admission directory is not owned by the running user");
  if ((stat.mode & 0o077) !== 0) throw new Error("resource admission directory has unsafe permissions");
}

function readCapacity(file: string): CapacityRecord | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.isSymbolicLink()) throw new ResourceAdmissionConflictError("shared resource admission record is redirected; admission refused");
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new ResourceAdmissionConflictError("shared resource admission record has a foreign owner; admission refused");
  if ((stat.mode & 0o077) !== 0 || stat.nlink !== 1) throw new ResourceAdmissionConflictError("shared resource admission record has unsafe permissions; admission refused");
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") throw new ResourceAdmissionConflictError("shared resource admission record disappeared while being read; admission refused");
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ResourceAdmissionConflictError("shared resource admission record is unreadable; admission refused");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ResourceAdmissionConflictError("shared resource admission record is invalid; admission refused");
  }
  const record = parsed as Partial<CapacityRecord>;
  if (
    record.format !== "NEXUS_RESOURCE_ADMISSION" ||
    record.version !== 1 ||
    !Number.isSafeInteger(record.capacity) ||
    (record.capacity ?? 0) < 1 ||
    (record.capacity ?? 0) > MAX_CONCURRENT_UNITS ||
    Object.keys(parsed).some((key) => !["format", "version", "capacity"].includes(key))
  ) {
    throw new ResourceAdmissionConflictError("shared resource admission record is invalid; admission refused");
  }
  return record as CapacityRecord;
}

/**
 * Atomically reserves slots across operation IDs and Nexus processes on the same host/filesystem.
 * `operatorMaxUnits` is the operator-owned ceiling; a resource descriptor can lower it, never raise it. Concurrent
 * effective declarations for one identity must agree; an active mismatch fails closed.
 */
// Ownership transfers only after the enclosing guard has closed successfully.
function releaseBeforeTransfer(parent: FileGuard, acquired: FileGuard | null): void {
  try {
    releaseFileGuard(parent);
  } catch (error) {
    try { releaseFileGuard(acquired); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "Could not release admission guards"); }
    throw error;
  }
}

export class SharedResourceAdmission {
  constructor(
    private readonly directory: string,
    private readonly options: { operatorMaxUnits?: number; guardWaitMs?: number; maxResourceIdentities?: number } = {},
  ) {
    const operatorMaxUnits = options.operatorMaxUnits ?? 1;
    const guardWaitMs = options.guardWaitMs ?? 1_000;
    const maxResourceIdentities = options.maxResourceIdentities ?? MAX_SHARED_RESOURCE_IDENTITIES;
    if (!Number.isSafeInteger(operatorMaxUnits) || operatorMaxUnits < 1 || operatorMaxUnits > MAX_CONCURRENT_UNITS) {
      throw new Error(`invalid operator shared-resource capacity; expected 1..${MAX_CONCURRENT_UNITS}`);
    }
    if (!Number.isSafeInteger(guardWaitMs) || guardWaitMs < 0) throw new Error("invalid resource admission guard wait bound");
    if (!Number.isSafeInteger(maxResourceIdentities) || maxResourceIdentities < 1 || maxResourceIdentities > MAX_SHARED_RESOURCE_IDENTITIES) {
      throw new Error(`invalid shared-resource identity bound; expected 1..${MAX_SHARED_RESOURCE_IDENTITIES}`);
    }
  }

  private get operatorMaxUnits(): number {
    return this.options.operatorMaxUnits ?? 1;
  }

  private get guardWaitMs(): number {
    return this.options.guardWaitMs ?? 1_000;
  }

  private get maxResourceIdentities(): number {
    return this.options.maxResourceIdentities ?? MAX_SHARED_RESOURCE_IDENTITIES;
  }

  private acquireIdentityGuard(prefix: string): FileGuard | null {
    const catalog = acquireFileGuard(path.join(this.directory, "catalog.guard"), {
      label: "Shared resource catalog guard",
      waitMs: this.guardWaitMs,
    });
    if (!catalog) return null;
    try {
      const guardPath = `${prefix}.guard`;
      const exists = fs.lstatSync(guardPath, { throwIfNoEntry: false }) !== undefined;
      if (!exists) {
        const registered = fs.readdirSync(this.directory).filter((name) => /^[0-9a-f]{64}\.guard$/.test(name)).length;
        if (registered >= this.maxResourceIdentities) {
          throw new ResourceAdmissionConflictError(
            `shared resource identity limit (${this.maxResourceIdentities}) reached; refusing to create another admission record`,
          );
        }
      }
      try {
        const acquired = acquireFileGuard(guardPath, { label: "Shared resource admission guard", waitMs: this.guardWaitMs });
        releaseBeforeTransfer(catalog, acquired);
        return acquired;
      } catch (error) {
        throw new ResourceAdmissionConflictError(`cannot establish shared resource admission: ${(error as Error).message}`);
      }
    } finally {
      releaseFileGuard(catalog);
    }
  }

  acquire(resource: ResourceDescriptor): ResourceSlotLease | null {
    const key = resourceKey(resource);
    const capacity = capacityOf(resource, this.operatorMaxUnits);
    return this.acquireKey(key, capacity, "shared inference resource", "Shared inference resource slot", false);
  }

  /** Reserves a bounded named local resource using the same cross-process kernel slot mechanism. */
  acquireNamed(name: string, capacity: number, label: string): ResourceSlotLease | null {
    if (!/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(name)) {
      throw new ResourceAdmissionConflictError("named shared resource identity is invalid; admission refused");
    }
    if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > MAX_CONCURRENT_UNITS) {
      throw new ResourceAdmissionConflictError(`named shared resource capacity is invalid; expected 1..${MAX_CONCURRENT_UNITS}`);
    }
    if (typeof label !== "string" || !/^[a-z][a-z0-9 -]{0,63}$/i.test(label)) {
      throw new ResourceAdmissionConflictError("named shared resource label is invalid; admission refused");
    }
    const key = createHash("sha256").update(JSON.stringify({ kind: "named", name })).digest("hex");
    return this.acquireKey(key, capacity, `shared ${label}`, `Shared ${label} slot`, true);
  }

  /**
   * Reserves an operator-supplied CPU/memory estimate across independent operation runners on this host.
   * Active declarations for one canonical home must agree; a request larger than the operator capacity is a hard
   * configuration error, while temporary aggregate exhaustion returns null. Kernel leases are reconciled after a
   * process crash on the next admission attempt.
   */
  acquireExecutionResources(request: ExecutionResourceVector, capacity: ExecutionResourceVector): ResourceSlotLease | null {
    validateVector(request, "execution resource request");
    validateVector(capacity, "operator execution resource capacity");
    if (request.cpuMilli > capacity.cpuMilli || request.memoryBytes > capacity.memoryBytes) {
      throw new ResourceAdmissionConflictError(
        `execution resource request (${request.cpuMilli} milliCPU, ${request.memoryBytes} bytes) exceeds the operator shared capacity (${capacity.cpuMilli} milliCPU, ${capacity.memoryBytes} bytes)`,
      );
    }

    ensureAdmissionDirectory(this.directory);
    const key = createHash("sha256").update(JSON.stringify({ kind: "weighted-operation-resources-v1" })).digest("hex");
    const prefix = path.join(this.directory, key);
    const mutex = this.acquireIdentityGuard(prefix);
    if (!mutex) return null;

    let held: FileGuard | null = null;
    let metadataPath: string | undefined;
    try {
      let usedCpu = 0;
      let usedMemory = 0;
      const activeFiles = fs.readdirSync(this.directory).filter((name) => name.startsWith(`${key}.weighted-`) && name.endsWith(".json"));
      if (activeFiles.length > MAX_SHARED_RESOURCE_IDENTITIES) {
        throw new ResourceAdmissionConflictError("weighted resource lease count exceeded its safe bound; admission refused");
      }
      for (const name of activeFiles) {
        const id = name.slice(`${key}.weighted-`.length, -".json".length);
        if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ResourceAdmissionConflictError("weighted resource lease identity is invalid; admission refused");
        const currentMetadata = path.join(this.directory, name);
        const record = readWeightedLease(currentMetadata, id);
        const guardPath = `${prefix}.weighted-${id}.guard`;
        const probe = acquireFileGuard(guardPath, { label: "Weighted resource lease probe" });
        if (!probe) {
          if (record.capacity.cpuMilli !== capacity.cpuMilli || record.capacity.memoryBytes !== capacity.memoryBytes) {
            throw new ResourceAdmissionConflictError("active operations declare different shared CPU/memory capacities; admission refused");
          }
          if (usedCpu > Number.MAX_SAFE_INTEGER - record.request.cpuMilli || usedMemory > Number.MAX_SAFE_INTEGER - record.request.memoryBytes) {
            throw new ResourceAdmissionConflictError("weighted resource totals exceed safe integer accounting; admission refused");
          }
          usedCpu += record.request.cpuMilli;
          usedMemory += record.request.memoryBytes;
        } else {
          // All lease creation and reconciliation is serialized by the identity guard. It is safe to remove a stale
          // guard inode while this process owns it; future callers cannot open it until this critical section ends.
          try { fs.unlinkSync(currentMetadata); } finally {
            try { fs.unlinkSync(guardPath); } finally { releaseFileGuard(probe); }
          }
        }
      }
      if (usedCpu + request.cpuMilli > capacity.cpuMilli || usedMemory + request.memoryBytes > capacity.memoryBytes) return null;

      const id = randomUUID();
      const guardPath = `${prefix}.weighted-${id}.guard`;
      held = acquireFileGuard(guardPath, { label: "Weighted operation resource lease" });
      if (!held) throw new ResourceAdmissionConflictError("cannot establish weighted resource lease; admission refused");
      metadataPath = path.join(this.directory, `${key}.weighted-${id}.json`);
      const record: WeightedLeaseRecord = {
        format: "NEXUS_WEIGHTED_RESOURCE_LEASE",
        version: 1,
        id,
        capacity,
        request,
      };
      try {
        writeFileDurably(metadataPath, JSON.stringify(record));
      } catch (error) {
        releaseFileGuard(held);
        held = null;
        try { fs.unlinkSync(guardPath); } catch {}
        throw error;
      }

      releaseBeforeTransfer(mutex, held);
      const lease = held;
      held = null;
      return {
        release: () => {
          let releaseMutex: FileGuard | null = null;
          try { releaseMutex = this.acquireIdentityGuard(prefix); } catch { /* the next admission reconciles the closed lease */ }
          try {
            releaseFileGuard(lease);
            if (releaseMutex) {
              try { fs.unlinkSync(metadataPath!); } catch {}
              try { fs.unlinkSync(`${prefix}.weighted-${id}.guard`); } catch {}
            }
          } finally {
            if (releaseMutex) releaseFileGuard(releaseMutex);
          }
        },
      };
    } finally {
      releaseFileGuards([held, mutex]);
    }
  }

  private acquireKey(key: string, capacity: number, scope: string, slotLabel: string, inheritSlot: boolean): ResourceSlotLease | null {
    ensureAdmissionDirectory(this.directory);
    const prefix = path.join(this.directory, key);
    const mutex = this.acquireIdentityGuard(prefix);
    if (!mutex) return null;

    let slot: FileGuard | null = null;
    try {
      const capacityFile = `${prefix}.json`;
      const existing = readCapacity(capacityFile);
      if (!existing && this.probeActiveSlots(prefix, MAX_CONCURRENT_UNITS, scope, slotLabel) > 0) {
        throw new ResourceAdmissionConflictError(`${scope} admission metadata is missing while a slot is active; admission refused`);
      }
      if (existing && existing.capacity !== capacity) {
        const active = this.probeActiveSlots(prefix, existing.capacity, scope, slotLabel);
        if (active > 0) {
          throw new ResourceAdmissionConflictError(
            `active operations declare different capacities (${existing.capacity} and ${capacity}) for the same ${scope}`,
          );
        }
      }
      const effectiveCapacity = existing?.capacity === capacity ? existing.capacity : capacity;
      for (let index = 0; index < effectiveCapacity; index++) {
        try {
          slot = acquireFileGuard(`${prefix}.slot-${index}`, { label: slotLabel });
        } catch (error) {
          throw new ResourceAdmissionConflictError(`cannot reserve ${scope} slot: ${(error as Error).message}`);
        }
        if (slot) break;
      }
      if (!slot) return null;
      if (!existing || existing.capacity !== effectiveCapacity) {
        try {
          writeFileDurably(capacityFile, JSON.stringify({ format: "NEXUS_RESOURCE_ADMISSION", version: 1, capacity: effectiveCapacity } satisfies CapacityRecord));
        } catch (error) {
          releaseFileGuard(slot);
          slot = null;
          throw error;
        }
      }
      releaseBeforeTransfer(mutex, slot);
      const held = slot;
      slot = null;
      return {
        ...(inheritSlot ? { inheritedFd: held.fd } : {}),
        release: () => releaseFileGuard(held),
      };
    } finally {
      releaseFileGuards([slot, mutex]);
    }
  }

  private probeActiveSlots(prefix: string, capacity: number, scope: string, slotLabel: string): number {
    let active = 0;
    for (let index = 0; index < capacity; index++) {
      if (!fs.existsSync(`${prefix}.slot-${index}`)) continue;
      let probe: FileGuard | null;
      try {
        probe = acquireFileGuard(`${prefix}.slot-${index}`, { label: slotLabel });
      } catch (error) {
        throw new ResourceAdmissionConflictError(`cannot inspect ${scope} slots: ${(error as Error).message}`);
      }
      if (probe) releaseFileGuard(probe);
      else active++;
    }
    return active;
  }
}

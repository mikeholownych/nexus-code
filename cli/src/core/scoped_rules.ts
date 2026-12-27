/**
 * RULES2: path-scoped Markdown rules reach the model when a file they cover is read or about to be edited.
 *
 * The startup prompt keeps the rules that apply to every path, byte for byte, for the whole conversation. A rule whose
 * `paths` match only a touched file is rendered for each request instead, so it never enters stored history and is
 * recomputed after a compaction. An edit proposed before the model could see a rule that covers its file is held, not
 * run: the rule is added to the next request and the model proposes the edit again.
 */
import path from "node:path";
import { resolveRules, type ResolveRulesInput, type RulesResolution } from "../rules/projection.js";
import { editTarget } from "../file_diff.js";

type RuleInput = Omit<ResolveRulesInput, "targets" | "admittedFirst">;

const MAX_TARGETS = 256;
const HEADER = "### Path-scoped project rules\nThese rules apply because the current turn reads or edits files they cover.";

/** Workspace-relative path with `/` separators, or undefined outside the workspace. */
export function ruleTarget(workspace: string, file: string): string | undefined {
  const relative = path.relative(path.resolve(workspace), path.resolve(workspace, file));
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
  return relative.split(path.sep).join("/");
}

export interface ScopedRulesSection {
  readonly text: string | null;
  /** Mandatory rules that did not fit; the turn must stop rather than continue without them. */
  readonly omittedMandatory: readonly string[];
  readonly resolution: RulesResolution | null;
}

export class ScopedRules {
  /** Each rule by source id, with the digest of the version the model was given. */
  private startup: ReadonlyMap<string, string> = new Map();
  private readonly turnTargets = new Set<string>();
  private readonly candidate = new Set<string>();
  /** Rules in the last admitted request; undefined until one was admitted this turn. */
  private shown: ReadonlyMap<string, string> | undefined;
  private projected: ReadonlyMap<string, string> = new Map();
  private readonly held = new Set<string>();
  private targetsIncomplete = false;

  setStartup(sources: ReadonlyMap<string, string>): void {
    this.startup = sources;
  }

  /** A new turn keeps the candidate's verification targets and drops the previous turn's prompt targets. */
  beginTurn(): void {
    this.turnTargets.clear();
    this.held.clear();
    this.shown = undefined;
  }

  /** The request built from the last projection is about to be sent. */
  admitted(): void {
    this.shown = this.projected;
  }

  note(targets: Iterable<string>): void {
    for (const target of targets) {
      this.add(this.turnTargets, target);
      this.add(this.candidate, target);
    }
  }

  private add(set: Set<string>, target: string): void {
    if (set.has(target)) return;
    // Forgetting a touched path could hide a required check, so an overflow is reported instead of evicting one.
    if (set.size >= MAX_TARGETS) { this.targetsIncomplete = true; return; }
    set.add(target);
  }

  candidateTargets(): { readonly targets: readonly string[]; readonly complete: boolean } {
    return { targets: [...this.candidate], complete: !this.targetsIncomplete };
  }

  resetCandidate(): void {
    this.candidate.clear();
    this.targetsIncomplete = false;
  }

  private resolve(input: RuleInput, targets: readonly string[]): RulesResolution {
    return resolveRules({ ...input, targets, admittedFirst: new Set(this.startup.keys()) });
  }

  /** The rules that apply to the paths this turn has touched, whether or not a request carried them yet. */
  describe(input: RuleInput): RulesResolution {
    return this.resolve(input, [...this.turnTargets]);
  }

  /** The rules to add to the next request for the paths this turn has touched. */
  project(input: RuleInput): ScopedRulesSection {
    if (!this.turnTargets.size) {
      this.projected = this.startup;
      return { text: null, omittedMandatory: [], resolution: null };
    }
    const resolution = this.resolve(input, [...this.turnTargets]);
    const digests = new Map(resolution.entries.map((entry) => [entry.id, entry.digest]));
    // A startup rule edited since then is shown again: the prompt still holds its earlier text.
    const current = (id: string): boolean => this.startup.has(id) && this.startup.get(id) === digests.get(id);
    const blocks = resolution.blocks.filter((block) => !current(block.sourceId));
    this.projected = new Map([...this.startup, ...blocks.map((block): [string, string] => [block.sourceId, digests.get(block.sourceId) ?? ""])]);
    const scoped = resolution.entries.filter((entry) => !current(entry.id) && resolution.selection.active.includes(entry.id));
    const cut = scoped.filter((entry) => entry.projectionStatus === "PARTIAL" || entry.projectionStatus === "OMITTED");
    const notes = cut.map((entry) => `Rules warning: ${entry.relPath} applies here but was ${entry.projectionStatus === "PARTIAL" ? "shortened" : "left out"} to fit the rules budget; read it before editing.`);
    const omittedMandatory = resolution.contextLimitReached
      ? cut.filter((entry) => entry.projectionStatus === "OMITTED" && entry.stage === "always" && !entry.paths.length).map((entry) => entry.relPath)
      : [];
    if (!blocks.length && !notes.length) return { text: null, omittedMandatory, resolution };
    return { text: [HEADER, ...notes, ...blocks.map((block) => block.text)].join("\n\n"), omittedMandatory, resolution };
  }

  /**
   * The message that holds an edit whose rules the model has not seen, or undefined when it may run. Each rule holds
   * at most one round of proposals per turn, so a rule that cannot fit in the context never blocks editing.
   */
  holdEdit(tool: string, args: Record<string, unknown>, workspace: string, input: () => RuleInput): string | undefined {
    if (!this.shown) return undefined;
    const file = editTarget(tool, args, workspace);
    const target = file ? ruleTarget(workspace, file) : undefined;
    if (!target) return undefined;
    const resolution = this.resolve(input(), [...this.turnTargets, target]);
    const unseen = resolution.entries.filter((entry) =>
      resolution.selection.active.includes(entry.id) && entry.projectionStatus !== "INACTIVE" && entry.bytes > 0
      && this.shown!.get(entry.id) !== entry.digest && !this.held.has(`${entry.id}\0${entry.digest}\0${target}`));
    this.note([target]);
    if (!unseen.length) return undefined;
    for (const entry of unseen) this.held.add(`${entry.id}\0${entry.digest}\0${target}`);
    return `RULES_CONTEXT_UPDATED: ${tool} was not run. Project rules that cover ${target} were not in the context when it was proposed: ` +
      `${unseen.map((entry) => entry.relPath).join(", ")}. They are included in the next request; review them and propose the edit again.`;
  }
}

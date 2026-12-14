import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const checkerPath = fileURLToPath(import.meta.url);
const optionsWithValues = new Set([
  "--access", "--auth-type", "--before", "--cache", "--fetch-timeout", "--loglevel", "--otp",
  "--prefix", "--registry", "--scope", "--tag", "--userconfig", "--workspace",
]);
const booleanOptions = new Set([
  "--ignore-scripts", "--dry-run", "--foreground-scripts", "--force", "--no-audit", "--no-fund",
  "--no-progress", "--provenance", "--yes", "-s", "-q", "-f", "-y",
]);

function filesUnder(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) return [];
    if (entry.isDirectory()) return filesUnder(absolute);
    return entry.isFile() ? [absolute] : [];
  });
}

function workflowRunBlocks(workflow) {
  const lines = workflow.split(/\r?\n/);
  const blocks = [];
  for (let index = 0; index < lines.length; index += 1) {
    const blockHeader = /^(\s*)(?:-\s*)?run:\s*([|>])(?:[+-])?\s*$/.exec(lines[index]);
    if (blockHeader) {
      const baseIndent = blockHeader[1].length;
      const blockLines = [];
      let contentIndent;
      for (index += 1; index < lines.length; index += 1) {
        const line = lines[index];
        const indent = line.match(/^\s*/)[0].length;
        if (line.trim() && contentIndent === undefined) {
          if (indent <= baseIndent) {
            index -= 1;
            break;
          }
          contentIndent = indent;
        } else if (line.trim() && indent < contentIndent) {
          index -= 1;
          break;
        }
        blockLines.push(line.trim());
      }
      blocks.push({ text: blockLines.join(blockHeader[2] === ">" ? " " : "\n"), folded: blockHeader[2] === ">" });
      continue;
    }
    const scalar = /^(\s*)(?:-\s*)?run:\s*(.+?)\s*$/.exec(lines[index]);
    if (scalar) blocks.push({ text: scalar[2], folded: false });
  }
  return blocks;
}

function workflowJobs(workflow) {
  const lines = workflow.split(/\r?\n/);
  const jobsIndex = lines.findIndex((line) => /^jobs:\s*(?:#.*)?$/.test(line));
  if (jobsIndex < 0) return { global: workflow, jobs: [workflow] };

  const jobs = [];
  for (let index = jobsIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() && !/^\s/.test(line) && !/^#/.test(line)) break;
    // A job key may be quoted or carry an anchor (`"publish": &base`); a comment is never a header.
    const header = /^ {2}(?:[A-Za-z0-9_-]+|"[^"\r\n]+"|'[^'\r\n]+'):\s*(?:&\S+\s*)?(?:#.*)?$/.exec(line);
    if (!header) continue;

    const start = index;
    for (index += 1; index < lines.length; index += 1) {
      const nested = lines[index];
      // A comment at any indentation stays inside the job: it must not end the job and hide a later publish step.
      if (nested.trim() && !/^\s*#/.test(nested) && /^ {0,2}\S/.test(nested)) {
        index -= 1;
        break;
      }
    }
    jobs.push(lines.slice(start, index + 1).join("\n"));
  }
  return { global: lines.slice(0, jobsIndex).join("\n"), jobs };
}

function shellCommands(script, folded = false) {
  const continued = script.replace(/\\\r?\n/g, " ");
  const logicalLines = folded ? [continued.replace(/\r?\n/g, " ")] : continued.split(/\r?\n/);
  return logicalLines.flatMap((line) => line.split(/&&|\|\||[;|]/)).map((command) => command.trim()).filter(Boolean);
}

function shellWords(command) {
  const normalized = command.replace(/\$\{\{[\s\S]*?\}\}/g, (expression) => expression.replace(/\s/g, "\u0000"));
  const words = [];
  let current = "";
  let quote;
  let escaped = false;
  let started = false;
  for (const character of normalized) {
    if (escaped) {
      current += character;
      escaped = false;
      started = true;
    } else if (character === "\\" && quote !== "'") {
      escaped = true;
      started = true;
    } else if (quote) {
      if (character === quote) quote = undefined;
      else current += character;
      started = true;
    } else if (character === "'" || character === '"') {
      quote = character;
      started = true;
    } else if (/\s/u.test(character)) {
      if (started) words.push(current.replace(/\u0000/g, " "));
      current = "";
      started = false;
    } else {
      current += character;
      started = true;
    }
  }
  if (escaped) current += "\\";
  if (started) words.push(current.replace(/\u0000/g, " "));
  return words;
}

function optionIsIgnoreScripts(token) {
  if (token === "--ignore-scripts") return true;
  if (!token.startsWith("--ignore-scripts=")) return false;
  const value = token.slice("--ignore-scripts=".length).toLowerCase();
  return value !== "false" && value !== "0";
}

function npmPublishInvocations(command) {
  const tokens = shellWords(command);
  const invocations = [];
  for (let npmIndex = 0; npmIndex < tokens.length; npmIndex += 1) {
    if (tokens[npmIndex] !== "npm") continue;
    let index = npmIndex + 1;
    let ignoresScripts = false;
    while (index < tokens.length && tokens[index].startsWith("-")) {
      const option = tokens[index].split("=", 1)[0];
      ignoresScripts ||= optionIsIgnoreScripts(tokens[index]);
      if (tokens[index].includes("=") || booleanOptions.has(option)) index += 1;
      else if (optionsWithValues.has(option)) index += 2;
      else index += 1;
    }
    if (tokens[index] !== "publish") continue;
    ignoresScripts ||= tokens.slice(index + 1).some(optionIsIgnoreScripts);
    invocations.push({ ignoresScripts, hasDynamicArguments: tokens.slice(index + 1).some((token) => token.includes("$")) });
  }
  return invocations;
}

function isPublishBypass(command) {
  return npmPublishInvocations(command).some(({ ignoresScripts }) => ignoresScripts);
}

function hasDynamicPublishArguments(command) {
  return npmPublishInvocations(command).some(({ hasDynamicArguments }) => hasDynamicArguments);
}

function isNpmConfigMutation(command) {
  const tokens = shellWords(command);
  for (let npmIndex = 0; npmIndex < tokens.length; npmIndex += 1) {
    if (tokens[npmIndex] !== "npm") continue;
    let index = npmIndex + 1;
    while (index < tokens.length && tokens[index].startsWith("-")) {
      const option = tokens[index].split("=", 1)[0];
      if (tokens[index].includes("=") || booleanOptions.has(option)) index += 1;
      else if (optionsWithValues.has(option)) index += 2;
      else index += 1;
    }
    if (tokens[index] === "config" && tokens[index + 1] === "set") return true;
  }
  return false;
}

function isUnparsedPublishCommand(command) {
  return /\bnpm\b[\s\S]*\bpublish\b/.test(command) && npmPublishInvocations(command).length === 0;
}

function usesIgnoreScriptsEnvironment(content) {
  const assignments = content.matchAll(/\b(?:npm_config_ignore_scripts|NPM_CONFIG_IGNORE_SCRIPTS)\s*[:=]\s*([^\s,;#]+)/gi);
  for (const [, rawValue] of assignments) {
    const value = rawValue.replace(/^['"]|['"]$/g, "").toLowerCase();
    if (value !== "false" && value !== "0") return true;
  }
  return false;
}

function npmrcEnablesIgnoreScripts(file) {
  if (!fs.existsSync(file)) return false;
  const assignments = fs.readFileSync(file, "utf8").matchAll(/^\s*ignore-scripts\s*=\s*(.*?)\s*$/gim);
  for (const [, rawValue] of assignments) {
    const value = rawValue.replace(/\s+#.*$/, "").replace(/^['"]|['"]$/g, "").trim().toLowerCase();
    if (value !== "false" && value !== "0") return true;
  }
  return false;
}

function scriptMutatesIgnoreScriptsConfig(source) {
  const npmConfigMutation = /\bnpm\b[\s\S]{0,200}\bconfig\b[\s\S]{0,100}\bset\b[\s\S]{0,100}\bignore-scripts\b/i.test(source);
  const npmrcMutation = /(?:\.npmrc[\s\S]{0,200}ignore-scripts|ignore-scripts[\s\S]{0,200}\.npmrc)/i.test(source);
  return npmConfigMutation || npmrcMutation || usesIgnoreScriptsEnvironment(source);
}

/** Return repository paths that allow npm publication to skip lifecycle guards. */
export function checkPublishGuard(root) {
  const problems = [];
  const workflowFiles = filesUnder(path.join(root, ".github", "workflows"));
  const scriptFiles = [...filesUnder(path.join(root, "scripts")), ...filesUnder(path.join(root, "cli", "scripts"))];
  const cliManifestPath = path.join(root, "cli", "package.json");
  const manifestPaths = [path.join(root, "package.json"), cliManifestPath];
  // Other places a publish command can live: composite actions, the action directory and the Makefile.
  const otherFiles = [
    ...filesUnder(path.join(root, ".github", "actions")), ...filesUnder(path.join(root, "action")),
    ...[path.join(root, "Makefile")].filter((file) => fs.existsSync(file)),
  ];
  const publishFiles = [];

  for (const file of scriptFiles) {
    if (path.resolve(file) === path.resolve(checkerPath)) continue;
    if (scriptMutatesIgnoreScriptsConfig(fs.readFileSync(file, "utf8"))) {
      problems.push(`${path.relative(root, file)}: helper script can change npm ignore-scripts configuration`);
    }
  }

  for (const file of [...workflowFiles, ...scriptFiles, ...otherFiles, ...manifestPaths.filter((manifest) => fs.existsSync(manifest))]) {
    if (path.resolve(file) === path.resolve(checkerPath)) continue;
    let content = fs.readFileSync(file, "utf8");
    let commands;
    let isPublishJob = false;

    if (workflowFiles.includes(file)) {
      const { global, jobs } = workflowJobs(content);
      const publishJobs = jobs.map((job) => {
        const jobCommands = workflowRunBlocks(job).flatMap(({ text, folded }) => shellCommands(text, folded));
        return { job, commands: jobCommands, publishes: jobCommands.some((command) => /\bnpm\b[\s\S]*\bpublish\b/.test(command)) };
      }).filter(({ publishes }) => publishes);
      commands = publishJobs.flatMap(({ commands: jobCommands }) => jobCommands);
      isPublishJob = publishJobs.length > 0;
      content = [global, ...publishJobs.map(({ job }) => job)].join("\n");
    } else if (manifestPaths.includes(file)) {
      try {
        const scripts = JSON.parse(content).scripts ?? {};
        commands = Object.values(scripts).flatMap((script) => typeof script === "string" ? shellCommands(script) : []);
      } catch {
        problems.push(`${path.relative(root, file)}: scripts is not valid JSON`);
        continue;
      }
      isPublishJob = commands.some((command) => /\bnpm\b[\s\S]*\bpublish\b/.test(command));
    } else {
      commands = shellCommands(content);
      isPublishJob = commands.some((command) => /\bnpm\b[\s\S]*\bpublish\b/.test(command));
    }

    if (!isPublishJob) continue;
    publishFiles.push(file);
    const publishCommands = commands.filter((command) => /\bnpm\b[\s\S]*\bpublish\b/.test(command));
    if (publishCommands.some(isPublishBypass)) {
      problems.push(`${path.relative(root, file)}: npm publish --ignore-scripts bypasses lifecycle scripts`);
    }
    if (publishCommands.some(hasDynamicPublishArguments)) {
      problems.push(`${path.relative(root, file)}: npm publish has unresolved variable arguments`);
    }
    if (publishCommands.some(isUnparsedPublishCommand)) {
      problems.push(`${path.relative(root, file)}: opaque shell wrapper prevents checking npm publish lifecycle flags`);
    }
    if (commands.some(isNpmConfigMutation)) {
      problems.push(`${path.relative(root, file)}: npm config set can alter publish lifecycle settings at runtime`);
    }
    if (usesIgnoreScriptsEnvironment(content)) {
      problems.push(`${path.relative(root, file)}: publish job sets ignore-scripts`);
    }
  }

  if (publishFiles.length) {
    for (const file of [path.join(root, ".npmrc"), path.join(root, "cli", ".npmrc")]) {
      if (npmrcEnablesIgnoreScripts(file)) {
        problems.push(`${path.relative(root, file)}: ignore-scripts is enabled for publishing`);
      }
    }
  }

  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === checkerPath) {
  const problems = checkPublishGuard(path.resolve(path.dirname(checkerPath), ".."));
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  }
}

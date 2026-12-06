import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const root = process.argv[2];
if (!root) {
  console.error('usage: node scripts/verify-packaged-tool-output.mjs <installed-prefix>');
  process.exit(2);
}
const pkg = path.join(root, 'nexus');
const { AutonomousAgent } = await import(pathToFileURL(path.join(pkg, 'lib/cli/dist/agent.js')));
const core = path.join(pkg, 'lib/core/harness-core');
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-installed-v13207-repo-'));
console.error(`Using disposable workspace: ${workspace}`);
fs.writeFileSync(path.join(workspace, 'base.txt'), 'base\n');
fs.writeFileSync(path.join(workspace, 'large.txt'), 'before\n');
execFileSync('git', ['init', '-q'], { cwd: workspace });
execFileSync('git', ['config', 'user.name', 'artifact-test'], { cwd: workspace });
execFileSync('git', ['config', 'user.email', 'artifact-test@example.invalid'], { cwd: workspace });
execFileSync('git', ['add', '.'], { cwd: workspace });
execFileSync('git', ['commit', '-qm', 'base'], { cwd: workspace });
fs.writeFileSync(path.join(workspace, 'large.txt'), 'a deliberately large diff line\n'.repeat(5000));
for (let i = 0; i < 1000; i++) fs.writeFileSync(path.join(workspace, `entry-${String(i).padStart(4, '0')}.txt`), 'x\n');

const sequentialPlan = [[{ name: 'git_diff', args: { staged: false } }], [{ name: 'list_dir', args: { path: '.', max_depth: 1 } }], [{ name: 'file_tree', args: { path: '.', max_depth: 1 } }]];
const parallelPlan = [[{ name: 'git_diff', args: { staged: false } }, { name: 'list_dir', args: { path: '.', max_depth: 1 } }, { name: 'file_tree', args: { path: '.', max_depth: 1 } }]];
let activePlan = sequentialPlan;
let requests = 0;
const sse = (value) => `data: ${JSON.stringify(value)}\n\n`;
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => raw += c);
  req.on('end', () => {
    if (req.url?.endsWith('/models')) {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ data: [{ id: 'artifact-test-model' }] }));
    }
    requests++;
    const chosen = activePlan[Math.min(requests - 1, activePlan.length - 1)] ?? [{ name: 'text', args: {} }];
    const stream = req.url?.endsWith('/chat/completions') && JSON.parse(raw).stream;
    res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' });
    if (!stream) return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }] }));
    if (chosen[0].name === 'text') return res.end(sse({ choices: [{ index: 0, delta: { content: 'Inspection complete.' } }] }) + sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n');
    let body = '';
    chosen.forEach((call, i) => {
      body += sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: `call_${requests}_${i}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] } }] });
    });
    body += sse({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) + 'data: [DONE]\n\n';
    res.end(body);
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
const agents = [];
try {
  const runPlan = async (plan, prompt) => {
    activePlan = plan;
    requests = 0;
    const agent = new AutonomousAgent({ endpoint, model: 'artifact-test-model', maxSteps: 8, temperature: 0, workspace, shell: 'bash', fullAccess: true, coreBinaryPath: core, sandbox: 'none' }, 0, { durable: false });
    agents.push(agent);
    agent.setApprovalMode('auto');
    const turn = await agent.runTurn(prompt);
    assert.equal(turn.execution, 'COMPLETED', JSON.stringify(turn));
    return agent.getMessages().filter((m) => m.role === 'tool').map((m) => ({ name: m.name, bytes: Buffer.byteLength(String(m.content)), content: String(m.content) }));
  };
  const sequential = await runPlan([...sequentialPlan, [{ name: 'text', args: {} }]], 'Inspect the large diff and directory sequentially.');
  const parallel = await runPlan([...parallelPlan, [{ name: 'text', args: {} }]], 'Inspect the large diff and directory in parallel.');
  const limit = 32 * 1024;
  const sequentialByName = new Map(sequential.map((o) => [o.name, o]));
  const parallelByName = new Map(parallel.map((o) => [o.name, o]));
  const jsonOf = (text) => text.slice(text.indexOf('\n{') >= 0 ? text.indexOf('\n{') + 1 : 0);
  for (const name of ['git_diff', 'list_dir', 'file_tree']) {
    const item = sequentialByName.get(name);
    const parallelItem = parallelByName.get(name);
    assert.ok(item && parallelItem, `installed runtime returned ${name} in both dispatch paths`);
    assert.ok(item.bytes <= limit, `${name} sequential bytes ${item.bytes} <= ${limit}`);
    assert.ok(parallelItem.bytes <= limit, `${name} parallel bytes ${parallelItem.bytes} <= ${limit}`);
    const parsed = JSON.parse(jsonOf(item.content));
    const parallelParsed = JSON.parse(jsonOf(parallelItem.content));
    assert.equal(parsed.truncated, true, `${name} reports truncation`);
    assert.equal(parallelParsed.truncated, true, `${name} reports truncation in parallel`);
    assert.equal(jsonOf(item.content), jsonOf(parallelItem.content), `${name} payload matches across dispatch paths`);
    if (name === 'git_diff') assert.ok(parsed.omitted_bytes > 0);
    else assert.ok(parsed.omitted_entries > 0);
  }
  console.log(JSON.stringify({ status: 'PASS', runtime: process.version, revision: JSON.parse(fs.readFileSync(path.join(pkg, 'compatibility.json'), 'utf8')).revision, artifact: 'extracted Linux release artifact', core: execFileSync(core, ['--version'], { encoding: 'utf8' }).trim(), requests: 'sequential and parallel plans completed', results: ['git_diff', 'list_dir', 'file_tree'].map((name) => ({ name, sequentialBytes: sequentialByName.get(name).bytes, parallelBytes: parallelByName.get(name).bytes, truncated: JSON.parse(jsonOf(sequentialByName.get(name).content)).truncated })) }, null, 2));
} finally {
  for (const agent of agents) await agent.shutdown();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(workspace, { recursive: true, force: true });
}

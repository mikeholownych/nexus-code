"""Linux evaluator transport controls. Run with a clean full HEAD and matching NEXUS_CORE_BIN.

With an evaluator account as the second argument it checks how sandboxes of that account are stopped instead. That needs
the account and sudo rule of eval/host/provision.sh, so those runs are not inside the outer namespace. Nothing else may
run as that account: each run ends by killing all of its processes and checking that none is left."""
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import subprocess
import sys
import tempfile
import time

SUPERVISOR = 'eval/agent_sandbox.mjs'
TEST = 'eval/worker_sandbox.test.mjs'
NAME = 'installed evaluator uses networkless sibling RPC without nested user namespaces'
ROWS = [
    ('forged-startup', 'cli/src/sandbox.ts', 'fs.fstatSync(fd).ino]))\n  : undefined;',
     'fs.fstatSync(fd).ino]))\n  : process.env.NEXUS_EVALUATOR_PIPES === "1" ? new Map<number, number>() : undefined;',
     'forged startup accepted'),
    ('admission', SUPERVISOR, 'env.NEXUS_EVALUATOR_PIPES = "1"', 'env.NEXUS_EVALUATOR_PIPES = "0"', 'confined evaluator admission refused'),
    ('git-lock', SUPERVISOR, '"--ro-bind-fd"', '"--bind-fd"', 'Git settings writable'),
    ('git-include', SUPERVISOR, 'lock.readOnly.some(', 'false && lock.readOnly.some(', 'external Git settings accepted'),
    ('retirement', SUPERVISOR, 'for (const socket of workers) socket.destroy();', '', 'command survived relay retirement'),
    ('proxy', 'eval/isolate.mjs', '"--ro-bind", core, "/worker"', '"--ro-bind", agent[agent.indexOf("/run/eval-proxy") - 1], "/run/eval-proxy", "--ro-bind", core, "/worker"', 'worker can see evaluator proxy'),
    ('compilers', 'eval/isolate.mjs', 'candidateAgentPath(undefined, toolchains)', '"/usr/bin:/bin"', 'pinned compilers not found'),
    ('one-shot', 'cli/src/tools.ts', 'workerArgs.length !== 1 || workerArgs[0] !== "rpc"', 'false', 'one-shot fallback allowed'),
    ('helper-read-only', SUPERVISOR, '"--remount-ro", "/workspace", ', '', 'helper worker can write'),
    ('helper-state', SUPERVISOR, ', "--tmpfs", "/workspace/.nexus"', '', 'helper worker sees .nexus'),
    ('helper-commands', SUPERVISOR, '          true,\n', '          false,\n', 'helper worker runs commands'),
    ('helper-channel', 'cli/src/tools.ts', 'evaluatorFds && !hasChildMemoryContext()', 'evaluatorFds', "child uses its parent's workers"),
    ('helper-role', 'cli/src/tools.ts', 'this.readOnly ? role === "files" :', 'this.readOnly ? true :', 'helper command worker allowed'),
]
ACCOUNT_ROWS = [
    ('account-stop', SUPERVISOR, """'kill -KILL "$0"'""", """'kill -0 "$0"'""", 'a stopped worker blocked the end of the run'),
    ('account-retry', SUPERVISOR, 'attempt < 5', 'attempt < 1', 'one failed kill ended the run'),
    ('account-give-up', SUPERVISOR,
     'if (child.exitCode === null && !child.signalCode) throw new Error("could not stop a sandbox of the evaluator account");', '',
     'a worker that cannot be stopped blocked the end of the run'),
    ('account-interrupt', SUPERVISOR, 'for (const child of [candidate, ...children]) stopSandbox(child);', '',
     'an interrupted run did not end'),
    ('account-interrupt-give-up', SUPERVISOR, 'candidate.stopped?.catch(reject);', '', 'an interrupted run did not report a failed stop'),
]


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def git(*args):
    return subprocess.check_output(['git', *args])


def sha(data):
    return hashlib.sha256(data).hexdigest()


def exercise(root, expected=None, account=None):
    name = NAME + (' as the evaluator account' if account else '')
    result = run_as_account(root, account) if account else run_isolated(root)
    log = result.stdout
    # The isolated run always skips the test that needs the evaluator account.
    require(not result.stderr and '# tests 4\n' in log and f'# skipped {0 if account else 1}\n' in log
            and '# cancelled 0\n' in log, result.stderr + log)
    if not expected:
        require(result.returncode == 0 and re.search(rf'^ok \d - {name}$', log, re.M)
                and f'# pass {4 if account else 3}\n' in log, log)
    else:
        require(result.returncode == 1 and re.search(rf'^not ok \d - {name}$', log, re.M) and '# fail 1\n' in log
                and 'code: \'ERR_ASSERTION\'' in log and re.search(
                    r"^\s*(?:error: ['\"]?|AssertionError \[ERR_ASSERTION\]: )" + re.escape(expected) + r"['\"]?\s*$", log, re.M)
                and not re.search('SyntaxError|TypeError|ERR_MODULE|ERR_TEST_FAILURE|timed out|timeout exceeded', log), log)
    return sha(log.encode())


def run_as_account(root, account):
    with tempfile.TemporaryDirectory() as home:
        env = dict(PATH='/usr/bin:/bin', HOME=home, NEXUS_CORE_BIN=str(Path(os.environ['NEXUS_CORE_BIN']).resolve()),
                   NEXUS_EVAL_TEST_ACCOUNT=account)
        for key in ('CONFIG', 'STATE', 'DATA', 'CACHE'):
            env['XDG_' + key + '_HOME'] = home + '/' + key.lower()
        try:
            return subprocess.run([shutil.which('node'), '--test', '--test-reporter=tap', TEST], env=env, cwd=root,
                                  capture_output=True, timeout=150, text=True)
        finally:
            # A mutated supervisor leaves sandboxes behind. This also ends the shell that sends the signal.
            subprocess.run(['sudo', '-n', '-u', account, '--', '/usr/bin/bwrap', '--ro-bind', '/', '/', '--',
                            '/bin/sh', '-c', 'kill -KILL -1'], capture_output=True, timeout=30)
            require_no_processes(account)


def require_no_processes(account):
    uid = str(pwd.getpwnam(account).pw_uid)
    deadline = time.monotonic() + 10
    while True:
        left = []
        for entry in Path('/proc').glob('[0-9]*/status'):
            try:
                status = entry.read_text()
            except (FileNotFoundError, ProcessLookupError):
                continue  # it ended
            # A zombie has ended too and only waits for its parent.
            if re.search(rf'^Uid:\t(?:\d+\t)?{uid}\t', status, re.M) and not re.search(r'^State:\tZ', status, re.M):
                left.append(entry.parent.name)
        if not left:
            return
        require(time.monotonic() < deadline, f'processes of {account} survived cleanup: {left}')
        time.sleep(0.1)


def run_isolated(root):
    # No host home, network, socket directories, environment or writable code.
    # This outer namespace must allow the two real nested Bubblewrap launches.
    args = ['/usr/bin/bwrap', '--unshare-all', '--die-with-parent', '--new-session',
            '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/home',
            '--dir', '/home/test', '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin',
            '--setenv', 'HOME', '/home/test', '--setenv', 'NEXUS_WORKER_MUTATION', '1',
            '--setenv', 'NEXUS_CORE_BIN', '/worker-source']
    for key in ('CONFIG', 'STATE', 'DATA', 'CACHE'):
        args.extend(['--setenv', 'XDG_' + key + '_HOME', '/home/test/' + key.lower()])
    for item in ('/usr/bin', '/usr/lib', '/lib64', '/etc/ld.so.cache', '/etc/passwd', '/etc/group'):
        if Path(item).exists():
            args.extend(['--ro-bind', item, item])
    args.extend(['--symlink', 'usr/lib', '/lib', '--symlink', 'usr/bin', '/bin',
                 '--ro-bind', str(Path(shutil.which('node')).resolve()), '/node',
                 '--ro-bind', str(Path(os.environ['NEXUS_CORE_BIN']).resolve()), '/worker-source'])
    for item in ('cli/package.json', 'cli/node_modules', 'cli/dist', TEST, SUPERVISOR,
                 'eval/isolate.mjs', 'eval/resources.mjs', 'eval/toolchain-versions.json'):
        args.extend(['--ro-bind', str((root/item).resolve()), '/src/' + item])
    args.extend(['--remount-ro', '/', '--chdir', '/src', '--', '/node', '--test', '--test-reporter=tap', TEST])
    return subprocess.run(args, env={'MUTATION_PARENT_SENTINEL': 'test'}, cwd='/',
                          capture_output=True, timeout=45, text=True)


def main(commit, account=None):
    rows = ACCOUNT_ROWS if account else ROWS
    require(git('rev-parse', 'HEAD').decode().strip() == commit, 'expected exact HEAD')
    require(git('show', commit + ':scripts/mutation/evaluator_workers.py') == Path(__file__).read_bytes(), 'driver mismatch')
    core = Path(os.environ['NEXUS_CORE_BIN']).resolve(strict=True)
    print(json.dumps(dict(commit=commit, worker=sha(core.read_bytes()), registry=sha(json.dumps(rows).encode()))), flush=True)
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        root.chmod(0o711)  # the evaluator account reads the sources
        subprocess.run(['tar', 'xf', '-'], input=git('archive', commit, 'cli', 'eval'), cwd=root, check=True)
        (root/'cli/node_modules').symlink_to(Path('cli/node_modules').resolve(strict=True))
        def compile_cli():
            subprocess.run(['node_modules/.bin/tsc'], cwd=root/'cli', check=True, timeout=240)
        compile_cli()
        for name, file, before, after, expected in rows:
            source = root/file
            original = source.read_bytes()
            require(original.count(before.encode()) == 1, 'ambiguous anchor ' + name)
            baseline = exercise(root, account=account)
            mutated = original.replace(before.encode(), after.encode())
            try:
                source.write_bytes(mutated)
                if file.endswith('.ts'):
                    compile_cli()
                failure = exercise(root, expected, account)
            finally:
                source.write_bytes(original)
                require(source.read_bytes() == original, 'restoration failed')
                if file.endswith('.ts'):
                    compile_cli()
            restored = exercise(root, account=account)
            print(json.dumps(dict(id=name, result='KILLED', source=sha(original), mutant=sha(mutated),
                                  baseline=baseline, failure=failure, restored=restored)), flush=True)


if __name__ == '__main__':
    main(*sys.argv[1:])

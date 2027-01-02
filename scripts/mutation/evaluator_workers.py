"""Linux evaluator transport controls. Run with a clean full HEAD and matching NEXUS_CORE_BIN."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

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


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def git(*args):
    return subprocess.check_output(['git', *args])


def sha(data):
    return hashlib.sha256(data).hexdigest()


def exercise(root, expected=None):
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
    result = subprocess.run(args, env={'MUTATION_PARENT_SENTINEL': 'test'}, cwd='/',
                            capture_output=True, timeout=45, text=True)
    log = result.stdout
    # The run under a separate evaluator account needs that account and is always skipped here.
    require(not result.stderr and '# tests 4\n' in log and '# skipped 1\n' in log and '# cancelled 0\n' in log,
            result.stderr + log)
    if not expected:
        require(result.returncode == 0 and f'ok 1 - {NAME}\n' in log and '# pass 3\n' in log, log)
    else:
        require(result.returncode == 1 and f'not ok 1 - {NAME}\n' in log and '# fail 1\n' in log
                and 'code: \'ERR_ASSERTION\'' in log and re.search(
                    r"^\s*(?:error: ['\"]?|AssertionError \[ERR_ASSERTION\]: )" + re.escape(expected) + r"['\"]?\s*$", log, re.M)
                and not re.search('SyntaxError|TypeError|ERR_MODULE|ERR_TEST_FAILURE|timed out|timeout exceeded', log), log)
    return sha(log.encode())


def main(commit):
    require(git('rev-parse', 'HEAD').decode().strip() == commit, 'expected exact HEAD')
    require(git('show', commit + ':scripts/mutation/evaluator_workers.py') == Path(__file__).read_bytes(), 'driver mismatch')
    core = Path(os.environ['NEXUS_CORE_BIN']).resolve(strict=True)
    print(json.dumps(dict(commit=commit, worker=sha(core.read_bytes()), registry=sha(json.dumps(ROWS).encode()))), flush=True)
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        subprocess.run(['tar', 'xf', '-'], input=git('archive', commit, 'cli', 'eval'), cwd=root, check=True)
        (root/'cli/node_modules').symlink_to(Path('cli/node_modules').resolve(strict=True))
        def compile_cli():
            subprocess.run(['node_modules/.bin/tsc'], cwd=root/'cli', check=True, timeout=240)
        compile_cli()
        for name, file, before, after, expected in ROWS:
            source = root/file
            original = source.read_bytes()
            require(original.count(before.encode()) == 1, 'ambiguous anchor ' + name)
            baseline = exercise(root)
            mutated = original.replace(before.encode(), after.encode())
            try:
                source.write_bytes(mutated)
                if file.endswith('.ts'):
                    compile_cli()
                failure = exercise(root, expected)
            finally:
                source.write_bytes(original)
                require(source.read_bytes() == original, 'restoration failed')
                if file.endswith('.ts'):
                    compile_cli()
            restored = exercise(root)
            print(json.dumps(dict(id=name, result='KILLED', source=sha(original), mutant=sha(mutated),
                                  baseline=baseline, failure=failure, restored=restored)), flush=True)


if __name__ == '__main__':
    main(sys.argv[1])

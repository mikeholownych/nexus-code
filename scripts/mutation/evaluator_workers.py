"""Linux evaluator transport controls. Run with a clean full HEAD and matching NEXUS_CORE_BIN.

With an evaluator account as the second argument it checks how sandboxes of that account are stopped instead. That needs
the account and sudo rule of eval/host/provision.sh. Sudo cannot switch accounts inside a user namespace, so root makes
the outer namespaces of those runs, and the caller needs passwordless sudo."""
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
    ('account-interrupt', SUPERVISOR, 'stopSandbox(child);\n    await child.stopped;', '', 'an interrupted run did not end'),
    ('account-interrupt-signal', SUPERVISOR, 'Date.now() + 3000', 'Date.now()', 'the agent did not get the signal and time to finish'),
    ('account-interrupt-unreached', SUPERVISOR, 'if (!interruption) process.stderr', 'if (!interruption) interruption = signal, process.stderr',
     'an undelivered signal was reported as delivered'),
    ('account-interrupt-late', SUPERVISOR, 'if (ended === null || ended === signalExitCode(signal)) ', '', 'an agent that ended by itself was reported as interrupted'),
    ('account-interrupt-give-up', SUPERVISOR, 'candidate.interrupted.catch(reject);', 'candidate.interrupted.catch(() => {});',
     'an interrupted run did not report a failed stop'),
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


# Root runs this as the first process of new mount, PID, IPC and network namespaces. Only the given paths stay visible
# under the hidden directories, and everything from the host is read-only. When this shell ends, the kernel kills what is
# left in the PID namespace, so no sandbox of a mutated supervisor survives. `mount -n` leaves the host's mount table in /run alone.
ACCOUNT_NAMESPACE = r"""
set -eu
user=$1 cwd=$2 node=$3 core=$4 account=$5 modules=$6 fixture=$7
set -- "$cwd" "$core" "$modules" "$node"
mount -n --make-rprivate /
mount -n -t tmpfs -o mode=700 none /mnt
i=0
for path; do
  i=$((i + 1))
  if [ -d "$path" ]; then mkdir "/mnt/$i"; else : > "/mnt/$i"; fi
  mount -n --bind "$path" "/mnt/$i"
done
findmnt -rno TARGET | while read -r target; do
  case $target in /proc|/proc/*|/dev|/dev/*|/mnt|/mnt/*) ;; *) mount -n -o remount,bind,ro "$target" ;; esac
done
for hidden in /home /root /run; do mount -n -t tmpfs -o mode=755 none "$hidden"; done
for hidden in /tmp /var/tmp /dev/shm; do mount -n -t tmpfs -o mode=1777 none "$hidden"; done
i=0
for path; do
  i=$((i + 1))
  if [ -d "$path" ]; then :; elif [ -d "/mnt/$i" ]; then mkdir -p "$path"
  elif [ ! -e "$path" ]; then mkdir -p "$(dirname "$path")"; : > "$path"; fi
  mount -n --bind "/mnt/$i" "$path"
  mount -n -o remount,bind,ro "$path"
  umount -n "/mnt/$i"
done
home=$(mktemp -d)
chown "$user:" "$home"
cd "$cwd"
code=0
setpriv --reuid "$user" --regid "$(id -g "$user")" --init-groups env -i PATH=/usr/bin:/bin HOME="$home" \
  XDG_CONFIG_HOME="$home/config" XDG_STATE_HOME="$home/state" XDG_DATA_HOME="$home/data" XDG_CACHE_HOME="$home/cache" \
  NEXUS_CORE_BIN="$core" NEXUS_EVAL_TEST_ACCOUNT="$account" \
  NEXUS_WORKER_MUTATION=account NEXUS_HOST_FIXTURE="$fixture" \
  "$node" --test --test-reporter=tap eval/worker_sandbox.test.mjs || code=$?
exit "$code"
"""


def run_as_account(root, account):
    # The time limit is inside sudo, because this process may not signal one of root.
    with tempfile.NamedTemporaryFile(dir=Path.home()) as fixture:
        return subprocess.run(['sudo', '-n', '/usr/bin/timeout', '--signal=KILL', '150', '/usr/bin/unshare', '--mount',
                               '--pid', '--ipc', '--net', '--fork', '--kill-child', '--mount-proc', '/bin/sh', '-c',
                               ACCOUNT_NAMESPACE, 'account-namespace', pwd.getpwuid(os.getuid()).pw_name,
                               str(root.resolve()), str(Path(shutil.which('node')).resolve()),
                               str(Path(os.environ['NEXUS_CORE_BIN']).resolve()), account,
                               str((root/'cli/node_modules').resolve()), fixture.name],
                              cwd='/', capture_output=True, text=True,
                              env={'PATH': os.environ['PATH'], 'MUTATION_PARENT_SENTINEL': 'test'})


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

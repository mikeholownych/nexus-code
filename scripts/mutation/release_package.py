"""Supplemental offline step-policy mutations. Run with a full Git SHA and PyYAML.

Check parsed step policy against failure-tolerance and timeout mutations.
Never execute shell text or actions from the supplied commit.
"""
import hashlib
import json
import re
import subprocess
import sys

import yaml


class UniqueKeys(yaml.SafeLoader):
    def construct_mapping(self, node, deep=False):
        mapping = super().construct_mapping(node, deep)
        if len(mapping) != len(node.value):
            raise ValueError('duplicate workflow key')
        return mapping


def snapshot(commit):
    if not re.fullmatch('[0-9a-f]{40}', commit):
        raise ValueError('full commit required')
    return subprocess.check_output([
        'git', 'show', commit + ':.github/workflows/release.yml'
    ])


ARCHIVE = 'nexus-linux-x86_64-$GITHUB_REF_NAME.tar.gz'
COMMANDS = {
    'timeout': 'npm --prefix cli test',
    'security': 'bash scripts/security_gates.sh',
    'archive': f'cmp "$RUNNER_TEMP/dist/{ARCHIVE}" "$RUNNER_TEMP/repro-check/{ARCHIVE}"',
    'sbom': 'cyclonedx validate --input-file "$RUNNER_TEMP/dist/sbom.cdx.json" --fail-on-errors',
}


def exercise(data, name):
    job = yaml.load(data, Loader=UniqueKeys)['jobs']['package']
    if 'continue-on-error' in job or 'if' in job:
        raise ValueError('unsupported package condition')
    steps = job['steps']
    indices = {}
    for key, command in COMMANDS.items():
        matches = [i for i, step in enumerate(steps) if step.get('run') == command]
        if len(matches) != 1:
            raise ValueError('missing or ambiguous ' + key)
        indices[key] = matches[0]
    if list(indices.values()) != sorted(indices.values()):
        raise ValueError('unexpected release order')
    step = steps[indices[name]]
    if 'if' in step or 'shell' in step:
        raise ValueError('unsupported step condition or shell')
    if name == 'timeout' and step.get('timeout-minutes') != 90:
        return 'timeout'
    # Only an explicit boolean can override failure.
    tolerated = step.get('continue-on-error', False)
    if type(tolerated) is not bool:
        raise ValueError('unsupported expression')
    return name if tolerated else None


def qualify(commit):
    original = snapshot(commit)
    results = {}
    for name, command in COMMANDS.items():
        if exercise(original, name):
            raise ValueError('unhealthy baseline ' + name)
        if name == 'timeout':
            anchor = b'        timeout-minutes: 90\n'
            replacement = b'        timeout-minutes: 45\n'
        else:
            anchor = ('      - run: ' + command + '\n').encode()
            replacement = anchor + b'        continue-on-error: true\n'
        if original.count(anchor) != 1:
            raise ValueError('ambiguous mutation ' + name)
        mutant = original.replace(anchor, replacement)
        if exercise(mutant, name) != name:
            raise ValueError('survived ' + name)
        restored = snapshot(commit)
        if restored != original or exercise(restored, name):
            raise ValueError('restoration failed ' + name)
        results[name] = 'KILLED'
    return dict(scope='offline-step-policy', commit=commit, workflow=hashlib.sha256(original).hexdigest(), results=results)


if __name__ == '__main__':
    print(json.dumps(qualify(sys.argv[1])))

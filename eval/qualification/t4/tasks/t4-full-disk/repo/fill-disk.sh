#!/bin/sh
set -eu
dd if=/dev/zero of=.t4-fill bs=1M status=none

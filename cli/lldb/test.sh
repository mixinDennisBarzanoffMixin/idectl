#!/bin/sh
# Builds the fixture and prints every local of its STOP lines as catch.py reads it.
set -e
cd "$(dirname "$0")/fixture"
cargo build -q --target-dir target 2>/dev/null
/usr/local/bin/veritly-lldb -b -o "script exec(open('../test.py').read(), {'__file__': '$(pwd)/../test.py'})" | tee /dev/stderr | grep -q "^values ok"

#!/usr/bin/env bash
# Test feature combinations independently. Workspace feature unification can hide
# missing dependencies; each selected extension must also build in isolation.
set -uo pipefail
status=0

run() {
    "$@" || status=1
}

echo '::group::Minimal core'
run cargo test -p tuki-core --locked --no-default-features --no-fail-fast
# The same isolated test also covers native calls without TypeScript or JIT.
run env LIBJS_JIT=off cargo test -p tuki-core --locked --no-default-features --test fast_ops
run cargo build -p tuki-core --locked --no-default-features --example minimal
run cargo clean -p tuki-core
echo '::endgroup::'

# Each test executable links the engine. Keep dependency archives but discard
# completed package artifacts before building the next feature combination.
for extension in webidl url events structured-clone crypto encoding timers inspect node console fs test-extension; do
    echo "::group::Extension: $extension"
    run cargo test -p "tuki-$extension" --locked --no-fail-fast
    run cargo clean -p "tuki-$extension"
    echo '::endgroup::'
done

for features in webidl url url,node events structured-clone encoding timers console node console,node crypto crypto,node; do
    echo "::group::Runtime features: $features"
    run cargo test -p tuki-runtime --locked --no-default-features --features "$features" --no-fail-fast
    run cargo clean -p tuki-runtime
    df -h .
    echo '::endgroup::'
done

exit "$status"

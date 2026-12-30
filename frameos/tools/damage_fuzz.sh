#!/usr/bin/env bash
# The damage repaint's property, for long: for any sequence of UI trees, the
# canvas a frame leaves is the canvas a whole render of its list gives
# (src/frameos/utils/tests/damage_fuzz.nim has the generator and what is held;
# tests/test_damage_repaint.nim is the few seconds of it the suite runs).
#
#   tools/damage_fuzz.sh                           40,000 sequences (1.2 million
#                                                  frames) from seed 1000, 4 at a time
#   DAMAGE_FUZZ_SEQUENCES=400000 tools/damage_fuzz.sh    more
#   DAMAGE_FUZZ_SEED=<n> tools/damage_fuzz.sh      from another seed
#   DAMAGE_FUZZ_JOBS=2 tools/damage_fuzz.sh        that many at a time
#   DAMAGE_FUZZ_ASAN=1 tools/damage_fuzz.sh        under AddressSanitizer, over
#                                                  -d:useMalloc (about 5 times slower)
#   DAMAGE_FUZZ_MASKS=0 tools/damage_fuzz.sh       without pixie's coverage cache, as a
#                                                  board draws that emptied it
#   DAMAGE_FUZZ_LOGS=<dir> tools/damage_fuzz.sh    keep the logs there
#
# A sequence that fails is printed with its seed. One seed again, reduced to
# the fewest steps and the smallest tree that still fail, with the tree, the
# boxes each frame repainted and the pictures as PNGs (FRAMEOS_DAMAGE_ITEMS=1:
# each frame's items too, where they are drawn):
#
#   FRAMEOS_DAMAGE_SEED=<seed> FRAMEOS_DAMAGE_SEQUENCES=1 FRAMEOS_DAMAGE_VERBOSE=1 \
#     FRAMEOS_DAMAGE_SHOTS=<dir> build/damage_fuzz/damage_fuzz
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

sequences="${DAMAGE_FUZZ_SEQUENCES:-40000}"
seed="${DAMAGE_FUZZ_SEED:-1000}"
jobs="${DAMAGE_FUZZ_JOBS:-4}"
logs="${DAMAGE_FUZZ_LOGS:-build/damage_fuzz/logs}"
[[ "$sequences" =~ ^[1-9][0-9]*$ ]] || { echo "DAMAGE_FUZZ_SEQUENCES must be a number" >&2; exit 2; }
[[ "$seed" =~ ^[0-9]+$ ]] || { echo "DAMAGE_FUZZ_SEED must be a number" >&2; exit 2; }
[[ "$jobs" =~ ^[1-9][0-9]*$ ]] || jobs=4

name=damage_fuzz
flags=(-d:testing --opt:speed)
if [[ "${DAMAGE_FUZZ_ASAN:-}" == 1 ]]; then
  name=damage_fuzz_asan
  flags+=(-d:useMalloc --passC:-fsanitize=address --passL:-fsanitize=address --passC:-fno-omit-frame-pointer --passC:-g)
fi
mkdir -p build/damage_fuzz "$logs"
python3 tools/nimble_paths.py
# gcc 14 and later refuse what QuickJS's wrapper passes as a pointer.
nim c "${flags[@]}" --parallelBuild:"$jobs" --passC:-Wno-error=incompatible-pointer-types --hints:off --warnings:off \
  --nimcache:"build/damage_fuzz/nimcache_$name" -o:"build/damage_fuzz/$name" \
  src/frameos/utils/tests/test_damage_repaint.nim

# The seeds in `jobs` runs of the same length, a log each.
each=$(( (sequences + jobs - 1) / jobs ))
pids=()
for (( n = 0; n < jobs; n++ )); do
  FRAMEOS_DAMAGE_REDUCE=0 FRAMEOS_DAMAGE_SEED=$(( seed + n * each )) FRAMEOS_DAMAGE_SEQUENCES="$each" \
    FRAMEOS_DAMAGE_MASKS="${DAMAGE_FUZZ_MASKS:-1}" \
    ASAN_OPTIONS="${ASAN_OPTIONS:-detect_leaks=0}" \
    "build/damage_fuzz/$name" > "$logs/$name-$n.log" 2>&1 &
  pids+=("$!")
done
failed=0
for (( n = 0; n < jobs; n++ )); do
  wait "${pids[$n]}" || failed=1
  grep -E "^FAILED|^  seed|^damage repaint:|ERROR: AddressSanitizer|SUMMARY:" "$logs/$name-$n.log" | cut -c1-400 || true
done
if (( failed )); then
  echo "damage fuzz: failed (logs in $logs)" >&2
  exit 1
fi
echo "damage fuzz: $(( each * jobs )) sequences from seed $seed, nothing found"

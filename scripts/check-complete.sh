#!/usr/bin/env bash
# Checks the definition of done of epic thymer-todo-6s2 (Milestone 0 diagnostics). Usage: scripts/check-complete.sh [epic-id]
set -uo pipefail
cd "$(dirname "$0")/.."
EPIC="${1:-thymer-todo-6s2}"
DESIGN=docs/designs/vikunja-sync.md
fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fail=1; }

# 1. the three files exist and the plugin parses
for f in diagnostics/plugin.js diagnostics/plugin.json diagnostics/README.md; do
  [ -s "$f" ] && ok "$f exists" || bad "$f missing or empty"
done
node --check diagnostics/plugin.js && ok "node --check diagnostics/plugin.js" || bad "node --check diagnostics/plugin.js"
node -e 'JSON.parse(require("fs").readFileSync("diagnostics/plugin.json","utf8"))' && ok "plugin.json parses" || bad "plugin.json does not parse"
node scripts/test-diagnostics-budget.mjs >/dev/null && ok "request-budget gate tests" || bad "request-budget gate tests"

# 2. the design records a result for every common question, Q1 per platform, and TESTED_VERSION
for q in Q1 Q2 Q3 Q4 Q5 Q6 Q7 Q8 Q10 Q11 Q12 Q13 Q14 Q15; do
  n=$(grep -c "^| $q |" "$DESIGN")
  [ "$n" -ge 2 ] && ok "$q has a result row" || bad "$q has no result row in $DESIGN"
done
q1=$(grep "^| Q1 | web:" "$DESIGN" || true)
for p in web desktop iOS Android; do
  echo "$q1" | grep -q "$p: \(pass\|fail\|untested\)" && ok "Q1 $p recorded" || bad "Q1 $p not recorded"
done
# the platforms the README names as supported must have passed, not merely be recorded
for p in web desktop; do
  echo "$q1" | grep -q "$p: pass" && ok "Q1 $p passed" || bad "Q1 $p not pass"
done
grep -q '`TESTED_VERSION` | v[0-9]' "$DESIGN" && ok "TESTED_VERSION set" || bad "TESTED_VERSION not set"

# 3. all child tasks are closed
line=$(bd show "$EPIC" 2>/dev/null | grep -E "[0-9]+/[0-9]+ complete" | head -1)
done_n=$(echo "$line" | sed -E 's/.*[^0-9]([0-9]+)\/([0-9]+) complete.*/\1/')
all_n=$(echo "$line" | sed -E 's/.*[^0-9]([0-9]+)\/([0-9]+) complete.*/\2/')
[ -n "$line" ] && [ "$done_n" = "$all_n" ] && ok "all $all_n children of $EPIC closed" || bad "children of $EPIC: ${line:-no status line}"

[ "$fail" = 0 ] && echo "COMPLETE" || echo "NOT COMPLETE"
exit "$fail"

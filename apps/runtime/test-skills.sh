#!/bin/sh
# test-skills.sh [root] — exercises sync-skills.sh against a throwaway HOME.
#
# `root` is used as $HOME (and $root/.dsh as $DSH_HOME). When omitted a temp dir is
# created and removed on exit. The fake image-side sources are built under
# $root/src and passed to sync-skills.sh through HA_SKILLS_SRC /
# HA_TOOLKIT_SRC, so the test never needs /opt/hundred-artisans.
#
# POSIX sh only: this runs both on the host and (optionally) inside the image.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SYNC="$SCRIPT_DIR/sync-skills.sh"
STAGE="$SCRIPT_DIR/../../scripts/dev/stage-runtime-assets.sh"

if [ ! -f "$SYNC" ]; then
  echo "FAIL: missing $SYNC" >&2
  exit 1
fi
if [ ! -f "$STAGE" ]; then
  echo "FAIL: missing $STAGE" >&2
  exit 1
fi

if [ "$#" -gt 0 ]; then
  ROOT="$1"
  CLEANUP=0
else
  ROOT=$(mktemp -d "${TMPDIR:-/tmp}/hundred-artisans-skills-test.XXXXXX")
  CLEANUP=1
fi

cleanup() {
  if [ "$CLEANUP" -eq 1 ]; then
    rm -rf "$ROOT"
  fi
}
trap cleanup EXIT HUP INT TERM

fail() {
  echo "FAIL: $*" >&2
  exit 1
}
ok() {
  echo "ok - $*"
}

# ---- allowlist consistency ------------------------------------------------------
# sync-skills.sh and stage-runtime-assets.sh each carry a TOOLKIT_ENTRIES line;
# the image must ship exactly what the runtime sync expects to install.
toolkit_entries_of() {
  sed -n 's/^TOOLKIT_ENTRIES="\(.*\)"$/\1/p' "$1"
}
skills_of() {
  sed -n 's/^SKILLS="\(.*\)"$/\1/p' "$1"
}
SYNC_ENTRIES=$(toolkit_entries_of "$SYNC")
STAGE_ENTRIES=$(toolkit_entries_of "$STAGE")
[ -n "$SYNC_ENTRIES" ] || fail "no TOOLKIT_ENTRIES found in $SYNC"
[ -n "$STAGE_ENTRIES" ] || fail "no TOOLKIT_ENTRIES found in $STAGE"
if [ "$SYNC_ENTRIES" != "$STAGE_ENTRIES" ]; then
  fail "TOOLKIT_ENTRIES mismatch:
  sync-skills.sh:          $SYNC_ENTRIES
  stage-runtime-assets.sh: $STAGE_ENTRIES"
fi
ok "TOOLKIT_ENTRIES identical in sync-skills.sh and stage-runtime-assets.sh"

# The image must stage every skill that can open the toolkit; otherwise the role
# gets the deploy/DB toolkit but never the skill that tells it how to use it.
STAGE_SKILLS=$(skills_of "$STAGE")
[ -n "$STAGE_SKILLS" ] || fail "no SKILLS allowlist found in $STAGE"
for gate in enterprise-deploy enterprise-ticket enterprise-launch-merge; do
  case " $STAGE_SKILLS " in
    *" $gate "*) ;;
    *) fail "toolkit gate skill '$gate' is not staged by stage-runtime-assets.sh" ;;
  esac
done
ok "toolkit gate skills are present in stage-runtime-assets.sh's SKILLS allowlist"

SRC="$ROOT/src"
SKILLS_SRC="$SRC/skills"
TOOLKIT_SRC="$SRC/toolkit"
LAYOUT_A="$ROOT/.dsh/skills"
LAYOUT_B="$ROOT/workspace/enterprise/.claude/skills"
DEPLOY_DST="$ROOT/workspace/enterprise/scripts/deploy"
MANIFEST="$LAYOUT_A/.hundred-artisans-managed"
TOOLKIT_MANIFEST="$DEPLOY_DST/.hundred-artisans-managed"

# ---- fake image contents -------------------------------------------------------
mkdir -p "$SKILLS_SRC/alpha" "$SKILLS_SRC/beta" "$SKILLS_SRC/gamma" "$SKILLS_SRC/not-allowed" \
  "$SKILLS_SRC/enterprise-deploy" "$SKILLS_SRC/enterprise-lifecycle" "$SKILLS_SRC/enterprise-ticket" \
  "$SKILLS_SRC/enterprise-launch-merge" "$SKILLS_SRC/enterprise-deploy-extra" "$SKILLS_SRC/enterprise-ticket-extra" \
  "$SKILLS_SRC/enterprise-launch-merge-extra"
for s in alpha beta gamma not-allowed enterprise-deploy enterprise-lifecycle enterprise-ticket enterprise-launch-merge \
  enterprise-deploy-extra enterprise-ticket-extra enterprise-launch-merge-extra; do
  printf 'skill=%s\n' "$s" > "$SKILLS_SRC/$s/SKILL.md"
done

mkdir -p "$TOOLKIT_SRC/lib" "$TOOLKIT_SRC/tools/oag" \
  "$TOOLKIT_SRC/tools/merge-request" "$TOOLKIT_SRC/tools/dbq" \
  "$TOOLKIT_SRC/tools/db-account"
for f in jump-deploy jump-fe jump-logs enterprise-ops enterprise-workspace-init tools/jenkins tools/jump-run tools/ctr-deploy; do
  printf '#!/bin/sh\nexit 0\n' > "$TOOLKIT_SRC/$f"
  chmod 755 "$TOOLKIT_SRC/$f"
done
for f in jump-deploy.conf jump-fe.conf jump-logs.conf README.md workspace-repos.json; do
  printf 'toolkit=%s\n' "$f" > "$TOOLKIT_SRC/$f"
done
printf 'lib\n' > "$TOOLKIT_SRC/lib/common.sh"
printf 'oag\n' > "$TOOLKIT_SRC/tools/oag/oag-ticket.mjs"
printf 'merge\n' > "$TOOLKIT_SRC/tools/merge-request/merge-request.py"
printf 'dbq\n' > "$TOOLKIT_SRC/tools/dbq/dbq"
printf 'dbqjava\n' > "$TOOLKIT_SRC/tools/DbQ.java"
printf 'dbacct\n' > "$TOOLKIT_SRC/tools/db-account/db-account"
printf 'redis\n' > "$TOOLKIT_SRC/tools/rediscmd.py"

# Skills the user created themselves must survive every sync.
mkdir -p "$LAYOUT_A/my-own" "$LAYOUT_B/my-own"
printf 'mine\n' > "$LAYOUT_A/my-own/SKILL.md"
printf 'mine\n' > "$LAYOUT_B/my-own/SKILL.md"

# run_sync_with_toolkit_src SKILLS TOOLKIT_SRC — one sync invocation. Keeping the
# environment in one place means the missing-source case cannot drift from the rest.
run_sync_with_toolkit_src() {
  HA_SKILLS="$1" \
  HA_SKILLS_SRC="$SKILLS_SRC" \
  HA_TOOLKIT_SRC="$2" \
  HOME="$ROOT" \
  DSH_HOME="$ROOT/.dsh" \
  sh "$SYNC"
}

run_sync() {
  run_sync_with_toolkit_src "$1" "$TOOLKIT_SRC"
}

# assert_toolkit_manifest_complete — the toolkit manifest must equal the allowlist.
assert_toolkit_manifest_complete() {
  _am_expected=$(printf '%s\n' $SYNC_ENTRIES | sort)
  _am_actual=$(sort "$TOOLKIT_MANIFEST" 2>/dev/null || true)
  if [ "$_am_actual" != "$_am_expected" ]; then
    fail "toolkit manifest does not match the allowlist:
--- expected
$_am_expected
--- actual
$_am_actual"
  fi
}

# assert_toolkit_entries_present — every allowlisted toolkit entry is installed.
assert_toolkit_entries_present() {
  for _ate_entry in $SYNC_ENTRIES; do
    [ -e "$DEPLOY_DST/$_ate_entry" ] || fail "toolkit entry missing: $_ate_entry"
  done
}

# ---- run 1: invalid/empty entries ignored, both layouts populated --------------
# `n ot-allowed` would become a valid `not-allowed` if internal whitespace were stripped.
run_sync " alpha , BAD_Name,beta,,gamma,n ot-allowed"
ok "first sync exits 0 (padded valid name accepted, invalid/inner-space/empty skipped)"

for s in alpha beta gamma; do
  [ -f "$LAYOUT_A/$s/SKILL.md" ] || fail "layout A missing skill $s"
  [ -f "$LAYOUT_B/$s/SKILL.md" ] || fail "layout B missing skill $s"
done
ok "both layouts contain the three allowed skills"

[ ! -e "$LAYOUT_A/not-allowed" ] || fail "unrequested skill installed in layout A"
[ ! -e "$LAYOUT_B/not-allowed" ] || fail "unrequested skill installed in layout B"
case "$(find "$ROOT" -name 'BAD_Name' -print 2>/dev/null)" in
  '') ;;
  *) fail "invalid skill name was installed" ;;
esac
ok "unrequested and invalid skills were not installed"

# None of alpha/beta/gamma drives scripts/deploy, so the toolkit must not be installed.
[ ! -e "$DEPLOY_DST" ] || fail "toolkit installed for a role without deploy skills"
ok "no toolkit (and no scripts/deploy) for a non-deploy role"

[ -f "$MANIFEST" ] || fail "manifest not written"
for s in alpha beta gamma; do
  grep -qx "$s" "$MANIFEST" || fail "manifest missing $s"
done
ok "manifest lists the installed skills"

# ---- run 2: removing a skill from the allowlist removes it from both layouts ---
printf 'skill=alpha-v2\n' > "$SKILLS_SRC/alpha/SKILL.md"
run_sync "alpha,gamma"
ok "second sync exits 0"

for s in alpha gamma; do
  [ -f "$LAYOUT_A/$s/SKILL.md" ] || fail "layout A lost allowed skill $s"
  [ -f "$LAYOUT_B/$s/SKILL.md" ] || fail "layout B lost allowed skill $s"
done
grep -qx 'skill=alpha-v2' "$LAYOUT_A/alpha/SKILL.md" \
  || fail "layout A skill content not replaced"
grep -qx 'skill=alpha-v2' "$LAYOUT_B/alpha/SKILL.md" \
  || fail "layout B skill content not replaced"
ok "allowed skills refreshed (whole-directory replacement)"

[ ! -e "$LAYOUT_A/beta" ] || fail "removed skill left behind in layout A"
[ ! -e "$LAYOUT_B/beta" ] || fail "removed skill left behind in layout B"
! grep -qx beta "$MANIFEST" || fail "manifest still lists removed skill"
ok "no-longer-allowed managed skill deleted from both layouts"

[ -f "$LAYOUT_A/my-own/SKILL.md" ] || fail "user skill deleted from layout A"
[ -f "$LAYOUT_B/my-own/SKILL.md" ] || fail "user skill deleted from layout B"
ok "user-created skills preserved"

# ---- run 3: empty HA_SKILLS deprovisions all managed skills --------------
run_sync ""
ok "empty-list sync exits 0"
for s in alpha gamma; do
  [ ! -e "$LAYOUT_A/$s" ] || fail "empty list left $s in layout A"
  [ ! -e "$LAYOUT_B/$s" ] || fail "empty list left $s in layout B"
done
[ ! -s "$MANIFEST" ] || fail "manifest not empty after deprovisioning"
[ -f "$LAYOUT_A/my-own/SKILL.md" ] || fail "empty list deleted user skill in layout A"
[ -f "$LAYOUT_B/my-own/SKILL.md" ] || fail "empty list deleted user skill in layout B"
ok "empty list removes managed skills in both layouts and keeps user skills"

# Repopulate so a real manifest exists for the corrupt-manifest case.
run_sync "alpha,gamma"

# ---- run 4: corrupt manifest -> install allowed, delete nothing ----------------
printf 'alpha\n../../escape\n' > "$MANIFEST"
run_sync "gamma"
ok "corrupt-manifest sync exits 0"
[ -f "$LAYOUT_A/my-own/SKILL.md" ] || fail "corrupt manifest caused deletion in layout A"
[ -f "$LAYOUT_B/my-own/SKILL.md" ] || fail "corrupt manifest caused deletion in layout B"
[ -f "$LAYOUT_A/alpha/SKILL.md" ] || fail "corrupt manifest deleted managed alpha in layout A"
[ -f "$LAYOUT_B/alpha/SKILL.md" ] || fail "corrupt manifest deleted managed alpha in layout B"
[ -f "$LAYOUT_A/gamma/SKILL.md" ] || fail "allowed skill not installed in layout A with corrupt manifest"
[ -f "$LAYOUT_B/gamma/SKILL.md" ] || fail "allowed skill not installed in layout B with corrupt manifest"
ok "corrupt manifest installs allowed skills and deletes nothing"

# ---- word-boundary gating ------------------------------------------------------
# Lookalike names are valid skills, but only the exact gate names may open the
# toolkit: `has_word` must not match `enterprise-deploy-extra` as `enterprise-deploy`.
run_sync "enterprise-deploy-extra"
ok "deploy-extra-only sync exits 0"
[ ! -e "$DEPLOY_DST" ] || fail "enterprise-deploy-extra opened the toolkit (word-boundary gate broken)"
[ -f "$LAYOUT_A/enterprise-deploy-extra/SKILL.md" ] || fail "enterprise-deploy-extra not installed in layout A"
[ -f "$LAYOUT_B/enterprise-deploy-extra/SKILL.md" ] || fail "enterprise-deploy-extra not installed in layout B"
ok "enterprise-deploy-extra installs as a normal skill without opening the toolkit"

run_sync "enterprise-ticket-extra"
ok "ticket-extra-only sync exits 0"
[ ! -e "$DEPLOY_DST" ] || fail "enterprise-ticket-extra opened the toolkit (word-boundary gate broken)"
[ -f "$LAYOUT_A/enterprise-ticket-extra/SKILL.md" ] || fail "enterprise-ticket-extra not installed in layout A"
[ -f "$LAYOUT_B/enterprise-ticket-extra/SKILL.md" ] || fail "enterprise-ticket-extra not installed in layout B"
[ ! -e "$LAYOUT_A/enterprise-deploy-extra" ] || fail "previous lookalike skill left in layout A"
[ ! -e "$LAYOUT_B/enterprise-deploy-extra" ] || fail "previous lookalike skill left in layout B"
ok "enterprise-ticket-extra installs normally and the previous lookalike is deprovisioned"

run_sync "enterprise-launch-merge-extra"
ok "launch-merge-extra-only sync exits 0"
[ ! -e "$DEPLOY_DST" ] || fail "enterprise-launch-merge-extra opened the toolkit (word-boundary gate broken)"
[ -f "$LAYOUT_A/enterprise-launch-merge-extra/SKILL.md" ] \
  || fail "enterprise-launch-merge-extra not installed in layout A"
[ -f "$LAYOUT_B/enterprise-launch-merge-extra/SKILL.md" ] \
  || fail "enterprise-launch-merge-extra not installed in layout B"
[ ! -e "$LAYOUT_A/enterprise-ticket-extra" ] || fail "previous lookalike skill left in layout A"
ok "enterprise-launch-merge-extra installs normally without opening the toolkit"

# ---- toolkit gating by role ----------------------------------------------------
# (a) A role with only enterprise-lifecycle still gets no toolkit and no scripts/deploy.
run_sync "enterprise-lifecycle"
ok "lifecycle-only sync exits 0"
[ ! -e "$DEPLOY_DST" ] || fail "lifecycle-only role got a toolkit"
[ -f "$LAYOUT_A/enterprise-lifecycle/SKILL.md" ] || fail "lifecycle skill not installed in layout A"
ok "lifecycle-only role installs its skill but no toolkit/scripts/deploy"

# A user-authored file inside scripts/deploy must survive gate changes.
mkdir -p "$DEPLOY_DST"
printf 'user notes\n' > "$DEPLOY_DST/my-own-notes.txt"

# (b) A role with enterprise-deploy gets the toolkit and its manifest.
run_sync "enterprise-deploy"
ok "deploy-role sync exits 0"
for entry in jump-deploy jump-deploy.conf jump-fe jump-fe.conf jump-logs jump-logs.conf \
  lib/common.sh README.md enterprise-ops enterprise-workspace-init workspace-repos.json tools/oag/oag-ticket.mjs \
  tools/merge-request/merge-request.py tools/jenkins tools/jump-run tools/ctr-deploy \
  tools/dbq/dbq tools/DbQ.java tools/db-account/db-account tools/rediscmd.py; do
  [ -e "$DEPLOY_DST/$entry" ] || fail "toolkit entry missing for deploy role: $entry"
done
[ -x "$DEPLOY_DST/jump-deploy" ] || fail "toolkit executable bit lost: jump-deploy"
[ -x "$DEPLOY_DST/enterprise-ops" ] || fail "toolkit executable bit lost: enterprise-ops"
[ -f "$DEPLOY_DST/.hundred-artisans-managed" ] || fail "toolkit manifest not written"
for entry in jump-deploy lib tools/oag tools/merge-request tools/db-account; do
  grep -qx "$entry" "$DEPLOY_DST/.hundred-artisans-managed" \
    || fail "toolkit manifest missing $entry"
done
ok "deploy role installs the toolkit and records it in the toolkit manifest"

# (c) Dropping all deploy skills revokes exactly the managed entries.
run_sync "enterprise-lifecycle"
ok "gate-off sync exits 0"
for entry in $SYNC_ENTRIES; do
  [ ! -e "$DEPLOY_DST/$entry" ] || fail "gate-off left toolkit entry: $entry"
done
[ -f "$DEPLOY_DST/my-own-notes.txt" ] || fail "gate-off deleted a user-authored file"
[ ! -s "$DEPLOY_DST/.hundred-artisans-managed" ] || fail "toolkit manifest not cleared"
ok "gate-off removes managed toolkit entries and keeps user files"

# (d) An entry dropped from the allowlist is revoked on the next gate-on sync,
# even though the new manifest would no longer mention it.
mkdir -p "$DEPLOY_DST/docs"
printf 'stale doc\n' > "$DEPLOY_DST/docs/old-map.md"
printf '#!/bin/sh\nexit 0\n' > "$DEPLOY_DST/legacy-tool"
printf 'docs\nlegacy-tool\n' > "$DEPLOY_DST/.hundred-artisans-managed"
run_sync "enterprise-deploy"
ok "reconcile sync exits 0"
[ ! -e "$DEPLOY_DST/docs" ] || fail "dropped allowlist entry 'docs' was not revoked"
[ ! -e "$DEPLOY_DST/legacy-tool" ] || fail "dropped allowlist entry 'legacy-tool' was not revoked"
[ -f "$DEPLOY_DST/jump-deploy" ] || fail "reconcile sync did not install current entries"
! grep -qx 'docs' "$DEPLOY_DST/.hundred-artisans-managed" || fail "manifest still lists revoked entry"
! grep -qx 'legacy-tool' "$DEPLOY_DST/.hundred-artisans-managed" || fail "manifest still lists revoked entry"
[ -f "$DEPLOY_DST/my-own-notes.txt" ] || fail "reconcile deleted a user-authored file"
ok "dropped allowlist entries are revoked and the manifest is rewritten"

# ---- ticket / launch-merge roles ------------------------------------------------
# Both drive scripts/deploy, so either one alone installs the whole toolkit package
# (OAG and merge-request included), not only its own tool subtree.
# Clear the deploy-role install first so the ticket assertions cannot be satisfied
# by leftovers from the section above.
for entry in $SYNC_ENTRIES; do
  printf '%s\n' "$entry"
done > "$TOOLKIT_MANIFEST"
run_sync "enterprise-lifecycle"
[ ! -e "$DEPLOY_DST/jump-deploy" ] || fail "cleanup sync did not revoke the deploy-role toolkit"
[ -f "$DEPLOY_DST/my-own-notes.txt" ] || fail "cleanup sync deleted a user-authored file"
ok "deploy-role toolkit cleared before the ticket/launch-merge checks"

run_sync "enterprise-ticket"
ok "ticket-only sync exits 0"
[ -f "$LAYOUT_A/enterprise-ticket/SKILL.md" ] || fail "enterprise-ticket not installed in layout A"
[ -f "$LAYOUT_B/enterprise-ticket/SKILL.md" ] || fail "enterprise-ticket not installed in layout B"
[ -f "$DEPLOY_DST/tools/oag/oag-ticket.mjs" ] || fail "ticket role did not install tools/oag"
[ -f "$DEPLOY_DST/tools/merge-request/merge-request.py" ] \
  || fail "ticket role did not install the toolkit as a whole package"
assert_toolkit_entries_present
assert_toolkit_manifest_complete
grep -qx 'tools/oag' "$TOOLKIT_MANIFEST" || fail "toolkit manifest missing tools/oag for ticket role"
ok "ticket-only role installs the full toolkit and records tools/oag"

run_sync "enterprise-launch-merge"
ok "launch-merge-only sync exits 0"
[ -f "$LAYOUT_A/enterprise-launch-merge/SKILL.md" ] || fail "enterprise-launch-merge not installed in layout A"
[ -f "$LAYOUT_B/enterprise-launch-merge/SKILL.md" ] || fail "enterprise-launch-merge not installed in layout B"
[ -f "$DEPLOY_DST/jump-deploy" ] || fail "launch-merge role lost the toolkit"
[ -f "$DEPLOY_DST/tools/merge-request/merge-request.py" ] \
  || fail "launch-merge role lost tools/merge-request"
assert_toolkit_manifest_complete
[ ! -e "$LAYOUT_A/enterprise-ticket" ] || fail "previous managed skill enterprise-ticket left in layout A"
[ ! -e "$LAYOUT_B/enterprise-ticket" ] || fail "previous managed skill enterprise-ticket left in layout B"
_lines=$(wc -l < "$MANIFEST" | tr -d ' ')
[ "$_lines" -eq 1 ] || fail "skill manifest should list exactly the current skill (got $_lines lines)"
grep -qx 'enterprise-launch-merge' "$MANIFEST" || fail "skill manifest missing enterprise-launch-merge"
ok "launch-merge-only role keeps the toolkit and deprovisions enterprise-ticket"

run_sync "enterprise-ticket,enterprise-launch-merge"
ok "ticket+launch-merge sync exits 0"
_dups=$(sort "$TOOLKIT_MANIFEST" | uniq -d)
[ -z "$_dups" ] || fail "toolkit manifest has duplicate entries: $_dups"
assert_toolkit_manifest_complete
for s in enterprise-ticket enterprise-launch-merge; do
  [ -f "$LAYOUT_A/$s/SKILL.md" ] || fail "layout A missing $s"
  [ -f "$LAYOUT_B/$s/SKILL.md" ] || fail "layout B missing $s"
done
grep -qx 'tools/oag' "$TOOLKIT_MANIFEST" || fail "toolkit manifest missing tools/oag"
grep -qx 'tools/merge-request' "$TOOLKIT_MANIFEST" || fail "toolkit manifest missing tools/merge-request"
ok "ticket+launch-merge role keeps one manifest entry per toolkit path"

# Dropping ticket/launch-merge for a lifecycle-only role revokes the whole managed
# toolkit and clears its manifest, while the user file created above survives.
run_sync "enterprise-lifecycle"
ok "ticket/launch-merge gate-off sync exits 0"
for entry in $SYNC_ENTRIES; do
  [ ! -e "$DEPLOY_DST/$entry" ] || fail "ticket/launch-merge gate-off left toolkit entry: $entry"
done
[ -f "$DEPLOY_DST/my-own-notes.txt" ] || fail "ticket/launch-merge gate-off deleted a user-authored file"
[ ! -s "$TOOLKIT_MANIFEST" ] || fail "toolkit manifest not cleared after ticket/launch-merge gate-off"
ok "ticket/launch-merge gate-off revokes managed entries, clears the manifest and keeps user files"

# ---- corrupt toolkit manifest ---------------------------------------------------
# Any invalid line makes the toolkit manifest corrupt: install but delete nothing.
mkdir -p "$DEPLOY_DST/tools"
printf 'unknown tool\n' > "$DEPLOY_DST/tools/not-in-allowlist"
printf 'tools/not-in-allowlist\n../../escape\n' > "$TOOLKIT_MANIFEST"
run_sync "enterprise-ticket"
ok "gate-on corrupt toolkit-manifest sync exits 0"
[ -f "$DEPLOY_DST/tools/not-in-allowlist" ] || fail "corrupt toolkit manifest deleted an unknown entry"
[ -f "$DEPLOY_DST/jump-deploy" ] || fail "allowlisted entry not installed with corrupt toolkit manifest"
[ -f "$DEPLOY_DST/tools/oag/oag-ticket.mjs" ] || fail "allowlisted entry not installed with corrupt toolkit manifest"
grep -qx 'tools/oag' "$TOOLKIT_MANIFEST" || fail "toolkit manifest not rebuilt after corrupt-manifest install"
assert_toolkit_entries_present
assert_toolkit_manifest_complete
if grep -Fqx '../../escape' "$TOOLKIT_MANIFEST"; then
  fail "corrupt manifest line survived the gate-on rewrite"
fi
if grep -Fqx 'tools/not-in-allowlist' "$TOOLKIT_MANIFEST"; then
  fail "unknown manifest line survived the gate-on rewrite"
fi
ok "gate-on corrupt manifest installs the allowlist, rewrites the manifest and preserves unknown entries"

# Gate off with a corrupt manifest must remove nothing, even valid listed entries.
printf 'jump-deploy\n../../escape\n' > "$TOOLKIT_MANIFEST"
run_sync "enterprise-lifecycle"
ok "gate-off corrupt toolkit-manifest sync exits 0"
[ -f "$DEPLOY_DST/jump-deploy" ] || fail "gate-off corrupt manifest deleted a listed entry"
[ -f "$DEPLOY_DST/tools/oag/oag-ticket.mjs" ] || fail "gate-off corrupt manifest deleted an installed entry"
[ -f "$DEPLOY_DST/tools/not-in-allowlist" ] || fail "gate-off corrupt manifest deleted an unknown entry"
[ -f "$DEPLOY_DST/my-own-notes.txt" ] || fail "gate-off corrupt manifest deleted a user-authored file"
grep -Fqx '../../escape' "$TOOLKIT_MANIFEST" || fail "gate-off corrupt manifest was rewritten"
grep -Fqx 'jump-deploy' "$TOOLKIT_MANIFEST" || fail "gate-off corrupt manifest lost a listed entry"
ok "gate-off corrupt manifest removes nothing and leaves the manifest untouched"

# ---- missing toolkit source -----------------------------------------------------
# Install normally once, then point HA_TOOLKIT_SRC at a nonexistent path:
# sync must warn and leave the existing install untouched.
# Restore a valid manifest and revoke the leftover install first, so the checks
# below prove the fresh install rather than leftover files from earlier blocks.
for entry in $SYNC_ENTRIES; do
  printf '%s\n' "$entry"
done > "$TOOLKIT_MANIFEST"
run_sync "enterprise-lifecycle"
[ ! -e "$DEPLOY_DST/jump-deploy" ] || fail "cleanup before missing-source test did not revoke the toolkit"
ok "toolkit install cleared before the missing-source test"

run_sync "enterprise-ticket"
ok "pre-missing-source install exits 0"
[ -f "$DEPLOY_DST/jump-deploy" ] || fail "normal install before missing-source test failed"
assert_toolkit_entries_present
assert_toolkit_manifest_complete

if run_sync_with_toolkit_src "enterprise-ticket" "$ROOT/src/does-not-exist" \
  2> "$ROOT/missing-toolkit.err"; then
  :
else
  fail "sync failed when HA_TOOLKIT_SRC does not exist"
fi
grep -q 'toolkit source' "$ROOT/missing-toolkit.err" \
  || fail "missing toolkit source did not produce a warning"
[ -f "$DEPLOY_DST/jump-deploy" ] || fail "missing toolkit source deleted the existing install"
[ -f "$DEPLOY_DST/tools/oag/oag-ticket.mjs" ] || fail "missing toolkit source deleted the OAG entry"
[ -f "$DEPLOY_DST/tools/merge-request/merge-request.py" ] \
  || fail "missing toolkit source deleted the merge-request entry"
assert_toolkit_entries_present
assert_toolkit_manifest_complete
[ -f "$DEPLOY_DST/tools/not-in-allowlist" ] || fail "missing toolkit source deleted an unrelated file"
ok "missing toolkit source warns and leaves the existing toolkit install untouched"

echo "PASS: sync-skills.sh"

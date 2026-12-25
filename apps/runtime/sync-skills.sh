#!/bin/sh
# sync-skills.sh — install the role's bundled skills and the minimal deploy toolkit
# into the tenant home. Called by hundred-artisans-entrypoint before dsh starts.
#
# Inputs (environment):
#   HA_SKILLS        comma-separated skill names chosen for this role (may be empty)
#   DSH_HOME               tenant dsh home (skills layout A: $DSH_HOME/skills)
#   HOME                   home of the tenant (layout B: $HOME/workspace/enterprise/.claude/skills,
#                          toolkit: $HOME/workspace/enterprise/scripts/deploy)
#   HA_SKILLS_SRC    image-side skill root (default /opt/hundred-artisans/skills)
#   HA_TOOLKIT_SRC   image-side toolkit root (default /opt/hundred-artisans/toolkit)
#
# Semantics:
# - Names are validated against ^[a-z0-9][a-z0-9-]*$; invalid/empty entries warn and are skipped.
# - Each allowed skill replaces the whole directory in both layouts (copy to <name>.tmp.$$,
#   remove target, move into place).
# - $DSH_HOME/skills/.hundred-artisans-managed records the installed names. Directories listed there
#   but no longer allowed are removed from both layouts; nothing else is ever deleted.
#   A corrupt/unreadable manifest means "delete nothing".
# - The toolkit replaces only its allowlisted entries, leaving user files untouched.
# - Failures are warnings; the script exits 0 unless HOME or DSH_HOME is missing.
#
# POSIX sh only (dash/busybox compatible): no arrays, no `local`.

log() { printf 'hundred-artisans-skills: %s\n' "$*" >&2; }
warn() { log "warning: $*"; }

if [ -z "${HOME:-}" ]; then
  log "HOME is not set"
  exit 1
fi
if [ -z "${DSH_HOME:-}" ]; then
  log "DSH_HOME is not set"
  exit 1
fi

SKILLS_SRC="${HA_SKILLS_SRC:-/opt/hundred-artisans/skills}"
TOOLKIT_SRC="${HA_TOOLKIT_SRC:-/opt/hundred-artisans/toolkit}"
SKILLS_A="$DSH_HOME/skills"
SKILLS_B="$HOME/workspace/enterprise/.claude/skills"
TOOLKIT_DST="$HOME/workspace/enterprise/scripts/deploy"
MANIFEST="$SKILLS_A/.hundred-artisans-managed"
TOOLKIT_MANIFEST="$TOOLKIT_DST/.hundred-artisans-managed"

# Keep in sync with the stage script's allowlist.
TOOLKIT_ENTRIES="jump-deploy jump-deploy.conf jump-fe jump-fe.conf jump-logs jump-logs.conf lib README.md enterprise-ops enterprise-workspace-init workspace-repos.json tools/oag tools/merge-request tools/jenkins tools/jump-run tools/ctr-deploy tools/dbq tools/DbQ.java tools/db-account tools/rediscmd.py"

# valid_name NAME — ^[a-z0-9][a-z0-9-]*$
valid_name() {
  case "$1" in
    ''|[!a-z0-9]*|*[!a-z0-9-]*) return 1 ;;
  esac
  return 0
}

# valid_toolkit_entry PATH — relative, no `.`/`..` traversal, safe charset.
valid_toolkit_entry() {
  case "$1" in
    ''|/*|*..*) return 1 ;;
    *[!A-Za-z0-9._/-]*) return 1 ;;
  esac
  return 0
}

# has_word "LIST" WORD — both are space-separated, WORD contains no spaces.
has_word() {
  case " $1 " in
    *" $2 "*) return 0 ;;
  esac
  return 1
}

# replace_tree SRC DST — whole-subtree replacement.
replace_tree() {
  _rt_src="$1"
  _rt_dst="$2"
  _rt_parent=$(dirname "$_rt_dst")
  if ! mkdir -p "$_rt_parent"; then
    warn "cannot create directory $_rt_parent"
    return 1
  fi
  _rt_tmp="$_rt_dst.tmp.$$"
  rm -rf "$_rt_tmp" 2>/dev/null || true
  if ! cp -R "$_rt_src" "$_rt_tmp"; then
    warn "cannot copy $_rt_src -> $_rt_dst"
    rm -rf "$_rt_tmp" 2>/dev/null || true
    return 1
  fi
  if ! rm -rf "$_rt_dst"; then
    warn "cannot remove $_rt_dst"
    rm -rf "$_rt_tmp" 2>/dev/null || true
    return 1
  fi
  if ! mv "$_rt_tmp" "$_rt_dst"; then
    warn "cannot move $_rt_tmp -> $_rt_dst"
    rm -rf "$_rt_tmp" 2>/dev/null || true
    return 1
  fi
  return 0
}

# ---- 1. allowed skill names ----------------------------------------------------
allowed=""
if [ -n "${HA_SKILLS:-}" ]; then
  _old_ifs="$IFS"
  IFS=','
  set -f
  for _item in $HA_SKILLS; do
    _name=$(printf '%s' "$_item" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
    [ -n "$_name" ] || continue
    if ! valid_name "$_name"; then
      warn "ignoring invalid skill name '$_name'"
      continue
    fi
    if ! has_word "$allowed" "$_name"; then
      allowed="$allowed $_name"
    fi
  done
  set +f
  IFS="$_old_ifs"
fi

# ---- 2. manifest (previous managed names) --------------------------------------
previous=""
manifest_ok=1
if [ -e "$MANIFEST" ]; then
  if [ ! -r "$MANIFEST" ]; then
    manifest_ok=0
  else
    while IFS= read -r _line || [ -n "$_line" ]; do
      _name=$(printf '%s' "$_line" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
      [ -n "$_name" ] || continue
      if ! valid_name "$_name"; then
        manifest_ok=0
        break
      fi
      previous="$previous $_name"
    done < "$MANIFEST"
  fi
fi
if [ "$manifest_ok" -eq 0 ]; then
  warn "managed-skill manifest is unreadable or corrupt; installing without deleting"
fi

# ---- 3. delete managed skills that are no longer allowed -----------------------
if [ "$manifest_ok" -eq 1 ]; then
  set -f
  for _name in $previous; do
    has_word "$allowed" "$_name" && continue
    for _layout in "$SKILLS_A" "$SKILLS_B"; do
      [ -e "$_layout/$_name" ] || continue
      if rm -rf "$_layout/$_name"; then
        log "removed skill '$_name' from $_layout"
      else
        warn "cannot remove $_layout/$_name"
      fi
    done
  done
  set +f
fi

# ---- 4. install allowed skills into both layouts -------------------------------
managed=""
set -f
for _name in $allowed; do
  _src="$SKILLS_SRC/$_name"
  if [ ! -d "$_src" ]; then
    warn "skill '$_name' is not bundled in the image; skipping"
    # Keep tracking it if it was installed earlier from a previous image.
    if [ "$manifest_ok" -eq 1 ] && has_word "$previous" "$_name"; then
      managed="$managed $_name"
    fi
    continue
  fi
  _ok_a=0
  _ok_b=0
  replace_tree "$_src" "$SKILLS_A/$_name" && _ok_a=1
  replace_tree "$_src" "$SKILLS_B/$_name" && _ok_b=1
  if [ "$_ok_a" -eq 1 ] || [ "$_ok_b" -eq 1 ]; then
    managed="$managed $_name"
  else
    warn "skill '$_name' could not be installed in either layout"
  fi
done
set +f

# ---- 5. write manifest ---------------------------------------------------------
if mkdir -p "$SKILLS_A"; then
  _new_manifest="$MANIFEST.tmp.$$"
  if : > "$_new_manifest"; then
    set -f
    for _name in $managed; do
      printf '%s\n' "$_name" >> "$_new_manifest"
    done
    set +f
    if ! mv "$_new_manifest" "$MANIFEST"; then
      warn "cannot write $MANIFEST"
      rm -f "$_new_manifest" 2>/dev/null || true
    fi
  else
    warn "cannot create $_new_manifest"
  fi
else
  warn "cannot create $SKILLS_A"
fi

# ---- 6. toolkit ----------------------------------------------------------------
# The toolkit is only useful to the skills that actually drive scripts/deploy:
# enterprise-deploy (deploy/logs), enterprise-ticket (OAG) and enterprise-launch-merge (merge mail).
# Other roles get neither the toolkit nor its manifest, and a previous run's entries
# are revoked via the toolkit manifest.
toolkit_gate=0
for _gate_name in enterprise-deploy enterprise-ticket enterprise-launch-merge; do
  if has_word "$allowed" "$_gate_name"; then
    toolkit_gate=1
    break
  fi
done

if [ "$toolkit_gate" -eq 1 ]; then
  if [ -d "$TOOLKIT_SRC" ]; then
    # Entries installed by an earlier image but no longer allowlisted must be revoked,
    # otherwise a removed entry stays readable in the tenant workspace forever.
    _prev_toolkit=""
    _prev_toolkit_ok=1
    if [ -e "$TOOLKIT_MANIFEST" ]; then
      if [ ! -r "$TOOLKIT_MANIFEST" ]; then
        _prev_toolkit_ok=0
      else
        while IFS= read -r _line || [ -n "$_line" ]; do
          _entry=$(printf '%s' "$_line" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
          [ -n "$_entry" ] || continue
          if ! valid_toolkit_entry "$_entry"; then
            _prev_toolkit_ok=0
            break
          fi
          _prev_toolkit="$_prev_toolkit $_entry"
        done < "$TOOLKIT_MANIFEST"
      fi
    fi
    _toolkit_managed=""
    set -f
    for _entry in $TOOLKIT_ENTRIES; do
      _src="$TOOLKIT_SRC/$_entry"
      if [ ! -e "$_src" ]; then
        warn "toolkit entry '$_entry' is not bundled in the image; skipping"
        continue
      fi
      if replace_tree "$_src" "$TOOLKIT_DST/$_entry"; then
        _toolkit_managed="$_toolkit_managed $_entry"
      fi
    done
    set +f
    if [ "$_prev_toolkit_ok" -eq 1 ]; then
      set -f
      for _entry in $_prev_toolkit; do
        has_word "$TOOLKIT_ENTRIES" "$_entry" && continue
        [ -e "$TOOLKIT_DST/$_entry" ] || continue
        if rm -rf "$TOOLKIT_DST/$_entry"; then
          log "removed toolkit entry '$_entry' (no longer allowlisted)"
        else
          warn "cannot remove $TOOLKIT_DST/$_entry"
        fi
      done
      set +f
    fi
    # Rewrite the toolkit manifest so a later gate-false run can revoke exactly these.
    if mkdir -p "$TOOLKIT_DST"; then
      _new_toolkit_manifest="$TOOLKIT_MANIFEST.tmp.$$"
      if : > "$_new_toolkit_manifest"; then
        set -f
        for _entry in $_toolkit_managed; do
          printf '%s\n' "$_entry" >> "$_new_toolkit_manifest"
        done
        set +f
        if ! mv "$_new_toolkit_manifest" "$TOOLKIT_MANIFEST"; then
          warn "cannot write $TOOLKIT_MANIFEST"
          rm -f "$_new_toolkit_manifest" 2>/dev/null || true
        fi
      else
        warn "cannot create $_new_toolkit_manifest"
      fi
    else
      warn "cannot create $TOOLKIT_DST"
    fi
  else
    warn "toolkit source $TOOLKIT_SRC is not bundled in the image; keeping any existing install"
  fi
elif [ -e "$TOOLKIT_MANIFEST" ]; then
  # Gate is off: remove exactly what a previous run installed, then clear the manifest.
  _tm_ok=1
  _tm_entries=""
  if [ ! -r "$TOOLKIT_MANIFEST" ]; then
    _tm_ok=0
  else
    while IFS= read -r _line || [ -n "$_line" ]; do
      _entry=$(printf '%s' "$_line" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
      [ -n "$_entry" ] || continue
      if ! valid_toolkit_entry "$_entry"; then
        _tm_ok=0
        break
      fi
      _tm_entries="$_tm_entries $_entry"
    done < "$TOOLKIT_MANIFEST"
  fi
  if [ "$_tm_ok" -eq 1 ]; then
    set -f
    for _entry in $_tm_entries; do
      if [ -e "$TOOLKIT_DST/$_entry" ]; then
        if rm -rf "$TOOLKIT_DST/$_entry"; then
          log "removed toolkit entry '$_entry'"
        else
          warn "cannot remove $TOOLKIT_DST/$_entry"
        fi
      fi
    done
    set +f
    _new_toolkit_manifest="$TOOLKIT_MANIFEST.tmp.$$"
    if : > "$_new_toolkit_manifest" && mv "$_new_toolkit_manifest" "$TOOLKIT_MANIFEST"; then
      :
    else
      warn "cannot clear $TOOLKIT_MANIFEST"
      rm -f "$_new_toolkit_manifest" 2>/dev/null || true
    fi
  else
    warn "toolkit manifest is unreadable or corrupt; removing nothing"
  fi
fi

exit 0

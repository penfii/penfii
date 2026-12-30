#!/usr/bin/env bash
# Scheduled backups of the Compose install, for cron or a systemd timer.
#
#   scripts/backup-run.sh PARENT_DIR                          take, verify, copy and (with BACKUP_KEEP) prune
#   scripts/backup-run.sh --rehearse PARENT_DIR               restore the newest backup aside, verify, remove
#   scripts/backup-run.sh --check PARENT_DIR --max-age-hours N  is there a recent, intact backup (no Docker needed)
#
# Settings (environment):
#   BACKUP_KEEP            keep the newest N backups made by this script; unset: nothing is ever deleted
#   BACKUP_AGE_RECIPIENT   age recipients, separated by spaces, and
#   BACKUP_OFFSITE_DIR     where the encrypted copy goes (both or neither)
#   BACKUP_AFTER_COMMAND   run after a good backup with the encrypted copy (else the backup directory) as $1
# and the settings of backup.sh and restore-rehearsal.sh (SOURCE_PROJECT, SOURCE_ENV, SOURCE_COMPOSE_FILES,
# REHEARSAL_*).
#
# Only directories of PARENT_DIR named like this script's runs (yyyymmddThhmmssZ) are ever counted or deleted.
# Exit status: 0 everything succeeded, 1 something did not.
set -euo pipefail
umask 077

scripts="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=restore-rehearsal.sh
. "$scripts/restore-rehearsal.sh"

RUN_NAME='^[0-9]{8}T[0-9]{6}Z$'

usage() { sed -n '2,7p' "${BASH_SOURCE[0]}" >&2; exit 1; }
note() { echo "note: $*" >&2; }
warn() { echo "warning: $*" >&2; }

# Reads every file to the end: the checksums match, and no file of the backup is missing from the list. The one file
# that is never on the list is verify.txt, the result a rehearsal writes into the backup it read.
verified() {
  local dir=$1 file
  [ -s "$dir/SHA256SUMS" ] && [ ! -e "$dir/BEST-EFFORT.sha256" ] || return 1
  for file in penfii.dump penfii-files.tar.gz source.env manifest.txt; do
    [ -f "$dir/$file" ] || return 1
  done
  (cd "$dir" && sha256sum --strict --status -c SHA256SUMS) || return 1
  for file in "$dir"/* "$dir"/.[!.]*; do
    [ -f "$file" ] && [ "${file##*/}" != SHA256SUMS ] && [ "${file##*/}" != verify.txt ] || continue
    awk -v f="${file##*/}" '$2 == f || $2 == "*" f { found = 1 } END { exit !found }' "$dir/SHA256SUMS" || return 1
  done
}

copy_verified() { # NAME.tar.age with its sidecar
  [ -s "$1" ] && [ -s "$1.sha256" ] && (cd "$(dirname "$1")" && sha256sum --strict --status -c "${1##*/}.sha256")
}

# Names of the completed backups of a parent directory (intact or not), newest first.
run_dirs() {
  local d
  for d in "$1"/*/; do
    d=${d%/}
    if [[ ${d##*/} =~ $RUN_NAME ]] && [ -s "$d/SHA256SUMS" ] && [ ! -e "$d/BEST-EFFORT.sha256" ]; then
      echo "${d##*/}"
    fi
  done | sort -r
}
copies() {
  local f name
  for f in "$1"/*.tar.age; do
    name=${f##*/}
    name=${name%.tar.age}
    if [ -f "$f" ] && [[ $name =~ $RUN_NAME ]]; then echo "$name"; fi
  done | sort -r
}

epoch_of() { date -u -d "${1:0:4}-${1:4:2}-${1:6:2} ${1:9:2}:${1:11:2}:${1:13:2}" +%s; }

cmd_check() {
  local parent=$1 max=$2 newest age
  newest="$({ run_dirs "$parent"; copies "$parent"; } | sort -r | head -n 1)"
  if [ -z "$newest" ]; then
    echo "FAIL: no completed backup in $parent"
    return 1
  fi
  age=$(( $(date -u +%s) - $(epoch_of "$newest") ))
  if [ "$age" -lt -3600 ]; then
    echo "FAIL: newest backup $newest is dated in the future; check the clock of the machine that made it"
    return 1
  fi
  age=$((age / 3600))
  if [ -d "$parent/$newest" ] && ! verified "$parent/$newest"; then
    echo "FAIL: newest backup $newest does not match its checksums"
    return 1
  fi
  if [ -f "$parent/$newest.tar.age" ] && ! copy_verified "$parent/$newest.tar.age"; then
    echo "FAIL: newest copy $newest.tar.age does not match its checksum"
    return 1
  fi
  if [ "$age" -ge "$max" ]; then
    echo "FAIL: newest backup $newest is $age h old (limit $max h)"
    return 1
  fi
  echo "ok: newest backup $newest is $age h old, checksum verified"
}

# Writes the result where `admin-cli doctor` reads it. A record that cannot be written never fails a good backup.
record() { # kind, ok (true|false), detail (JSON made of this script's own words and numbers)
  local present
  if ! present="$(psql_in src "SELECT to_regclass('penfii.operator_records') IS NOT NULL")"; then
    note "the result was not recorded: PostgreSQL did not answer"
  elif [ "$present" != t ]; then
    note "the result was not recorded: this version of Penfii keeps no backup records"
  elif ! psql_in src "
    INSERT INTO penfii.operator_records (kind, ok, finished_at, last_ok_at, detail)
    VALUES ('$1', $2, now(), CASE WHEN $2 THEN now() END, '$3'::jsonb)
    ON CONFLICT (kind) DO UPDATE SET ok = excluded.ok, finished_at = excluded.finished_at,
      last_ok_at = coalesce(excluded.last_ok_at, operator_records.last_ok_at), detail = excluded.detail"; then
    note "the result could not be recorded"
  fi
}

# The list of permanently deleted items, merged with the one already there, so that a restore of any older backup
# can delete them again (`admin-cli erasures apply`).
# Called where `set -e` does not apply (`||`), so every step is checked: the lists are replaced only after all
# of them succeeded. The off-site list is read too: on a new server it may be the only record left.
export_erasures() { # parent
  local parent=$1 help new merged partial="" list status=0
  local -a lists=()
  help="$(src run --rm -T --no-deps admin-cli --help)" || return 1
  if ! grep -qE '^[[:space:]]+erasures([[:space:]]|$)' <<< "$help"; then
    note "this version has no list of erasures to export"
    return 0
  fi
  new="$parent/.erasures.new"
  merged="$parent/.erasures.merged"
  for list in "$parent/erasures.jsonl" ${BACKUP_OFFSITE_DIR:+"$BACKUP_OFFSITE_DIR/erasures.jsonl"}; do
    if [ -e "$list" ]; then lists+=("$list"); fi
  done
  if src run --rm -T --no-deps admin-cli erasures export > "$new" &&
      LC_ALL=C sort -u "${lists[@]}" "$new" > "$merged"; then
    if [ -n "${BACKUP_OFFSITE_DIR:-}" ]; then
      partial="$BACKUP_OFFSITE_DIR/.erasures.partial"
      cp "$merged" "$partial" && mv "$partial" "$BACKUP_OFFSITE_DIR/erasures.jsonl" || status=1
    fi
    mv "$merged" "$parent/erasures.jsonl" || status=1
  else
    status=1
  fi
  rm -f "$new" "$merged" ${partial:+"$partial"} || status=1
  return "$status"
}

encrypt_copy() { # parent, name
  local out="$BACKUP_OFFSITE_DIR/$2.tar.age" recipient sum
  local -a recipients=()
  for recipient in $BACKUP_AGE_RECIPIENT; do recipients+=(-r "$recipient"); done
  tar -C "$1" -cf - "$2" | age "${recipients[@]}" > "$out.partial" || return 1
  sum="$(sha256sum < "$out.partial")" || return 1
  printf '%s  %s\n' "${sum%% *}" "$2.tar.age" > "$out.sha256" || return 1
  mv "$out.partial" "$out"
}

# Only after a run that succeeded in every step. A damaged backup is neither counted nor deleted.
prune() { # parent, this run's name
  local parent=$1 current=$2 name kept=0 f
  for name in $(run_dirs "$parent"); do
    if [[ $name > $current ]]; then
      warn "$parent/$name is dated after this run (was the clock wrong?); it is not counted and not deleted"
    elif [ "$name" = "$current" ]; then
      kept=$((kept + 1))
    elif ! verified "$parent/$name"; then
      warn "$parent/$name does not match its checksums; it is not counted and not deleted"
    elif [ "$kept" -lt "$BACKUP_KEEP" ]; then
      kept=$((kept + 1))
    else
      rm -rf -- "${parent:?}/$name"
      say "deleted $parent/$name (more than $BACKUP_KEEP)"
    fi
  done
  [ -n "${BACKUP_OFFSITE_DIR:-}" ] || return 0
  kept=0
  for name in $(copies "$BACKUP_OFFSITE_DIR"); do
    f="$BACKUP_OFFSITE_DIR/$name.tar.age"
    if [[ $name > $current ]]; then
      warn "$f is dated after this run (was the clock wrong?); it is not counted and not deleted"
    elif [ "$name" = "$current" ]; then
      kept=$((kept + 1))
    elif ! copy_verified "$f"; then
      warn "$f does not match its checksum; it is not counted and not deleted"
    elif [ "$kept" -lt "$BACKUP_KEEP" ]; then
      kept=$((kept + 1))
    else
      rm -f -- "$f" "$f.sha256"
      say "deleted $f (more than $BACKUP_KEEP)"
    fi
  done
  for f in "$BACKUP_OFFSITE_DIR"/*.tar.age.partial; do
    name=${f##*/}
    name=${name%.tar.age.partial}
    if [ -f "$f" ] && [[ $name =~ $RUN_NAME ]] && [[ $name < $current ]]; then
      rm -f -- "$f" "$BACKUP_OFFSITE_DIR/$name.tar.age.sha256"
    fi
  done
}

run_exit() { # status of the script
  record backup "$backup_ok" "{\"class\":\"consistent\",\"bytes\":$bytes,\"offsite\":\"$offsite\"}"
  [ "$1" = 0 ] || exit 1
}

cmd_run() {
  local parent name dir failed=0 handed
  parent="$(abs "$1")" || die "no directory $1"
  if [ -n "${BACKUP_KEEP:-}" ]; then
    [[ $BACKUP_KEEP =~ ^[1-9][0-9]{0,3}$ ]] || die "BACKUP_KEEP must be a whole number of 1 or more, not '$BACKUP_KEEP'"
  fi
  if [ -n "${BACKUP_AGE_RECIPIENT:-}" ] || [ -n "${BACKUP_OFFSITE_DIR:-}" ]; then
    [ -n "${BACKUP_AGE_RECIPIENT:-}" ] && [ -n "${BACKUP_OFFSITE_DIR:-}" ] ||
      die "set both BACKUP_AGE_RECIPIENT and BACKUP_OFFSITE_DIR, or neither: a copy is never written unencrypted"
    BACKUP_OFFSITE_DIR="$(abs "$BACKUP_OFFSITE_DIR")" || die "BACKUP_OFFSITE_DIR must be an existing directory"
    [ "$BACKUP_OFFSITE_DIR" != "$parent" ] || die "BACKUP_OFFSITE_DIR must not be PARENT_DIR"
    command -v age >/dev/null || die "age is not installed; it is needed for the encrypted copy"
  fi
  exec 9>"$parent/.backup-run.lock"
  flock -n 9 || die "another backup-run holds $parent/.backup-run.lock"

  name="$(date -u +%Y%m%dT%H%M%SZ)"
  dir="$parent/$name"
  # Read by the exit handler: globals.
  backup_ok=false bytes=0 offsite=off
  if [ -n "${BACKUP_OFFSITE_DIR:-}${BACKUP_AFTER_COMMAND:-}" ]; then offsite=failed; fi
  trap 'run_exit "$?"' EXIT

  "$scripts/backup.sh" --pause "$dir" || die "the backup failed; nothing was deleted"
  verified "$dir" || die "the backup just made does not match its checksums; nothing was deleted: $dir"
  backup_ok=true
  bytes="$(du -sb "$dir" | cut -f1)"

  handed="$dir"
  if [ -n "${BACKUP_OFFSITE_DIR:-}" ]; then
    encrypt_copy "$parent" "$name" || die "the encrypted copy failed; nothing was deleted"
    handed="$BACKUP_OFFSITE_DIR/$name.tar.age"
    offsite=ok
  fi
  # Before BACKUP_AFTER_COMMAND, so that the command can take the list with it.
  export_erasures "$parent" || failed=1
  if [ -n "${BACKUP_AFTER_COMMAND:-}" ]; then
    if bash -c "$BACKUP_AFTER_COMMAND" backup-after "$handed"; then
      offsite=ok
    else
      offsite=failed
      die "BACKUP_AFTER_COMMAND failed; nothing was deleted"
    fi
  fi
  [ "$failed" = 0 ] || die "the list of erasures could not be written; nothing was deleted"
  if [ -n "${BACKUP_KEEP:-}" ]; then prune "$parent" "$name"; fi
  say "backup-run finished: $dir"
}

cmd_rehearse() {
  local parent name dir ok=true rc=0
  parent="$(abs "$1")" || die "no directory $1"
  exec 9>"$parent/.backup-rehearse.lock"
  flock -n 9 || die "another rehearsal holds $parent/.backup-rehearse.lock"
  name="$(run_dirs "$parent" | head -n 1)"
  [ -n "$name" ] || die "no completed backup in $parent"
  dir="$parent/$name"
  say "rehearsing a restore of $dir"
  "$scripts/restore-rehearsal.sh" restore "$dir" && "$scripts/restore-rehearsal.sh" verify "$dir" || rc=$?
  [ "$rc" = 0 ] || ok=false
  "$scripts/restore-rehearsal.sh" down "$dir" || ok=false
  record backup_rehearsal "$ok" "{\"class\":\"consistent\",\"bytes\":$(du -sb "$dir" | cut -f1)}"
  [ "$ok" = true ] || die "the rehearsal of $dir failed (status $rc)"
  say "rehearsal succeeded: $dir"
}

case "${1:-}" in
  --check)
    [ "$#" = 4 ] && [ "$3" = --max-age-hours ] && [[ $4 =~ ^[1-9][0-9]{0,4}$ ]] || usage
    [ -d "$2" ] || die "no directory $2"
    cmd_check "$2" "$4";;
  --rehearse)
    [ "$#" = 2 ] || usage
    cmd_rehearse "$2";;
  ''|-*) usage;;
  *)
    [ "$#" = 1 ] || usage
    cmd_run "$1";;
esac

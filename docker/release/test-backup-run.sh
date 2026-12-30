#!/usr/bin/env bash
# Checks of scripts/backup-run.sh (PFI-235). No Docker: backup.sh, docker and age are stubs.
set -euo pipefail
here="$(cd "$(dirname "$0")/../scripts" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/install/scripts" "$work/bin"
cp "$here/backup-run.sh" "$here/restore-rehearsal.sh" "$work/install/scripts/"
: > "$work/install/.env"

cat > "$work/install/scripts/backup.sh" <<'STUB'
#!/usr/bin/env bash
set -e
[ ! -e "$STUB/fail-backup" ] || exit 1
dir=$2
mkdir "$dir"
for f in penfii.dump penfii-files.tar.gz source.env manifest.txt; do echo "$f of ${dir##*/}" > "$dir/$f"; done
(cd "$dir" && sha256sum penfii.dump penfii-files.tar.gz source.env manifest.txt > SHA256SUMS)
STUB
cat > "$work/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "${COMPOSE_PROGRESS:-}" >> "$STUB/progress"
case "$*" in
  *to_regclass*) echo t ;;
  *"INSERT INTO penfii.operator_records"*) printf '%s\n' "${*: -1}" | tr '\n' ' ' >> "$STUB/records"; echo >> "$STUB/records" ;;
  *"admin-cli --help") printf 'Commands:\n  erasures   permanently deleted items\n' ;;
  *"admin-cli erasures export") cat "$STUB/erasures" ;;
  *) echo "unexpected docker $*" >&2; exit 1 ;;
esac
STUB
printf '#!/usr/bin/env bash\ncat\n' > "$work/bin/age"
chmod +x "$work/install/scripts/"*.sh "$work/bin/"*
export STUB="$work/stub" PATH="$work/bin:$PATH"
mkdir "$STUB"
echo '{"id":"new"}' > "$STUB/erasures"

fail() { echo "FAIL: $*" >&2; exit 1; }
script="$work/install/scripts/backup-run.sh"
P="$work/parent" O="$work/offsite"
last_record() { tail -n 1 "$STUB/records"; }

fresh() {
  rm -rf -- "$P" "$O" "$STUB/records" "$STUB/fail-backup"
  mkdir "$P" "$O"
}
# An old run of the script: complete, or with "incomplete"/"best" in its place.
old() { # name [kind]
  local d="$P/$1"
  STUB="$work/stub" "$work/install/scripts/backup.sh" --pause "$d"
  case "${2:-}" in
    incomplete) rm "$d/SHA256SUMS" ;;
    best) mv "$d/SHA256SUMS" "$d/BEST-EFFORT.sha256" ;;
    corrupt) printf 'X' | dd of="$d/penfii.dump" bs=1 seek=2 conv=notrunc status=none ;;
  esac
}
old_copy() {
  echo "copy $1" > "$O/$1.tar.age"
  (cd "$O" && sha256sum "$1.tar.age" > "$1.tar.age.sha256")
}
names() { (cd "$1" && ls -1 | tr '\n' ' '); }
run() { "$script" "$@" >"$work/out" 2>&1; }
must_fail() {
  local rc=0
  "$@" || rc=$?
  [ "$rc" = 1 ] || { cat "$work/out" >&2; fail "expected exit 1, got $rc: $*"; }
}

mixed() {
  fresh
  old 20250101T000000Z
  old 20250102T000000Z
  old 20250103T000000Z
  old 20250104T000000Z incomplete
  old 20250105T000000Z best
  old 20250106T000000Z corrupt
  mkdir "$P/before-upgrade"
  for n in 20250101T000000Z 20250102T000000Z 20250103T000000Z; do old_copy "$n"; done
  echo left > "$O/20250104T000000Z.tar.age.partial"
  echo other > "$O/notes.txt"
}

mixed
before="$(names "$P")"
run "$P" || { cat "$work/out"; fail "plain run"; }
for n in $before; do [ -d "$P/$n" ] || fail "BACKUP_KEEP unset deleted $n"; done
grep -q "'backup', true" "$STUB/records" || fail "no record of the good run"
grep -q '"offsite":"off"' "$STUB/records" || fail "offsite should be off"
[ "$(cat "$P/erasures.jsonl")" = '{"id":"new"}' ] || fail "erasures not exported"
echo "ok: without BACKUP_KEEP nothing is deleted; the run and the erasures are recorded"

export BACKUP_AGE_RECIPIENT="age1a age1b" BACKUP_OFFSITE_DIR="$O"
mixed
echo '{"id":"earlier"}' > "$P/erasures.jsonl"
BACKUP_KEEP=2 run "$P" || { cat "$work/out"; fail "KEEP=2 run"; }
new="$(ls "$P" | grep -E '^[0-9]{8}T' | tail -n 1)"
[ "$(names "$P")" = "20250103T000000Z 20250104T000000Z 20250105T000000Z 20250106T000000Z $new before-upgrade erasures.jsonl " ] ||
  fail "kept: $(names "$P")"
[ "$(names "$O")" = "20250103T000000Z.tar.age 20250103T000000Z.tar.age.sha256 $new.tar.age $new.tar.age.sha256 erasures.jsonl notes.txt " ] ||
  fail "offsite kept: $(names "$O")"
grep -q 'does not match its checksums' "$work/out" || fail "no warning about the damaged backup"
[ "$(cat "$P/erasures.jsonl")" = "$(printf '{"id":"earlier"}\n{"id":"new"}')" ] || fail "erasures not merged"
cmp "$P/erasures.jsonl" "$O/erasures.jsonl" || fail "no off-site list of erasures"
grep -q '"offsite":"ok"' "$STUB/records" || fail "offsite should be ok"
echo "ok: BACKUP_KEEP=2 deletes only older intact backups and copies; others are neither counted nor deleted"

run --check "$P" --max-age-hours 26 || { cat "$work/out"; fail "a fresh backup must pass"; }
run --check "$O" --max-age-hours 26 || { cat "$work/out"; fail "a fresh copy must pass"; }
printf 'X' >> "$O/$new.tar.age"
must_fail run --check "$O" --max-age-hours 26
printf 'X' >> "$P/$new/penfii.dump"
must_fail run --check "$P" --max-age-hours 26
echo "ok: one changed byte in the newest backup or copy fails --check"

fresh
old 20250101T000000Z
must_fail run --check "$P" --max-age-hours 26
grep -q 'h old' "$work/out" || fail "age not named"
fresh
must_fail run --check "$P" --max-age-hours 26
echo "ok: --check fails for an old backup and for none"

# The only intact old backup is older than damaged ones: it stays while it is among the newest N intact.
fresh
old 20250101T000000Z
old 20250102T000000Z corrupt
old 20250103T000000Z corrupt
BACKUP_KEEP=2 run "$P" || { cat "$work/out"; fail "run with damaged newest"; }
[ -d "$P/20250101T000000Z" ] || fail "the last good old backup was deleted"
echo "ok: damaged backups do not push out good ones"

mixed
: > "$STUB/fail-backup"
before="$(names "$P")$(names "$O")"
must_fail env BACKUP_KEEP=1 "$script" "$P" >"$work/out" 2>&1
[ "$(names "$P")$(names "$O")" = "$before" ] || fail "a failed backup deleted something"
last_record | grep -q "'backup', false" || fail "failure not recorded"
echo "ok: a failed backup deletes nothing and is recorded as failed"

mixed
before="$(names "$P")"
must_fail env BACKUP_KEEP=1 BACKUP_AFTER_COMMAND='test -f "$1" && exit 7' "$script" "$P" >"$work/out" 2>&1
for n in $before; do [ -d "$P/$n" ] || fail "a failed after-command deleted $n"; done
last_record | grep -q "'backup', true" || fail "the local backup is good"
last_record | grep -q '"offsite":"failed"' || fail "offsite failure not recorded"
echo "ok: a failing BACKUP_AFTER_COMMAND gets the copy's path, deletes nothing and records offsite failed"

mixed
before="$(names "$P")"
for keep in 0 x -1; do must_fail env BACKUP_KEEP="$keep" "$script" "$P" >"$work/out" 2>&1; done
must_fail env BACKUP_AGE_RECIPIENT= "$script" "$P" >"$work/out" 2>&1
must_fail env BACKUP_OFFSITE_DIR= "$script" "$P" >"$work/out" 2>&1
[ "$(names "$P")" = "$before" ] || fail "a refused run changed something"
echo "ok: a bad BACKUP_KEEP and a half-set off-site copy are refused before anything happens"

# The command gets the path once, as $1: a real copy works, with and without encryption, and the backup is as it was.
for encrypted in yes no; do
  mixed
  rm -rf "$work/nas" && mkdir "$work/nas"
  if [ "$encrypted" = no ]; then
    command='cp -r "$1" "'"$work"'/nas"'
    env -u BACKUP_AGE_RECIPIENT -u BACKUP_OFFSITE_DIR BACKUP_AFTER_COMMAND="$command" "$script" "$P" >"$work/out" 2>&1 ||
      { cat "$work/out"; fail "copy without encryption"; }
  else
    BACKUP_AFTER_COMMAND='cp "$1" "$1.sha256" "$(dirname "$1")/erasures.jsonl" "'"$work"'/nas"' run "$P" ||
      { cat "$work/out"; fail "copy with encryption"; }
  fi
  new="$(ls "$P" | grep -E '^[0-9]{8}T' | tail -n 1)"
  [ "$(names "$P/$new")" = "SHA256SUMS manifest.txt penfii-files.tar.gz penfii.dump source.env " ] ||
    fail "the after-command changed the backup: $(names "$P/$new")"
  if [ "$encrypted" = no ]; then
    [ -f "$work/nas/$new/SHA256SUMS" ] || fail "the backup was not copied"
  else
    run --check "$work/nas" --max-age-hours 26 || { cat "$work/out"; fail "--check of the received copy"; }
    [ -s "$work/nas/erasures.jsonl" ] || fail "the list of erasures was not taken along"
  fi
done
echo "ok: BACKUP_AFTER_COMMAND gets the path once and leaves the backup as it was"

# A new server: the off-site list is the only record of earlier erasures.
fresh
echo '{"id":"only-offsite"}' > "$O/erasures.jsonl"
run "$P" || { cat "$work/out"; fail "run on a new server"; }
for f in "$P/erasures.jsonl" "$O/erasures.jsonl"; do
  [ "$(cat "$f")" = "$(printf '{"id":"new"}\n{"id":"only-offsite"}')" ] || fail "an entry of the off-site list was lost: $f"
done
echo "ok: the off-site list of erasures is merged, not overwritten"

# A sort that fails (a full disk) keeps both lists, fails the run and deletes nothing.
mixed
echo '{"id":"earlier"}' | tee "$P/erasures.jsonl" > "$O/erasures.jsonl"
mkdir "$work/broken"
printf '#!/usr/bin/env bash\ncase "$*" in *erasures*) exit 2 ;; esac\nexec %s "$@"\n' "$(command -v sort)" > "$work/broken/sort"
chmod +x "$work/broken/sort"
before="$(names "$P")"
must_fail env PATH="$work/broken:$PATH" BACKUP_KEEP=1 "$script" "$P" >"$work/out" 2>&1
for f in "$P/erasures.jsonl" "$O/erasures.jsonl"; do
  [ "$(cat "$f")" = '{"id":"earlier"}' ] || fail "a failed merge replaced $f"
done
for n in $before; do [ -e "$P/$n" ] || fail "a failed merge deleted $n"; done
[ -z "$(find "$P" "$O" -name '.erasures.*')" ] || fail "temporary files were left"
echo "ok: a list of erasures that cannot be written fails the run and replaces and deletes nothing"

# Backups dated in the future (the clock was wrong once).
fresh
old 20990101T000000Z
old 20990102T000000Z
old_copy 20990101T000000Z
old_copy 20990102T000000Z
BACKUP_KEEP=2 run "$P" || { cat "$work/out"; fail "run beside future names"; }
new="$(ls "$P" | grep -E '^[0-9]{8}T' | head -n 1)"
[ -d "$P/$new" ] && [[ $new < 2099 ]] || fail "the backup just made was deleted"
[ -f "$O/$new.tar.age" ] || fail "the copy just made was deleted"
[ -d "$P/20990101T000000Z" ] && [ -d "$P/20990102T000000Z" ] || fail "a future name was deleted"
grep -q 'dated after this run' "$work/out" || fail "no warning about the future names"
must_fail run --check "$P" --max-age-hours 26
grep -q 'in the future' "$work/out" || fail "--check does not say the date is in the future"
echo "ok: the backup just made is never pruned, and --check fails on a date in the future"

# A rehearsal writes its result into the backup: it stays a good backup, counted and pruned like any other.
fresh
old 20200101T000000Z
echo "Restore rehearsal passed" > "$P/20200101T000000Z/verify.txt"
BACKUP_KEEP=1 run "$P" || { cat "$work/out"; fail "a run beside a rehearsed backup"; }
! grep -q 'does not match' "$work/out" || fail "a rehearsed backup is called damaged"
[ ! -e "$P/20200101T000000Z" ] || fail "a rehearsed backup was not pruned"
new="$(ls "$P" | grep -E '^[0-9]{8}T')"
echo "Restore rehearsal passed" > "$P/$new/verify.txt"
run --check "$P" --max-age-hours 26 || { cat "$work/out"; fail "--check fails after a rehearsal"; }
echo "ok: a backup that was rehearsed is still counted, checked and pruned"

# Without a terminal (cron, a timer) Compose's progress lines are off: they would be mailed after every good run.
fresh
rm -f "$STUB/progress"
COMPOSE_PROGRESS=plain run "$P" || { cat "$work/out"; fail "a plain run"; }
[ "$(sort -u "$STUB/progress")" = quiet ] || fail "Compose was not run quietly: $(sort -u "$STUB/progress" | tr '\n' ' ')"
echo "ok: a run without a terminal turns Compose's progress lines off"

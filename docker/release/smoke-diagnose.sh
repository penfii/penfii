#!/usr/bin/env bash
# Sourced by smoke.sh (and tested by test-rehearsal.sh): what the rehearsal knows about the source stack's containers, and
# what it prints when they changed while the rehearsal ran. A GitHub job removes its containers when it ends, so the
# evidence has to be printed before that: which container changed, its state (restart count, exit code, OOM kill, health),
# its last log lines, and the daemon's container events of the window (a die with its exit code, an oom, a start).
#
# Needs from the caller: dc (the source project's `docker compose`), P (its project name).

# One line per container of the source project, including the one-shot jobs: service, id, start time, mounts.
# The rehearsal compares two of these; a restart changes the start time, a recreate the id.
source_services() {
  local ids
  ids="$(dc ps -a -q)"
  [ -n "$ids" ] || die "source stack is missing"
  # Docker lists a container's mounts in no fixed order: the same two mounts came back the other way round within one
  # minute (v0.7.0 publish run, minio-setup, PFI-163). They are compared as a set, sorted by destination.
  # shellcheck disable=SC2086
  docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}} {{.Id}} {{.State.StartedAt}} {{json .Mounts}}' $ids |
    python3 -I -c 'import json, sys
for line in sys.stdin:
    svc, cid, started, mounts = line.rstrip("\n").split(" ", 3)
    mounts = sorted(json.loads(mounts) or [], key=lambda m: json.dumps(m, sort_keys=True))
    print(svc, cid, started, json.dumps(mounts, sort_keys=True))' | sort
}

# What a container looked like when it was compared, and why it may have changed.
describe_source_container() { # CONTAINER-ID
  docker inspect --format '  state: status={{.State.Status}} running={{.State.Running}} restarting={{.State.Restarting}} exit_code={{.State.ExitCode}} oom_killed={{.State.OOMKilled}}
  restart_count={{.RestartCount}} restart_policy={{.HostConfig.RestartPolicy.Name}} error={{printf "%q" .State.Error}}
  started_at={{.State.StartedAt}} finished_at={{.State.FinishedAt}}
  health={{if .State.Health}}{{.State.Health.Status}} failing_streak={{.State.Health.FailingStreak}}{{else}}none{{end}}' "$1" 2>&1
  docker inspect --format '{{if .State.Health}}{{range .State.Health.Log}}  health probe {{.Start.Format "15:04:05"}} exit={{.ExitCode}} {{printf "%.120q" .Output}}
{{end}}{{end}}' "$1" 2>&1 | tail -n 3
}

# explain_source_change BEFORE AFTER SINCE: prints, to stderr, the difference of two source_services outputs and the
# state, logs and events behind it. SINCE is the epoch second the window began.
explain_source_change() {
  local before="$1" after="$2" since="$3" svc id changed=()
  {
    echo "== source stack $P changed during the rehearsal (service id started-at mounts)"
    diff <(printf '%s\n' "$before") <(printf '%s\n' "$after") | sed 's/^/  /' || true
    # A container is reported by service and id, so that a recreated one and a restarted one are both found.
    while read -r svc id _; do
      [ -n "$id" ] || continue
      changed+=("$svc $id")
    done < <(diff <(printf '%s\n' "$before") <(printf '%s\n' "$after") | sed -n 's/^[<>] //p' | sort -u)
    local seen=" " entry
    for entry in "${changed[@]}"; do
      svc="${entry%% *}"; id="${entry#* }"
      case "$seen" in *" $id "*) continue;; esac
      seen="$seen$id "
      echo "== $svc ($id)"
      if docker inspect "$id" >/dev/null 2>&1; then
        describe_source_container "$id"
        echo "  last log lines:"
        docker logs --tail 40 "$id" 2>&1 | sed 's/^/    /' || true
      else
        echo "  the container no longer exists (recreated or removed)"
      fi
    done
    echo "== container events of $P since $(date -u -d "@$since" +%H:%M:%S) UTC (a restart shows as die, then start)"
    docker events --since "$since" --until "$(date +%s)" --filter type=container \
      --filter "label=com.docker.compose.project=$P" \
      --format '  {{.Time}} {{.Action}} {{index .Actor.Attributes "com.docker.compose.service"}} exit={{index .Actor.Attributes "exitCode"}} signal={{index .Actor.Attributes "signal"}}' 2>&1 |
      grep -E ' (die|oom|kill|restart|start|stop|destroy|create) ' || true
    echo "== host: $(docker info --format 'memory={{.MemTotal}} cpus={{.NCPU}} docker={{.ServerVersion}}' 2>&1)"
  } >&2
}

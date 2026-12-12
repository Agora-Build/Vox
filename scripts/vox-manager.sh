#!/usr/bin/env bash
# vox-manager-script: 1
#
# Deploy Vox Core, brokers, the naturalness scorer, and agent/runner containers.
#
# EVAL_TOKEN selects vox-eval-agentd; CLASH_TOKEN selects vox-clash-runner.
#
# Busy/unknown health requires confirmation after 5 minutes; --force bypasses it.
# VOX_INSTANCE_DISABLED=true skips container management, even with --force.
# Run with --help for commands and options.
#
# HOST REQUIREMENT (vox-eval-agentd, aeval >=0.4): evals record/play through a
# virtual ALSA soundcard. One-time host setup (a container cannot modprobe):
#   sudo modprobe snd-aloop id=VirtualAudio pcm_substreams=1
#   echo snd-aloop | sudo tee /etc/modules-load.d/vox-virtual-audio.conf
#   echo 'options snd-aloop id=VirtualAudio pcm_substreams=1' | sudo tee /etc/modprobe.d/vox-virtual-audio.conf
# Get this script on a server (public repo, no auth needed):
#   curl -fsSL -o vox-manager.sh \
#     https://raw.githubusercontent.com/Agora-Build/Vox/main/scripts/vox-manager.sh
#   chmod +x vox-manager.sh

set -euo pipefail
# Keep tokens in shell variables, not host helper environments, even under bash -a.
set +a
export -n EVAL_TOKEN CLASH_TOKEN AGENT_TOKEN RUNNER_TOKEN VOX_SONDAD_TOKEN

usage() {
    echo "Usage: $0 [vox_agent] [--env path/to/vox-agent.env] [--force]"
    echo "       $0 vox [--env path/to/vox-core.env]"
    echo "       $0 vox check-env [--env path/to/vox-core.env]"
    echo "       $0 broker {auth-session|rest} [--env path/to/broker.env]"
    echo "       $0 vox_eval_sondad [--env path/to/vox-eval-sondad.env]"
    echo "       $0 self"
    echo ""
    echo "  vox_agent  Install, upgrade or roll back agent/runner containers (default command)."
    echo "  --env      Select a different env file for the command."
    echo "  --force    Skip health waits and confirm install/replacement; may interrupt evals or remove DialF support."
    echo "  self       Update this script from the official Vox main branch without Docker or an env file."
    echo "  vox        Install or upgrade Core using ./vox-core.env by default. Upgrades back up PostgreSQL."
    echo "  vox check-env  Validate the Core env file without deploying."
    echo "  broker     Install or upgrade a broker using ./vox-auth-session-broker.env or ./vox-rest-broker.env."
    echo "  vox_eval_sondad  Install or upgrade the naturalness scorer using ./vox-eval-sondad.env."
    echo "  VOX_SONDAD_VERSION pins the scorer image. VOX_SONDAD_NETWORK defaults to host for local Sonda on Linux."
    echo "  Both $0 and $0 vox_agent load vox-agent.env from the current working directory by default."
    echo "  EVAL_TOKEN selects eval; CLASH_TOKEN selects Clash. Missing/empty tokens leave that service untouched."
    echo "  EVAL_VERSION / CLASH_VERSION select each service's image tag or sha256 manifest digest (default: latest)."
    echo "  WEB_SESSION_MINT_TIMEOUT_SECONDS sets the login budget (default/max: 600s)."
    echo "  VOX_BROWSER_ASSISTANCE_TIMEOUT_SECONDS sets browser assistance (default: 120s, capped by login budget)."
    echo "  A positional env-file path is still accepted for compatibility."
    echo "  Agent maintenance: VOX_INSTANCE_DISABLED=true skips agent and runner operations, even with --force."
}

show_help() {
    usage
    cat <<'RECOVERY'

Manual container rollback
  Use the previous container name and restart policy printed during the upgrade.
  This example uses a REST broker. For Core, verify that the previous image
  supports the current database and plugin migration versions before running it.
    service=vox-rest-broker
    previous=vox-rest-broker-previous-REPLACE_ME
    docker stop "$service" &&
      docker rename "$service" "$service-replaced-$(date -u +%Y%m%dT%H%M%SZ)" &&
      docker rename "$previous" "$service" &&
      docker update --restart unless-stopped "$service" &&
      docker start "$service"
  If the service name is already free, start at the previous-container rename.
  Substitute the printed restart policy and start only a previously running service.

Manual PostgreSQL restore
  The manager preserves the live database and backup. Restoring the archive
  recovers the snapshot taken before cutover. Account for writes since then.
  Use an empty recovery database and the retained archive path. For example
    docker exec vox-db createdb -U postgres -O vox vox_restore &&
      ./vox-postgres.sh restore vox-db vox_restore vox ./vox-backups/vox-core.REPLACE_ME/vox.dump &&
      docker exec vox-db psql -X -U vox -d vox_restore -c 'SELECT version FROM _schema_version;'
  In a separate mode-0600 Core env file, point DATABASE_URL at the recovery
  database and set VOX_CORE_VERSION to the previous compatible image tag or
  digest. After checking the restored data and release compatibility, run
    ./vox-manager.sh vox --env vox-core-recovery.env
RECOVERY
    print_manual_download_instructions
}

print_env_sample() {
    printf '%s\n' \
        'Sample vox-agent.env (placeholders only, no file is created)' \
        '# Omit or leave a token empty to leave that service untouched.' \
        'EVAL_TOKEN=your-eval-agent-token' \
        'EVAL_VERSION=latest' \
        'CLASH_TOKEN=your-clash-runner-token' \
        'CLASH_VERSION=latest' \
        'VOX_SERVER=https://vox.agora.build' \
        'VOX_INSTANCE_DISABLED=false' \
        'RESTART_POLICY=unless-stopped' \
        'HEALTH_PORT=8099' \
        'WEB_SESSION_MINT_TIMEOUT_SECONDS=600' \
        'VOX_BROWSER_ASSISTANCE_TIMEOUT_SECONDS=120' \
        '' \
        'Use KEY=value assignments and quote values containing spaces.' \
        'Keep the file private (chmod 600 vox-agent.env).'
}

env_config_error() {
    echo "Error: $1" >&2
    print_env_sample >&2
    exit 1
}

core_error() {
    printf 'Error: %s\n' "$1" >&2
    exit 1
}

valid_image_version() {
    [[ "$1" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$ || "$1" =~ ^sha256:[a-f0-9]{64}$ ]]
}

official_image_ref() {
    case "$1" in "$2"|"$2":*|"$2"@*) return 0 ;; *) return 1 ;; esac
}

pull_service_image() {
    local repository="$1" version="$2" digest
    if [[ "$version" = sha256:* ]]; then service_image="$repository@$version"
    else service_image="$repository:$version"; fi
    docker pull "$service_image" || return 1
    service_image_id=$(docker image inspect "$service_image" --format '{{.Id}}') || return 1
    [[ "$service_image_id" =~ ^sha256:[a-f0-9]{64}$ ]] || return 1
    pinned_service_image="$service_image"
    if [[ "$version" != sha256:* ]]; then
        pinned_service_image=""
        while IFS= read -r digest; do
            if [[ "$digest" = "$repository@"* ]] &&
                [[ "${digest#*@}" =~ ^sha256:[a-f0-9]{64}$ ]]; then
                pinned_service_image="$digest"
                break
            fi
        done < <(docker image inspect "$service_image_id" --format '{{range .RepoDigests}}{{println .}}{{end}}')
    fi
    [[ -n "$pinned_service_image" ]] &&
        [[ "$(docker image inspect "$pinned_service_image" --format '{{.Id}}')" = "$service_image_id" ]]
}

find_deployed_service() {
    local name="$1" repository="$2" ref
    deployed_id=$(docker container ls -aq --no-trunc --filter "name=^/${name}$") || return 1
    [[ -n "$deployed_id" ]] || return 0
    ref=$(docker container inspect --format '{{.Config.Image}}' "$deployed_id") || return 1
    if ! official_image_ref "$ref" "$repository"; then
        printf 'Error: %s belongs to another image.\n' "$name" >&2
        return 1
    fi
}

replace_service() (
    local replacement_name="$1" old_id="$2" restart_policy="$3" readiness="$4" wait_seconds="$5"
    local prepare="$6" rollback_allowed="$7"
    shift 7
    local replacement_dir candidate_id="" old_name="" old_policy="" old_state="" backup_name=""
    local stopped_old="" start_attempted="" completed="" keep_candidate="" deadline state current_name active_id
    local db_env="" db_state="" backup_dir="" backup_archive=""
    replacement_dir=$(umask 077; mktemp -d "${TMPDIR:-/tmp}/vox-manager-replacement.XXXXXX") || return 1
    local cidfile="$replacement_dir/container.cid"

    recover_replacement() {
        local candidate_removed=1
        trap - EXIT HUP INT TERM
        if [[ -z "$completed$keep_candidate" ]]; then
            if [[ -z "$candidate_id" && -s "$cidfile" ]]; then candidate_id=$(< "$cidfile"); fi
            if [[ "$candidate_id" =~ ^[a-f0-9]{64}$ ]]; then
                if ! docker rm -f "$candidate_id" >/dev/null; then
                    candidate_removed=0
                    printf 'Could not remove candidate %s. Inspect it before restarting the previous container.\n' "$candidate_id" >&2
                fi
            fi
            if [[ -n "$stopped_old" && "$candidate_removed" = 1 ]]; then
                if [[ -n "$start_attempted" ]] && ! "$rollback_allowed"; then
                    printf 'Previous container retained as %s. Restore a compatible database before starting it.\n' "$backup_name" >&2
                    [[ -z "$backup_archive" ]] || printf 'PostgreSQL backup: %s\n' "$backup_archive" >&2
                elif current_name=$(docker inspect --format '{{.Name}}' "$old_id") &&
                    { [[ "$current_name" = "/$old_name" ]] || docker rename "$old_id" "$old_name"; } &&
                    docker update --restart "$old_policy" "$old_id" >/dev/null; then
                    case "$old_state" in
                        running|restarting)
                            if docker start "$old_id" >/dev/null; then
                                printf 'Restarted previous container %s.\n' "$old_name" >&2
                            else
                                printf 'Could not restart previous container. Recover with docker start %s.\n' "$old_id" >&2
                            fi ;;
                        *) printf 'Restored previous container %s in its stopped state.\n' "$old_name" >&2 ;;
                    esac
                else
                    printf 'Could not restore previous container automatically. Inspect %s.\n' "$old_id" >&2
                fi
            fi
        fi
        if [[ -n "$backup_dir" && -z "$backup_archive" ]]; then
            rm -f -- "$backup_dir/.vox.dump.partial"
            rmdir -- "$backup_dir" 2>/dev/null || true
        fi
        rm -f -- "$cidfile" "$replacement_dir/database.env" "$replacement_dir/postgres.env" "$replacement_dir/postgres-client.env"
        rmdir -- "$replacement_dir"
    }
    trap recover_replacement EXIT
    trap 'exit 129' HUP
    trap 'exit 130' INT
    trap 'exit 143' TERM

    if ! docker create --quiet --pull=never --name "$replacement_name-candidate" --cidfile "$cidfile" "$@" >/dev/null ||
        [[ ! -s "$cidfile" ]]; then
        printf 'Error: could not prepare %s. Inspect any existing candidate container before retrying.\n' "$replacement_name" >&2
        return 1
    fi
    candidate_id=$(< "$cidfile")
    [[ "$candidate_id" =~ ^[a-f0-9]{64}$ ]] || return 1
    active_id=$(docker container ls -aq --no-trunc --filter "name=^/${replacement_name}$") || return 1
    if [[ -n "$active_id" && "$active_id" != "$old_id" ]]; then
        printf 'Error: %s changed during preflight. Retry with the current container.\n' "$replacement_name" >&2
        return 1
    fi
    "$prepare" || return "$?"

    if [[ -n "$old_id" ]]; then
        old_name=$(docker inspect --format '{{.Name}}' "$old_id") || return 1
        old_name=${old_name#/}
        [[ "$old_name" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || return 1
        if [[ "$old_name" = "$replacement_name-previous-"* ]]; then
            printf 'Error: %s was already replaced. Retry with the current container.\n' "$replacement_name" >&2
            return 1
        fi
        old_state=$(docker inspect --format '{{.State.Status}}' "$old_id") || return 1
        old_policy=$(docker inspect --format '{{.HostConfig.RestartPolicy.Name}}{{if and (eq .HostConfig.RestartPolicy.Name "on-failure") .HostConfig.RestartPolicy.MaximumRetryCount}}:{{.HostConfig.RestartPolicy.MaximumRetryCount}}{{end}}' "$old_id") || return 1
        old_policy=${old_policy:-no}
        backup_name="$replacement_name-previous-${candidate_id:0:12}"
        stopped_old=1
        docker update --restart no "$old_id" >/dev/null &&
            docker stop "$old_id" >/dev/null &&
            docker rename "$old_id" "$backup_name" || return 1
    fi
    start_attempted=1
    if ! docker start "$candidate_id" >/dev/null; then
        printf 'Error: could not start %s.\n' "$replacement_name" >&2
        return 1
    fi

    deadline=$((SECONDS + wait_seconds))
    while ((SECONDS < deadline)); do
        state=$(docker inspect --format '{{.State.Status}}' "$candidate_id") || return 1
        case "$state" in
            exited|dead|restarting)
                printf 'Error: %s is %s during startup.\n' "$replacement_name" "$state" >&2
                return 1 ;;
            running)
                if "$readiness" "$candidate_id"; then
                    docker update --restart "$restart_policy" "$candidate_id" >/dev/null || return 1
                    state=$(docker inspect --format '{{.State.Status}}' "$candidate_id") || return 1
                    if [[ "$state" != running ]]; then
                        printf 'Error: %s is %s after its health check.\n' "$replacement_name" "$state" >&2
                        return 1
                    fi
                    docker rename "$candidate_id" "$replacement_name" || return 1
                    completed=1
                    printf '%s is ready.\n' "$replacement_name"
                    if [[ -n "$backup_name" ]]; then
                        printf 'Previous container: %s (original restart policy: %s).\n' "$backup_name" "$old_policy"
                    fi
                    return 0
                fi ;;
        esac
        sleep 1
    done
    if [[ "$readiness" = core_ready ]]; then
        state=$(docker inspect --format '{{.State.Status}}' "$candidate_id") || state=unknown
        case "$state" in
            running|restarting|unknown)
                keep_candidate=1
                printf 'Core readiness timed out. Candidate retained because database migrations may still be running.\n' >&2
                printf 'Follow progress with docker logs -f %s-candidate.\n' "$replacement_name" >&2
                printf 'After /api/health succeeds, run docker rename %s-candidate %s && docker update --restart unless-stopped %s.\n' \
                    "$replacement_name" "$replacement_name" "$replacement_name" >&2
                [[ -z "$backup_name" ]] || printf 'Previous container: %s. PostgreSQL backup: %s\n' "$backup_name" "$backup_archive" >&2
                return 1 ;;
        esac
    fi
    printf 'Error: %s did not pass its health check within %ss.\n' "$replacement_name" "$wait_seconds" >&2
    return 1
)

private_ipv4_host() {
    local octet='(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])'
    local private_ipv4="^((10|127)\.$octet|192\.168|172\.(1[6-9]|2[0-9]|3[01]))\.$octet\.$octet$"
    [[ "$1" =~ $private_ipv4 ]]
}

private_service_host() {
    local host="${1,,}"
    local numeric_host='^([0-9]+|0x[0-9a-f]*)$'
    [[ "$host" = *.internal || "$host" = *.local || ( "$host" != *[.:]* && ! "$host" =~ $numeric_host ) ]] \
        || private_ipv4_host "$host"
}

core_db_probe() {
    docker run --rm -i --pull=never --network "$network" --env-file "$db_env" \
        --entrypoint node "$pinned_service_image" - "$1" <<'JS'
const { Client } = require("pg");
const { createHash } = require("node:crypto");
const identitySql = "SELECT md5(json_build_array(current_database(), oid, inet_server_addr(), inet_server_port(), extract(epoch FROM pg_postmaster_start_time()))::text) AS identity FROM pg_database WHERE datname = current_database()";
async function probe() {
  const database = new URL(process.env.DATABASE_URL);
  const client = new Client({ connectionString: database.href, connectionTimeoutMillis: 5000, query_timeout: 5000 });
  try {
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { rows: [meta] } = await client.query(`
      SELECT current_setting('server_version_num')::int AS version,
             to_regclass('public._schema_version') IS NOT NULL AS core,
             to_regclass('public._plugin_schema_versions') IS NOT NULL AS plugins
    `);
    const core = meta.core ? (await client.query("SELECT version FROM public._schema_version ORDER BY version")).rows : null;
    const plugins = meta.plugins ? (await client.query("SELECT plugin_id, version, checksum FROM public._plugin_schema_versions ORDER BY plugin_id, version")).rows : null;
    const { rows: [{ identity }] } = await client.query(identitySql);
    const state = createHash("sha256").update(JSON.stringify([identity, core, plugins])).digest("hex");
    if (process.argv[2] === "state") {
      console.log(state);
      return;
    }
    const password = client.password ?? "";
    database.username = encodeURIComponent(client.user);
    database.pathname = "/" + encodeURIComponent(client.database);
    database.password = "";
    // libpq recognizes routing options that node-postgres ignores.
    for (const key of ["user", "password", "database", "dbname", "hostaddr", "service", "target_session_attrs", "uselibpqcompat"]) {
      database.searchParams.delete(key);
    }
    database.searchParams.set("host", client.host);
    database.searchParams.set("port", String(client.port));
    if (/[\r\n\0]/.test(password) || database.searchParams.has("sslpassword")) throw new Error();
    console.log(Math.floor(meta.version / 10000));
    console.log(state);
    console.log("VOX_BACKUP_DATABASE=" + database.href);
    console.log("VOX_BACKUP_IDENTITY=" + identity);
    console.log("VOX_BACKUP_IDENTITY_SQL=" + identitySql);
    console.log("PGCONNECT_TIMEOUT=5");
    console.log("PGPASSWORD=" + password);
  } finally {
    await client.end();
  }
}
probe().catch(() => { console.error("Could not read PostgreSQL migration state or prepare backup credentials."); process.exitCode = 1; });
JS
}

prepare_core_backup() {
    local postgres_major postgres_image candidate_database profile="$replacement_dir/postgres.env"
    candidate_database=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$candidate_id" |
        sed -n 's/^DATABASE_URL=//p') || return 1
    if [[ "$candidate_database" != "${config[DATABASE_URL]}" ]]; then
        printf 'Error: the candidate database configuration changed during preflight.\n' >&2
        return 1
    fi
    [[ -n "$old_id" ]] || return 0
    db_env="$replacement_dir/database.env"
    (umask 077; printf 'DATABASE_URL=%s\n' "${config[DATABASE_URL]}" > "$db_env") || return 1
    (umask 077; core_db_probe backup > "$profile") || return 1
    {
        IFS= read -r postgres_major &&
        IFS= read -r db_state &&
        (umask 077; cat > "$replacement_dir/postgres-client.env")
    } < "$profile" || return 1
    [[ "$postgres_major" =~ ^[0-9]{2}$ && "$db_state" =~ ^[a-f0-9]{64}$ ]] || return 1
    profile="$replacement_dir/postgres-client.env"
    postgres_image="postgres:$postgres_major-alpine"
    docker pull "$postgres_image" && postgres_image=$(docker image inspect "$postgres_image" --format '{{.Id}}') || return 1
    local backup_root="${config[VOX_CORE_BACKUP_DIR]:-./vox-backups}"
    mkdir -p -- "$backup_root" || return 1
    backup_dir=$(umask 077; mktemp -d "$backup_root/vox-core.XXXXXX") || return 1
    printf 'Backing up PostgreSQL while Core is still available...\n'
    if ! (umask 077; docker run --rm --pull=never --network "$network" --env-file "$profile" \
            --entrypoint sh "$postgres_image" -ec '
                identity=$(psql -XAt --no-password --set=ON_ERROR_STOP=1 --dbname="$VOX_BACKUP_DATABASE" --command="$VOX_BACKUP_IDENTITY_SQL")
                if [ "$identity" != "$VOX_BACKUP_IDENTITY" ]; then
                    echo "PostgreSQL backup connection does not match the Core database." >&2
                    exit 1
                fi
                exec pg_dump --no-password --lock-wait-timeout=5000 --format=custom --dbname="$VOX_BACKUP_DATABASE"
            ' \
            > "$backup_dir/.vox.dump.partial") ||
        ! docker run --rm -i --pull=never --network none --entrypoint pg_restore "$postgres_image" \
            --exit-on-error --file=/dev/null < "$backup_dir/.vox.dump.partial" ||
        [[ "$(core_db_probe state)" != "$db_state" ]] ||
        ! mv -- "$backup_dir/.vox.dump.partial" "$backup_dir/vox.dump"; then
        printf 'Error: PostgreSQL backup could not be verified. Core was left untouched.\n' >&2
        return 1
    fi
    backup_archive="$backup_dir/vox.dump"
    printf 'PostgreSQL backup verified: %s\n' "$backup_archive"
}

core_rollback_allowed() {
    [[ -n "$db_state" && "$(core_db_probe state)" = "$db_state" ]]
}

core_ready() {
    curl --fail --silent --noproxy '*' --max-time 2 --output /dev/null "$address/api/health"
}

deploy_core() {
    local file="$1" port="$2" version="$3" network="$4"
    local service_image service_image_id pinned_service_image deployed_id publish_enabled address="http://127.0.0.1:$port"
    command -v docker >/dev/null || core_error 'Docker is required to deploy Core.'
    command -v curl >/dev/null || core_error 'curl is required to verify Core startup.'
    publish_enabled=$(docker network inspect --format '{{and (not .Internal) (ne .Driver "host") (ne .Driver "null")}}' -- "$network") \
        || core_error "Check the Docker network $network and attach your PostgreSQL container before deploying."
    [[ "$publish_enabled" = true ]] || core_error 'Core requires a Docker network with loopback port publishing.'
    find_deployed_service vox-core ghcr.io/agora-build/vox || core_error 'Could not identify the existing Core container.'
    pull_service_image ghcr.io/agora-build/vox "$version" || core_error 'Could not pull and verify the Core image.'
    printf 'Preparing %s on %s\n' "$service_image" "$network"
    replace_service vox-core "$deployed_id" unless-stopped core_ready 300 prepare_core_backup core_rollback_allowed \
        --network "$network" --network-alias vox-core --env-file "$file" --publish "127.0.0.1:$port:$port" "$pinned_service_image" || return "$?"
    printf 'Vox Core is ready at %s\n' "$address"
}

read_deployment_env() {
    local file="$1" service="$2" mode line key line_number=0
    local -n values="$3"

    [[ -f "$file" && -r "$file" ]] || core_error "$service env file must be a readable regular file: $file"
    mode=$(stat -Lc '%a' -- "$file") || core_error "Cannot read permissions for $file"
    case "$mode" in
        400|600) ;;
        *)
            printf 'Error: %s env file has mode %s. Use 0600 or 0400. Run chmod 600 -- %q\n' "$service" "$mode" "$file" >&2
            exit 1
            ;;
    esac

    # Docker --env-file treats values literally, including quotes and spaces.
    while IFS= read -r line || [[ -n "$line" ]]; do
        ((line_number += 1))
        line=${line%$'\r'}
        if ((line_number == 1)); then line=${line#$'\xef\xbb\xbf'}; fi
        line=${line#"${line%%[![:space:]]*}"}
        [[ -z "$line" || "$line" = \#* ]] && continue
        if [[ ! "$line" =~ ^([a-zA-Z_][a-zA-Z0-9_]*)=(.*)$ ]]; then
            core_error "$service env line $line_number must use KEY=value."
        fi
        key=${BASH_REMATCH[1]}
        [[ ! ${values[$key]+set} ]] || core_error "Duplicate $service setting $key on line $line_number."
        values[$key]=${BASH_REMATCH[2]}
    done < "$file"
}

manage_core() (
    set +x
    local file="$1" action="$2" key plugin port hostname version network
    local -A config=() plugins=()
    local -a missing=() plugin_ids=()
    local origin_pattern='^https?://([[:alnum:]_.-]+|\[[0-9a-fA-F:.]+\])(:([0-9]{1,5}))?/?$'
    read_deployment_env "$file" Core config

    for key in DATABASE_URL SESSION_SECRET INIT_CODE NODE_ENV APP_URL CREDENTIAL_ENCRYPTION_KEY; do
        [[ ${config[$key]:-} =~ [^[:space:]] ]] || missing+=("$key")
    done
    [[ ${config[VOX_PLUGINS]+set} ]] || missing+=(VOX_PLUGINS)

    if [[ -n ${config[S3_ENDPOINT]:-}${config[S3_BUCKET]:-}${config[S3_ACCESS_KEY_ID]:-}${config[S3_SECRET_ACCESS_KEY]:-} ]]; then
        for key in S3_ENDPOINT S3_BUCKET S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY; do
            [[ ${config[$key]:-} =~ [^[:space:]] ]] || missing+=("$key")
        done
    fi
    if [[ -n ${config[VOX_CORE_INTERNAL_URL]:-} && -z ${config[VOX_CORE_ROUTING_SECRET]:-} ]]; then
        missing+=(VOX_CORE_ROUTING_SECRET)
    fi
    ((${#missing[@]} == 0)) || core_error "Missing Core settings: ${missing[*]}"

    [[ ${config[DATABASE_URL]} =~ ^postgres(ql)?://[^[:space:]\<\>]+$ ]] \
        || core_error 'DATABASE_URL must be a PostgreSQL connection URI.'
    [[ ${config[NODE_ENV]} = production ]] || core_error 'NODE_ENV must be production.'
    [[ ${config[APP_URL]} = https://* && ${config[APP_URL]} =~ $origin_pattern ]] &&
        ((10#${BASH_REMATCH[3]:-443} >= 1 && 10#${BASH_REMATCH[3]:-443} <= 65535)) \
        || core_error 'APP_URL must be the public HTTPS origin.'
    [[ ${config[CREDENTIAL_ENCRYPTION_KEY]} =~ ^[0-9a-fA-F]{64}$ ]] \
        || core_error 'CREDENTIAL_ENCRYPTION_KEY must contain 64 hexadecimal characters.'
    [[ ${config[SESSION_SECRET]} != your-session-secret-change-in-production ]] \
        || core_error 'SESSION_SECRET contains the example placeholder.'
    [[ ${config[INIT_CODE]} != your-init-code-here ]] || core_error 'INIT_CODE contains the example placeholder.'
    ((${#config[SESSION_SECRET]} >= 32)) || core_error 'SESSION_SECRET must contain at least 32 characters.'
    ((${#config[INIT_CODE]} >= 16)) || core_error 'INIT_CODE must contain at least 16 characters.'

    port=${config[PORT]:-5000}
    if [[ ! "$port" =~ ^[0-9]{1,5}$ ]] || ((10#$port < 1 || 10#$port > 65535)); then
        core_error 'PORT must be an integer from 1 to 65535.'
    fi
    version=${config[VOX_CORE_VERSION]:-latest}
    valid_image_version "$version" || core_error 'VOX_CORE_VERSION must be a Docker image tag or sha256 manifest digest.'
    network=${config[VOX_CORE_NETWORK]:-vox-private}
    [[ "$network" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || core_error 'VOX_CORE_NETWORK must be a Docker network name.'
    if [[ -n ${config[VOX_CORE_INTERNAL_URL]:-} ]]; then
        local origin_error="VOX_CORE_INTERNAL_URL must be the replica's private HTTP(S) origin."
        [[ ${config[VOX_CORE_INTERNAL_URL]} =~ $origin_pattern ]] &&
            ((10#${BASH_REMATCH[3]:-80} >= 1 && 10#${BASH_REMATCH[3]:-80} <= 65535)) || core_error "$origin_error"
        hostname=${BASH_REMATCH[1],,}
        [[ "$hostname" = '[::1]' ]] || private_service_host "$hostname" || core_error "$origin_error"
        ((${#config[VOX_CORE_ROUTING_SECRET]} >= 32)) \
            || core_error 'VOX_CORE_ROUTING_SECRET must contain at least 32 characters.'
    fi

    IFS=, read -r -a plugin_ids <<< "${config[VOX_PLUGINS]}"
    for plugin in "${plugin_ids[@]}"; do
        plugin=${plugin#"${plugin%%[![:space:]]*}"}
        plugin=${plugin%"${plugin##*[![:space:]]}"}
        # The standalone manager uses the Core plugin IDs in plugins/index.ts.
        case "$plugin" in
            '') continue ;;
            sample|credits|shared-agents|organizations|oauth|notifications|payments) ;;
            *) core_error 'VOX_PLUGINS contains an unknown plugin ID.' ;;
        esac
        [[ ! ${plugins[$plugin]+set} ]] || core_error "VOX_PLUGINS lists $plugin more than once."
        plugins[$plugin]=1
    done
    if [[ ( ${plugins[shared-agents]+set} || ${plugins[payments]+set} ) && ! ${plugins[credits]+set} ]]; then
        core_error 'The shared-agents and payments plugins require credits in VOX_PLUGINS.'
    fi

    printf 'Vox Core env file passed preflight: %s\n' "$file"
    if [[ "$action" = vox ]]; then
        deploy_core "$file" "$((10#$port))" "$version" "$network"
    fi
)

deploy_broker() (
    set +x
    local broker_type="$1" component="vox-$1-broker"
    local file="${2:-$component.env}" port version network core_url core_host advertise_url hostname driver members
    local service_image service_image_id pinned_service_image deployed_id
    local -A config=()
    local origin_pattern='^https?://([[:alnum:]_.-]+|\[[0-9a-fA-F:.]+\])(:([0-9]{1,5}))?/?$'
    local advertise_error='BROKER_ADVERTISE_URL must be a private HTTP origin reachable from Core.'
    read_deployment_env "$file" Broker config
    [[ ${config[BROKER_REG_TOKEN]:-} =~ ^[^[:space:]]+$ &&
       ${config[BROKER_REG_TOKEN]} != *\"* && ${config[BROKER_REG_TOKEN]} != *\'* ]] \
        || core_error 'Set BROKER_REG_TOKEN to the unquoted token from Console > Brokers.'

    case "$broker_type" in
        auth-session) port=${config[BROKER_PORT]:-8200} ;;
        rest) port=${config[BROKER_PORT]:-8300} ;;
    esac
    if [[ ! "$port" =~ ^[0-9]{1,5}$ ]] || ((10#$port < 1 || 10#$port > 65535)); then
        core_error 'BROKER_PORT must be an integer from 1 to 65535.'
    fi
    port=$((10#$port))
    version=${config[VOX_BROKER_VERSION]:-latest}
    valid_image_version "$version" || core_error 'VOX_BROKER_VERSION must be a Docker image tag or sha256 manifest digest.'
    network=${config[VOX_BROKER_NETWORK]:-vox-private}
    [[ "$network" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || core_error 'VOX_BROKER_NETWORK must be a Docker network name.'
    core_url=${config[VOX_CORE_URL]:-http://vox-core:5000}
    advertise_url=${config[BROKER_ADVERTISE_URL]:-http://$component:$port}
    [[ "$core_url" =~ $origin_pattern ]] && ((10#${BASH_REMATCH[3]:-80} >= 1 && 10#${BASH_REMATCH[3]:-80} <= 65535)) \
        || core_error 'VOX_CORE_URL must be an HTTP(S) origin.'
    core_host=${BASH_REMATCH[1],,}
    [[ "$core_host" != localhost && "$core_host" != 127.* && "$core_host" != '[::1]' ]] \
        || core_error 'VOX_CORE_URL must reach Core from the broker container.'
    if [[ "$core_url" = http://* && "$core_host" != vox-core ]] && ! private_ipv4_host "$core_host"; then
        core_error 'VOX_CORE_URL requires HTTPS unless using vox-core on the same Docker network or a private IPv4 address.'
    fi
    [[ "$advertise_url" = http://* && "$advertise_url" =~ $origin_pattern ]] \
        && ((10#${BASH_REMATCH[3]:-80} >= 1 && 10#${BASH_REMATCH[3]:-80} <= 65535)) \
        || core_error "$advertise_error"
    hostname=${BASH_REMATCH[1],,}
    [[ "$hostname" != localhost && "$hostname" != 127.* ]] && private_service_host "$hostname" \
        || core_error "$advertise_error"
    command -v docker >/dev/null || core_error 'Docker is required to deploy a broker.'
    driver=$(docker network inspect --format '{{.Driver}}' -- "$network") \
        || core_error "Check the broker's Docker network $network before deploying."
    case "$driver" in
        bridge|overlay) ;;
        *) core_error 'Brokers require a Docker bridge or overlay network to keep their ports private.' ;;
    esac
    if [[ "$core_url" = http://* && "$core_host" = vox-core ]]; then
        members=$(docker network inspect --format '{{range .Containers}}{{println .Name}}{{end}}' -- "$network") \
            || core_error "Could not check whether vox-core is attached to $network."
        [[ $'\n'"$members"$'\n' = *$'\nvox-core\n'* ]] || core_error "Attach vox-core to $network or set VOX_CORE_URL."
    fi

    find_deployed_service "$component" "ghcr.io/agora-build/$component" || core_error 'Could not identify the existing broker container.'
    pull_service_image "ghcr.io/agora-build/$component" "$version" || core_error 'Could not pull and verify the broker image.'
    docker run --rm --pull=never --network "$network" --entrypoint node "$pinned_service_image" -e '
        fetch(process.argv[1], { signal: AbortSignal.timeout(5000), redirect: "error" })
            .then(res => { if (!res.ok) process.exitCode = 1; })
            .catch(() => { process.exitCode = 1; });
    ' "${core_url%/}/api/health" || core_error 'Core is unreachable from the selected broker network.'
    printf 'Preparing %s on %s\n' "$service_image" "$network"
    replace_service "$component" "$deployed_id" unless-stopped broker_ready 60 true true \
        --network "$network" --network-alias "$component" --env-file "$file" --env "VOX_CORE_URL=${core_url%/}" \
        --env "BROKER_ADVERTISE_URL=${advertise_url%/}" --env "BROKER_PORT=$port" "$pinned_service_image" || return "$?"
    printf 'Confirm registration and From Core reachability in Console > Brokers.\n'
)

broker_ready() {
    local check
    check=$(docker exec "$1" node -e '
        async function ready() {
            const base = "http://127.0.0.1:" + process.argv[1];
            const res = await fetch(base + "/ready", { signal: AbortSignal.timeout(2000) });
            if (res.ok) console.log("ready");
            else if (res.status === 404 && (await fetch(base + "/health", { signal: AbortSignal.timeout(2000) })).ok) {
                console.log("legacy");
            }
        }
        ready().catch(() => { process.exitCode = 1; });
    ' "$port" 2>/dev/null) || return 1
    case "$check" in
        ready) return 0 ;;
        legacy) sleep 5; [[ "$(docker container inspect --format '{{.State.Status}}' "$1")" = running ]] ;;
        *) return 1 ;;
    esac
}

sondad_ready() {
    docker exec "$1" node /app/sondad.mjs --check 2>/dev/null
}

deploy_sondad() (
    set +x
    local component=vox-eval-sondad file="${1:-vox-eval-sondad.env}" version network
    local service_image service_image_id pinned_service_image deployed_id
    local -A config=()
    read_deployment_env "$file" Scorer config
    [[ ${config[VOX_SONDAD_TOKEN]:-} =~ ^[^[:space:]]+$ &&
       ${config[VOX_SONDAD_TOKEN]} != *\"* && ${config[VOX_SONDAD_TOKEN]} != *\'* ]] \
        || core_error 'Set VOX_SONDAD_TOKEN to the unquoted token from Console > Post-Eval.'
    version=${config[VOX_SONDAD_VERSION]:-latest}
    valid_image_version "$version" || core_error 'VOX_SONDAD_VERSION must be a Docker image tag or sha256 manifest digest.'
    network=${config[VOX_SONDAD_NETWORK]:-host}
    [[ "$network" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || core_error 'VOX_SONDAD_NETWORK must be a Docker network name.'
    # Optional: the Sonda the worker scores with (for example its image digest), stored with every score.
    [[ -z ${config[SONDA_VERSION]:-} || ${config[SONDA_VERSION]} =~ ^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$ ]] \
        || core_error 'SONDA_VERSION must be an image reference, tag or version (letters, digits and . _ : / @ + -).'
    [[ -n ${config[SONDA_VERSION]:-} ]] \
        || echo "WARNING: SONDA_VERSION is not set in $file; scores won't record which Sonda produced them. Set it to the Sonda image you run."
    command -v docker >/dev/null || core_error 'Docker is required to deploy the naturalness scorer.'
    docker network inspect -- "$network" >/dev/null || core_error "Check the scorer's Docker network $network before deploying."
    find_deployed_service "$component" "ghcr.io/agora-build/$component" || core_error 'Could not identify the existing scorer container.'
    pull_service_image "ghcr.io/agora-build/$component" "$version" || core_error 'Could not pull and verify the scorer image.'
    docker run --rm --pull=never --network "$network" --env-file "$file" "$pinned_service_image" --check \
        || core_error "Scorer preflight failed. Check the Core token, Core schema, and Sonda's UTMOS batch endpoint and model."
    printf 'Preparing %s on %s\n' "$service_image" "$network"
    replace_service "$component" "$deployed_id" unless-stopped sondad_ready 60 true true \
        --network "$network" --env-file "$file" "$pinned_service_image"
)

print_manual_download_instructions() {
    printf '%s\n' \
        'Manual download (saves vox-manager.sh in the current directory):' \
        "  curl -fsSL --proto '=https' --proto-redir '=https' \\" \
        '    -o vox-manager.sh \' \
        '    https://raw.githubusercontent.com/Agora-Build/Vox/main/scripts/vox-manager.sh' \
        '  chmod +x vox-manager.sh' \
        ''
}

self_update() (
    print_manual_download_instructions
    script_path="${BASH_SOURCE[0]}"
    if [ -L "$script_path" ]; then
        echo "Error: self-update through a symlink is not supported; run the real script path." >&2
        exit 1
    fi
    script_dir=$(cd -- "$(dirname -- "$script_path")" && pwd -P)
    script_path="$script_dir/$(basename -- "$script_path")"
    if [ ! -f "$script_path" ] || [ ! -w "$script_path" ] || [ ! -w "$script_dir" ]; then
        echo "Error: self-update requires a writable script file and directory: $script_path" >&2
        exit 1
    fi

    update_tmp=$(mktemp "$script_dir/.vox-manager-update.XXXXXX")
    trap 'rm -f -- "$update_tmp"' EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    # Keep the installed permissions; stage beside the target for an atomic rename.
    cp -p -- "$script_path" "$update_tmp"
    echo "Downloading the latest Vox management script..."
    if ! curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
        --connect-timeout 10 --max-time 120 --output "$update_tmp" \
        https://raw.githubusercontent.com/Agora-Build/Vox/main/scripts/vox-manager.sh; then
        echo "Error: download failed; the installed script is unchanged." >&2
        exit 1
    fi
    if [ "$(head -n 1 "$update_tmp")" != '#!/usr/bin/env bash' ] || \
        ! grep -qxF '# vox-manager-script: 1' "$update_tmp" || ! bash -n "$update_tmp"; then
        echo "Error: downloaded file is not a valid Vox management script; the installed script is unchanged." >&2
        exit 1
    fi
    if cmp -s -- "$script_path" "$update_tmp"; then
        echo "Already running the latest script: $script_path"
        exit 0
    fi
    mv -f -- "$update_tmp" "$script_path"
    echo "Updated script: $script_path"
    echo "Run '$0 --help' for deployment and maintenance commands."
)

manager_command=vox_agent
broker_type=""
case "${1:-}" in
    -h|--help|help)
        show_help
        exit 0
        ;;
    self)
        if [ "$#" -ne 1 ]; then usage >&2; exit 2; fi
        self_update
        exit 0
        ;;
    vox)
        manager_command=vox
        shift
        if [ "${1:-}" = check-env ]; then manager_command=check-env; shift; fi
        ;;
    vox_agent)
        shift
        ;;
    vox_eval_sondad)
        manager_command=vox_eval_sondad
        shift
        ;;
    broker)
        manager_command=broker
        shift
        case "${1:-}" in
            auth-session|rest) broker_type="$1"; shift ;;
            -h|--help) show_help; exit 0 ;;
            *) echo "Error: select broker auth-session or broker rest." >&2; usage >&2; exit 2 ;;
        esac
        ;;
    ""|-*) ;;
    *)
        # Preserve the original positional env-file invocation, not unknown commands.
        if [ ! -f "$1" ] && [[ "$1" != */* && "$1" != .env* && "$1" != vox-agent.env ]]; then
            echo "Error: unknown command: $1" >&2
            usage >&2
            exit 2
        fi
        ;;
esac

manager_env_file=""
manager_force=""
while [ "$#" -gt 0 ]; do
    case "$1" in
        --force)
            if [ "$manager_command" != vox_agent ]; then
                echo "Error: --force is only supported by vox_agent." >&2
                exit 2
            fi
            if [ -n "$manager_force" ]; then
                echo "Error: --force may only be specified once." >&2
                usage >&2; exit 2
            fi
            manager_force=1
            shift
            ;;
        --version|--version=*)
            if [ "$manager_command" = vox_agent ]; then
                echo "Error: --version is not supported; set EVAL_VERSION and CLASH_VERSION in the env file." >&2
            elif [ "$manager_command" = broker ]; then
                echo "Error: --version is not supported; set VOX_BROKER_VERSION in the env file." >&2
            elif [ "$manager_command" = vox_eval_sondad ]; then
                echo "Error: --version is not supported; set VOX_SONDAD_VERSION in the env file." >&2
            else
                echo "Error: --version is not supported; set VOX_CORE_VERSION in the env file." >&2
            fi
            usage >&2; exit 2 ;;
        --env|--env=*)
            if [ -n "$manager_env_file" ]; then
                echo "Error: env file may only be specified once (use --env or a positional path)." >&2
                usage >&2; exit 2
            fi
            if [ "$1" = --env ]; then
                if [ "$#" -lt 2 ]; then
                    echo "Error: --env requires a file path." >&2
                    usage >&2; exit 2
                fi
                manager_env_file="$2"
                shift 2
            else
                manager_env_file="${1#--env=}"
                shift
            fi
            if [ -z "$manager_env_file" ] || [[ "$manager_env_file" = -* ]]; then
                echo "Error: --env requires a file path (prefix paths starting with '-' with './')." >&2
                usage >&2; exit 2
            fi
            ;;
        -h|--help) show_help; exit 0 ;;
        -*) echo "Error: unknown option: $1" >&2; usage >&2; exit 2 ;;
        *)
            if [ -n "$manager_env_file" ] || [ -z "$1" ]; then
                echo "Error: env file may only be specified once (use --env or a positional path)." >&2
                usage >&2; exit 2
            fi
            manager_env_file="$1"
            shift
            ;;
    esac
done
readonly manager_env_file manager_force

if [ "$manager_command" = broker ]; then
    deploy_broker "$broker_type" "$manager_env_file"
    exit 0
fi

if [ "$manager_command" = vox_eval_sondad ]; then
    deploy_sondad "$manager_env_file"
    exit 0
fi

if [ "$manager_command" != vox_agent ]; then
    manage_core "${manager_env_file:-vox-core.env}" "$manager_command"
    exit 0
fi

WAIT_TIMEOUT=300  # 5 minutes
POLL_INTERVAL=10
readonly WAIT_TIMEOUT POLL_INTERVAL

ENV_FILE="${manager_env_file:-vox-agent.env}"

if [ ! -f "$ENV_FILE" ]; then
    if [ -z "$manager_env_file" ] && [ -f .env ]; then
        echo "Found .env. If it contains the agent settings, move them to vox-agent.env or pass --env .env." >&2
    fi
    env_config_error "env file not found: $ENV_FILE"
fi

# Explicit relative paths keep Bash from searching PATH for an env file.
if [[ "$ENV_FILE" != */* ]]; then ENV_FILE="./$ENV_FILE"; fi
readonly ENV_FILE

if ! bash -n -- "$ENV_FILE" 2>/dev/null; then
    env_config_error "invalid env-file syntax; expected KEY=value assignments."
fi
# Preserve a diagnostic stream if sourcing fails while its output is suppressed.
exec {manager_config_error_fd}>&2
trap 'env_config_error "cannot load env file; use KEY=value assignments without overriding reserved CLI settings." >&"$manager_config_error_fd" 2>&1' EXIT
source "$ENV_FILE" >/dev/null 2>&1
set +a
export -n EVAL_TOKEN CLASH_TOKEN AGENT_TOKEN RUNNER_TOKEN
trap - EXIT
exec {manager_config_error_fd}>&-

case "${VOX_INSTANCE_DISABLED:-false}" in
    true|1)
        echo "VOX_INSTANCE_DISABLED=true: skipping all container operations, including --force."
        exit 0
        ;;
    false|0) ;;
    *) env_config_error "VOX_INSTANCE_DISABLED must be true, false, 1 or 0. No containers were changed." ;;
esac

if [ -z "${EVAL_TOKEN:-}${CLASH_TOKEN:-}" ]; then
    echo "No EVAL_TOKEN or CLASH_TOKEN configured; nothing to manage."
    if [ -n "${AGENT_TOKEN:-}${RUNNER_TOKEN:-}" ]; then
        echo "Manager input names changed: use EVAL_TOKEN instead of AGENT_TOKEN, and CLASH_TOKEN instead of RUNNER_TOKEN."
    fi
    print_env_sample
    exit 0
fi

for token_name in EVAL_TOKEN CLASH_TOKEN; do
    if [[ "${!token_name:-}" = *$'\n'* || "${!token_name:-}" = *$'\r'* ]]; then
        env_config_error "$token_name must not contain line breaks. No containers were changed."
    fi
done

# Validate before any Docker operation, including same-image policy updates.
RESTART_POLICY="${RESTART_POLICY:-unless-stopped}"
if [[ ! "$RESTART_POLICY" =~ ^(no|always|unless-stopped|on-failure(:[0-9]+)?)$ ]]; then
    env_config_error "RESTART_POLICY must be no, always, unless-stopped, or on-failure[:N]. No containers were changed."
fi
if [[ "$RESTART_POLICY" = on-failure:* ]]; then
    restart_retries="${RESTART_POLICY#on-failure:}"
    restart_retries="${restart_retries#"${restart_retries%%[!0]*}"}"
    restart_retries="${restart_retries:-0}"
    if [ "${#restart_retries}" -gt 19 ] ||
        { [ "${#restart_retries}" -eq 19 ] && [[ "$restart_retries" > 9223372036854775807 ]]; }; then
        env_config_error "RESTART_POLICY retry count exceeds Docker's integer limit. No containers were changed."
    fi
    RESTART_POLICY="on-failure:$restart_retries"
fi

HEALTH_PORT="${HEALTH_PORT:-8099}"
if [[ ! "$HEALTH_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$HEALTH_PORT" -gt 65535 ]; then
    env_config_error "HEALTH_PORT must be an integer from 1 to 65535."
fi

VOX_SERVER="${VOX_SERVER:-https://vox.agora.build}"
if [ -n "${EVAL_TOKEN:-}" ]; then
    WEB_SESSION_MINT_TIMEOUT_SECONDS="${WEB_SESSION_MINT_TIMEOUT_SECONDS:-600}"
    VOX_BROWSER_ASSISTANCE_TIMEOUT_SECONDS="${VOX_BROWSER_ASSISTANCE_TIMEOUT_SECONDS:-120}"
    for timeout_name in WEB_SESSION_MINT_TIMEOUT_SECONDS VOX_BROWSER_ASSISTANCE_TIMEOUT_SECONDS; do
        if [[ ! "${!timeout_name}" =~ ^[1-9][0-9]{0,8}$ ]]; then
            env_config_error "$timeout_name must be a positive whole number of seconds. No containers were changed."
        fi
    done
    if [ "$WEB_SESSION_MINT_TIMEOUT_SECONDS" -gt 600 ]; then
        echo "WARNING: login timeout exceeds the 600s ceiling; using 600s."
        WEB_SESSION_MINT_TIMEOUT_SECONDS=600
    fi
    if [ "$VOX_BROWSER_ASSISTANCE_TIMEOUT_SECONDS" -gt "$WEB_SESSION_MINT_TIMEOUT_SECONDS" ]; then
        echo "WARNING: browser assistance exceeds the login timeout; using ${WEB_SESSION_MINT_TIMEOUT_SECONDS}s."
        VOX_BROWSER_ASSISTANCE_TIMEOUT_SECONDS="$WEB_SESSION_MINT_TIMEOUT_SECONDS"
    fi
fi

REGISTRY="ghcr.io/agora-build"
declare -A images=()
declare -A image_versions=()
for name in vox-eval-agentd vox-clash-runner; do
    if [ "$name" = vox-eval-agentd ]; then token_name=EVAL_TOKEN; version_name=EVAL_VERSION
    else token_name=CLASH_TOKEN; version_name=CLASH_VERSION; fi
    [ -n "${!token_name:-}" ] || continue
    selected_version="${!version_name:-latest}"
    if ! valid_image_version "$selected_version"; then
        env_config_error "$version_name must be a Docker image tag or sha256 manifest digest, not a full image URL. No containers were changed."
    fi
    image_versions[$name]="$selected_version"
    image_separator=:
    [[ "$selected_version" = sha256:* ]] && image_separator=@
    images[$name]="${REGISTRY}/${name}${image_separator}${selected_version}"
    echo "Found $token_name - will install/upgrade $name"
done

echo "-----------------------------------"

# Old containers may have a different internal health port from the new config.
container_health_url() {
    local container_id="$1" container_port mapped_port container_ip
    container_port=$({ docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$container_id" 2>/dev/null || true; } | sed -n 's/^HEALTH_PORT=//p' | head -1)
    container_port="${container_port:-8099}"
    [[ "$container_port" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$container_port" -le 65535 ] || return 1
    mapped_port=$(docker port "$container_id" "$container_port/tcp" 2>/dev/null | head -1 | sed 's/.*://') || true
    if [[ "$mapped_port" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$mapped_port" -le 65535 ]; then
        echo "http://127.0.0.1:${mapped_port}/health"
    else
        container_ip=$(docker inspect --format='{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$container_id" 2>/dev/null) || true
        [ -n "$container_ip" ] || return 1
        echo "http://${container_ip}:${container_port}/health"
    fi
}

# Validate the complete flat JSON health object without a new host dependency.
# Nested/duplicate fields or a failed HTTP request are unknown, never idle.
health_status() {
    local response body key value status=""
    response=$(curl --fail --silent --show-error --noproxy '*' --max-time 3 --write-out '\n%{http_code}' "$1" 2>/dev/null) || return 1
    [ "${response##*$'\n'}" = 200 ] || return 1
    body="${response%$'\n'*}"
    local space=$'[ \t\r\n]'
    local string='"([^"\\[:cntrl:]]|\\(["\\/bfnrt]|u[[:xdigit:]]{4}))*"'
    local number='-?(0|[1-9][0-9]*)([.][0-9]+)?([eE][+-]?[0-9]+)?'
    local field="^${space}*\"([A-Za-z_][A-Za-z0-9_]*)\"${space}*:${space}*($string|$number|true|false|null)"
    local opening="^${space}*\\{" closing="^${space}*\\}${space}*$" comma="^${space}*,"
    local -A seen=()
    [[ "$body" =~ $opening ]] || return 1
    body="${body:${#BASH_REMATCH[0]}}"
    while [[ "$body" =~ $field ]]; do
        key="${BASH_REMATCH[1]}" value="${BASH_REMATCH[2]}"
        body="${body:${#BASH_REMATCH[0]}}"
        [ -z "${seen[$key]:-}" ] || return 1
        seen[$key]=1
        if [ "$key" = status ]; then
            status="${value#\"}"
            status="${status%\"}"
        fi
        if [[ "$body" =~ $closing ]]; then
            case "$status" in idle|occupied|uploading) echo "$status"; return 0 ;; esac
            return 1
        fi
        [[ "$body" =~ $comma ]] || return 1
        body="${body:${#BASH_REMATCH[0]}}"
    done
    return 1
}

wait_for_idle() {
    local container_id="$1" status="unknown" waited=0 choice docker_state
    local health_url=""
    while :; do
        docker_state=$(docker inspect --format '{{.State.Status}}' "$container_id" 2>/dev/null) || docker_state="unknown"
        case "$docker_state" in
            created|exited|dead|restarting)
                echo "  Docker state: $docker_state — checking again in ${POLL_INTERVAL}s."
                sleep "$POLL_INTERVAL"
                waited=$((waited + POLL_INTERVAL))
                docker_state=$(docker inspect --format '{{.State.Status}}' "$container_id" 2>/dev/null) || docker_state="unknown"
                case "$docker_state" in
                    created|exited|dead|restarting)
                        echo "  Docker state: $docker_state after recheck — proceeding without a health wait."
                        return 0
                        ;;
                esac
                echo "  Docker state after recheck: $docker_state — checking health."
                ;;
        esac
        if [ -n "$manager_force" ]; then
            echo "  WARNING: --force bypasses idle checks; active evaluations may be interrupted."
            return 0
        fi
        [ -n "$health_url" ] || health_url=$(container_health_url "$container_id") || true
        status="unknown"
        if [ -n "$health_url" ]; then
            status=$(health_status "$health_url") || status="unknown"
        fi
        if [ "$status" = "idle" ]; then
            echo "  Status: idle after ${waited}s — safe to stop."
            return 0
        fi
        echo "  Status: $status — waiting for explicit idle... (${waited}s / ${WAIT_TIMEOUT}s)"
        [ "$waited" -lt "$WAIT_TIMEOUT" ] || break
        sleep "$POLL_INTERVAL"
        waited=$((waited + POLL_INTERVAL))
    done

    echo "  Timeout: container is $status after ${WAIT_TIMEOUT}s; stopping may interrupt active work."
    read -r -p "  Force stop? (y/n): " choice || choice=n
    case "$choice" in
        y|Y ) return 0 ;;
        * ) return 1 ;;
    esac
}

if ! docker_err=$(docker info 2>&1 >/dev/null); then
    if echo "$docker_err" | grep -qi "permission denied"; then
        echo "Error: no permission to use Docker as user '$(id -un)'."
        echo "       Add the user to the docker group (sudo usermod -aG docker $(id -un), then log out"
        echo "       and back in), or run this with sudo — but if this agent uses DialF, run it as the"
        echo "       user running dialfd, or set DIALF_SOCKET in $ENV_FILE (sudo can't see that user's socket)."
    else
        echo "Error: can't reach the Docker daemon: $(echo "$docker_err" | head -1)"
    fi
    exit 1
fi

# Search the invoking and sudo users' sockets unless DIALF_SOCKET is explicit.
detect_dialf_socket() {
    if [ -n "${DIALF_SOCKET:-}" ]; then
        [ -S "$DIALF_SOCKET" ] && echo "$DIALF_SOCKET"
        return 0
    fi
    local uid cand
    for uid in $(id -u) ${SUDO_UID:-}; do
        for cand in "${XDG_RUNTIME_DIR:-/run/user/$uid}/dialfd.sock" "/run/user/$uid/dialfd.sock" "/tmp/dialfd-$uid.sock"; do
            [ -S "$cand" ] && echo "$cand" && return 0
        done
    done
    [ -S /run/dialf/dialfd.sock ] && echo /run/dialf/dialfd.sock
    return 0
}

dialf_not_found_reason() {
    local owner_uid owner me
    # Usernames from ps can be truncated; compare UIDs instead.
    owner_uid=$(ps -o uid= -C dialfd 2>/dev/null | head -1 | tr -d ' ' || true)
    [ -z "$owner_uid" ] && return 0
    owner=$( (getent passwd "$owner_uid" 2>/dev/null || true) | cut -d: -f1)
    [ -z "$owner" ] && owner="uid $owner_uid"
    me=$(id -un)
    if [ "$owner_uid" != "$(id -u)" ]; then
        echo "dialfd is running as '$owner', but this script runs as '$me' and has no permission to see"
        echo "its socket. Run this as '$owner' (not with sudo), or set DIALF_SOCKET=/path/to/dialfd.sock in $ENV_FILE."
    else
        echo "dialfd is running, but its socket isn't in the usual places — set DIALF_SOCKET in $ENV_FILE to"
        echo "its control_socket (see ~/.config/dialf/config.yaml)."
    fi
}

report_dialf_check() {
    # Optional $2 excludes stale probe logs from before a container restart.
    local name="$1" since="${2:-}" line="" i
    local since_args=()
    [ -n "$since" ] && since_args=(--since "$since")
    for i in $(seq 1 "${DIALF_CHECK_TRIES:-10}"); do
        line=$(docker logs ${since_args[@]+"${since_args[@]}"} "$name" 2>&1 | grep -m1 "DialF probe:" || true)
        [ -n "$line" ] && break
        sleep 2
    done
    if [ -z "$line" ]; then
        echo "NOTE: the agent hasn't reported its DialF check yet — see: docker logs $name 2>&1 | grep 'DialF probe'"
    elif echo "$line" | grep -q "DialF probe: ok"; then
        echo "DialF check inside the container: OK — this agent takes phone jobs."
    else
        echo "WARNING: DialF check inside the container FAILED: ${line#*DialF probe: }"
        echo "         This agent won't take phone jobs until it passes."
    fi
}

# Route output is untrusted before use in paths, patterns or command arguments.
# Keep validation aligned with the daemon's link-type.ts and net-signals.ts.
valid_iface_name() {
    case "$1" in
        ""|.|..|-*) return 1 ;;
    esac
    [ "${#1}" -le 32 ] || return 1
    # Whole-string match (unlike grep -x, which would accept "eth0<newline>x").
    local LC_ALL=C re='^[A-Za-z0-9._@:-]+$'
    [[ "$1" =~ $re ]]
}

# Detect on the host: the container only sees its veth. Valid env overrides win.
host_link_type() {
    case "${VOX_LINK_TYPE:-}" in
        wifi|ethernet|cellular|satellite) echo "$VOX_LINK_TYPE"; return 0 ;;
    esac
    local os iface driver
    os=$(uname -s 2>/dev/null || true)
    if [ "$os" = "Linux" ]; then
        iface=$( { ip route get 1.1.1.1 2>/dev/null || true; } | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -1)
        valid_iface_name "$iface" || return 0
        if [ -e "/sys/class/net/$iface/wireless" ]; then
            echo wifi; return 0
        fi
        case "$iface" in
            wwan*) echo cellular; return 0 ;;
        esac
        driver=""
        if [ -L "/sys/class/net/$iface/device/driver" ]; then
            driver=$(basename "$(readlink "/sys/class/net/$iface/device/driver" 2>/dev/null || true)")
        fi
        case "$driver" in
            qmi_wwan|cdc_mbim|cdc_ether) echo cellular; return 0 ;;
        esac
        echo ethernet
    elif [ "$os" = "Darwin" ]; then
        iface=$( { route -n get default 2>/dev/null || true; } | sed -n 's/^ *interface: //p' | head -1)
        valid_iface_name "$iface" || return 0
        if { networksetup -listallhardwareports 2>/dev/null || true; } | grep -F -x -B1 "Device: $iface" | grep -q "^Hardware Port: Wi-Fi$"; then
            echo wifi; return 0
        fi
        echo ethernet
    fi
    return 0
}

host_public_ip_on_iface() {
    case "${VOX_PUBLIC_IP_ON_IFACE:-}" in
        true|false) echo "$VOX_PUBLIC_IP_ON_IFACE"; return 0 ;;
    esac
    local os iface out
    os=$(uname -s 2>/dev/null || true)
    if [ "$os" = "Linux" ]; then
        iface=$( { ip route get 1.1.1.1 2>/dev/null || true; } | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -1)
        valid_iface_name "$iface" || return 0
        out=$(ip -o addr show dev "$iface" 2>/dev/null || true)
    elif [ "$os" = "Darwin" ]; then
        iface=$( { route -n get default 2>/dev/null || true; } | sed -n 's/^ *interface: //p' | head -1)
        valid_iface_name "$iface" || return 0
        out=$(ifconfig "$iface" 2>/dev/null || true)
    else
        return 0
    fi
    [ -z "$out" ] && return 0
    local rc=0
    host_addr_is_public "$out" || rc=$?
    case "$rc" in
        0) echo true ;;
        1) echo false ;;
    esac
    return 0
}

# Return 0 for public IPv4, 1 for private-only IPv4, 2 for no IPv4.
# Global IPv6 also occurs behind home routers, so it cannot prove datacenter access.
host_addr_is_public() {
    local line a b seen=""
    for line in $(echo "$1" | grep -oE 'inet [0-9]+\.[0-9]+\.[0-9]+\.[0-9]+' | awk '{print $2}'); do
        seen=1
        a=${line%%.*}
        b=$(echo "$line" | cut -d. -f2)
        case "$a" in 10|127) continue ;; esac
        [ "$a" = "172" ] && [ "$b" -ge 16 ] && [ "$b" -le 31 ] && continue
        [ "$a" = "192" ] && [ "$b" = "168" ] && continue
        [ "$a" = "100" ] && [ "$b" -ge 64 ] && [ "$b" -le 127 ] && continue
        [ "$a" = "169" ] && [ "$b" = "254" ] && continue
        return 0
    done
    [ -n "$seen" ] && return 1
    return 2
}

container_dialf_socket() {
    { docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$1" 2>/dev/null || true; } | sed -n 's/^VOX_DIALF_SOCKET=//p' | head -1
}

# File bind mounts retain the old inode when dialfd recreates its socket.
host_inode() { stat -c %i "$1" 2>/dev/null || true; }
container_inode() { docker exec "$1" stat -c %i "$2" 2>/dev/null || true; }

declare -A new_containers
declare -A running_containers=()
declare -A target_images=()
declare -A target_refs=()

# Recorded references survive retagging; bare IDs need their local repository
# metadata. Never use the newly selected version to identify an old container.
discover_container() {
    local component="$1" repo="${REGISTRY}/$1" id metadata recorded image_id state alias aliases container_env
    local named="" repository_match bare_id token_name container_token_name
    local -a fields=() live=() inactive=()
    case "$component" in
        vox-eval-agentd) token_name=EVAL_TOKEN; container_token_name=AGENT_TOKEN ;;
        *) token_name=CLASH_TOKEN; container_token_name=RUNNER_TOKEN ;;
    esac
    while IFS= read -r id; do
        [ -n "$id" ] || continue
        if ! metadata=$(docker inspect --format '{{.Name}}{{println}}{{.Config.Image}}{{println}}{{.Image}}{{println}}{{.State.Status}}' "$id"); then
            echo "Error: cannot inspect container $id during discovery. No containers were changed." >&2
            return 1
        fi
        mapfile -t fields <<< "$metadata"
        if [ "${#fields[@]}" -ne 4 ]; then
            echo "Error: incomplete container metadata for $id. No containers were changed." >&2
            return 1
        fi
        recorded="${fields[1]}" image_id="${fields[2]}" state="${fields[3]}"
        if [[ "${fields[0]}" = "/$component-previous-"* ]]; then
            case "$state" in created|exited|dead) continue ;; esac
        fi
        repository_match="" bare_id=""
        official_image_ref "$recorded" "$repo" && repository_match=1
        if [[ "$recorded" =~ ^(sha256:)?[a-f0-9]{12,64}$ ]]; then
            bare_id=1
            if ! aliases=$(docker image inspect "$image_id" --format '{{range .RepoTags}}{{println .}}{{end}}{{range .RepoDigests}}{{println .}}{{end}}'); then
                echo "Error: cannot identify the image for container $id. No containers were changed." >&2
                return 1
            fi
            while IFS= read -r alias; do
                official_image_ref "$alias" "$repo" && repository_match=1
            done <<< "$aliases"
        fi
        if [ "${fields[0]}" = "/$component" ]; then
            if [ -n "$named" ]; then
                echo "Error: ambiguous named $component containers. No containers were changed." >&2
                return 1
            fi
            # A matching name (or a bare image ID) does not prove ownership.
            if [ -z "$repository_match" ]; then
                echo "Error: name $component belongs to another image ($id). No containers were changed." >&2
                return 1
            fi
            named="$id"
            continue
        fi
        [ -n "$repository_match$bare_id" ] || continue
        # Legacy adoption requires this instance's credential; never log its value.
        if ! container_env=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$id"); then
            echo "Error: cannot check legacy container $id credentials. No containers were changed." >&2
            return 1
        fi
        if [[ $'\n'"$container_env"$'\n' != *$'\n'"$container_token_name=${!token_name}"$'\n'* ]]; then
            continue
        fi
        if [ -z "$repository_match" ]; then
            echo "Error: container $id uses the configured credential but its image repository is unknown. No containers were changed." >&2
            return 1
        fi
        case "$state" in
            running|restarting|paused|removing) live+=("$id") ;;
            created|exited|dead) inactive+=("$id") ;;
            *) echo "Error: unknown legacy container state for $id. No containers were changed." >&2; return 1 ;;
        esac
    done <<< "$container_inventory"
    if [ "${#live[@]}" -gt 1 ] || { [ -n "$named" ] && [ "${#live[@]}" -gt 0 ]; }; then
        echo "Error: ambiguous $component containers; select the intended container manually. No containers were changed." >&2
        return 1
    fi
    if [ -n "$named" ]; then printf '%s\n' "$named"
    elif [ "${#live[@]}" -eq 1 ]; then printf '%s\n' "${live[0]}"
    elif [ "${#inactive[@]}" -gt 1 ]; then
        echo "Error: ambiguous inactive $component containers. No containers were changed." >&2
        return 1
    elif [ "${#inactive[@]}" -eq 1 ]; then printf '%s\n' "${inactive[0]}"
    fi
    return 0
}

if ! container_inventory=$(docker ps -aq --no-trunc); then
    echo "Error: could not list existing containers. No containers were changed." >&2
    exit 1
fi
for name in "${!images[@]}"; do
    running_containers[$name]=$(discover_container "$name") || exit 1
done

# Resolve every requested image before stopping anything. A missing rollback
# version must not leave a multi-container installation partially replaced.
for name in "${!images[@]}"; do
    image="${images[$name]}"
    selected_version="${image_versions[$name]}"
    echo "Checking $name ($image)..."

    echo "Pulling selected image: $image..."
    if ! docker pull "$image"; then
        echo "Error: could not pull $image. No containers were changed." >&2
        exit 1
    fi
    if ! selected_image_id=$(docker image inspect "$image" --format='{{.Id}}') ||
        [[ ! "$selected_image_id" =~ ^sha256:[a-f0-9]{64}$ ]]; then
        echo "Error: could not resolve $image to an image ID. No containers were changed." >&2
        exit 1
    fi
    target_images[$name]="$selected_image_id"

    # Keep the official repository name without trusting a movable tag at launch.
    pinned_image=""
    if [[ "$selected_version" = sha256:* ]]; then
        pinned_image="$image"
    else
        if ! repo_digests=$(docker image inspect "$selected_image_id" --format='{{range .RepoDigests}}{{println .}}{{end}}'); then
            echo "Error: could not inspect registry digests for $image. No containers were changed." >&2
            exit 1
        fi
        while IFS= read -r repo_digest; do
            digest="${repo_digest#"${REGISTRY}/${name}@"}"
            if [ "$digest" != "$repo_digest" ] && [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]; then
                pinned_image="$repo_digest"
                break
            fi
        done <<< "$repo_digests"
    fi
    if [ -z "$pinned_image" ] ||
        ! pinned_id=$(docker image inspect "$pinned_image" --format='{{.Id}}') ||
        [ "$pinned_id" != "$selected_image_id" ]; then
        echo "Error: could not verify an immutable ${REGISTRY}/${name} reference for $image. No containers were changed." >&2
        exit 1
    fi
    target_refs[$name]="$pinned_image"
    echo "Verified $image ($pinned_image -> $selected_image_id)"
done

# Prepare credentials before stopping anything; never put token values in argv.
manager_env_dir=""
manager_failed=0

agent_ready() {
    local url status
    url=$(container_health_url "$1") && status=$(health_status "$url") || return 1
    case "$status" in idle|occupied|uploading) return 0 ;; *) return 1 ;; esac
}

cleanup_container_env() {
    if [ -n "$manager_env_dir" ]; then
        rm -f -- "$manager_env_dir/vox-eval-agentd.env" "$manager_env_dir/vox-clash-runner.env"
        rmdir -- "$manager_env_dir"
    fi
}
trap cleanup_container_env EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
if ! manager_env_dir=$(umask 077; mktemp -d "${TMPDIR:-/tmp}/vox-manager-env.XXXXXX"); then
    echo "Error: cannot create private container env directory. No containers were changed." >&2
    exit 1
fi
declare -A token_env_files=()
for name in "${!images[@]}"; do
    token_env_files[$name]="$manager_env_dir/$name.env"
    # Existing images retain their runtime env names, including rollback versions.
    if [ "$name" = vox-eval-agentd ]; then token_name=EVAL_TOKEN; container_token_name=AGENT_TOKEN
    else token_name=CLASH_TOKEN; container_token_name=RUNNER_TOKEN; fi
    if ! (umask 077; printf '%s\n' "$container_token_name=${!token_name}" > "${token_env_files[$name]}"); then
        echo "Error: cannot write private container env file. No containers were changed." >&2
        exit 1
    fi
done

for name in "${!images[@]}"; do
    image="${images[$name]}"
    selected_version="${image_versions[$name]}"
    selected_image_id="${target_images[$name]}"
    pinned_image="${target_refs[$name]}"
    running_id="${running_containers[$name]}"
    echo "Applying $name ($image)..."

    host_dialf_socket=""
    prev_dialf_socket=""
    if [ "$name" = "vox-eval-agentd" ]; then
        host_dialf_socket=$(detect_dialf_socket)
        [ -n "$running_id" ] && prev_dialf_socket=$(container_dialf_socket "$running_id")
    fi
    # Adding a missing DialF mount requires recreation, even on the same image.
    dialf_missing_in_container=""
    if [ -n "$host_dialf_socket" ] && [ "$prev_dialf_socket" != "$host_dialf_socket" ]; then
        dialf_missing_in_container=1
    fi
    dialf_stale_in_container=""
    if [ -n "$host_dialf_socket" ] && [ "$prev_dialf_socket" = "$host_dialf_socket" ] && [ -n "$running_id" ]; then
        h_ino=$(host_inode "$host_dialf_socket")
        c_ino=$(container_inode "$running_id" "$host_dialf_socket")
        if [ -n "$h_ino" ] && [ -n "$c_ino" ] && [ "$h_ino" != "$c_ino" ]; then
            dialf_stale_in_container=1
        fi
    fi

    # Confirm loss of phone capability before stopping the old container.
    running_image_id=""
    [ -n "$running_id" ] && running_image_id=$(docker inspect --format='{{.Image}}' "$running_id" 2>/dev/null || true)
    recovery_needed=""
    docker_state=""
    if [ -n "$running_id" ]; then
        docker_state=$(docker inspect --format '{{.State.Status}}' "$running_id" 2>/dev/null) || docker_state="unknown"
        case "$docker_state" in created|exited|dead|restarting) recovery_needed=1 ;; esac
    fi
    timeout_config_changed=""
    if [ -n "$running_id" ] && [ "$name" = vox-eval-agentd ] && [ "$running_image_id" = "$selected_image_id" ]; then
        if ! current_timeout_env=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$running_id"); then
            echo "Error: cannot inspect timeout settings; leaving $name unchanged." >&2
            manager_failed=1
            continue
        fi
        current_login_timeout=600
        current_assistance_timeout=120
        while IFS= read -r setting; do
            case "$setting" in
                WEB_SESSION_MINT_TIMEOUT_SECONDS=*) current_login_timeout="${setting#*=}" ;;
                VOX_BROWSER_ASSISTANCE_TIMEOUT_SECONDS=*) current_assistance_timeout="${setting#*=}" ;;
            esac
        done <<< "$current_timeout_env"
        if [ "$current_login_timeout" != "$WEB_SESSION_MINT_TIMEOUT_SECONDS" ] ||
            [ "$current_assistance_timeout" != "$VOX_BROWSER_ASSISTANCE_TIMEOUT_SECONDS" ]; then
            timeout_config_changed=1
        fi
    fi
    if [ -n "$prev_dialf_socket" ] && [ -z "$host_dialf_socket" ] && [ "$running_image_id" == "$selected_image_id" ] && [ -z "$recovery_needed" ] && [ -z "$timeout_config_changed" ]; then
        echo "WARNING: the running container was started with DialF ($prev_dialf_socket), but that"
        echo "         socket is gone — it can't take phone jobs. Start dialfd (with the same socket"
        echo "         path, or set DIALF_SOCKET) and re-run this, or restart the container."
    elif [ -n "$prev_dialf_socket" ] && [ -z "$host_dialf_socket" ]; then
        echo "WARNING: the running container was started with DialF ($prev_dialf_socket),"
        echo "         but no dialfd socket is found now — a new container WON'T take phone jobs."
        reason=$(dialf_not_found_reason)
        if [ -n "$reason" ]; then echo "$reason" | sed 's/^/         /'
        else echo "         Is dialfd running? Start it, or set DIALF_SOCKET=/path/to/dialfd.sock in $ENV_FILE."; fi
        if [ -n "$manager_force" ]; then
            echo "         --force confirms replacement without DialF support."
            choice=y
        else
            read -p "         Replace it anyway, without DialF? (y/n): " choice || choice=n
        fi
        case "$choice" in
            y|Y ) ;;
            * ) echo "Leaving the running $name as it is. Start dialfd (or set DIALF_SOCKET), then re-run."
                echo "-----------------------------------"
                continue ;;
        esac
    fi

    if [ -n "$running_id" ]; then
        if [ "$running_image_id" == "$selected_image_id" ] && [ -n "$dialf_missing_in_container" ]; then
            echo "Already on the selected image, but DialF is on this host ($host_dialf_socket) and the"
            echo "running container wasn't started with it — recreating it so it can take phone jobs."
            if ! wait_for_idle "$running_id"; then
                echo "Skipping $name (user chose not to force stop)."
                echo "-----------------------------------"
                continue
            fi
        elif [ "$running_image_id" == "$selected_image_id" ] && [ -n "$timeout_config_changed" ]; then
            echo "Already on the selected image, but login/browser assistance settings changed; recreating container."
            if ! wait_for_idle "$running_id"; then
                echo "Skipping $name (user chose not to force stop)."
                echo "-----------------------------------"
                continue
            fi
        elif [ "$running_image_id" == "$selected_image_id" ] && [ -n "$dialf_stale_in_container" ] && [ -z "$recovery_needed" ]; then
            # Restarting refreshes the bind mount without recreating the container.
            echo "Already on the selected image, but its DialF socket is stale: dialfd recreated"
            echo "$host_dialf_socket since the container started. Restarting it to pick up the new one."
            if ! wait_for_idle "$running_id"; then
                echo "Skipping $name (user chose not to force stop)."
            else
                # Epoch seconds avoid Docker interpreting UTC text in local time.
                restarted_at=$(date +%s)
                if ! docker restart "$running_id" > /dev/null; then
                    echo "Error: could not restart $name; continuing with other services." >&2
                    manager_failed=1
                    echo "-----------------------------------"
                    continue
                fi
                echo "Restarted ${running_id:0:12}."
                report_dialf_check "$running_id" "$restarted_at"
            fi
            echo "-----------------------------------"
            continue
        elif [ "$running_image_id" == "$selected_image_id" ] && [ -z "$recovery_needed" ]; then
            echo "Already running the selected image ($image). Skipping replacement."
            current_policy=$(docker inspect --format='{{.HostConfig.RestartPolicy.Name}}' "$running_id" 2>/dev/null || true)
            if [ "$current_policy" != "$RESTART_POLICY" ]; then
                echo "Applying restart policy '$RESTART_POLICY' (was '${current_policy:-none}')..."
                if ! docker update --restart "$RESTART_POLICY" "$running_id" > /dev/null; then
                    echo "Error: could not update restart policy for $name; continuing with other services." >&2
                    manager_failed=1
                fi
            fi
            echo "-----------------------------------"
            continue
        else
            if [ "$running_image_id" == "$selected_image_id" ]; then
                echo "Selected image is already installed, but Docker state is $docker_state; recreating container."
            else
                echo "Selected image differs from running image ($running_image_id)."
            fi

            if ! wait_for_idle "$running_id"; then
                echo "Skipping $name (user chose not to force stop)."
                echo "-----------------------------------"
                continue
            fi

        fi
    else
        echo "No existing container found."
        if [ -n "$manager_force" ]; then
            echo "--force confirms starting a new container."
            choice=y
        else
            read -p "Start a new container? (y/n): " choice || choice=n
        fi
        case "$choice" in
            y|Y ) echo "Starting new container..." ;;
            * )
                echo "Skipping $name."
                echo "-----------------------------------"
                continue
                ;;
        esac
    fi

    env_args=(-e "HEALTH_PORT=$HEALTH_PORT" -e "VOX_SERVER=$VOX_SERVER")

    [ -n "${LOCAL_DEBUG:-}" ] && env_args+=(-e "LOCAL_DEBUG=$LOCAL_DEBUG")
    [ -n "${HEADLESS:-}" ] && env_args+=(-e "HEADLESS=$HEADLESS")
    if [ -n "${EVAL_FRAMEWORK:-}" ]; then
        if [ "$EVAL_FRAMEWORK" = "aeval" ]; then
            env_args+=(-e "EVAL_FRAMEWORK=$EVAL_FRAMEWORK")
        else
            echo "WARNING: EVAL_FRAMEWORK='$EVAL_FRAMEWORK' is not supported (voice-agent-tester was"
            echo "         removed; aeval is the only framework) — ignoring it and using aeval."
            echo "         Remove the line from $ENV_FILE to silence this."
        fi
    fi
    [ -n "${VOX_AGENT_NAME:-}" ] && env_args+=(-e "VOX_AGENT_NAME=$VOX_AGENT_NAME")

    device_args=()
    mount_args=()
    dialf_detected=""
    if [ "$name" = "vox-eval-agentd" ]; then
        env_args+=(-e "WEB_SESSION_MINT_TIMEOUT_SECONDS=$WEB_SESSION_MINT_TIMEOUT_SECONDS"
            -e "VOX_BROWSER_ASSISTANCE_TIMEOUT_SECONDS=$VOX_BROWSER_ASSISTANCE_TIMEOUT_SECONDS")
        mount_args+=(-v vox-aeval-cache:/root/.cache)
        if [ -d /dev/snd ]; then
            # aeval resolves card IDs through /proc/asound, which Docker masks by default.
            device_args=(--device /dev/snd --security-opt systempaths=unconfined)
        fi

        link_type=$(host_link_type)
        [ -n "$link_type" ] && env_args+=(-e "VOX_LINK_TYPE=$link_type")

        public_ip_on_iface=$(host_public_ip_on_iface)
        [ -n "$public_ip_on_iface" ] && env_args+=(-e "VOX_PUBLIC_IP_ON_IFACE=$public_ip_on_iface")

        # Optional live host sampler. Mount the directory, not the atomically
        # replaced file, so updates remain visible inside Docker.
        network_status_dir="${VOX_NETWORK_STATUS_DIR:-}"
        if [ -n "$network_status_dir" ]; then
            if [[ "$network_status_dir" =~ ^/[A-Za-z0-9_./-]+$ && -f "$network_status_dir/status.json" ]]; then
                mount_args+=(-v "$network_status_dir:/run/vox-network:ro")
                env_args+=(-e VOX_NETWORK_STATUS_FILE=/run/vox-network/status.json)
            else
                echo "WARNING: VOX_NETWORK_STATUS_DIR must be an absolute directory using letters, numbers, dot, dash, slash or underscore, containing status.json."
            fi
        fi

        # Identical host/container paths let dialfd and the agent share audio files.
        dialf_socket="$host_dialf_socket"
        if [ -n "$dialf_socket" ] && [ -S "$dialf_socket" ]; then
            dialf_detected=1
            exchange_dir="${DIALF_EXCHANGE_DIR:-$HOME/vox-phone-exchange}"
            if ! mkdir -p "$exchange_dir/corpus" "$exchange_dir/recordings"; then
                echo "Error: cannot prepare DialF exchange directories; leaving $name unchanged." >&2
                manager_failed=1
                echo "-----------------------------------"
                continue
            fi
            mount_args+=(-v "$dialf_socket:$dialf_socket" -v "$exchange_dir:$exchange_dir")
            env_args+=(-e "VOX_DIALF_SOCKET=$dialf_socket" -e "VOX_DIALF_EXCHANGE_DIR=$exchange_dir")
            echo "DialF detected: socket $dialf_socket mounted; exchange dir $exchange_dir"
            echo "  -> recordings are routed into the exchange automatically (per-run"
            echo "     record_dir; requires dialfd >= 0.3.16 — run 'dialf --version' to check)."
        elif [ -n "$prev_dialf_socket" ]; then
            echo "WARNING: continuing WITHOUT DialF — this agent won't take phone jobs until dialfd is"
            echo "         found and this is re-run."
        elif [ -n "${DIALF_SOCKET:-}" ]; then
            echo "WARNING: DIALF_SOCKET=$DIALF_SOCKET is set, but nothing is listening there — is dialfd"
            echo "         running? This agent won't take phone jobs until it is; then re-run this."
        else
            reason=$(dialf_not_found_reason)
            if [ -n "$reason" ]; then
                echo "WARNING: DialF not detected — this agent won't take phone jobs."
                echo "$reason" | sed 's/^/         /'
            else
                echo "DialF not detected: this agent won't take Phone vs Agent jobs (fine if it only runs"
                echo "web evals). To enable them, start dialfd with a phone connected and re-run this, or set"
                echo "DIALF_SOCKET=/path/to/dialfd.sock in $ENV_FILE."
            fi
        fi

        if ! grep -q VirtualAudio /proc/asound/cards 2>/dev/null; then
            if [ -n "$dialf_detected" ]; then
                echo "NOTE: no VirtualAudio ALSA card — WEB (browser) eval jobs would fail on this"
                echo "      host, but DialF was detected: Phone vs Agent jobs are unaffected."
                echo "      Ignore this if the agent only runs phone evals; otherwise see the"
                echo "      snd-aloop setup in this script's header."
            else
                echo "WARNING: no VirtualAudio ALSA card on this host — aeval jobs WILL FAIL."
                echo "         One-time setup (see header of this script):"
                echo "           sudo modprobe snd-aloop id=VirtualAudio pcm_substreams=1"
                echo "           echo snd-aloop | sudo tee /etc/modules-load.d/vox-virtual-audio.conf"
                echo "           echo 'options snd-aloop id=VirtualAudio pcm_substreams=1' | sudo tee /etc/modprobe.d/vox-virtual-audio.conf"
                echo "         Then re-run this upgrade (or restart the container)."
            fi
        fi
    fi

    if replace_service "$name" "$running_id" "$RESTART_POLICY" agent_ready 60 true true \
        --label "org.agora.vox.image=$image" --label "org.agora.vox.version=$selected_version" \
        -p "127.0.0.1::${HEALTH_PORT}" ${device_args[@]+"${device_args[@]}"} ${mount_args[@]+"${mount_args[@]}"} \
        --env-file "${token_env_files[$name]}" "${env_args[@]}" "$pinned_image"; then
        new_containers[$name]=$name
        echo "Started $name ($image -> $selected_image_id)"
    else
        replacement_status=$?
        case "$replacement_status" in 129|130|143) exit "$replacement_status" ;; esac
        manager_failed=1
        echo "-----------------------------------"
        continue
    fi
    rm -f -- "${token_env_files[$name]}"
    [ "$name" = "vox-eval-agentd" ] && [ -n "$dialf_detected" ] && report_dialf_check "$name"

    # Host audio availability does not prove the device is visible inside Docker.
    if [ "$name" = "vox-eval-agentd" ] && grep -q VirtualAudio /proc/asound/cards 2>/dev/null; then
        sleep 2
        if docker exec "$name" grep -q VirtualAudio /proc/asound/cards 2>/dev/null; then
            echo "Audio check: VirtualAudio visible inside the container — OK"
        else
            echo "WARNING: VirtualAudio is NOT visible INSIDE the container — aeval jobs WILL FAIL."
            echo "         The host has the card, so this is a container-config problem:"
            echo "         the run needs BOTH --device /dev/snd and --security-opt systempaths=unconfined."
            echo "         (Are you running an old copy of this script? Re-download it — see header.)"
        fi
    fi
    echo "-----------------------------------"
done

echo ""
echo "Running containers:"
docker container ls --format 'table {{.ID}}\t{{.Image}}\t{{.Label "org.agora.vox.version"}}\t{{.Status}}\t{{.Names}}'
echo ""

echo "Restart policy: containers use '--restart $RESTART_POLICY'."
if command -v systemctl > /dev/null 2>&1; then
    if ! systemctl is-enabled docker > /dev/null 2>&1; then
        echo "WARNING: the Docker service is NOT enabled at boot — containers will stay down"
        echo "         after a reboot until Docker starts. Enable it once with:"
        echo "           sudo systemctl enable docker"
    fi
fi
echo ""

for name in "${!new_containers[@]}"; do
    echo "View logs: docker logs -f ${new_containers[$name]}"
done

echo ""
if [ "$manager_failed" -ne 0 ]; then
    echo "Finished with errors. Review the recovery instructions above." >&2
    exit 1
fi
echo "Done."

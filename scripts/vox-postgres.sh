#!/usr/bin/env bash
set -euo pipefail

usage() {
    cat <<'USAGE'
Usage
  vox-postgres.sh dump CONTAINER DATABASE ROLE ARCHIVE
  vox-postgres.sh init CONTAINER POSTGRES_IMAGE NETWORK ENV_FILE
  vox-postgres.sh restore CONTAINER DATABASE ROLE ARCHIVE

Run dump on the source Docker host. It writes a new custom-format archive
with all schemas and data from the selected database.
Run init on the destination. It uses the specified Docker network and
creates a fresh CONTAINER-data volume. ENV_FILE must contain
POSTGRES_PASSWORD and VOX_DB_PASSWORD. VOX_DB_USER and VOX_DB_NAME default to
vox. Choose a PostgreSQL 15 or newer image compatible with your dump.
Run restore on the destination against an empty database. It restores in a
single transaction with the destination role as owner.
USAGE
}

fail() {
    printf 'Error: %s\n' "$*" >&2
    exit 1
}

pg_exec() {
    local container=$1 role=$2
    shift 2
    docker exec -i "$container" sh -eu -c '
        role=$1
        shift
        if [ "$role" = "${VOX_DB_USER:-vox}" ] && [ -n "${VOX_DB_PASSWORD:-}" ]; then
            export PGPASSWORD="$VOX_DB_PASSWORD"
        elif [ "$role" = "${POSTGRES_USER:-postgres}" ]; then
            if [ -n "${POSTGRES_PASSWORD_FILE:-}" ]; then
                export PGPASSWORD="$(cat "$POSTGRES_PASSWORD_FILE")"
            elif [ -n "${POSTGRES_PASSWORD:-}" ]; then
                export PGPASSWORD="$POSTGRES_PASSWORD"
            fi
        fi
        unset PGHOSTADDR PGSERVICE
        exec "$@"
    ' sh "$role" "$@"
}

check_database_name() {
    case "$1" in
        ''|*=*|postgres://*|postgresql://*)
            fail 'Supply a database name, not a connection string.'
            ;;
    esac
}

dump_database() (
    local container=$1 database=$2 role=$3 archive=$4 temporary
    check_database_name "$database"
    [[ ! -e "$archive" && ! -L "$archive" ]] || fail "Archive already exists at $archive"
    umask 077
    temporary=$(mktemp -- "$(dirname -- "$archive")/.vox-pg-dump.XXXXXX")
    trap 'rm -f -- "$temporary"' EXIT

    pg_exec "$container" "$role" pg_dump --no-password --host=/var/run/postgresql \
        --username="$role" --dbname="$database" --format=custom </dev/null > "$temporary"
    # Publish only the complete archive and fail if another dump claimed this path.
    ln -T -- "$temporary" "$archive"
    printf 'Backup written to %s\n' "$archive"
)

init_database() (
    local container=$1 image=$2 network=$3 env_file=$4 volume="$1-data"
    local version data_dir mount_dir network_driver attempt init_id container_id=''
    [[ -r "$env_file" ]] || fail "Cannot read $env_file"
    network_driver=$(docker network inspect --format '{{.Driver}}' "$network")
    case "$network_driver" in
        host|null) fail 'Use a Docker network that isolates the database from the host.' ;;
    esac
    if docker container inspect -- "$container" >/dev/null 2>&1; then
        fail "Container already exists: $container"
    fi
    if docker volume inspect -- "$volume" >/dev/null 2>&1; then
        fail "Volume already exists: $volume"
    fi
    version=$(docker run --rm --network none --env-file "$env_file" --entrypoint sh "$image" -eu -c '
        test -n "${POSTGRES_PASSWORD:-}" && test -n "${VOX_DB_PASSWORD:-}" || {
            echo "Set POSTGRES_PASSWORD and VOX_DB_PASSWORD in the env file." >&2; exit 1;
        }
        test "${VOX_DB_USER:-vox}" != postgres || {
            echo "VOX_DB_USER must differ from the bootstrap role postgres." >&2; exit 1;
        }
        case "${VOX_DB_NAME:-vox}" in
            postgres|template0|template1|*=*|postgres://*|postgresql://*)
                echo "Set VOX_DB_NAME to a new database name." >&2; exit 1 ;;
        esac
        postgres --version
    ')
    [[ "$version" =~ ^postgres\ \(PostgreSQL\)\ ([0-9]+)\. ]] || fail "Unrecognized PostgreSQL version: $version"
    local major=${BASH_REMATCH[1]}
    (( major >= 15 )) || fail 'Initialization requires PostgreSQL 15 or newer (psql \getenv).'
    if (( major >= 18 )); then
        mount_dir=/var/lib/postgresql
        data_dir="$mount_dir/$major/docker"
    else
        mount_dir=/var/lib/postgresql/data
        data_dir=$mount_dir
    fi

    # Label this attempt's fresh volume so error cleanup can verify ownership.
    init_id=$(cat /proc/sys/kernel/random/uuid)
    docker volume create --label "build.agora.vox.pg-init=$init_id" "$volume" >/dev/null
    local volume_owner='{{index .Labels "build.agora.vox.pg-init"}}'
    [[ "$(docker volume inspect --format "$volume_owner" "$volume")" == "$init_id" ]] \
        || fail "Volume already exists: $volume"

    cleanup_init() {
        if [[ -n "$container_id" ]] && ! docker rm -f "$container_id" >/dev/null; then
            printf 'Could not remove the failed initialization container %s\n' "$container_id" >&2
        fi
        if [[ "$(docker volume inspect --format "$volume_owner" "$volume" 2>/dev/null)" == "$init_id" ]]; then
            docker volume rm "$volume" >/dev/null || printf 'Could not remove the initialization volume %s\n' "$volume" >&2
        fi
    }
    trap cleanup_init EXIT

    container_id=$(docker create --name "$container" --restart unless-stopped \
        --network "$network" --env-file "$env_file" \
        --env POSTGRES_USER=postgres --env POSTGRES_DB=postgres --env "PGDATA=$data_dir" \
        --mount "type=volume,source=$volume,target=$mount_dir" "$image")
    docker start "$container_id" >/dev/null

    # The image's temporary init server only listens on its Unix socket.
    for ((attempt = 0; attempt < 60; attempt++)); do
        if docker exec "$container" pg_isready --quiet --host=127.0.0.1 \
            --username=postgres --dbname=postgres 2>/dev/null; then
            break
        fi
        sleep 1
    done
    (( attempt < 60 )) || fail "PostgreSQL in $container did not become ready within 60 seconds."

    docker exec -i "$container" sh -eu -c '
        export VOX_DB_NAME="${VOX_DB_NAME:-vox}" VOX_DB_USER="${VOX_DB_USER:-vox}"
        export PGPASSWORD="$POSTGRES_PASSWORD"
        exec psql -X --no-password --host=/var/run/postgresql --username=postgres --dbname=postgres --set=ON_ERROR_STOP=1
    ' <<'SQL'
\getenv db_name VOX_DB_NAME
\getenv app_role VOX_DB_USER
\getenv app_password VOX_DB_PASSWORD
CREATE ROLE :"app_role" LOGIN PASSWORD :'app_password';
CREATE DATABASE :"db_name" OWNER :"app_role";
SQL
    trap - EXIT
    printf 'PostgreSQL is ready in %s. Volume %s is attached on network %s.\n' "$container" "$volume" "$network"
)

restore_database() (
    local container=$1 database=$2 role=$3 archive=$4 empty staged_dir staged_archive
    check_database_name "$database"
    [[ -f "$archive" && -r "$archive" ]] || fail "Cannot read archive $archive"
    empty=$(pg_exec "$container" "$role" psql -X --no-password --host=/var/run/postgresql \
        --username="$role" --dbname="$database" --set=ON_ERROR_STOP=1 --tuples-only --no-align <<'SQL'
SELECT NOT EXISTS (
    SELECT FROM pg_namespace WHERE nspname NOT IN ('public', 'information_schema') AND nspname !~ '^pg_'
    UNION ALL
    SELECT FROM pg_depend WHERE refclassid = 'pg_namespace'::regclass AND refobjid = to_regnamespace('public')
    UNION ALL
    SELECT FROM pg_extension WHERE extname <> 'plpgsql'
    UNION ALL
    SELECT FROM pg_largeobject_metadata
);
SQL
    )
    [[ "$empty" == t ]] || fail "Restore requires an empty destination database: $database"

    # A regular file lets pg_restore seek within an archive generated on stdout.
    staged_dir=$(docker exec "$container" mktemp -d /tmp/vox-pg-restore.XXXXXX)
    staged_archive="$staged_dir/vox.dump"
    cleanup_restore() {
        docker exec "$container" rm -f -- "$staged_archive" >/dev/null &&
            docker exec "$container" rmdir -- "$staged_dir" >/dev/null ||
            printf 'Could not clean up the staged archive in %s:%s\n' "$container" "$staged_dir" >&2
    }
    trap cleanup_restore EXIT
    docker exec -i "$container" sh -ec 'umask 077; cat > "$1"' sh "$staged_archive" < "$archive"
    pg_exec "$container" "$role" pg_restore --no-password --host=/var/run/postgresql \
        --username="$role" --dbname="$database" --no-owner --no-privileges \
        --single-transaction --exit-on-error "$staged_archive" </dev/null
    printf 'Restored %s into %s/%s\n' "$archive" "$container" "$database"
)

case "${1:---help}" in
    --help|-h|help) usage ;;
    dump|init|restore)
        [[ $# == 5 ]] || { usage >&2; exit 2; }
        command -v docker >/dev/null || fail 'Docker is required.'
        operation=$1
        shift
        case "$operation" in
            dump) dump_database "$@" ;;
            init) init_database "$@" ;;
            restore) restore_database "$@" ;;
        esac
        ;;
    *) usage >&2; exit 2 ;;
esac

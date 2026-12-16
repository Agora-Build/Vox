import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SCRIPT = path.resolve(__dirname, "../scripts/vox-manager.sh");
const DOWNLOAD_URL = "https://raw.githubusercontent.com/Agora-Build/Vox/main/scripts/vox-manager.sh";
const ORIGINAL = fs.readFileSync(SCRIPT, "utf8");
const UPDATED = `${ORIGINAL}\n# Updated test fixture; must not execute during self-update.\ntouch "$VM_EXECUTED"\n`;
const INVALID_ENV_ARGS = [
  ["--env"], ["--env="], ["--env", ""], ["--env", "--version", "latest"],
  ["--env=--help"], ["--env", ".env", "--env", "other.env"],
  ["--env=.env", "--env=other.env"], [".env", "--env", "other.env"],
  ["--env", ".env", "other.env"], ["--env=.env", "other.env"],
];
const CAPTURE_CHILD_ENV = `printf '%s\\0' "\${0##*/}" >> "$VM_CHILD_ENVS"
/usr/bin/env -0 >> "$VM_CHILD_ENVS"
printf '\\0' >> "$VM_CHILD_ENVS"
`;

let dir: string;
let installed: string;
let fixture: string;
let log: string;
let executed: string;

function run(args: string[], options: { script?: string; env?: Record<string, string> } = {}) {
  fs.writeFileSync(log, "");
  const childEnvLog = `${log}.child-envs`;
  fs.writeFileSync(childEnvLog, "");
  const result = spawnSync("bash", [options.script ?? installed, ...args], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: `${path.join(dir, "bin")}:/usr/bin:/bin`,
      VM_LOG: log, VM_FIXTURE: fixture, VM_EXECUTED: executed,
      VM_CHILD_ENVS: childEnvLog,
      ...options.env,
    },
    timeout: 10_000,
  });
  expect(result.error).toBeUndefined();
  const childEnvs = fs.readFileSync(childEnvLog, "utf8").split("\0\0").filter(Boolean).map((entry) => {
    const [command, ...environment] = entry.split("\0");
    return { command, environment };
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}`, calls: fs.readFileSync(log, "utf8"), childEnvs };
}

function expectNoTemporaryFiles() {
  expect(fs.readdirSync(path.dirname(installed)).filter((name) => name.startsWith(".vox-manager-"))).toEqual([]);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vox-manager-test-"));
  const installDir = path.join(dir, "installed scripts");
  fs.mkdirSync(installDir);
  fs.mkdirSync(path.join(dir, "bin"));
  installed = path.join(installDir, "vox-manager.sh");
  fixture = path.join(dir, "download.sh");
  log = path.join(dir, "calls.log");
  executed = path.join(dir, "executed");
  fs.copyFileSync(SCRIPT, installed);
  fs.chmodSync(installed, 0o750);
  fs.writeFileSync(fixture, UPDATED);
  fs.writeFileSync(path.join(dir, "vox-agent.env"), 'touch "$VM_EXECUTED"\nexit 99\n');
  fs.writeFileSync(path.join(dir, "bin", "docker"), '#!/bin/bash\necho docker >> "$VM_LOG"\nexit 98\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "bin", "curl"), `#!/bin/bash
${CAPTURE_CHILD_ENV}
echo "curl $*" >> "$VM_LOG"
while [ "$#" -gt 0 ]; do
  if [ "$1" = --output ]; then output="$2"; shift 2; else shift; fi
done
if [ -n "\${VM_DOWNLOAD_FAIL:-}" ]; then
  printf partial > "$output"
  exit 22
fi
if [ -n "\${VM_DOWNLOAD_TERM:-}" ]; then
  kill -TERM "$PPID"
  exit 143
fi
cp "$VM_FIXTURE" "$output"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "bin", "bash"), `#!/bin/bash
if [ "\${1:-}" = -n ]; then
${CAPTURE_CHILD_ENV}
fi
exec /bin/bash "$@"
`, { mode: 0o755 });
});

afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const NEW_SERVICE_ID = "c".repeat(64);
const PREVIOUS_SERVICE_ID = "d".repeat(64);
const SERVICE_DIGEST = `sha256:${"b".repeat(64)}`;

function mockDeployment(name: string) {
  const repository = name === "vox-core" ? "vox" : name;
  fs.writeFileSync(path.join(dir, "bin", "docker"), `#!/bin/bash
${CAPTURE_CHILD_ENV}
echo "docker $*" >> "$VM_LOG"
case "$1 \${2:-}" in
  'container ls') if [ -n "\${VM_EXISTS:-}" ]; then echo ${PREVIOUS_SERVICE_ID}; fi ;;
  'container inspect')
    if [ -n "\${VM_WRONG_IMAGE:-}" ]; then echo postgres:18; else echo ghcr.io/agora-build/${repository}:old; fi ;;
  'network inspect')
    [ -z "\${VM_CORE_NETWORK_FAIL:-}" ] || exit 1
    if [[ "$4" = *'.Containers'* ]]; then
      if [ -z "\${VM_BROKER_MISSING_CORE:-}" ]; then echo vox-core; fi
    elif [[ "$4" = *'.Driver'* && "$4" != *'.Internal'* ]]; then
      echo "\${VM_BROKER_DRIVER:-bridge}"
    else echo "\${VM_CORE_PUBLISH_ENABLED:-true}"; fi ;;
  'create --quiet')
    for ((i=1; i<=$#; i++)); do
      next=$((i+1))
      case "\${!i}" in
        --env-file) test -r "\${!next}" || exit 97 ;;
        --cidfile) printf '%s' '${NEW_SERVICE_ID}' > "\${!next}" ;;
      esac
    done
    [ -z "\${VM_CREATE_FAIL:-}" ] ;;
  'image inspect')
    if [[ "$*" == *RepoDigests* ]]; then echo ghcr.io/agora-build/${repository}@${SERVICE_DIGEST}
    else echo sha256:${"a".repeat(64)}; fi ;;
  'inspect --format')
    case "$3" in
      *Config.Env*) echo 'DATABASE_URL=postgresql://vox:fixture-password@vox-db:5432/vox' ;;
      '{{.Name}}')
        if [ -f "$VM_LOG.old-name" ]; then cat "$VM_LOG.old-name"; else echo /${name}; fi ;;
      *RestartPolicy*) echo always ;;
      '{{.State.Status}}')
        if [ "$4" = ${PREVIOUS_SERVICE_ID} ]; then echo "\${VM_OLD_STATE:-running}"
        elif [ -f "$VM_LOG.updated-state" ]; then cat "$VM_LOG.updated-state"
        else echo "\${VM_NEW_STATE:-running}"; fi ;;
      *) exit 99 ;;
    esac ;;
  'start ${NEW_SERVICE_ID}')
    touch "$VM_LOG.started"
    [ -z "\${VM_START_FAIL:-}" ] ;;
  'start ${PREVIOUS_SERVICE_ID}') exit 0 ;;
  'update --restart')
    if [ "$4" = ${NEW_SERVICE_ID} ] && [ -n "\${VM_UPDATED_STATE:-}" ]; then
      echo "$VM_UPDATED_STATE" > "$VM_LOG.updated-state"
    fi ;;
  'rename ${PREVIOUS_SERVICE_ID}') echo "/$3" > "$VM_LOG.old-name" ;;
  'exec ${NEW_SERVICE_ID}')
    if [ -n "\${VM_BROKER_EXIT_AFTER_HEALTH:-}" ]; then echo exited > "$VM_LOG.updated-state"; fi
    echo ready ;;
  'run --rm')
    case "\${!#}" in
      --check) [ -z "\${VM_SONDAD_PREFLIGHT_FAIL:-}" ] ;;
      backup)
        printf '18\\n%s\\nVOX_BACKUP_DATABASE=postgresql://vox@vox-db/vox\\nPGPASSWORD=fixture-password\\n' '${"a".repeat(64)}' ;;
      state)
        if [ -e "$VM_LOG.started" ] && [ -n "\${VM_SCHEMA_CHANGED:-}" ]; then echo '${"b".repeat(64)}'
        else echo '${"a".repeat(64)}'; fi ;;
      --file=/dev/null) cat > /dev/null; [ -z "\${VM_VERIFY_FAIL:-}" ] ;;
      *'/api/health') [ -z "\${VM_CORE_UNREACHABLE:-}" ] ;;
      *)
        [[ "$*" = *VOX_BACKUP_IDENTITY* ]] || exit 97
        if [ -z "\${VM_DUMP_FAIL:-}\${VM_DATABASE_MISMATCH:-}" ]; then printf fake-custom-archive; else exit 98; fi ;;
    esac ;;
  *)
    case "$1" in pull|stop|rename|rm) exit 0 ;; *) exit 99 ;; esac ;;
esac
`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "bin", "curl"), '#!/bin/bash\necho "curl $*" >> "$VM_LOG"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "bin", "sleep"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
}

describe("Core deployment and env preflight", () => {
  const coreEnv = [
    "DATABASE_URL=postgresql://vox:fixture-password@vox-db:5432/vox",
    "SESSION_SECRET=fixture-session-secret-for-preflight",
    "INIT_CODE=fixture-init-code",
    "NODE_ENV=production",
    "APP_URL=https://vox.example.test",
    `CREDENTIAL_ENCRYPTION_KEY=${"a".repeat(64)}`,
    "VOX_PLUGINS=credits, shared-agents, organizations, oauth, notifications, payments",
  ].join("\n");

  function writeCoreEnv(contents = coreEnv, mode = 0o600, name = "vox-core.env") {
    const envFile = path.join(dir, name);
    fs.writeFileSync(envFile, contents, { mode });
    return envFile;
  }

  it("creates, starts and checks Core with the default env file", () => {
    mockDeployment("vox-core");
    writeCoreEnv((coreEnv + '\nLITERAL=$(touch "$VM_EXECUTED")').replaceAll("\n", "\r\n"));
    const result = run(["vox"]);
    expect(result.status).toBe(0);
    expect(result.calls).toContain(`--network vox-private --network-alias vox-core --env-file vox-core.env --publish 127.0.0.1:5000:5000 ghcr.io/agora-build/vox@${SERVICE_DIGEST}`);
    expect(result.calls).toContain(`docker start ${NEW_SERVICE_ID}`);
    expect(result.calls).toContain("http://127.0.0.1:5000/api/health");
    expect(result.calls.indexOf("/api/health")).toBeLessThan(result.calls.indexOf(`docker rename ${NEW_SERVICE_ID} vox-core`));
    expect(result.out).toContain("Vox Core is ready at http://127.0.0.1:5000");
    expect(result.calls + result.out).not.toContain("fixture-password");
    expect(fs.existsSync(executed)).toBe(false);
  });

  it("uses the selected env path, network, port and image digest", () => {
    mockDeployment("vox-core");
    const digest = `sha256:${"a".repeat(64)}`;
    const envFile = writeCoreEnv(`${coreEnv}\nPORT=05001\nVOX_CORE_NETWORK=app-db\nVOX_CORE_VERSION=${digest}`, 0o600, "core config.env");
    const result = run(["vox", "--env", envFile]);
    expect(result.status).toBe(0);
    expect(result.calls).toContain(`--network app-db --network-alias vox-core --env-file ${envFile} --publish 127.0.0.1:5001:5001 ghcr.io/agora-build/vox@${digest}`);
    expect(result.calls).toContain("http://127.0.0.1:5001/api/health");
  });

  it.each([
    ["VM_CORE_NETWORK_FAIL", "Check the Docker network vox-private"],
  ])("stops before creating the container when %s is set", (variable, message) => {
    mockDeployment("vox-core");
    writeCoreEnv();
    const result = run(["vox"], { env: { [variable]: "1" } });
    expect(result.status).toBe(1);
    expect(result.out).toContain(message);
    expect(result.calls).not.toMatch(/docker (create|container start|container rm)/);
  });

  it("removes only the new container if Docker cannot start it", () => {
    mockDeployment("vox-core");
    writeCoreEnv();
    const result = run(["vox"], { env: { VM_START_FAIL: "1" } });
    expect(result.status).toBe(1);
    expect(result.out).toContain("could not start vox-core");
    expect(result.calls).toContain(`docker rm -f ${NEW_SERVICE_ID}`);
  });

  it("rejects a network where Docker disables port publishing", () => {
    mockDeployment("vox-core");
    writeCoreEnv();
    const result = run(["vox"], { env: { VM_CORE_PUBLISH_ENABLED: "false" } });
    expect(result.status).toBe(1);
    expect(result.out).toContain("requires a Docker network with loopback port publishing");
    expect(result.calls).not.toContain("docker create");
  });

  it("reports failure if Core stops while the restart policy is set", () => {
    mockDeployment("vox-core");
    writeCoreEnv();
    const result = run(["vox"], { env: { VM_UPDATED_STATE: "exited" } });
    expect(result.status).toBe(1);
    expect(result.out).toContain("vox-core is exited");
    expect(result.out).not.toContain("is ready");
  });

  it.each(["exited", "restarting"])("reports an early startup failure when Core is %s", (state) => {
    mockDeployment("vox-core");
    writeCoreEnv();
    const result = run(["vox"], { env: { VM_NEW_STATE: state } });
    expect(result.status).toBe(1);
    expect(result.out).toContain(`vox-core is ${state}`);
    expect(result.calls).not.toContain("docker update --restart");
  });

  it("verifies a private PostgreSQL backup before stopping and retains the old Core", () => {
    mockDeployment("vox-core");
    writeCoreEnv();
    const result = run(["vox"], { env: { VM_EXISTS: "1" } });
    expect(result.status).toBe(0);
    expect(result.calls.indexOf("--entrypoint pg_restore")).toBeLessThan(result.calls.indexOf(`docker stop ${PREVIOUS_SERVICE_ID}`));
    const archive = path.join(dir, result.out.match(/PostgreSQL backup verified: (.+)/)![1]);
    expect(fs.readFileSync(archive, "utf8")).toBe("fake-custom-archive");
    expect(fs.statSync(archive).mode & 0o777).toBe(0o600);
    expect(result.calls).not.toContain(`docker rm -f ${PREVIOUS_SERVICE_ID}`);
    expect(result.out).toContain("Previous container: vox-core-previous-");
    expect(result.calls + result.out).not.toContain("fixture-password");
  });

  it.each(["VM_CREATE_FAIL", "VM_DUMP_FAIL", "VM_VERIFY_FAIL", "VM_DATABASE_MISMATCH"])("keeps Core running when preflight fails with %s", (failure) => {
    mockDeployment("vox-core");
    writeCoreEnv();
    const result = run(["vox"], { env: { VM_EXISTS: "1", [failure]: "1" } });
    expect(result.status).toBe(1);
    expect(result.calls).not.toContain("docker stop");
  });

  it("leaves a running Core candidate to finish migrations after readiness times out", () => {
    mockDeployment("vox-core");
    writeCoreEnv();
    const timeoutScript = path.join(dir, "immediate-timeout.sh");
    fs.writeFileSync(timeoutScript, ORIGINAL.replace("core_ready 300 prepare_core_backup", "core_ready 0 prepare_core_backup"));
    const result = run(["vox"], { script: timeoutScript, env: { VM_EXISTS: "1" } });
    expect(result.status).toBe(1);
    expect(result.out).toContain("Candidate retained because database migrations may still be running");
    expect(result.calls).not.toContain(`docker rm -f ${NEW_SERVICE_ID}`);
    expect(result.calls).not.toContain(`docker start ${PREVIOUS_SERVICE_ID}`);
    expect(result.out).toContain("PostgreSQL backup:");
  });

  it.each([false, true])("handles a startup failure based on the migration state (changed: %s)", (changed) => {
    mockDeployment("vox-core");
    writeCoreEnv();
    const result = run(["vox"], { env: { VM_EXISTS: "1", VM_NEW_STATE: "exited", ...(changed ? { VM_SCHEMA_CHANGED: "1" } : {}) } });
    expect(result.status).toBe(1);
    expect(result.calls).toContain(`docker rm -f ${NEW_SERVICE_ID}`);
    expect(result.calls.includes(`docker start ${PREVIOUS_SERVICE_ID}`)).toBe(!changed);
    expect(result.out.includes("Restore a compatible database")).toBe(changed);
  });

  it("validates the default file with literal values, CRLF and no final newline", () => {
    writeCoreEnv(`${coreEnv}\nSESSION_LABEL=$(touch "$VM_EXECUTED")`.replaceAll("\n", "\r\n"));
    const result = run(["vox", "check-env"]);
    expect(result.status).toBe(0);
    expect(result.out).toContain("passed preflight");
    expect(result.out).not.toMatch(/fixture-password|fixture-session-secret|fixture-init-code|VM_EXECUTED/);
    expect(result.calls).toBe("");
    expect(fs.existsSync(executed)).toBe(false);
  });

  it("accepts a read-only file with an explicit empty plugin list", () => {
    const envFile = writeCoreEnv(coreEnv.replace(/VOX_PLUGINS=.*/, "VOX_PLUGINS="), 0o400, "core config.env");
    const result = run(["vox", "check-env", "--env", envFile]);
    expect(result.status).toBe(0);
    expect(result.calls).toBe("");
  });

  it("rejects --force for the read-only check", () => {
    const result = run(["vox", "check-env", "--force"]);
    expect(result.status).toBe(2);
    expect(result.out).toContain("--force is only supported by vox_agent");
    expect(result.calls).toBe("");
  });

  it.each([
    ["http://core-a:5000", 0],
    ["http://[::1]:5000", 0],
    ["https://core-a.internal", 0],
    ["http://172.31.4.5:5000", 0],
    ["http://core-a:0", 1],
    ["http://172.32.4.5:5000", 1],
    ["https://public.example.test", 1],
  ])("validates the replica origin %s", (origin, status) => {
    writeCoreEnv(`${coreEnv}\nVOX_CORE_INTERNAL_URL=${origin}\nVOX_CORE_ROUTING_SECRET=${"a".repeat(32)}\n`);
    const result = run(["vox", "check-env"]);
    expect(result.status).toBe(status);
    if (status === 1) expect(result.out).toContain("private HTTP(S) origin");
    expect(result.calls).toBe("");
  });

  it("reports missing settings even when exported by the host", () => {
    writeCoreEnv("NODE_ENV=production");
    const result = run(["vox", "check-env"], { env: { SESSION_SECRET: "inherited-secret" } });
    expect(result.status).toBe(1);
    expect(result.out).toContain("Missing Core settings: DATABASE_URL SESSION_SECRET INIT_CODE APP_URL CREDENTIAL_ENCRYPTION_KEY VOX_PLUGINS");
    expect(result.out).not.toContain("inherited-secret");
    expect(result.calls).toBe("");
  });

  it("rejects group-readable files and leaves permissions as set", () => {
    const envFile = writeCoreEnv(coreEnv, 0o640);
    fs.chmodSync(envFile, 0o640);
    const result = run(["vox", "check-env"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("chmod 600");
    expect(fs.statSync(envFile).mode & 0o777).toBe(0o640);
    expect(result.calls).toBe("");
  });

  it.each([
    ['touch "$VM_EXECUTED"', "must use KEY=value"],
    ["export NODE_ENV=production", "must use KEY=value"],
    ["SESSION_SECRET=another-value", "Duplicate Core setting SESSION_SECRET"],
    ["PORT=65536", "PORT must be an integer"],
    ["VOX_CORE_VERSION=other/repo:latest", "VOX_CORE_VERSION must be"],
    ["VOX_CORE_NETWORK=two words", "VOX_CORE_NETWORK must be"],
    ["S3_BUCKET=vox-artifacts", "S3_ENDPOINT S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY"],
    ["VOX_CORE_INTERNAL_URL=http://core-a:5000", "Missing Core settings: VOX_CORE_ROUTING_SECRET"],
  ])("rejects an invalid assignment or configuration (%s)", (line, message) => {
    writeCoreEnv(`${coreEnv}\n${line}\n`);
    const result = run(["vox", "check-env"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain(message);
    expect(result.out).not.toContain("another-value");
    expect(result.calls).toBe("");
    expect(fs.existsSync(executed)).toBe(false);
  });

  it.each([
    ["DATABASE_URL", "mysql://secret-value@db/vox", "PostgreSQL connection URI"],
    ["DATABASE_URL", "postgresql://vox:<VOX_DB_PASSWORD>@vox-db:5432/vox", "PostgreSQL connection URI"],
    ["SESSION_SECRET", "secret-value", "at least 32 characters"],
    ["INIT_CODE", "secret-value", "at least 16 characters"],
    ["NODE_ENV", "development", "must be production"],
    ["APP_URL", "https://vox.example.test/console", "the public HTTPS origin"],
    ["APP_URL", "https://vox.example.test:65536", "the public HTTPS origin"],
    ["APP_URL", "https://vox.example.test:0", "the public HTTPS origin"],
    ["APP_URL", "http://vox.example.test", "the public HTTPS origin"],
    ["CREDENTIAL_ENCRYPTION_KEY", "secret-value", "64 hexadecimal characters"],
    ["VOX_PLUGINS", "payments", "require credits"],
    ["VOX_PLUGINS", "secret-value", "unknown plugin ID"],
  ])("rejects an invalid %s value without echoing it", (key, value, message) => {
    writeCoreEnv(coreEnv.replace(new RegExp(`^${key}=.*$`, "m"), `${key}=${value}`));
    const result = run(["vox", "check-env"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain(message);
    expect(result.out).not.toContain("secret-value");
    expect(result.calls).toBe("");
  });
});

describe("naturalness scorer deployment", () => {
  const token = "fixture-scorer-secret";
  const writeEnv = (contents: string, mode = 0o600) =>
    fs.writeFileSync(path.join(dir, "vox-eval-sondad.env"), contents, { mode });

  it("checks both services before cutover and starts the pinned scorer on the host network", () => {
    mockDeployment("vox-eval-sondad");
    writeEnv(`VOX_SONDAD_TOKEN=${token}\nLITERAL=$(touch "$VM_EXECUTED")\n`);
    const result = run(["vox_eval_sondad"], { env: { VOX_SONDAD_TOKEN: "inherited-secret" } });
    expect(result.status).toBe(0);
    const image = `ghcr.io/agora-build/vox-eval-sondad@${SERVICE_DIGEST}`;
    expect(result.calls).toContain(`docker run --rm --pull=never --network host --env-file vox-eval-sondad.env ${image} --check`);
    expect(result.calls).toContain(`--network host --env-file vox-eval-sondad.env ${image}`);
    expect(result.calls.indexOf(" --check")).toBeLessThan(result.calls.indexOf("docker create"));
    expect(result.calls.indexOf(`docker exec ${NEW_SERVICE_ID} node /app/sondad.mjs --check`))
      .toBeLessThan(result.calls.indexOf(`docker rename ${NEW_SERVICE_ID} vox-eval-sondad`));
    expect(result.calls + result.out).not.toContain(token);
    expect(result.childEnvs.flatMap((child) => child.environment).some((item) => item.startsWith("VOX_SONDAD_TOKEN="))).toBe(false);
    expect(fs.existsSync(executed)).toBe(false);
  });

  it("decides cutover by the worker's --check, never by the image's Docker HEALTHCHECK status", () => {
    // The image's HEALTHCHECK reads unhealthy while Sonda is unavailable or
    // busy; --check accepts a busy Sonda, so a deploy then must not be rolled
    // back. The mock docker refuses any inspect format it doesn't know.
    mockDeployment("vox-eval-sondad");
    writeEnv(`VOX_SONDAD_TOKEN=${token}\n`);
    const result = run(["vox_eval_sondad"], { env: { VM_EXISTS: "1" } });
    expect(result.status).toBe(0);
    expect(result.calls).toContain(`docker exec ${NEW_SERVICE_ID} node /app/sondad.mjs --check`);
    expect(result.calls).not.toMatch(/Health|--health/);
  });

  it("selects a private network and image digest from an alternate env file", () => {
    mockDeployment("vox-eval-sondad");
    const digest = `sha256:${"a".repeat(64)}`;
    const file = path.join(dir, "scorer config.env");
    fs.writeFileSync(file, `VOX_SONDAD_TOKEN=${token}\nVOX_SONDAD_NETWORK=private-sonda\nVOX_SONDAD_VERSION=${digest}\n`
      + `SONDA_VERSION=ghcr.io/agora-build/sonda@${digest}\n`, { mode: 0o600 });
    const result = run(["vox_eval_sondad", "--env", file]);
    expect(result.status).toBe(0);
    expect(result.calls).toContain(`--network private-sonda --env-file ${file} ghcr.io/agora-build/vox-eval-sondad@${digest}`);
  });

  it("warns, without failing, when SONDA_VERSION is not set", () => {
    const warning = "WARNING: SONDA_VERSION is not set in vox-eval-sondad.env; scores won't record which Sonda produced them.";
    mockDeployment("vox-eval-sondad");
    writeEnv(`VOX_SONDAD_TOKEN=${token}\n`);
    const unset = run(["vox_eval_sondad"]);
    expect(unset.status).toBe(0);
    expect(unset.out).toContain(warning);
    expect(unset.calls).toContain("node /app/sondad.mjs --check");
    mockDeployment("vox-eval-sondad");
    writeEnv(`VOX_SONDAD_TOKEN=${token}\nSONDA_VERSION=ghcr.io/agora-build/sonda:v3.1.0-cuda\n`);
    const set = run(["vox_eval_sondad"]);
    expect(set.status).toBe(0);
    expect(set.out).not.toContain("SONDA_VERSION is not set");
  });

  it("rejects a SONDA_VERSION that is not an image reference or version before accessing Docker", () => {
    writeEnv(`VOX_SONDAD_TOKEN=${token}\nSONDA_VERSION=latest cuda\n`);
    const result = run(["vox_eval_sondad"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("SONDA_VERSION must be an image reference, tag or version");
    expect(result.calls).toBe("");
  });

  it("rejects a group-readable scorer env file before accessing Docker", () => {
    writeEnv(`VOX_SONDAD_TOKEN=${token}\n`, 0o640);
    const result = run(["vox_eval_sondad"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("Use 0600 or 0400");
    expect(result.calls).toBe("");
  });

  it("leaves the running scorer in service when the replacement fails preflight", () => {
    mockDeployment("vox-eval-sondad");
    writeEnv(`VOX_SONDAD_TOKEN=${token}\n`);
    const result = run(["vox_eval_sondad"], { env: { VM_EXISTS: "1", VM_SONDAD_PREFLIGHT_FAIL: "1" } });
    expect(result.status).toBe(1);
    expect(result.out).toContain("Scorer preflight failed");
    expect(result.calls).not.toMatch(/docker (create|stop|rename)/);
  });

  it("restores the previous scorer when the replacement exits at startup", () => {
    mockDeployment("vox-eval-sondad");
    writeEnv(`VOX_SONDAD_TOKEN=${token}\n`);
    const result = run(["vox_eval_sondad"], { env: { VM_EXISTS: "1", VM_NEW_STATE: "exited" } });
    expect(result.status).toBe(1);
    expect(result.calls).toContain(`docker rm -f ${NEW_SERVICE_ID}`);
    expect(result.calls).toContain(`docker update --restart always ${PREVIOUS_SERVICE_ID}`);
    expect(result.calls).toContain(`docker start ${PREVIOUS_SERVICE_ID}`);
  });
});

describe("broker deployment", () => {
  function writeBrokerEnv(name: string, contents: string, mode = 0o600) {
    const envFile = path.join(dir, name);
    fs.writeFileSync(envFile, contents, { mode });
    return envFile;
  }

  it.each([["auth-session", 8200], ["rest", 8300]])("installs %s privately with the default configuration", (type, port) => {
    const name = `vox-${type}-broker`;
    mockDeployment(name);
    writeBrokerEnv(`${name}.env`, 'BROKER_REG_TOKEN=fixture-broker-token\nLITERAL=$(touch "$VM_EXECUTED")\n');
    const result = run(["broker", type]);
    expect(result.status).toBe(0);
    expect(result.calls).toContain(`--network vox-private --network-alias ${name} --env-file ${name}.env --env VOX_CORE_URL=http://vox-core:5000 --env BROKER_ADVERTISE_URL=http://${name}:${port} --env BROKER_PORT=${port} ghcr.io/agora-build/${name}@${SERVICE_DIGEST}`);
    expect(result.calls).not.toContain("--publish");
    expect(result.calls).toContain(`docker update --restart unless-stopped ${NEW_SERVICE_ID}`);
    expect(result.out).toContain("Confirm registration and From Core reachability");
    expect(result.calls + result.out).not.toContain("fixture-broker-token");
    expect(fs.existsSync(executed)).toBe(false);
  });

  it("uses a selected env file and supports explicit broker routing and image pins", () => {
    mockDeployment("vox-rest-broker");
    const digest = `sha256:${"b".repeat(64)}`;
    const envFile = writeBrokerEnv("rest broker.env", [
      "BROKER_REG_TOKEN=fixture-broker-token", "VOX_BROKER_NETWORK=site-network",
      "VOX_CORE_URL=https://core.example.test/", "BROKER_ADVERTISE_URL=http://broker.internal:9000/",
      "BROKER_PORT=9000", `VOX_BROKER_VERSION=${digest}`,
    ].join("\n"));
    const result = run(["broker", "rest", "--env", envFile]);
    expect(result.status).toBe(0);
    expect(result.calls).toContain(`--network site-network --network-alias vox-rest-broker --env-file ${envFile} --env VOX_CORE_URL=https://core.example.test --env BROKER_ADVERTISE_URL=http://broker.internal:9000 --env BROKER_PORT=9000 ghcr.io/agora-build/vox-rest-broker@${digest}`);
  });

  it.each([
    ["BROKER_REG_TOKEN=", 0o600, "Set BROKER_REG_TOKEN"],
    ['BROKER_REG_TOKEN="secret-value"', 0o600, "unquoted token"],
    ["BROKER_REG_TOKEN=secret-value", 0o644, "chmod 600"],
    ["BROKER_REG_TOKEN=secret-value\nVOX_CORE_URL=https://user:password@core.example.test", 0o600, "VOX_CORE_URL must be"],
    ["BROKER_REG_TOKEN=secret-value\nVOX_CORE_URL=http://core.example.test", 0o600, "requires HTTPS"],
    ["BROKER_REG_TOKEN=secret-value\nVOX_CORE_URL=http://core", 0o600, "requires HTTPS"],
    ["BROKER_REG_TOKEN=secret-value\nVOX_CORE_URL=http://localhost:5000", 0o600, "must reach Core"],
    ["BROKER_REG_TOKEN=secret-value\nBROKER_ADVERTISE_URL=https://broker.internal", 0o600, "private HTTP origin"],
    ["BROKER_REG_TOKEN=secret-value\nBROKER_ADVERTISE_URL=http://broker.example.test", 0o600, "private HTTP origin"],
    ["BROKER_REG_TOKEN=secret-value\nBROKER_ADVERTISE_URL=http://127.0.0.1:8300", 0o600, "private HTTP origin"],
  ])("rejects invalid broker configuration before Docker", (contents, mode, message) => {
    const envFile = writeBrokerEnv("vox-rest-broker.env", contents, mode);
    fs.chmodSync(envFile, mode);
    const result = run(["broker", "rest"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain(message);
    expect(result.out).not.toContain("secret-value");
    expect(result.calls).toBe("");
  });

  it.each([
    [{ VM_EXISTS: "1", VM_WRONG_IMAGE: "1" }, "belongs to another image"],
    [{ VM_BROKER_DRIVER: "host" }, "require a Docker bridge or overlay"],
    [{ VM_BROKER_DRIVER: "macvlan" }, "require a Docker bridge or overlay"],
    [{ VM_BROKER_MISSING_CORE: "1" }, "Attach vox-core to vox-private"],
  ])("refuses an occupied name or an unsuitable network before creation", (env, message) => {
    mockDeployment("vox-rest-broker");
    writeBrokerEnv("vox-rest-broker.env", "BROKER_REG_TOKEN=fixture-broker-token\n");
    const result = run(["broker", "rest"], { env });
    expect(result.status).toBe(1);
    expect(result.out).toContain(message);
    expect(result.calls).not.toContain("docker create");
  });

  it("keeps the old broker running if Core is unreachable before cutover", () => {
    mockDeployment("vox-rest-broker");
    writeBrokerEnv("vox-rest-broker.env", "BROKER_REG_TOKEN=fixture-broker-token\n");
    const result = run(["broker", "rest"], { env: { VM_EXISTS: "1", VM_CORE_UNREACHABLE: "1" } });
    expect(result.status).toBe(1);
    expect(result.calls).not.toContain("docker stop");
    expect(result.out).toContain("Core is unreachable");
  });

  it("rolls back a broker when the replacement cannot start", () => {
    mockDeployment("vox-rest-broker");
    writeBrokerEnv("vox-rest-broker.env", "BROKER_REG_TOKEN=fixture-broker-token\n");
    const result = run(["broker", "rest"], { env: { VM_EXISTS: "1", VM_START_FAIL: "1" } });
    expect(result.status).toBe(1);
    expect(result.calls).toContain(`docker start ${PREVIOUS_SERVICE_ID}`);
    expect(result.calls).toContain(`docker update --restart always ${PREVIOUS_SERVICE_ID}`);
  });

  it("cleans up only its own container after Docker rejects start", () => {
    mockDeployment("vox-rest-broker");
    writeBrokerEnv("vox-rest-broker.env", "BROKER_REG_TOKEN=fixture-broker-token\n");
    const result = run(["broker", "rest"], { env: { VM_START_FAIL: "1" } });
    expect(result.status).toBe(1);
    expect(result.calls).toContain(`docker rm -f ${NEW_SERVICE_ID}`);
  });

  it("reports a broker exit after the listener answers without enabling restarts", () => {
    mockDeployment("vox-rest-broker");
    writeBrokerEnv("vox-rest-broker.env", "BROKER_REG_TOKEN=fixture-broker-token\n");
    const result = run(["broker", "rest"], { env: { VM_BROKER_EXIT_AFTER_HEALTH: "1" } });
    expect(result.status).toBe(1);
    expect(result.out).not.toContain("is ready");
    expect(result.calls).not.toContain(`docker rename ${NEW_SERVICE_ID} vox-rest-broker`);
  });
});

describe("management command dispatch", () => {
  it("ships only the standalone manager, without a compatibility launcher", () => {
    expect(fs.existsSync(SCRIPT)).toBe(true);
    expect(fs.existsSync(path.resolve(__dirname, "../scripts/vox-upgrade.sh"))).toBe(false);
  });

  it.each([
    ["--help"], ["-h"], ["help"], ["vox_agent", "--help"], ["vox_agent", "-h"],
  ].map((args) => ({ args })))("$args documents all commands without reading vox-agent.env or calling external services", ({ args }) => {
    const result = run(args);
    expect(result.status).toBe(0);
    expect(result.out).toContain("vox_agent");
    expect(result.out).not.toContain("--version");
    expect(result.out).toContain("EVAL_VERSION");
    expect(result.out).toContain("CLASH_VERSION");
    expect(result.out).toContain("--env");
    expect(result.out).toContain("--force");
    expect(result.out).toContain("may interrupt evals");
    expect(result.out).toContain("load vox-agent.env from the current working directory");
    expect(result.out).toContain("self");
    expect(result.out).toContain("vox check-env");
    expect(result.out.match(/Manual download/g)).toHaveLength(1);
    expect(result.out).toContain("Manual container rollback");
    expect(result.out).toContain("Manual PostgreSQL restore");
    expect(result.out).toContain("vox-postgres.sh restore vox-db vox_restore");
    expect(result.out).toContain("vox --env vox-core-recovery.env");
    expect(result.out).toContain("curl -fsSL --proto '=https' --proto-redir '=https'");
    expect(result.out).toContain("-o vox-manager.sh");
    expect(result.out).toContain(DOWNLOAD_URL);
    expect(result.out).toContain("chmod +x vox-manager.sh");
    expect(result.calls).toBe("");
    expect(fs.existsSync(executed)).toBe(false);
  });

  it("vox requires its own env file before reading vox-agent.env, downloading or checking Docker", () => {
    fs.writeFileSync(path.join(dir, "vox"), 'touch "$VM_EXECUTED"\n');
    const result = run(["vox"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("Core env file must be a readable regular file: vox-core.env");
    expect(result.calls).toBe("");
    expect(fs.existsSync(executed)).toBe(false);
  });

  it.each([
    ["unknown"], ["self", "extra"], ["vox_agent", "a", "b"],
    ["self", "--force"], ["--force", "--force"], ["vox_agent", "--force=true"],
    ["vox_agent", "--start-stopped"],
  ])("invalid arguments %j have no side effects", (...args) => {
    const result = run(args);
    expect(result.status).toBe(2);
    expect(result.out).toContain("Usage:");
    expect(result.out).not.toContain("Manual download");
    expect(result.calls).toBe("");
    expect(fs.existsSync(executed)).toBe(false);
  });

  it.each([
    ["--version"], ["--version="], ["--version", ""], ["--version", "-latest"],
    ["--version", "repo/image:tag"], ["--version", "sha256:short"],
    ["--version", "a".repeat(129)], ["--version", "x y"], ["--version", "$(touch injected)"],
    ["--version", "old", "--version", "new"], ["--unknown"], ["self", "--version", "old"],
    ["--version", "latest"], ["--version=c64ff76"], ["--version", `sha256:${"a".repeat(64)}`],
  ])("removed CLI version and unknown arguments %j are rejected before reading vox-agent.env or calling Docker", (...args) => {
    const result = run(args[0] === "self" ? args : ["vox_agent", ...args]);
    expect(result.status).toBe(2);
    expect(result.out).toContain("Usage:");
    expect(result.out).not.toContain("Manual download");
    expect(result.calls).toBe("");
    expect(fs.existsSync(executed)).toBe(false);
  });

  it.each(INVALID_ENV_ARGS)("invalid env arguments %j are rejected before reading vox-agent.env or calling Docker", (...args) => {
    const result = run(["vox_agent", ...args]);
    expect(result.status).toBe(2);
    expect(result.out).toContain("Usage:");
    expect(result.out).not.toContain("Manual download");
    expect(result.calls).toBe("");
    expect(fs.existsSync(executed)).toBe(false);
  });

  it("reports a missing explicit env file rather than falling back to vox-agent.env", () => {
    const result = run(["vox_agent", "--env", "/missing/agent.env"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("env file not found: /missing/agent.env");
    expect(result.out).toContain("Sample vox-agent.env");
    expect(result.out).toContain("EVAL_TOKEN=your-eval-agent-token");
    expect(result.out).toContain("CLASH_TOKEN=your-clash-runner-token");
    expect(result.calls).toBe("");
    expect(fs.existsSync(executed)).toBe(false);
  });

  it("an env file without tokens is a successful no-op before Docker", () => {
    const envFile = path.join(dir, "empty.env");
    fs.writeFileSync(envFile, "");
    const result = run(["vox_agent", "--env", envFile]);
    expect(result.status).toBe(0);
    expect(result.out).toContain("No EVAL_TOKEN or CLASH_TOKEN");
    expect(result.out).toContain("Sample vox-agent.env");
    expect(result.calls).toBe("");
  });

  it("loads vox-agent.env from the current directory even when .env and a PATH entry exist", () => {
    fs.writeFileSync(path.join(dir, "vox-agent.env"), "");
    fs.writeFileSync(path.join(dir, ".env"), 'touch "$VM_EXECUTED"\nexit 99\n');
    fs.writeFileSync(path.join(dir, "bin", "vox-agent.env"), 'touch "$VM_EXECUTED"\nexit 99\n');
    const result = run([]);
    expect(result.status).toBe(0);
    expect(result.out).toContain("No EVAL_TOKEN or CLASH_TOKEN");
    expect(result.calls).toBe("");
    expect(fs.existsSync(executed)).toBe(false);
  });

  it.each([[], ["vox_agent"]].map((args) => ({ args })))("a missing vox-agent.env for $args prints a sample even when .env exists", ({ args }) => {
    fs.unlinkSync(path.join(dir, "vox-agent.env"));
    fs.writeFileSync(path.join(dir, ".env"), 'touch "$VM_EXECUTED"\nexit 99\n');
    const result = run(args);
    expect(result.status).toBe(1);
    expect(result.out).toContain("env file not found: vox-agent.env");
    expect(result.out).toContain("move them to vox-agent.env or pass --env .env");
    expect(result.out).toContain("Sample vox-agent.env");
    expect(result.out).toContain("EVAL_TOKEN=your-eval-agent-token");
    expect(result.out).toContain("CLASH_TOKEN=your-clash-runner-token");
    expect(fs.existsSync(path.join(dir, "vox-agent.env"))).toBe(false);
    expect(fs.existsSync(executed)).toBe(false);
    expect(result.calls).toBe("");
  });

  it("reports a missing positional vox-agent.env as an env file error", () => {
    fs.unlinkSync(path.join(dir, "vox-agent.env"));
    const result = run(["vox-agent.env"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("env file not found: vox-agent.env");
    expect(result.out).toContain("Sample vox-agent.env");
    expect(result.calls).toBe("");
  });

  it.each([
    "EVAL_TOKEN='secret-not-for-output\n",
    "EVAL_TOKEN = secret-not-for-output\nCLASH_TOKEN=crtest\n",
    "EVAL_TOKEN=${MISSING_TOKEN:?secret-not-for-output}\n",
    "EVAL_TOKEN=evtest\nprintf secret-not-for-output\nfalse\n",
  ])("invalid env syntax or failed loading prints a safe sample before Docker (%j)", (contents) => {
    const envFile = path.join(dir, "invalid.env");
    fs.writeFileSync(envFile, contents);
    const result = run(["--env", envFile]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("Sample vox-agent.env");
    expect(result.out).toContain("EVAL_TOKEN=your-eval-agent-token");
    expect(result.out).toContain("CLASH_TOKEN=your-clash-runner-token");
    expect(result.out).not.toContain("secret-not-for-output");
    expect(result.calls).toBe("");
  });

  it.each([
    "VOX_INSTANCE_DISABLED=invalid", "RESTART_POLICY=invalid", "HEALTH_PORT=invalid",
  ])("invalid configuration %s prints a sample without exposing the token", (setting) => {
    const envFile = path.join(dir, "invalid-setting.env");
    fs.writeFileSync(envFile, `EVAL_TOKEN=secret-not-for-output\n${setting}\n`);
    const result = run(["--env", envFile]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("Sample vox-agent.env");
    expect(result.out).not.toContain("secret-not-for-output");
    expect(result.calls).toBe("");
  });
});

describe("atomic self-update", () => {
  it("does not pass inherited tokens to the downloader or validation subprocess", () => {
    const result = run(["self"], { env: {
      EVAL_TOKEN: "private-eval-token", CLASH_TOKEN: "private-clash-token",
      AGENT_TOKEN: "private-legacy-agent-token", RUNNER_TOKEN: "private-legacy-runner-token",
      SHELLOPTS: "allexport",
    } });
    expect(result.status).toBe(0);
    expect(new Set(result.childEnvs.map((entry) => entry.command))).toEqual(new Set(["curl", "bash"]));
    for (const child of result.childEnvs) {
      expect(child.environment.filter((entry) => /^(EVAL_TOKEN|CLASH_TOKEN|AGENT_TOKEN|RUNNER_TOKEN)=/.test(entry)), child.command).toEqual([]);
    }
    expect(result.out).toContain("Updated script:");
    expect(result.calls).not.toContain("docker");
    expect(fs.existsSync(executed)).toBe(false);
    expectNoTemporaryFiles();
  });

  it("self remains available while container management is disabled", () => {
    const result = run(["self"], { env: { VOX_INSTANCE_DISABLED: "true" } });
    expect(result.status).toBe(0);
    expect(result.out).toContain("Updated script:");
    expect(result.calls).not.toContain("docker");
    expect(fs.existsSync(executed)).toBe(false);
  });

  it.each([false, true])("prints manual download/save instructions before the update without executing them (download fails: %s)", (downloadFails) => {
    const result = run(["self"], { env: downloadFails ? { VM_DOWNLOAD_FAIL: "1" } : {} });
    expect(result.status).toBe(downloadFails ? 1 : 0);
    expect(result.out.match(/Manual download/g)).toHaveLength(1);
    expect(result.out).toContain("Manual download (saves vox-manager.sh in the current directory):");
    expect(result.out).toContain("curl -fsSL --proto '=https' --proto-redir '=https'");
    expect(result.out).toContain("-o vox-manager.sh");
    expect(result.out).toContain(DOWNLOAD_URL);
    expect(result.out).toContain("chmod +x vox-manager.sh");
    expect(result.out.indexOf("Manual download")).toBeLessThan(result.out.indexOf("Downloading the latest"));
    expect(result.calls.trim().split("\n")).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, "vox-manager.sh"))).toBe(false);
  });

  it("replaces only the installed script, preserving permissions, without vox-agent.env, Docker or executing the download", () => {
    const result = run(["self"]);
    expect(result.status).toBe(0);
    expect(result.out).toContain("Updated script:");
    expect(fs.readFileSync(installed, "utf8")).toBe(UPDATED);
    expect(fs.statSync(installed).mode & 0o777).toBe(0o750);
    expect(result.calls).toContain(DOWNLOAD_URL);
    expect(result.calls).toContain("--proto =https --proto-redir =https");
    expect(result.calls).not.toContain("docker");
    expect(fs.existsSync(executed)).toBe(false);
    expectNoTemporaryFiles();
  });

  it("works with no env file at all", () => {
    fs.unlinkSync(path.join(dir, "vox-agent.env"));
    expect(run(["self"]).status).toBe(0);
    expect(fs.readFileSync(installed, "utf8")).toBe(UPDATED);
  });

  it("preserves non-executable permissions when invoked explicitly with bash", () => {
    fs.chmodSync(installed, 0o640);
    expect(run(["self"]).status).toBe(0);
    expect(fs.statSync(installed).mode & 0o777).toBe(0o640);
  });

  it("updates the invoked file even if it has a different local name", () => {
    const renamed = path.join(path.dirname(installed), "my-vox.sh");
    fs.renameSync(installed, renamed);
    expect(run(["self"], { script: renamed }).status).toBe(0);
    expect(fs.readFileSync(renamed, "utf8")).toBe(UPDATED);
    expect(fs.existsSync(installed)).toBe(false);
    expectNoTemporaryFiles();
  });

  it("an identical download leaves the installed inode untouched", () => {
    fs.writeFileSync(fixture, ORIGINAL);
    const inode = fs.statSync(installed).ino;
    const result = run(["self"]);
    expect(result.status).toBe(0);
    expect(result.out).toContain("Already running the latest script");
    expect(fs.statSync(installed).ino).toBe(inode);
    expectNoTemporaryFiles();
  });

  it("download failure preserves the installed file even after a partial response", () => {
    const result = run(["self"], { env: { VM_DOWNLOAD_FAIL: "1" } });
    expect(result.status).toBe(1);
    expect(result.out).toContain("installed script is unchanged");
    expect(fs.readFileSync(installed, "utf8")).toBe(ORIGINAL);
    expectNoTemporaryFiles();
  });

  it("interruption cleans the staging file and preserves the installed script", () => {
    const result = run(["self"], { env: { VM_DOWNLOAD_TERM: "1" } });
    expect(result.status).toBe(143);
    expect(fs.readFileSync(installed, "utf8")).toBe(ORIGINAL);
    expectNoTemporaryFiles();
  });

  it.skipIf(process.getuid?.() === 0)("refuses to replace a read-only script", () => {
    fs.chmodSync(installed, 0o440);
    const result = run(["self"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("writable script file and directory");
    expect(result.calls).toBe("");
    expect(fs.readFileSync(installed, "utf8")).toBe(ORIGINAL);
  });

  it.skipIf(process.getuid?.() === 0)("checks directory writability before attempting a download", () => {
    fs.chmodSync(path.dirname(installed), 0o550);
    try {
      const result = run(["self"]);
      expect(result.status).toBe(1);
      expect(result.out).toContain("writable script file and directory");
      expect(result.calls).toBe("");
    } finally {
      fs.chmodSync(path.dirname(installed), 0o750);
    }
  });

  it.each([
    "",
    "<html>Service unavailable</html>\n",
    "#!/usr/bin/env bash\necho wrong-script\n",
    "#!/usr/bin/env bash\n# vox-manager-script: 1\nif then\n",
  ])("rejects invalid download %j without changing the installed script", (content) => {
    fs.writeFileSync(fixture, content);
    const result = run(["self"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("not a valid Vox management script");
    expect(fs.readFileSync(installed, "utf8")).toBe(ORIGINAL);
    expectNoTemporaryFiles();
  });

  it("refuses to overwrite a symlink", () => {
    const link = path.join(dir, "manager-link.sh");
    fs.symlinkSync(installed, link);
    const result = run(["self"], { script: link });
    expect(result.status).toBe(1);
    expect(result.out).toContain("symlink");
    expect(result.calls).toBe("");
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(installed, "utf8")).toBe(ORIGINAL);
  });
});

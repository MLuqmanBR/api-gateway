import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, readFileSync, writeFileSync, existsSync, unlinkSync, openSync, statSync, renameSync, readlinkSync, realpathSync, writeSync, readSync, closeSync, mkdirSync, rmdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import net from 'node:net';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const INSTANCES_FILE = join(ROOT, '.api-gateway.instances');
const LOG_FILE = join(ROOT, 'server.log');

// Log rotation: cap the active log at 50 MiB; keep at most 3 archived copies.
// Worst-case footprint is therefore ~150 MiB. Rotation happens between
// sessions (i.e. on `api start`, before opening the write fd) so we never
// rename a file that the running server is still appending to.
const LOG_MAX_BYTES = 50 * 1024 * 1024;
const LOG_ARCHIVES = 3;
const LOG_ARCHIVE_FMT = (i) => join(ROOT, `server.log.${i}`);

function rotateLogIfNeeded() {
  // One-shot rescue: if any prior archive is far above the cap, drop it
  // outright. This handles the legacy 11 GB server.log case after this
  // rotation policy was added; once everything is at ≤ LOG_MAX_BYTES, this
  // path is dead code.
  for (const path of [LOG_FILE, ...Array.from({ length: LOG_ARCHIVES }, (_, i) => LOG_ARCHIVE_FMT(i + 1))]) {
    let size;
    try { size = statSync(path).size; } catch { continue; }
    if (size > 4 * LOG_MAX_BYTES) {
      try { unlinkSync(path); } catch {}
    }
  }

  let size;
  try { size = statSync(LOG_FILE).size; }
  catch { return; }
  if (size < LOG_MAX_BYTES) return;
  // Drop the oldest archive, shift the rest down, then move active → .1.
  try { unlinkSync(LOG_ARCHIVE_FMT(LOG_ARCHIVES)); } catch {}
  for (let i = LOG_ARCHIVES - 1; i >= 1; i--) {
    try { renameSync(LOG_ARCHIVE_FMT(i), LOG_ARCHIVE_FMT(i + 1)); }
    catch {}
  }
  try { renameSync(LOG_FILE, LOG_ARCHIVE_FMT(1)); }
  catch {}
}


function usage() {
  const port = readPort();
  console.log(`
API-Gateway CLI

  api start [--port <number>]   Start the server (uses .env PORT by default)
  api stop [--port <number>]    Stop a specific instance, or the only one
  api stop --all                Stop all running instances
  api restart [--port <number>] Stop then start on a port (default .env PORT)
  api status                    Show running instances
  api list                      List all instances across ports
  api enable                    Start at boot and start it now
  api disable [--now]           Stop starting at boot (--now also stops it)
  api build                     Build the project
  api logs                      Tail the server log
  api help                      Show this help

When the systemd user unit (${SYSTEMD_UNIT}) is installed, these commands
drive it through \`systemctl --user\`, so the gateway keeps restarting on crash
and coming back after a reboot. That unit is the supported way to run it.

After start, the server runs in the background. Access the dashboard
at http://localhost:${port} and the API at http://localhost:${port}/v1.
`);
}

// Registry shape: port → PID for CLI-managed instances. The systemd entry is
// never persisted here; allInstances() normalizes both into {pid, manager}.
function readInstances(): Record<string, number> {
  try { return JSON.parse(readFileSync(INSTANCES_FILE, 'utf8')); } catch { return {}; }
}

// Registry writes are atomic (tmp file + rename — a concurrent `api status`
// never sees a torn read) and serialized through a mkdir lock so two CLI
// processes can't clobber each other's entries (lost update). A lock older
// than REGISTRY_STALE_MS is assumed abandoned (crashed CLI) and taken over.
const REGISTRY_LOCK = INSTANCES_FILE + '.lock';
const REGISTRY_TMP = INSTANCES_FILE + '.tmp';
const REGISTRY_STALE_MS = 5000;

function writeInstancesAtomic(inst: Record<string, number>) {
  writeFileSync(REGISTRY_TMP, JSON.stringify(inst, null, 2));
  renameSync(REGISTRY_TMP, INSTANCES_FILE);
}

function withRegistryLock<T>(fn: () => T): T {
  const deadline = Date.now() + REGISTRY_STALE_MS + 1000;
  for (;;) {
    try { mkdirSync(REGISTRY_LOCK); break; }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let stale = false;
      try { stale = Date.now() - statSync(REGISTRY_LOCK).mtimeMs > REGISTRY_STALE_MS; }
      catch { continue; } // lock vanished between mkdir and stat — retry
      if (stale || Date.now() > deadline) {
        try { rmdirSync(REGISTRY_LOCK); } catch {}
        continue;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); // sync sleep
    }
  }
  try { return fn(); } finally { try { rmdirSync(REGISTRY_LOCK); } catch {} }
}

// Read-modify-write under the registry lock. The mutator sees a FRESH read
// (not a stale snapshot taken before a wait), the write is skipped when
// nothing changed, and an empty registry removes the file entirely.
function updateInstances(mutate: (inst: Record<string, number>) => void): Record<string, number> {
  return withRegistryLock(() => {
    const inst = readInstances();
    const before = JSON.stringify(inst);
    mutate(inst);
    if (JSON.stringify(inst) !== before) {
      if (Object.keys(inst).length === 0) { try { unlinkSync(INSTANCES_FILE); } catch {} }
      else writeInstancesAtomic(inst);
    }
    return inst;
  });
}

function readPort(dir = ROOT) {
  try {
    const env = readFileSync(join(dir, '.env'), 'utf8');
    const m = env.match(/^PORT=(\d+)/m);
    return m ? parseInt(m[1], 10) : 3001;
  } catch { return 3001; }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the PID exists but we may not signal it (different user,
    // hardened sandbox). Treat as running — cleaning the registry entry
    // would orphan a live server we simply can't see. Only ESRCH proves
    // the PID is gone.
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return true;
    return false;
  }
}

// PIDs get recycled by the OS. `isRunning` only proves *some* process has
// that PID right now — if the server we started has since died and the PID
// was reassigned to an unrelated process, a liveness check alone can't tell
// the difference, and SIGTERM would land on the wrong process. Before
// signalling, confirm the PID still looks like our server.
//
// On Linux we can read /proc/<pid>/cmdline and /proc/<pid>/cwd to check.
// Platforms without /proc (macOS, Windows) have no equivalently cheap,
// dependency-free way to inspect another process's argv/cwd, so we fall
// back to trusting the liveness check there, same as before this fix.
function isOurServerProcess(pid) {
  if (process.platform !== 'linux') return true;
  let cmdline;
  try {
    cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
  } catch {
    // /proc/<pid> vanished between the liveness check and now, or isn't
    // readable — can't confirm identity, so don't kill it.
    return false;
  }
  if (!cmdline.replace(/\0/g, ' ').includes('server/dist/index.js')) return false;
  try {
    const cwd = readlinkSync(`/proc/${pid}/cwd`);
    // Canonicalize both sides: readlinkSync gives the raw target, and ROOT
    // (derived from import.meta.url) may itself traverse a symlink — either
    // one containing a symlinked path component makes a raw string compare
    // false-negative and leaves a real, still-running server untracked.
    if (realpathSync(cwd) !== realpathSync(ROOT)) return false;
  } catch {
    // cwd link unreadable, or either path failed to canonicalize (e.g.
    // dangling symlink, permissions) — the cmdline match is already a
    // strong signal, don't fail identity over this alone.
  }
  return true;
}

function cleanInstances() {
  return updateInstances((inst) => {
    for (const [port, pid] of Object.entries(inst)) {
      if (!isRunning(pid)) delete inst[port];
    }
  });
}

function build() {
  return new Promise<void>((resolve, reject) => {
    console.log('Building API-Gateway…');
    const child = spawn('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Build failed with code ${code}`));
    });
  });
}

function needsBuild() {
  if (!existsSync(join(ROOT, 'shared', 'dist', 'types.js'))) return true;
  if (!existsSync(join(ROOT, 'server', 'dist', 'index.js'))) return true;
  if (!existsSync(join(ROOT, 'client', 'dist', 'index.html'))) return true;
}

async function ensureBuilt() {
  if (needsBuild()) await build();
}

// Some other process may hold the port without being recorded in our
// instances file — the classic case is the systemd user unit
// (api-gateway.service), which runs server/dist/index.js on the .env PORT
// and is not managed by this CLI. Spawning anyway makes the child die with
// EADDRINUSE and prints a misleading crash message, so probe the port
// first and refuse cleanly when something unmanaged is already listening.
function portInUse(port) {
  // Manual executor form (not Promise.withResolvers): that is Node 22+ only, and
  // this CLI is run by whatever `node` is on PATH — CI's Node 20 leg and older
  // user installs included.
  let resolve!: (v: boolean) => void;
  const promise = new Promise<boolean>((r) => { resolve = r; });
  const socket = new net.Socket();
  socket.setTimeout(1000);
  socket.once('connect', () => { socket.destroy(); resolve(true); });
  socket.once('timeout', () => { socket.destroy(); resolve(true); });
  socket.once('error', () => resolve(false));
  socket.connect(port, '127.0.0.1');
  return promise;
}

// After signalling a server to stop, a dead registry entry is not proof of
// release: a SIGKILLed process takes a moment for the kernel to tear down
// its listening socket, and `restart` probing the port during that window
// saw "already in use" and aborted with the server left down. Both waits
// are bounded so a stuck process can only add `timeoutMs` before
// stop/restart proceed anyway.
function sleep(ms) {
  // See portInUse: Promise.withResolvers is Node 22+ only.
  return new Promise<void>((resolve) => { setTimeout(resolve, ms); });
}

async function waitPidGone(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (isRunning(pid)) {
    if (Date.now() > deadline) {
      console.warn(`PID ${pid} still present ${timeoutMs}ms after SIGKILL; continuing.`);
      return;
    }
    await sleep(100);
  }
}

async function waitPortFree(port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  // First probe runs immediately — on the healthy path the socket is
  // already closed and this returns in one tick.
  while (await portInUse(port)) {
    if (Date.now() > deadline) {
      console.warn(`Port ${port} still in use ${timeoutMs}ms after stop; continuing.`);
      return;
    }
    await sleep(200);
  }
}

/**
 * Is `systemd-run --user` usable here? Cached: this is asked once per start.
 * Returns false on non-systemd hosts, in containers, and when the user manager
 * is unreachable — the caller then falls back to a plain detached spawn.
 */
let systemdRunOk: boolean | null = null;
function systemdRunAvailable(): boolean {
  if (systemdRunOk !== null) return systemdRunOk;
  try {
    const res = spawnSync('systemd-run', ['--user', '--version'], { encoding: 'utf8', timeout: 5000 });
    systemdRunOk = res.status === 0 && !res.error;
  } catch { systemdRunOk = false; }
  return systemdRunOk;
}

const SYSTEMD_UNIT = 'api-gateway.service';

// The systemd user unit (api-gateway.service) is the supported way to run the
// gateway: it survives reboots (WantedBy=default.target + linger) and restarts
// on crash (Restart=always). `api start` used to launch a transient
// `systemd-run --scope`, which has neither — a reboot on 2026-11-28 stopped the
// gateway for good. The CLI therefore drives the unit through `systemctl
// --user` instead of competing with it, so `api` stays the one command surface
// while systemd keeps owning the process lifecycle.
//
// Detection is deliberately broader than "is it active": LoadState tells us
// whether the unit exists AT ALL (loaded vs not-found), which is what lets
// `api start` tell "no unit here, use a CLI instance" apart from "the unit is
// stopped — start the unit, do not spawn a second server".
type UnitInfo = {
  exists: boolean;
  loadState: string;
  activeState: string;
  subState: string;
  unitFileState: string;
  mainPid: number | null;
  port: number;
  unitPath: string | null;
  execStart: string | null;
  execMissing: boolean;
  nRestarts: number;
  execMainStatus: string;
};

function systemdUnitInfo(): UnitInfo {
  const empty: UnitInfo = {
    exists: false, loadState: 'not-found', activeState: 'inactive', subState: 'dead',
    unitFileState: '', mainPid: null, port: readPort(), unitPath: null, execStart: null,
    execMissing: false, nRestarts: 0, execMainStatus: '',
  };
  let res;
  try {
    res = spawnSync('systemctl', ['--user', 'show', SYSTEMD_UNIT,
      '--property=LoadState,ActiveState,SubState,UnitFileState,MainPID,FragmentPath,NRestarts,ExecMainStatus'], { encoding: 'utf8', timeout: 5000 });
  } catch { return empty; }
  if (res.error || res.status !== 0) return empty;
  const props: Record<string, string> = {};
  for (const line of res.stdout.split('\n')) {
    if (!line) continue;
    const idx = line.indexOf('=');
    if (idx === -1) props[line] = '';
    else props[line.slice(0, idx)] = line.slice(idx + 1);
  }
  if (props.LoadState !== 'loaded') return empty;

  const pid = parseInt(props.MainPID ?? '', 10);
  const unitPath = props.FragmentPath || null;

  // The unit carries no `PORT=` line — the real port comes from the `.env` in
  // the unit's WorkingDirectory via dotenv. Read the INSTALLED fragment first:
  // it is the truth about what is actually running. `resources/systemd/` is a
  // fallback only, because that path is owned by the native-app branch (`dev`)
  // and carries an `__REPO_ROOT__` template rather than a usable unit — main
  // must not ship its own copy there or every main→dev sync conflicts.
  let workDir = ROOT;
  let execStart: string | null = null;
  const candidates: string[] = [];
  if (unitPath) candidates.push(unitPath);
  candidates.push(join(ROOT, 'resources', 'systemd', SYSTEMD_UNIT));
  for (const candidate of candidates) {
    try {
      const unit = readFileSync(candidate, 'utf8');
      const wdMatch = unit.match(/^WorkingDirectory=(.+)$/m);
      if (wdMatch) workDir = wdMatch[1].trim().replace(/^%h/, process.env.HOME || '').replace(/^~/, process.env.HOME || '');
      const exMatch = unit.match(/^ExecStart=(.+)$/m);
      if (exMatch) execStart = exMatch[1].trim();
      break;
    } catch { /* try the next candidate */ }
  }

  // ExecStart may carry systemd modifiers (@ - + ! :) before the path.
  let execMissing = false;
  if (execStart) {
    const bin = execStart.replace(/^[@\-+!:]+/, '').split(/\s+/)[0].replace(/^%h/, process.env.HOME || '');
    execMissing = !existsSync(bin);
  }

  return {
    exists: true,
    loadState: props.LoadState ?? 'loaded',
    activeState: props.ActiveState ?? 'inactive',
    subState: props.SubState ?? 'dead',
    unitFileState: props.UnitFileState ?? '',
    mainPid: pid && isRunning(pid) ? pid : null,
    port: readPort(existsSync(workDir) ? workDir : ROOT),
    unitPath,
    execStart,
    execMissing,
    nRestarts: parseInt(props.NRestarts ?? '0', 10) || 0,
    execMainStatus: props.ExecMainStatus ?? '',
  };
}

// True when the unit is loaded AND has a live server process. Identity-checked
// so a recycled PID never makes us think the gateway is up.
function unitRunning(info: UnitInfo): boolean {
  return info.exists
    && info.activeState === 'active'
    && !!info.mainPid
    && isOurServerProcess(info.mainPid);
}

// Normalized instance view shared by list/status output.
type InstanceView = { pid: number; port?: number; manager: string };

// Combined view: CLI-managed instances (from the registry) plus the systemd
// unit when it is actually running a server. A stopped-but-enabled unit is not
// an "instance" — `api status` reports that separately.
function allInstances(): Record<string, InstanceView> {
  const inst = cleanInstances();
  const info = systemdUnitInfo();
  const out: Record<string, InstanceView> = {};
  for (const [port, pid] of Object.entries(inst)) out[port] = { pid, manager: 'cli' };
  if (unitRunning(info) && !out[String(info.port)]) {
    out[String(info.port)] = { port: info.port, pid: info.mainPid!, manager: 'systemd' };
  }
  return out;
}

// Run `systemctl --user <args>` and surface its output. Returns the exit code
// so callers can decide whether to continue (e.g. `stop` on an already-dead
// unit) or abort.
function systemctlUser(args: string[]): { code: number; out: string; err: string } {
  const res = spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8', timeout: 60000 });
  if (res.error) return { code: 1, out: '', err: res.error.message };
  return { code: res.status ?? 1, out: (res.stdout ?? '').trim(), err: (res.stderr ?? '').trim() };
}

// Start/stop/restart through systemd. systemctl is asynchronous: `start`
// returns before the server binds its port, so callers still wait for
// readiness (start) or port release (stop) themselves.
function unitStart(): { ok: boolean; message: string } {
  const r = systemctlUser(['start', SYSTEMD_UNIT]);
  return { ok: r.code === 0, message: r.err || r.out };
}

function unitStop(): { ok: boolean; message: string } {
  const r = systemctlUser(['stop', SYSTEMD_UNIT]);
  return { ok: r.code === 0, message: r.err || r.out };
}

function unitRestart(): { ok: boolean; message: string } {
  const r = systemctlUser(['restart', SYSTEMD_UNIT]);
  return { ok: r.code === 0, message: r.err || r.out };
}

function unitEnable(now: boolean): { ok: boolean; message: string } {
  const r = systemctlUser(['enable', ...(now ? ['--now'] : []), SYSTEMD_UNIT]);
  return { ok: r.code === 0, message: r.err || r.out };
}

function unitDisable(now: boolean): { ok: boolean; message: string } {
  const r = systemctlUser(['disable', ...(now ? ['--now'] : []), SYSTEMD_UNIT]);
  return { ok: r.code === 0, message: r.err || r.out };
}

// A unit that is `activating` with SubState `auto-restart` is crash-looping:
// Restart=always keeps relaunching a process that dies immediately (a missing
// ExecStart binary, a port collision, a bad .env). That is NOT "stopped" — it
// looks alive to `is-active` and permanently broken to the operator, so it is
// reported as its own condition.
function unitCrashLooping(info: UnitInfo): boolean {
  return info.exists && info.activeState === 'activating' && info.subState === 'auto-restart';
}

// Why a unit-managed gateway can't serve: reported by status/list so a failed
// or disabled unit is visible instead of looking like "nothing is running".
function unitProblem(info: UnitInfo): string | null {
  if (!info.exists) return null;
  if (info.execMissing) return `ExecStart binary is missing (${info.execStart}) — did the node/nvm install move?`;
  if (unitCrashLooping(info)) {
    return `the unit is crash-looping (${info.nRestarts} restart(s), exit status ${info.execMainStatus || '?'}) — see: api logs`;
  }
  if (info.activeState === 'failed') return 'the unit is in a failed state — see: api logs';
  return null;
}

async function startServer(port) {
  const inst = cleanInstances();

  if (inst[String(port)]) {
    const pid = inst[String(port)];
    if (isRunning(pid)) {
      console.log(`Server is already running on port ${port} (PID ${pid}).`);
      printInfo(port);
      return;
    }
  }

  const info = systemdUnitInfo();

  // The unit is the supported way to run this server. Whenever it exists we
  // drive it through systemd rather than spawning a competing process: two
  // servers on the same SQLite database and the same rate-limit ledgers is
  // never what the operator wants.
  if (info.exists) {
    if (unitRunning(info)) {
      if (info.port === port) {
        console.log(`Server is already running on port ${port} (systemd unit ${SYSTEMD_UNIT}, PID ${info.mainPid}).`);
        printInfo(port);
        return;
      }
      console.log(`The systemd unit (${SYSTEMD_UNIT}) is already running on port ${info.port}, not ${port}.`);
      console.log('Refusing to start a second server: both would share one database and one set of rate-limit ledgers.');
      console.log(`To change ports, edit PORT in .env and the unit, then run: api restart`);
      process.exitCode = 1;
      return;
    }

    // Unit exists but is not serving (stopped, or failed). Starting a CLI
    // instance here is what created a duplicate: the enabled unit would come
    // back at the next boot and collide on the port and the database.
    if (info.port === port) {
      const problem = unitProblem(info);
      if (problem) {
        console.log(`Note: ${problem}`);
        // A crash-looping or failed unit needs its restart counter cleared
        // before `start` is meaningful, otherwise systemd refuses to relaunch
        // a unit that hit its start limit.
        systemctlUser(['reset-failed', SYSTEMD_UNIT]);
      }
      console.log(`Starting the systemd unit ${SYSTEMD_UNIT} (port ${port})…`);
      const r = unitStart();
      if (!r.ok) {
        console.error(`Failed to start ${SYSTEMD_UNIT}: ${r.message}`);
        process.exit(1);
      }
      try {
        await waitForReadyViaPort(port);
      } catch (err) {
        // Read the unit back so the failure is reported as the unit's own
        // condition rather than a bare health-check timeout.
        const after = systemdUnitInfo();
        const why = unitProblem(after) ?? (err as Error).message;
        console.error(`The server did not become ready: ${why}`);
        process.exit(1);
      }
      console.log('Server is ready.\n');
      printInfo(port);
      return;
    }

    console.log(`The systemd unit (${SYSTEMD_UNIT}) exists for port ${info.port}, so this server is managed by systemd.`);
    console.log(`Refusing to spawn a second instance on port ${port}: both would share one database and one set of rate-limit ledgers.`);
    console.log(`To change ports, edit PORT in .env and the unit, then run: api restart`);
    process.exitCode = 1;
    return;
  }

  if (await portInUse(port)) {
    console.log(`Port ${port} is already in use by another process (not tracked by this CLI).`);
    console.log('To run a CLI-managed instance instead, stop that process first or pick a free port: api start --port <port>');
    return;
  }

  rotateLogIfNeeded();

  let out;
  try { out = openSync(LOG_FILE, 'a'); } catch { out = 'ignore'; }

  // stderr is bound to the log fd for the child's whole lifetime: with a
  // 'pipe' the stream dies when this CLI exits, and every post-startup crash
  // message (uncaughtException/unhandledRejection handlers) was silently lost.
  //
  // startedTerminalIndependent(): `detached: true` alone only calls setsid(),
  // which detaches the session but NOT the cgroup. The child therefore stayed
  // inside the terminal's systemd transient scope, and closing that terminal
  // killed the whole scope — taking the gateway with it. Launching through
  // `systemd-run --user --scope` puts the server in its own scope, so it
  // survives its launching terminal and is stopped only by `api stop`.
  //
  // The scope is deliberately NOT tied to the CLI process (no --wait): `api
  // start` returns while the server keeps running, exactly as before. Falls back
  // to a plain detached spawn when systemd-run is unavailable, so this still
  // works on hosts without systemd.
  //
  // Measured: with `--scope` the spawned PID *is* the scope leader and *is* the
  // server process (verified — the child landed in its own
  // `api-gateway-port-<port>.scope`, distinct from the launching terminal's
  // scope), so the registry records the right PID with no extra probing.
  const useScope = systemdRunAvailable();
  const child = useScope
    ? spawn('systemd-run', [
        '--user', '--scope', '--collect', '--quiet',
        '--unit', `api-gateway-port-${port}`,
        '--description', `api-gateway server (port ${port}, CLI-managed)`,
        '--setenv', `PORT=${port}`,
        'node', 'server/dist/index.js',
      ], { cwd: ROOT, detached: true, stdio: ['ignore', out, out], env: { ...process.env } })
    : spawn('node', ['server/dist/index.js'], {
        cwd: ROOT, detached: true, stdio: ['ignore', out, out],
        env: { ...process.env, PORT: String(port) },
      });

  // No exit-handler cleanup here: this process exits right after start,
  // while the detached child keeps running, so an 'exit' listener could
  // never fire for a post-ready crash. Registry liveness is reconciled by
  // cleanInstances() at the start of every CLI command instead (M68).

  child.on('error', (err) => {
    console.error(useScope ? `Failed to launch scope via systemd-run: ${err.message}` : `Failed to start server: ${err.message}`);
    process.exit(1);
  });

  child.unref();

  // Under `--scope` this PID is the scope leader AND the server process
  // (measured), so it is exactly what stop/status must later signal.
  updateInstances((cur) => { cur[String(port)] = child.pid!; }); // fresh read under the lock — concurrent starts can't clobber each other

  console.log(`Starting server on port ${port} (PID ${child.pid})…`);
  return waitForReady(port, child, out).then(() => {
    console.log('Server is ready.\n');
    printInfo(port);
    // Explicit exit. child.unref() + closing child.stderr / the log fd is
    // not enough on its own: other inherited fds (the `time` wrapper's
    // pipe, TTY stdio, future code paths) can still keep the event loop
    // alive. The CLI's job is done once the server is ready — leave no
    // ambiguity. The detached child is unaffected.
    process.exit(0);
  }).catch((err) => {
    // Same single reconciliation every command uses: drop the child's stale
    // registry entry if it died mid-startup. On a slow-start timeout the PID
    // is still live, so the entry correctly survives.
    cleanInstances();
    console.error(err.message);
    process.exit(1);
  });
 }

// Readiness poll for a server we did NOT spawn (the systemd unit). Same probe
// and timeout as waitForReady, minus the child-exit wiring — systemd owns the
// process, so a failure surfaces as the health check timing out, with the
// unit's own state available via `api status` / `api logs`.
function waitForReadyViaPort(port: number) {
  const start = Date.now();
  const timeout = 30000;
  return new Promise<void>((resolve, reject) => {
    const check = () => {
      const req = http.get(`http://127.0.0.1:${port}/api/ping`, (res) => {
        res.resume();
        if (res.statusCode === 200) { resolve(); return; }
        retry();
      });
      req.on('error', () => retry());
      req.setTimeout(2000, () => { req.destroy(); retry(); });
      function retry() {
        if (Date.now() - start > timeout) {
          reject(new Error(`Health check timed out after 30s on port ${port}. Check: api logs`));
        } else {
          setTimeout(check, 500);
        }
      }
    };
    check();
  });
}

function waitForReady(port, child, logFd) {
  const start = Date.now();
  const timeout = 30000;
  // stderr is no longer piped (it writes straight into the log fd for the
  // child's whole life).
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const once = (fn) => (v?) => { if (!settled) { settled = true; fn(v); } };

    child.on('exit', (code) => {
      if (code !== 0 && code !== null) {
        // Startup failure detail comes from the tail of the log file.
        let stderrMsg = '';
        try {
          const fd = openSync(LOG_FILE, 'r');
          const sz = statSync(LOG_FILE).size;
          const buf = Buffer.alloc(Math.min(4096, sz));
          readSync(fd, buf, 0, buf.length, Math.max(0, sz - buf.length));
          stderrMsg = buf.toString('utf8').trim();
          closeSync(fd);
        } catch { /* ignore */ }
        const msg = stderrMsg
          ? `Server exited with code ${code}: ${stderrMsg}`
          : `Server exited with code ${code} before becoming ready`;
        once(reject)(new Error(msg));
      } else if (code === 0) {
        once(reject)(new Error('Server exited unexpectedly with code 0 before becoming ready'));
      }
    });

    // Probe 127.0.0.1, never `localhost` — it can resolve ::1 first and
    // miss an IPv4-bound listener (the same hazard client/vite.config.ts
    // works around for its dev proxy). /api/ping is the PUBLIC readiness
    // route (mounted above the requireAuth blanket); /api/health sits
    // behind dashboard auth and would 401 whenever login is required.
    const check = () => {
      const req = http.get(`http://127.0.0.1:${port}/api/ping`, (res) => {
        res.resume();
        if (res.statusCode === 200) once(resolve)();
        else retry();
      });
      req.on('error', () => retry());
      req.setTimeout(2000, () => { req.destroy(); retry(); });
      function retry() {
        if (Date.now() - start > timeout) {
          once(reject)(new Error('Health check timed out after 30s. Server may have failed to start.'));
        } else {
          setTimeout(check, 500);
        }
      }
    };
    check();
  });
}

function printInfo(port) {
  console.log(`  Dashboard   http://localhost:${port}`);
  console.log(`  API base    http://localhost:${port}/v1`);
  console.log(`  OpenAI SDK  const client = new OpenAI({ baseURL: "http://localhost:${port}/v1", apiKey: "..." });`);
  console.log('');
  if (Object.keys(readInstances()).length > 1) {
    console.log(`  Stop:        api stop --port ${port}`);
    console.log(`  Stop all:    api stop --all`);
  } else {
    console.log(`  Stop:        api stop`);
  }
  console.log(`  Status:      api status`);
  console.log(`  Logs:        api logs`);
}

function stopOne(port) {
  const inst = cleanInstances();
  const key = String(port);
  const pid = inst[key];
  if (!pid) {
    // Not in the registry — but the systemd unit may own this port. That is
    // the normal case now, and `api stop` has to work on it.
    const info = systemdUnitInfo();
    if (info.exists && info.port === port) {
      // A crash-looping unit is "activating" — it looks alive to is-active but
      // serves nothing, and left alone it keeps flapping. Stop it properly.
      if (unitCrashLooping(info)) {
        console.log(`Stopping the crash-looping systemd unit ${SYSTEMD_UNIT}…`);
        const r = unitStop();
        if (!r.ok) {
          console.error(`Failed to stop ${SYSTEMD_UNIT}: ${r.message}`);
          process.exitCode = 1;
          return Promise.resolve();
        }
        systemctlUser(['reset-failed', SYSTEMD_UNIT]);
        return waitPortFree(port).then(() => { console.log('Server stopped.'); });
      }
      // A failed unit has nothing to stop, but clearing the failed state is the
      // difference between `api start` working next time and systemd refusing
      // to relaunch it.
      if (info.activeState === 'failed') {
        console.log(`The systemd unit (${SYSTEMD_UNIT}) is in a failed state; clearing it.`);
        systemctlUser(['reset-failed', SYSTEMD_UNIT]);
        if (info.unitFileState === 'enabled') {
          console.log('It is enabled, so it will start again at boot. Disable that with: api disable');
        }
        return Promise.resolve();
      }
      if (!unitRunning(info)) {
        console.log(`The systemd unit (${SYSTEMD_UNIT}) is already stopped.`);
        if (info.unitFileState === 'enabled') {
          console.log('It is enabled, so it will start again at boot. Disable that with: api disable');
        }
        return Promise.resolve();
      }
      console.log(`Stopping the systemd unit ${SYSTEMD_UNIT} (port ${port}, PID ${info.mainPid})…`);
      const r = unitStop();
      if (!r.ok) {
        console.error(`Failed to stop ${SYSTEMD_UNIT}: ${r.message}`);
        process.exitCode = 1;
        return Promise.resolve();
      }
      return waitPortFree(port).then(() => {
        console.log('Server stopped.');
      });
    }
    console.log(`No server running on port ${port}.`);
    return Promise.resolve();
  }
  if (!isRunning(pid)) {
    console.log(`PID ${pid} on port ${port} is not running. Cleaning up.`);
    updateInstances((cur) => { delete cur[key]; });
    return Promise.resolve();
  }
  if (!isOurServerProcess(pid)) {
    console.warn(`PID ${pid} recorded for port ${port} no longer looks like our server (identity check failed — likely PID reuse). Not sending a signal; cleaning up the stale entry instead.`);
    updateInstances((cur) => { delete cur[key]; });
    return Promise.resolve();
  }
  console.log(`Stopping server on port ${port} (PID ${pid})…`);
  try { process.kill(pid, 'SIGTERM'); } catch (e) { console.log(`Failed: ${(e as Error).message}`); }
  return new Promise<void>((resolve) => {
    let attempts = 0;
    const check = setInterval(async () => {
      if (!isRunning(pid)) {
        clearInterval(check);
        updateInstances((cur) => { delete cur[key]; });
        await waitPortFree(port);
        console.log('Server stopped.');
        resolve();
        return;
      }
      if (++attempts > 10) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
        clearInterval(check);
        updateInstances((cur) => { delete cur[key]; });
        await waitPidGone(pid);
        await waitPortFree(port);
        console.log('Server force-stopped.');
        resolve();
      }
    }, 500);
  });
}

function stopAll() {
  const inst = cleanInstances();
  const info = systemdUnitInfo();
  const ports = Object.keys(inst).map(p => parseInt(p, 10));
  if (info.exists && (unitRunning(info) || unitCrashLooping(info) || info.activeState === 'failed')) {
    ports.push(info.port);
  }
  if (ports.length === 0) {
    console.log('No servers running.');
    return Promise.resolve();
  }
  return Promise.all(ports.map(port => stopOne(port)));
}

function showList() {
  const all = allInstances();
  const info = systemdUnitInfo();
  const ports = Object.keys(all);
  if (ports.length === 0) {
    const problem = unitProblem(info);
    if (problem) {
      console.log(`No servers running — ${problem}.`);
    } else if (info.exists && info.unitFileState === 'enabled') {
      console.log(`No servers running (the systemd unit is stopped but enabled; start it with: api start).`);
    } else {
      console.log('No servers running.');
    }
    return;
  }
  console.log('Running instances:');
  for (const [port, inst] of Object.entries(all)) {
    console.log(`  Port ${port} — PID ${inst.pid}${inst.manager === 'systemd' ? ' (systemd unit)' : ''}`);
  }
  const problem = unitProblem(info);
  if (problem && unitRunning(info)) console.log(`  Warning: ${problem}`);
}

function showStatus() {
  const all = allInstances();
  const info = systemdUnitInfo();
  const ports = Object.keys(all);
  if (ports.length === 0) {
    const problem = unitProblem(info);
    if (problem) {
      console.log(`No servers running. The systemd unit is UNHEALTHY — ${problem}.`);
    } else if (info.exists && info.unitFileState === 'enabled') {
      console.log('No servers running. The systemd unit is stopped but enabled — start it with: api start');
    } else {
      console.log('No servers running.');
    }
    return;
  }
  if (ports.length === 1) {
    const port = ports[0];
    const inst = all[port];
    const manager = inst.manager === 'systemd' ? ' (systemd unit)' : '';
    console.log(`Server is running on port ${port} (PID ${inst.pid})${manager}.`);
    printInfo(parseInt(port, 10));
    const problem = unitProblem(info);
    if (problem) console.log(`  Warning: ${problem}`);
    if (inst.manager === 'systemd') {
      console.log(`  Boot:        ${info.unitFileState === 'enabled' ? 'enabled (starts automatically)' : 'disabled (api enable to start at boot)'}`);
    }
  } else { showList(); }
}

// `api logs` — when the gateway runs as the systemd unit, its stdout/stderr go
// to the journal, NOT to server.log. Tailing server.log there shows a stale
// file frozen at the last CLI-managed run (exactly what happened after the
// 2026-11-28 reboot), so journal mode is chosen whenever the unit exists.
//
// For CLI-managed instances the original behaviour is kept: print the last 50
// lines of server.log, then follow appends. Pure-Node replacement for spawning
// GNU `tail -f -n 50` (which does not exist on Windows). Rotation happens
// between sessions (rotateLogIfNeeded), so a live follow normally only sees
// growth; a file that shrinks underneath us (manual truncation/rotation)
// restarts at byte 0.
function showLogs() {
  const info = systemdUnitInfo();
  const inst = cleanInstances();
  const unitIsTheInstance = info.exists && (unitRunning(info) || Object.keys(inst).length === 0);
  if (unitIsTheInstance) { showJournalLogs(); return; }
  showFileLogs();
}

// Follow the unit's journal. `-f` keeps following, `-n 50` gives the same tail
// size the file mode prints. execFile-free: spawn with inherited stdio so the
// journal's own pager/colour decisions behave as they do in a terminal, and
// forward Ctrl-C so the user's interrupt stops the follow, not the CLI.
function showJournalLogs() {
  const args = ['--user', '-u', SYSTEMD_UNIT, '-n', '50', '-f', '--no-pager'];
  const child = spawn('journalctl', args, { stdio: 'inherit' });
  child.on('error', (err) => {
    console.error(`journalctl failed (${err.message}); falling back to ${LOG_FILE}.`);
    showFileLogs();
  });
  child.on('exit', (code) => {
    // 130 = interrupted by Ctrl-C, the normal way to leave `-f`.
    if (code !== 0 && code !== 130) {
      console.error(`journalctl exited with code ${code}; falling back to ${LOG_FILE}.`);
      showFileLogs();
    }
  });
  const forward = () => { try { child.kill('SIGINT'); } catch {} };
  process.once('SIGINT', forward);
}

function showFileLogs() {
  if (!existsSync(LOG_FILE)) { console.log('No log file found.'); return; }

  const TAIL_LINES = 50;
  const CHUNK = 64 * 1024;
  const FOLLOW_MS = 500;

  let startSize;
  try { startSize = statSync(LOG_FILE).size; } catch { console.log('No log file found.'); return; }

  // Backwards chunked read until we hold more than TAIL_LINES newlines
  // (or reach the start of the file).
  const chunks: Buffer[] = [];
  let newlineCount = 0;
  let pos = startSize;
  while (pos > 0 && newlineCount <= TAIL_LINES) {
    const start = Math.max(0, pos - CHUNK);
    const len = pos - start;
    const buf = Buffer.alloc(len);
    const fd = openSync(LOG_FILE, 'r');
    try { readSync(fd, buf, 0, len, start); } finally { closeSync(fd); }
    chunks.unshift(buf);
    for (let i = 0; i < buf.length; i++) { if (buf[i] === 0x0a) newlineCount++; }
    pos = start;
  }

  const lines = Buffer.concat(chunks).toString('utf8').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  // When we stopped early, the head chunk boundary split a line — drop it.
  if (pos > 0 && lines.length > 0) lines.shift();
  const out = lines.slice(-TAIL_LINES);
  if (out.length) console.log(out.join('\n'));

  // Follow appends from where the initial dump ended.
  let offset = startSize;
  setInterval(() => {
    let size;
    try { size = statSync(LOG_FILE).size; } catch { return; }
    if (size < offset) offset = 0; // truncated or rotated mid-follow
    if (size === offset) return;
    const stream = createReadStream(LOG_FILE, { start: offset, end: size - 1 });
    stream.on('data', (buf) => {
      offset += buf.length;
      if (!process.stdout.write(buf)) {
        stream.pause();
        process.stdout.once('drain', () => stream.resume());
      }
    });
    stream.on('error', () => { /* vanished under us; next tick re-stats */ });
  }, FOLLOW_MS);
}

// Flags each command accepts. Unknown flags are rejected outright instead
// of being silently ignored — a typo like `--prot 4000` used to fall back
// to the .env port with no hint anything was wrong.
const COMMAND_FLAGS = {
  start: ['--port', '-p'],
  stop: ['--port', '-p', '--all', '-a'],
  kill: ['--port', '-p', '--all', '-a'],
  restart: ['--port', '-p'],
  enable: [],
  disable: ['--now'],
};

function parseFlags(cmd, argv) {
  const allowed = COMMAND_FLAGS[cmd] || [];
  const result = { port: null as number | null, all: false, now: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!allowed.includes(a)) {
      console.error(`Unknown flag "${a}" for "api ${cmd}". Valid flags: ${allowed.length ? allowed.join(', ') : 'none'}.`);
      process.exit(1);
    }
    if (a === '--port' || a === '-p') {
      result.port = parseInt(argv[++i], 10);
      if (!result.port || result.port < 1 || result.port > 65535) {
        console.error('Invalid port. Must be 1-65535.');
        process.exit(1);
      }
    } else if (a === '--all' || a === '-a') {
      result.all = true;
    } else if (a === '--now') {
      result.now = true;
    }
  }
  return result;
}

// ── Main ────────────────────────────────────────────────────────────────
async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === 'help') { usage(); return; }

  const cmd = argv[0];
  const flags = parseFlags(cmd, argv.slice(1));

  // Single source of truth for registry liveness (M68): the server child is
  // detached and outlives this process, so no exit handler here can police
  // it. Before any command touches instance state, purge entries whose PID
  // is dead.
  cleanInstances();

  if (cmd === 'build') {
    try { await build(); console.log('Build complete.'); } catch (e) { console.error((e as Error).message); process.exit(1); }
    return;
  }

  if (cmd === 'list' || cmd === 'ls') { showList(); return; }
  if (cmd === 'status' || cmd === 'info') { showStatus(); return; }
  if (cmd === 'logs' || cmd === 'log') { showLogs(); return; }

  if (cmd === 'stop' || cmd === 'kill') {
    if (flags.all) { await stopAll(); }
    else if (flags.port) { await stopOne(flags.port); }
    else {
      const all = allInstances();
      const ports = Object.keys(all);
      if (ports.length === 0) {
        // No live instance, but the unit may still be failed or flapping —
        // stopping has to reach it, otherwise a broken unit is left looping.
        const info = systemdUnitInfo();
        if (info.exists && (unitCrashLooping(info) || info.activeState === 'failed')) {
          await stopOne(info.port);
        } else {
          console.log('No servers running.');
        }
      }
      else if (ports.length === 1) { await stopOne(parseInt(ports[0], 10)); }
      else { console.log('Multiple instances running. Use --port or --all:'); showList(); process.exit(1); }
    }
    return;
  }

  if (cmd === 'enable') {
    const info = systemdUnitInfo();
    if (!info.exists) {
      console.error(`No systemd unit found (${SYSTEMD_UNIT}). Install it with the native-app installer (scripts/install.sh on the dev branch), or place a unit in ~/.config/systemd/user/.`);
      process.exit(1);
    }
    const r = unitEnable(true);
    if (!r.ok) { console.error(`Failed to enable ${SYSTEMD_UNIT}: ${r.message}`); process.exit(1); }
    console.log(`${SYSTEMD_UNIT} enabled — it will start at boot and is starting now.`);
    await waitForReadyViaPort(info.port);
    console.log('Server is ready.\n');
    printInfo(info.port);
    return;
  }

  if (cmd === 'disable') {
    const info = systemdUnitInfo();
    if (!info.exists) {
      console.error(`No systemd unit found (${SYSTEMD_UNIT}).`);
      process.exit(1);
    }
    // `disable --now` stops it as well. Without --now the unit keeps running
    // but stops coming back at boot — the operator may want that window.
    const r = unitDisable(flags.now);
    if (!r.ok) { console.error(`Failed to disable ${SYSTEMD_UNIT}: ${r.message}`); process.exit(1); }
    if (flags.now) {
      console.log(`${SYSTEMD_UNIT} disabled and stopped.`);
      await waitPortFree(info.port);
    } else {
      console.log(`${SYSTEMD_UNIT} disabled — it will no longer start at boot (still running now; stop it with: api stop).`);
    }
    return;
  }

  if (cmd === 'restart') {
    const targetPort = flags.port || readPort();
    const info = systemdUnitInfo();

    // The unit is the supported runtime, so restart means "systemctl restart"
    // — rebuild first, exactly as the CLI-managed path does.
    if (info.exists) {
      if (info.port !== targetPort) {
        console.log(`The systemd unit (${SYSTEMD_UNIT}) is configured for port ${info.port}, not ${targetPort}.`);
        console.log('To change ports, edit PORT in .env and the unit, then run: api restart');
        process.exit(1);
      }
      const problem = unitProblem(info);
      if (problem) {
        console.log(`Note: ${problem}`);
        systemctlUser(['reset-failed', SYSTEMD_UNIT]);
      }
      await ensureBuilt();
      console.log(`Restarting the systemd unit ${SYSTEMD_UNIT} (port ${targetPort})…`);
      const r = unitRestart();
      if (!r.ok) { console.error(`Failed to restart ${SYSTEMD_UNIT}: ${r.message}`); process.exit(1); }
      try {
        await waitForReadyViaPort(targetPort);
      } catch (err) {
        const after = systemdUnitInfo();
        const why = unitProblem(after) ?? (err as Error).message;
        console.error(`The server did not become ready: ${why}`);
        process.exit(1);
      }
      console.log('Server is ready.\n');
      printInfo(targetPort);
      return;
    }

    // No unit: original CLI-managed behaviour. Stop everything this CLI
    // manages, then come back on the target port — that is what makes
    // `api restart --port 4000` MOVE the server instead of leaving the old
    // instance running beside the new one.
    const inst = cleanInstances();
    for (const port of Object.keys(inst)) await stopOne(parseInt(port, 10));
    await ensureBuilt();
    await startServer(targetPort);
    return;
  }

  if (cmd === 'start') {
    const startPort = flags.port || readPort();
    await ensureBuilt();
    await startServer(startPort);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  usage();
  process.exit(1);
}

main();

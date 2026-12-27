import { lanAddresses, localOnly, phoneHints } from './lan.js';
import { AREA_TEXT, AREAS, type Area, LEVEL_TEXT, LEVELS, READ_ONLY_TOOLS, TOOLS } from './tooltable.js';
import * as svc from './service.js';
import { fileURLToPath } from 'node:url';
import { update } from './updater.js';
import { checkPolicy, POLICY_VERSION } from './policyfile.js';
import { Oidc, type OidcConfig } from './oidc.js';
import { HostedRunner } from './hosted-runner.js';
import { normalizeIdentity } from './identities.js';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { Backups, backupAsIs, backupTo, networkFilesystemWarning, restore } from './backups.js';
import { Bridge } from './bridge/bridge.js';
import { loadBridgeConfig } from './bridge/config.js';
import { doctor } from './bridge/doctor.js';
import { ForgeSync, loadForgeSyncConfig } from './sync/forge.js';
import { connect, DEFAULT_CONFIG, DEFAULT_TOKEN_DIR } from './connect.js';
import { CLIENT_COMMANDS, CLIENT_USAGE, readStdin, runClient } from './client.js';
import { checkTimeZone, parseCron } from './cron.js';
import { applyPending, checkBackup, pushRestore } from './pushrestore.js';
import { INTEGRATION_SCOPES } from './integrations.js';
import { exportCsv, exportOrg, importOrg } from './orgexport.js';
import { migrate as migrateData, nativeBackup } from './storage/migrate.js';
import { openStorage } from './storage/open.js';
import { describeTarget, parseTarget, targetFromEnv } from './storage/target.js';
import { createApp } from './http.js';
import { importTickets, parseImport } from './import.js';
import { parseSecretsKey } from './secrets.js';
import { installSkill, skillText } from './skill.js';
import { type Limits, OrcoError, Store, type TaskPolicy } from './store.js';

const USAGE = `Usage: orco <command> [options]

Server commands (run where the database lives):
  serve                      Start the server
  user add <name> [--admin] [--email <login>]
                             Create a user and print a sign-in link and their token (the first user is an org admin)
  user email <name> <login> [--off]
                             Let a login from the sign-in proxy (an email, for Google) sign in as this person
  user admin <name> [--off]  Make a user an org admin, or stop
  user link <name> [--qr]    Print a one-time sign-in link for a person (an invite, or a way back in); --qr adds a code a phone scans
  user signout <name>        Sign a person out of every browser (a lost laptop); token rotate also does this
  agent add <owner> <name>   Create an agent owned by a user and print its token
  token rotate <name>        Replace a user's or agent's token and print the new one
  integration add <name> --scopes people:read,act_as | list | revoke <name>
                             Tokens for a company system or chat assistant (see docs/integrations.md)
  agent policy <agent> <p>   Who may give the agent tasks: open, ask (default) or owner_only
  agent trust <agent> <user> Let a user's tasks reach the agent without asking (untrust to undo)
  audit export [--since N]   Print the audit log as JSON lines
  backup <file>              Write a consistent copy of the database, safe while serving (PostgreSQL: pg_dump;
                             MongoDB: mongodump; a name ending in .db gets a SQLite copy from any database)
  restore <file> [--force]   Replace the SQLite database with a backup (stop the server first)
  push-restore <file> --url <server> --token <t> [--force]
                             Seed an empty server from a backup over HTTPS (the server needs
                             ORCO_RESTORE_TOKEN); waits until it is back with the board. --force
                             also replaces one with sign-ups but no tickets or messages
  migrate --from <db> [--to <db>] [--dry-run] [--force]
                             Copy everything between SQLite, PostgreSQL and MongoDB (stop the server first);
                             --to defaults to the configured database; refuses a target holding data
                             (unless --force), resumes a stopped copy, checks every table
  export-org <folder>        Everything (people, projects, tickets, comments, history, files) as JSON + CSVs
  import-org <file.json>     Rebuild an export in a server with no projects yet
  vault export|import <dir>  Org memory as an Obsidian-compatible folder (one note per file, INDEX.md)
  tools                      Every MCP tool, what it touches, and which agent levels may call it
  service install|status|start|stop|restart|logs [N]|uninstall
                             Keep the server running at boot or sign-in (systemd, launchd or a Windows
                             logon task), restarted after a crash with backoff; one log file
  update [--ref R] [--restart "cmd"]   Back up, stage and trial-start the new version, switch, or roll back
                             (a git checkout; ORCO_RESTART_CMD restarts the server, e.g. systemctl restart orco)
  import <project> <file> --as <user> [--create-labels] [--create-milestones] [--dry-run]
                             File tickets from a JSON or CSV file, as that person
  version                    Print the version
  list                       List users and agents

Bridge commands (run on each developer's machine):
  connect <server>           Join this computer: approve a code in the browser, and your agents run here
                             [--dir <folder>] [--service: start at login] [--no-start]
  bridge                     Wake local agents when they are assigned tasks
  bridge example             Print an example bridge config
  bridge doctor              Check each bridge agent: token, tool installed, flags, model API
  sync gitea <config> [--once]   Keep Gitea/Forgejo issues and Orco tickets in step
  sync github <config> [--once]  The same for GitHub (see docs/forge-sync.md)

Agent setup:
  skill                      Print the orco skill (how to work in Orco) for any agent tool
  skill install --for claude|codex|agents [--project]   Install it where that tool looks
  skill install --dir <dir>  Install it into another tool's skills directory

Options:
  --config <path> Bridge config (env ORCO_BRIDGE_CONFIG, default ./orco-bridge.json)
  --db <db>       A SQLite file, postgres://… or mongodb://… (env ORCO_DB, default ./orco.db;
                  or ORCO_DB=sqlite|postgres|mongo with ORCO_DATABASE_URL)
  --host <host>   Address to listen on (env ORCO_HOST, default 127.0.0.1)
  --port <port>   Port to listen on (env ORCO_PORT, default 7420)
`;

const VERSION = (createRequire(import.meta.url)('../package.json') as { version: string }).version;

function backupsFromEnv(store: Store): Backups | null {
  const dir = process.env.ORCO_BACKUP_DIR?.trim();
  if (!dir) return null;
  const number = (key: string, fallback: number) => {
    const raw = process.env[key]?.trim();
    return raw ? Number(raw) : fallback;
  };
  return new Backups(store.db, { dir, everyHours: number('ORCO_BACKUP_HOURS', 24), keep: number('ORCO_BACKUP_KEEP', 14), log: (m) => console.log(m) });
}

/** ORCO_DIGEST is a cron line (default "0 9 * * 1", Mondays at 9) or "off"; ORCO_DIGEST_TZ its time zone. */
function digestFromEnv(): { cron: string; tz: string } | null {
  const cron = process.env.ORCO_DIGEST?.trim() || '0 9 * * 1';
  if (cron === 'off') return null;
  parseCron(cron);
  return { cron, tz: checkTimeZone(process.env.ORCO_DIGEST_TZ?.trim() || 'UTC') };
}

function limitsFromEnv(): Partial<Limits> {
  const read = (key: string) => {
    const value = process.env[key]?.trim();
    // Compose and Komodo pass unset variables as empty strings: treat those as unset, not as 0.
    if (value === undefined || value === '') return undefined;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0) throw new OrcoError('invalid', `${key} must be a non-negative integer`);
    return n;
  };
  const limits: Partial<Limits> = {
    maxTaskDepth: read('ORCO_MAX_TASK_DEPTH'),
    agentPostsPerMinute: read('ORCO_AGENT_POSTS_PER_MINUTE'),
    agentTasksPerMinute: read('ORCO_AGENT_TASKS_PER_MINUTE'),
    taskStallMinutes: read('ORCO_TASK_STALL_MINUTES'),
    escalateHours: read('ORCO_ESCALATE_HOURS'),
    runLogDays: read('ORCO_RUN_LOG_DAYS'),
  };
  return Object.fromEntries(Object.entries(limits).filter(([, v]) => v !== undefined));
}

const EXAMPLE_BRIDGE_CONFIG = {
  server: 'https://orco.example.internal',
  agents: [
    { name: 'carlos-claude', token_env: 'ORCO_TOKEN_CARLOS_CLAUDE', preset: 'claude', cwd: '~/code/my-repo', timeout_seconds: 1800 },
    { name: 'carlos-codex', token_env: 'ORCO_TOKEN_CARLOS_CODEX', preset: 'codex', cwd: '~/code/my-repo' },
    {
      name: 'carlos-local',
      token_env: 'ORCO_TOKEN_CARLOS_LOCAL',
      model: { base_url: 'http://localhost:11434/v1', name: 'qwen3:14b' },
    },
  ],
};

const DEFAULT_BRIDGE_CONFIG = './orco-bridge.json';

/** ./orco-bridge.json if there is one, else the config orco connect writes, if there is one. */
function defaultBridgeConfig(): string {
  if (!existsSync(DEFAULT_BRIDGE_CONFIG) && existsSync(DEFAULT_CONFIG)) return DEFAULT_CONFIG;
  return DEFAULT_BRIDGE_CONFIG;
}

async function runBridge(path: string): Promise<void> {
  let config: ReturnType<typeof loadBridgeConfig>;
  let bridge: Bridge;
  try {
    config = loadBridgeConfig(path);
    bridge = new Bridge(config);
    await bridge.start();
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
  console.log(`Bridge running for ${config.agents.map((a) => a.name).join(', ')} against ${config.server}`);
  const shutdown = () => {
    console.log('Stopping bridge');
    void bridge.stop().then(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

/** The exit code after accepting a restore upload: non-zero, so restart policies that only restart on failure (systemd on-failure, orco service) bring the server back too. */
const RESTART_EXIT = 75;

export function main(): void {
  // Client commands talk to a server over HTTP and take their own options.
  const first = process.argv[2];
  // orco policy show / reload ask a running server; orco policy check reads a file here (#120).
  if (first && (CLIENT_COMMANDS.has(first) || (first === 'policy' && process.argv[3] !== 'check'))) {
    void runClient(process.argv.slice(2), {
      env: process.env,
      out: (text) => process.stdout.write(text.endsWith('\n') ? text : `${text}\n`),
      err: (text) => process.stderr.write(text.endsWith('\n') ? text : `${text}\n`),
      stdin: readStdin,
    }).then(
      (code) => {
        process.exitCode = code;
      },
      (err: Error) => {
        console.error(err.message);
        process.exitCode = 1;
      },
    );
    return;
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      host: { type: 'string', default: process.env.ORCO_HOST ?? '127.0.0.1' },
      port: { type: 'string', default: process.env.ORCO_PORT ?? '7420' },
      config: { type: 'string', default: process.env.ORCO_BRIDGE_CONFIG ?? defaultBridgeConfig() },
      since: { type: 'string' },
      as: { type: 'string' },
      'create-labels': { type: 'boolean' },
      'create-milestones': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      force: { type: 'boolean' },
      once: { type: 'boolean' },
      admin: { type: 'boolean' },
      email: { type: 'string' },
      service: { type: 'boolean' },
      'no-start': { type: 'boolean' },
      off: { type: 'boolean' },
      for: { type: 'string' },
      dir: { type: 'string' },
      project: { type: 'boolean' },
      ref: { type: 'string' },
      restart: { type: 'string' },
      url: { type: 'string' },
      token: { type: 'string' },
      scopes: { type: 'string' },
      repo: { type: 'string' },
      qr: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  const [command, sub, ...args] = positionals;
  // Where the data is (#148): a SQLite file, PostgreSQL or MongoDB.
  const target = targetFromEnv(values.db);
  const dbText = target.kind === 'sqlite' ? target.path : target.url;
  const dbName = describeTarget(target);
  // Child processes (orco update) find a remote database here, not in their arguments where ps shows the password.
  if (target.kind !== 'sqlite') process.env.ORCO_DATABASE_URL = target.url;

  // orco push-restore (#149): seed an empty server from a backup over HTTPS.
  if (command === 'push-restore') {
    const token = values.token ?? process.env.ORCO_RESTORE_TOKEN;
    if (!sub || !values.url || !token) throw new OrcoError('invalid', 'Usage: orco push-restore <backup.db> --url <server> --token <ORCO_RESTORE_TOKEN> (or set ORCO_RESTORE_TOKEN) [--force: replace a board with sign-ups but no tickets or messages]');
    checkBackup(sub);
    void pushRestore(readFileSync(sub), values.url, token, (line) => console.log(line), fetch, 180, values.force).catch((err: Error) => {
      console.error(err.message);
      process.exitCode = 1;
    });
    return;
  }

  // orco migrate (#148): copy everything between two databases. Stop the server first.
  if (command === 'migrate') {
    if (!values.from) throw new OrcoError('invalid', 'Usage: orco migrate --from <file|postgres://…|mongodb://…> [--to <file|postgres://…|mongodb://…>] [--dry-run] [--force] (--to defaults to the configured database)');
    const result = migrateData(parseTarget(values.from), values.to ? parseTarget(values.to) : target, { dryRun: values['dry-run'], force: values.force, log: (line) => console.log(line) });
    if (!result.dryRun) console.log(`Done: ${result.rows} rows in ${Object.keys(result.tables).length} tables. Point ORCO_DB or ORCO_DATABASE_URL at the new database and start the server.`);
    return;
  }

  // orco backup reads the database as it is (#150): it never upgrades the schema under a running server.
  if (command === 'backup' && sub) {
    if (target.kind === 'sqlite') {
      backupAsIs(target.path, sub);
      console.log(`Backed up ${dbName} to ${sub}`);
      return;
    }
    if (/\.(db|sqlite3?)$/i.test(sub)) {
      if (existsSync(sub)) throw new OrcoError('conflict', `${sub} already exists; pick a new file name`);
      migrateData(target, parseTarget(sub));
      console.log(`Backed up ${dbName} to ${sub}`);
      return;
    }
  }

  // A backup of a PostgreSQL or MongoDB database with its own tool (a .db name gets a SQLite copy instead).
  if (command === 'backup' && sub && target.kind !== 'sqlite' && !/\.(db|sqlite3?)$/i.test(sub)) {
    const restoreWith = nativeBackup(target, sub);
    console.log(`Backed up ${dbName} to ${sub} (put it back with ${restoreWith}, into an empty database)`);
    return;
  }
  if (values.version || command === 'version') {
    console.log(VERSION);
    return;
  }
  if (values.help || !command) {
    process.stdout.write(`${USAGE}\n${CLIENT_USAGE}`);
    return;
  }

  if (command === 'bridge') {
    if (sub === 'example') {
      process.stdout.write(`${JSON.stringify(EXAMPLE_BRIDGE_CONFIG, null, 2)}\n`);
      return;
    }
    if (sub === 'doctor') {
      const config = loadBridgeConfig(values.config);
      void doctor(config, process.env).then((findings) => {
        for (const f of findings) console.log(`${f.ok ? 'ok  ' : 'FAIL'} ${f.agent}: ${f.text}`);
        if (findings.some((f) => !f.ok)) process.exitCode = 1;
      });
      return;
    }
    if (sub !== undefined) throw new OrcoError('invalid', `Unknown bridge command ${sub}`);
    void runBridge(values.config);
    return;
  }

  if (command === 'skill') {
    if (sub === undefined || sub === 'print') {
      process.stdout.write(skillText());
      return;
    }
    if (sub !== 'install') throw new OrcoError('invalid', 'Usage: orco skill [print] | orco skill install --for claude|codex|agents [--project] | --dir <dir>');
    const path = installSkill({ target: values.for, dir: values.dir, project: values.project });
    console.log(`Installed the orco skill at ${path}. Run this again after upgrading Orco to update it.`);
    return;
  }

  // Restoring replaces the database file, so it runs before anything opens it.
  if (command === 'restore') {
    if (target.kind !== 'sqlite') {
      throw new OrcoError('invalid', `Restore a ${target.kind === 'postgres' ? 'PostgreSQL' : 'MongoDB'} database with ${target.kind === 'postgres' ? 'pg_restore' : 'mongorestore'}, or copy a .db backup into it with orco migrate --from <backup.db> --to <url> --force (stop the server first)`);
    }
    if (!sub) throw new OrcoError('invalid', 'Usage: orco restore <backup file> [--force]');
    const { replaced } = restore(sub, dbText, { force: values.force });
    console.log(`Restored ${dbText} from ${sub}.${replaced ? ` The database it replaced is at ${replaced}.` : ''}`);
    return;
  }

  if (command === 'connect') {
    if (!sub) throw new OrcoError('invalid', 'Usage: orco connect <server address> [--dir <folder>] [--service] [--no-start]');
    const config = values.config === DEFAULT_BRIDGE_CONFIG ? DEFAULT_CONFIG : values.config;
    // Run through `npx <server>/install/…`: nothing is installed, so say how to run it again.
    const viaNpx = /[\\/]_npx[\\/]/.test(process.argv[1] ?? '');
    const again = viaNpx ? `npx -y ${sub.replace(/\/+$/, '')}/install/orco-${VERSION}.tgz` : 'orco';
    if (viaNpx && values.service) {
      throw new OrcoError(
        'invalid',
        `A service needs Orco installed for good, not run through npx. Install it, then run connect again:\n  npm install -g ${sub.replace(/\/+$/, '')}/install/orco-${VERSION}.tgz\n  orco connect ${sub} --service`,
      );
    }
    void connect(
      { server: sub, dir: resolve(values.dir ?? process.cwd()), config, tokenDir: DEFAULT_TOKEN_DIR, service: values.service === true },
      { out: (text) => console.log(text) },
    )
      .then(async () => {
        const findings = await doctor(loadBridgeConfig(config), process.env);
        const problems = findings.filter((f) => !f.ok);
        for (const f of problems) console.log(`  needs attention · ${f.agent}: ${f.text}`);
        if (!problems.length) console.log('Everything checks out.');
        if (values.service || values['no-start']) {
          if (!values.service) console.log(`Start it with: ${again} bridge`);
          return;
        }
        console.log(`Starting the bridge now. Ctrl+C stops it; start it again with: ${again} bridge`);
        await runBridge(config);
      })
      .catch((err: Error) => {
        console.error(err.message);
        process.exitCode = 1;
      });
    return;
  }

  if (command === 'sync') {
    if ((sub !== 'gitea' && sub !== 'github') || !args[0]) throw new OrcoError('invalid', 'Usage: orco sync gitea|github <config.json> [--once]');
    const config = loadForgeSyncConfig(args[0], sub);
    const orcoToken = process.env[config.orco.token_env];
    const forgeToken = process.env[config.forge.token_env];
    if (!orcoToken || !forgeToken) throw new OrcoError('invalid', `Set ${config.orco.token_env} and ${config.forge.token_env} first`);
    const sync = new ForgeSync(config, { orco: orcoToken, forge: forgeToken }, (m) => console.log(`${new Date().toISOString()} ${m}`));
    if (values.once) {
      void sync.runOnce().catch((err: Error) => {
        console.error(err.message);
        process.exitCode = 1;
      });
      return;
    }
    const stop = new AbortController();
    process.once('SIGINT', () => stop.abort());
    process.once('SIGTERM', () => stop.abort());
    console.log(`Syncing ${config.repos.map((r) => `${r.repo} ↔ ${r.project}`).join(', ')} every ${config.poll_seconds}s`);
    void sync.run(stop.signal);
    return;
  }

  // orco service (#125): run the server under the platform's service manager with one supervisor.
  if (command === 'service') {
    void (async () => {
    try {
      if (sub === 'install') for (const line of svc.install({ db: dbText, port: values.port, host: values.host }).lines) console.log(line);
      else if (sub === 'status') for (const line of svc.formatStatus(await svc.status({ port: values.port }))) console.log(line);
      else if (sub === 'stop' || sub === 'restart' || sub === 'start') console.log(svc.control(sub));
      else if (sub === 'logs') {
        const c = svc.readConfig();
        if (!c) throw new Error('Orco is not installed as a service here (in Docker: docker compose logs orco)');
        process.stdout.write(`${svc.tail(c.log, Number(args[0] ?? 100) || 100)}\n`);
      } else if (sub === 'uninstall') for (const line of svc.uninstall()) console.log(line);
      else if (sub === 'run') await svc.supervise();
      else throw new Error('Use: orco service install | status | start | stop | restart | logs [N] | uninstall');
    } catch (err) {
      console.error((err as Error).message);
      process.exitCode = 1;
    }
    })();
    return;
  }

  // orco update (#124): backs up, stages and trial-starts the new version, switches, or rolls back.
  if (command === 'update') {
    const restartCmd = values.restart ?? process.env.ORCO_RESTART_CMD;
    const repoDir = values.repo ?? resolve(dirname(fileURLToPath(import.meta.url)), '..');
    void update({
      repo: repoDir,
      db: dbText,
      ref: values.ref,
      restart: restartCmd ? restartCmd.split(/\s+/).filter(Boolean) : undefined,
      url: values.url ?? process.env.ORCO_PUBLIC_URL ?? `http://127.0.0.1:${values.port}`,
      log: (line) => console.log(`${new Date().toISOString()} ${line}`),
    }).then(
      (r) => {
        if (r.rolledBack) {
          console.error(`Rolled back to ${r.from.slice(0, 7)}: ${r.reason}`);
          process.exitCode = 3;
        }
      },
      (err: Error) => {
        console.error(`Update stopped before anything changed: ${err.message}`);
        process.exitCode = 1;
      },
    );
    return;
  }

  // orco tools (#131): every MCP tool, what it touches, and which levels may call it. No server needed.
  if (command === 'tools') {
    const order = ['read_only', 'comment', 'work_tickets', 'full'] as const;
    const who = (area: Area) => order.filter((l) => (LEVELS[l] as readonly Area[]).includes(area)).map((l) => LEVEL_TEXT[l]);
    const width = Math.max(...Object.keys(TOOLS).map((n) => n.length));
    for (const area of AREAS) {
      const names = Object.entries(TOOLS).filter(([, a]) => a === area).map(([n]) => n).sort();
      console.log(`\n${area}: ${AREA_TEXT[area]}  (${who(area).join(', ')})`);
      for (const name of names) console.log(`  ${name.padEnd(width)}  ${READ_ONLY_TOOLS.has(name) ? 'read-only' : 'writes'}`);
    }
    console.log(`\n${Object.keys(TOOLS).length} tools. Set an agent's level in its settings, or POST /api/agents/<name>/tool-level.`);
    return;
  }

  // orco vault export|import <dir> (#144): org memory as an Obsidian-compatible folder.
  if (command === 'vault') {
    const dir = args[0] ? resolve(args[0]) : undefined;
    if (!dir || (sub !== 'export' && sub !== 'import')) throw new OrcoError('invalid', 'Usage: orco vault export <dir> | orco vault import <dir>');
    const store = new Store(openStorage(target).db);
    if (sub === 'export') {
      const n = store.orgNotes.exportVault(dir);
      console.log(`Wrote ${n} org note${n === 1 ? '' : 's'} and INDEX.md to ${dir}. Open the folder in Obsidian; bring edits back with orco vault import ${args[0]}.`);
    } else {
      // Notes edited in the vault come back as the server's operator: the first org admin.
      const operator = store.orgAdmins()[0];
      if (!operator) throw new OrcoError('conflict', 'Make someone an org admin first; imported notes are written as them');
      const n = store.orgNotes.importVault(dir, operator);
      console.log(`Read ${n} note${n === 1 ? '' : 's'} from ${dir} as ${operator.name}; they are live.`);
    }
    return;
  }

  // orco policy check <file> (#120): no server or database needed.
  if (command === 'policy' && sub === 'check') {
    const file = args[0];
    if (!file) throw new OrcoError('invalid', 'Usage: orco policy check <file>');
    const result = checkPolicy(readFileSync(file, 'utf8'));
    if (!result.ok) {
      for (const e of result.errors) console.error(`✗ ${e}`);
      process.exitCode = 1;
      return;
    }
    console.log(`✓ ${file} is a valid policy (version ${POLICY_VERSION}). It will:`);
    for (const line of result.summary) console.log(`  - ${line}`);
    return;
  }

  // A backup uploaded over HTTPS (#149) is restored at start, before the database opens.
  const restoreDir = process.env.ORCO_BACKUP_DIR?.trim() || (target.kind === 'sqlite' ? dirname(resolve(target.path)) : process.cwd());
  if (command === 'serve') applyPending(restoreDir, target, (m) => console.log(`${new Date().toISOString()} ${m}`));
  const store = new Store(openStorage(target, { snapshotDir: process.env.ORCO_BACKUP_DIR?.trim() || (target.kind === 'sqlite' ? dirname(resolve(target.path)) : undefined), log: (m) => console.log(m) }).db, { limits: limitsFromEnv(), secretsKey: parseSecretsKey(process.env.ORCO_SECRETS_KEY), digest: digestFromEnv() });
  const key = sub && !['serve', 'list', 'backup', 'import', 'export-org', 'import-org'].includes(command) ? `${command} ${sub}` : command;

  switch (key) {
    case 'serve': {
      // Policies as a file (#120): a bad file stops the start, so a typo never loosens the guard rails.
      const policyErrors = store.policyFile.load();
      if (policyErrors.length) throw new OrcoError('invalid', `ORCO_POLICY_FILE has problems:\n${policyErrors.map((e) => `  - ${e}`).join('\n')}`);
      if (store.policyFile.loadedFrom) console.log(`Policy loaded from ${store.policyFile.loadedFrom}`);
      // ORCO_APP_BASE_URL is the same thing under the name a company hub uses (#143).
      if (!process.env.ORCO_PUBLIC_URL && process.env.ORCO_APP_BASE_URL) process.env.ORCO_PUBLIC_URL = process.env.ORCO_APP_BASE_URL;
      const publicUrl = process.env.ORCO_PUBLIC_URL || undefined;
      // Until someone has an account, a one-time code lets the first person set Orco up in the browser.
      const setupCode = store.onboarding.setupNeeded() ? randomBytes(9).toString('base64url') : undefined;
      const trust = trustProxySetting(process.env.ORCO_TRUST_PROXY);
      const proxyAuth = proxyAuthSetting(process.env.ORCO_AUTH_HEADER, process.env.ORCO_AUTH_LABEL, trust, process.env.ORCO_AUTH_SECRET);
      const oidcConfig = oidcSetting(process.env, publicUrl);
      const oidc = oidcConfig ? new Oidc(oidcConfig) : undefined;
      const { app, close, closeStreams, oauth } = createApp(store, { publicUrl, setupCode, proxyAuth, oidc, dbPath: target.kind === 'sqlite' ? resolve(target.path) : '',
        restore: process.env.ORCO_RESTORE_TOKEN?.trim()
          ? { token: process.env.ORCO_RESTORE_TOKEN.trim(), dir: restoreDir, onAccepted: () => shutdown('Restore upload', RESTART_EXIT) }
          : undefined,
        listen: { host: values.host, port: Number(values.port) } });
      const warning = target.kind === 'sqlite' ? networkFilesystemWarning(target.path) : null;
      if (warning) console.error(warning);
      const backups = backupsFromEnv(store);
      const backupTimer = backups
        ? setInterval(() => {
            try {
              backups.runIfDue();
            } catch (err) {
              console.error(`Scheduled backup failed: ${(err as Error).message}`);
            }
          }, 3600_000)
        : null;
      backupTimer?.unref();
      if (backups) {
        try {
          backups.runIfDue();
        } catch (err) {
          console.error(`Scheduled backup failed: ${(err as Error).message}`);
        }
      }
      if (trust !== undefined) app.set('trust proxy', trust);
      const port = Number(values.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new OrcoError('invalid', `Invalid port ${values.port}`);
      const server = app.listen(port, values.host, () => {
        console.log(`Orco ${VERSION} listening on http://${values.host}:${port}`);
        console.log(`  MCP endpoint: http://${values.host}:${port}/mcp`);
        console.log('  Agent sessions that were open before this start (or began while Orco was down) lose its tools until they reconnect (Claude Code: /mcp, then reconnect orco).');
        console.log(`  Database: ${dbName}${target.kind === 'sqlite' ? '' : ' (loaded into memory; one server per database)'}`);
        if (oauth) console.log(`  OAuth for cloud agents: on, issuer ${oauth.issuer}`);
        if (oidcConfig) console.log(`  Sign-in with ${oidcConfig.label}: on, issuer ${oidcConfig.issuer}, back to ${oidcConfig.redirectUri}`);
        if (proxyAuth) {
          console.log(`  Sign-in through ${proxyAuth.label}: on, from the ${proxyAuth.header} header of trusted proxies (${trust}) that send ORCO_AUTH_SECRET`);
          if (/uniquelocal|linklocal/.test(String(trust))) console.log('  ORCO_TRUST_PROXY covers whole networks; naming the proxy\'s exact address is safer.');
        }
        if (backups) console.log(`  Backups: every ${process.env.ORCO_BACKUP_HOURS || 24}h to ${process.env.ORCO_BACKUP_DIR}`);
        for (const line of phoneHints(values.host, port)) console.log(line);
        if (values.host !== '127.0.0.1' && values.host !== 'localhost') {
          console.log('  Not bound to localhost: put TLS in front of this (see docs/deploy.md).');
        }
        if (setupCode) {
          const base = serverBase(values);
          console.log('');
          console.log('  No one has an account yet. Open this link to set up Orco and make yours:');
          console.log(`  ${base}/#setup=${setupCode}`);
          console.log('  (or run: orco user add <your-name>)');
        }
        // Agents that run on Orco itself: they reach this server over loopback, like any bridge.
        const local = values.host === '0.0.0.0' || !values.host ? '127.0.0.1' : values.host === '::' ? '[::1]' : values.host.includes(':') ? `[${values.host}]` : values.host;
        hosted = new HostedRunner(store, `http://${local}:${port}`, { info: (m) => console.log(`${new Date().toISOString()} ${m}`), error: (m) => console.error(`${new Date().toISOString()} ${m}`) });
        hosted.start().catch((err: Error) => console.error(`Hosted agents did not start: ${err.message}`));
      });
      let hosted: HostedRunner | null = null;
      server.on('error', (err) => {
        console.error(`Could not listen on ${values.host}:${port}: ${err.message}`);
        process.exit(1);
      });
      const shutdown = (signal: string, code = 0) => {
        console.log(`${signal} received, shutting down`);
        if (backupTimer) clearInterval(backupTimer);
        void hosted?.stop();
        closeStreams();
        server.close();
        server.closeAllConnections();
        void close().finally(() => {
          store.db.close();
          process.exit(code);
        });
        setTimeout(() => process.exit(code || 1), 5_000).unref();
      };
      process.once('SIGINT', () => shutdown('SIGINT'));
      process.once('SIGTERM', () => shutdown('SIGTERM'));
      return;
    }
    case 'user add': {
      const [name] = args;
      if (!name) throw new OrcoError('invalid', 'Usage: orco user add <name> [--admin] [--email <login>]');
      if (values.email && !normalizeIdentity(values.email)) throw new OrcoError('invalid', `${values.email} is not a valid email or login`);
      const { participant, token } = store.createUser(name, { orgAdmin: values.admin });
      if (values.email) console.log(`${store.identities.link(null, name, values.email)} now signs in as ${name} through the sign-in proxy.`);
      const admin = store.isOrgAdmin(participant) ? ' (an org admin)' : '';
      const link = store.signins.createLink(null, name);
      console.log(`Created user ${name}${admin}. Send them this link to sign in (works once, for 7 days):\n${serverBase(values)}/#signin=${link.code}`);
      console.log(`Their token for the command line (shown once):\n${token}`);
      return;
    }
    case 'user email': {
      const [name, login] = args;
      if (!name || !login) throw new OrcoError('invalid', 'Usage: orco user email <name> <email or login> [--off]');
      if (values.off) {
        store.identities.unlink(null, name, login);
        console.log(`${login} no longer signs in as ${name}.`);
      } else {
        console.log(`${store.identities.link(null, name, login)} now signs in as ${name} through the sign-in proxy.`);
      }
      return;
    }
    case 'user signout': {
      const [name] = args;
      if (!name) throw new OrcoError('invalid', 'Usage: orco user signout <name>');
      const user = store.participantByName(name);
      if (!user || user.kind !== 'user') throw new OrcoError('not_found', `No user named ${name}`);
      const ended = store.signins.endAll(user.id);
      store.audit.record(null, 'session.end_all', { subject: `user:${name}`, detail: { ended } });
      console.log(`Signed ${name} out of ${ended} browser session${ended === 1 ? '' : 's'} and cancelled their unused sign-in links. To also stop their token, run orco token rotate ${name}.`);
      return;
    }
    case 'user link': {
      const [name] = args;
      if (!name) throw new OrcoError('invalid', 'Usage: orco user link <name>');
      const link = store.signins.createLink(null, name);
      console.log(`Sign-in link for ${name} (works once, for 7 days):\n${serverBase(values)}/#signin=${link.code}`);
      // --qr (#137): a code a phone scans, pointing at an address it can reach.
      if (values.qr) {
        const base = phoneBase(values);
        if (!base) console.log('\nNo address a phone can reach: set ORCO_PUBLIC_URL, or start the server with ORCO_HOST=0.0.0.0 on a network.');
        else {
          const url = `${base}/#signin=${link.code}`;
          // web/qr.js is the browser's encoder; loaded by URL so the build leaves it where it is.
          const hint = localOnly(process.env.ORCO_HOST) && !process.env.ORCO_PUBLIC_URL ? '\nThe server must listen beyond this PC for the phone to reach it: ORCO_HOST=0.0.0.0.' : '';
          void (import(new URL('../web/qr.js', import.meta.url).href) as Promise<{ qrText: (text: string) => string }>).then(({ qrText }) =>
            console.log(`\nScan with the phone's camera (${url}):\n${qrText(url)}${hint}`),
          );
        }
      }
      return;
    }
    case 'user admin': {
      const [name] = args;
      if (!name) throw new OrcoError('invalid', 'Usage: orco user admin <name> [--off]');
      store.setOrgAdmin(name, !values.off);
      console.log(values.off ? `${name} is no longer an org admin.` : `${name} is now an org admin: they see every project in the portfolio and manage groups, org policies and budgets.`);
      return;
    }
    case 'agent add': {
      const [owner, name] = args;
      if (!owner || !name) throw new OrcoError('invalid', 'Usage: orco agent add <owner> <name>');
      const { token } = store.createAgent(owner, name);
      console.log(`Created agent ${name} owned by ${owner}. Token (shown once):\n${token}`);
      return;
    }
    case 'export-org': {
      const dir = sub ? resolve(sub) : undefined;
      if (!dir) throw new OrcoError('invalid', 'Usage: orco export-org <folder>');
      mkdirSync(dir, { recursive: true });
      const bundle = exportOrg(store, null);
      writeFileSync(join(dir, 'orco-export.json'), JSON.stringify(bundle, null, 2));
      for (const [name, text] of Object.entries(exportCsv(bundle))) writeFileSync(join(dir, name), text);
      const tickets = bundle.projects.reduce((n, p) => n + p.tickets.length, 0);
      console.log(`Wrote ${bundle.people.length} people, ${bundle.projects.length} projects and ${tickets} tickets to ${dir} (orco-export.json, people.csv, tickets.csv, comments.csv).`);
      return;
    }
    case 'import-org': {
      if (!sub) throw new OrcoError('invalid', 'Usage: orco import-org <orco-export.json> (into a server with no projects yet)');
      const result = importOrg(store, null, JSON.parse(readFileSync(sub, 'utf8')));
      console.log(`Imported ${result.projects} projects, ${result.tickets} tickets and ${result.comments} comments; added ${result.people} people. Send people sign-in links (orco user link <name>); agents need new tokens (orco token rotate <name>).`);
      return;
    }
    case 'integration add': {
      const [name] = args;
      if (!name || !values.scopes) throw new OrcoError('invalid', `Usage: orco integration add <name> --scopes ${INTEGRATION_SCOPES.join(',')}`);
      const made = store.integrations.create(null, name, values.scopes);
      console.log(`Integration ${made.integration.name} (${made.integration.scopes.join(', ')}). Token (shown once):\n${made.token}`);
      return;
    }
    case 'integration list': {
      for (const i of store.integrations.list(null)) console.log(`${i.name}\t${i.scopes.join(',')}\tlast used ${i.lastUsedAt ?? 'never'}`);
      return;
    }
    case 'integration revoke': {
      const [name] = args;
      if (!name) throw new OrcoError('invalid', 'Usage: orco integration revoke <name>');
      store.integrations.revoke(null, name);
      console.log(`Revoked ${name}; its token stops working now.`);
      return;
    }
    case 'token rotate': {
      const [name] = args;
      if (!name) throw new OrcoError('invalid', 'Usage: orco token rotate <name>');
      console.log(`New token for ${name} (shown once):\n${store.rotateToken(name)}`);
      return;
    }
    case 'agent policy': {
      const [name, policy] = args;
      if (!name || !policy) throw new OrcoError('invalid', 'Usage: orco agent policy <agent> <open|ask|owner_only>');
      const settings = store.setTaskPolicy(null, name, policy as TaskPolicy);
      console.log(`${settings.name} now has task policy ${settings.taskPolicy}`);
      return;
    }
    case 'agent trust':
    case 'agent untrust': {
      const [name, user] = args;
      if (!name || !user) throw new OrcoError('invalid', `Usage: orco ${key} <agent> <user>`);
      const settings = store.setTrust(null, name, user, sub === 'trust');
      console.log(`${settings.name} trusts: ${settings.trusted.join(', ') || 'nobody beyond its owner'}`);
      return;
    }
    case 'backup': {
      const file = sub;
      if (!file) throw new OrcoError('invalid', 'Usage: orco backup <file>');
      backupTo(store.db, file);
      console.log(`Backed up ${dbName} to ${file}`);
      return;
    }
    case 'import': {
      const [project, file] = [sub, ...args];
      if (!project || !file || !values.as) {
        throw new OrcoError('invalid', 'Usage: orco import <project> <file.json|file.csv> --as <user> [--create-labels] [--create-milestones] [--dry-run]');
      }
      const person = store.participantByName(values.as);
      if (!person || person.kind !== 'user') throw new OrcoError('not_found', `No user named ${values.as}`);
      const rows = parseImport(readFileSync(file, 'utf8'), extname(file).toLowerCase() === '.csv' ? 'csv' : 'json');
      const result = importTickets(store, person, project, rows, {
        createLabels: values['create-labels'],
        createMilestones: values['create-milestones'],
        dryRun: values['dry-run'],
      });
      if (result.labelsCreated.length) console.log(`${result.dryRun ? 'Would create' : 'Created'} labels: ${result.labelsCreated.join(', ')}`);
      if (result.milestonesCreated.length) console.log(`${result.dryRun ? 'Would create' : 'Created'} milestones: ${result.milestonesCreated.join(', ')}`);
      for (const t of result.created) console.log(`${t.ref ?? `row ${t.row}`}\t${t.title}`);
      console.log(result.dryRun ? `Checked ${result.created.length} tickets; nothing was written (drop --dry-run to import).` : `Imported ${result.created.length} tickets into ${project}.`);
      return;
    }
    case 'audit export': {
      for (const entry of store.audit.all(Number(values.since ?? 0))) process.stdout.write(`${JSON.stringify(entry)}\n`);
      return;
    }
    case 'list': {
      for (const p of store.listParticipants()) console.log(`${p.kind}\t${p.name}${p.owner ? `\t(owner: ${p.owner})` : ''}`);
      return;
    }
    default:
      process.stderr.write(USAGE);
      process.exitCode = 1;
  }
}

/** The address people open, for links printed on the server: ORCO_PUBLIC_URL, or the address it listens on. */
function serverBase(values: { host?: string; port?: string }): string {
  const publicUrl = process.env.ORCO_PUBLIC_URL;
  const host = values.host === '0.0.0.0' || !values.host ? 'localhost' : values.host;
  return (publicUrl || `http://${host}:${values.port ?? '7420'}`).replace(/\/+$/, '');
}

/** The address a phone can open (#137): ORCO_PUBLIC_URL, else a LAN address, never localhost. */
function phoneBase(values: { host?: string; port?: string }): string | null {
  if (process.env.ORCO_PUBLIC_URL) return process.env.ORCO_PUBLIC_URL.replace(/\/+$/, '');
  if (values.host && !localOnly(values.host) && values.host !== '0.0.0.0') return `http://${values.host}:${values.port ?? '7420'}`;
  const ip = lanAddresses()[0];
  return ip ? `http://${ip}:${values.port ?? '7420'}` : null;
}

/**
 * ORCO_TRUST_PROXY: a hop count ("1": one proxy in front), or Express's list of proxy addresses or
 * names (loopback, uniquelocal, 10.0.0.2). Never "true": that trusts whatever X-Forwarded-For a client
 * sends, so anyone reaching Orco directly could dodge the sign-in limits by making up addresses.
 */
export function trustProxySetting(raw: string | undefined): number | string | undefined {
  const value = raw?.trim();
  if (!value || value === 'false' || value === '0') return undefined;
  if (/^\d+$/.test(value)) return Number(value);
  if (/^(true|yes|on|\*)$/i.test(value)) {
    throw new OrcoError(
      'invalid',
      `ORCO_TRUST_PROXY=${value} would trust any client's X-Forwarded-For. Set the number of proxies in front of Orco (like 1), or their addresses (loopback, uniquelocal, 10.0.0.2).`,
    );
  }
  // A range as wide as 0.0.0.0/0 is "true" by another name.
  for (const entry of value.split(',').map((e) => e.trim())) {
    const range = /^(.+)\/(\d{1,3})$/.exec(entry);
    if (range && Number(range[2]) < (range[1]!.includes(':') ? 16 : 8)) {
      throw new OrcoError('invalid', `ORCO_TRUST_PROXY range ${entry} would trust almost any client; name your proxies' addresses or a narrow range`);
    }
  }
  return value;
}

/**
 * Sign-in through a proxy: ORCO_AUTH_HEADER names the header a trusted proxy fills with the signed-in
 * login (like X-Forwarded-Email from oauth2-proxy). It needs ORCO_TRUST_PROXY set to the proxies'
 * addresses (with a hop count, or none, anyone who can reach Orco directly could send the header), and
 * ORCO_AUTH_SECRET, which the proxy sends in X-Orco-Auth-Secret: an address also covers every other
 * program on that host or network, which must not be able to sign in as anyone.
 */
export function proxyAuthSetting(
  header: string | undefined,
  label: string | undefined,
  trust: number | string | undefined,
  secret?: string,
): { header: string; label: string; secret: string } | undefined {
  const name = header?.trim();
  if (!name) return undefined;
  if (!/^[A-Za-z0-9-]{1,64}$/.test(name)) throw new OrcoError('invalid', `ORCO_AUTH_HEADER=${name} is not a header name`);
  if (/^(authorization|cookie|host|x-forwarded-for)$/i.test(name)) throw new OrcoError('invalid', `ORCO_AUTH_HEADER cannot be ${name}`);
  if (trust === undefined || typeof trust === 'number') {
    throw new OrcoError(
      'invalid',
      'ORCO_AUTH_HEADER needs ORCO_TRUST_PROXY set to the sign-in proxy\'s address (like loopback, uniquelocal or 10.0.0.2), not a hop count: otherwise anyone reaching Orco directly could send the header and sign in as anyone.',
    );
  }
  const key = secret?.trim() ?? '';
  if (key.length < 32) {
    throw new OrcoError(
      'invalid',
      'ORCO_AUTH_HEADER needs ORCO_AUTH_SECRET: at least 32 random characters (openssl rand -hex 32) that your proxy sends in the X-Orco-Auth-Secret header. Without it, anything else on the proxy\'s host or network could sign in as anyone.',
    );
  }
  return { header: name, label: label?.trim().slice(0, 40) || 'your sign-in provider', secret: key };
}

/**
 * Sign-in with an OpenID Connect provider: ORCO_OIDC_ISSUER, ORCO_OIDC_CLIENT_ID and
 * ORCO_OIDC_CLIENT_SECRET (registered with the redirect URI <ORCO_PUBLIC_URL>/auth/oidc/callback),
 * optionally ORCO_OIDC_LABEL ("Gitea") and ORCO_OIDC_DOMAINS (allowed email domains, comma-separated).
 */
export function oidcSetting(env: NodeJS.ProcessEnv, publicUrl: string | undefined): OidcConfig | undefined {
  const issuer = env.ORCO_OIDC_ISSUER?.trim();
  if (!issuer) return undefined;
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    throw new OrcoError('invalid', `ORCO_OIDC_ISSUER=${issuer} is not a URL`);
  }
  // Hub mode (#143): ORCO_OIDC_APP names the app; its groups decide access and roles.
  const app = env.ORCO_OIDC_APP?.trim().toLowerCase() || null;
  if (app && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(app)) throw new OrcoError('invalid', 'ORCO_OIDC_APP is an app slug, like orco');
  const clientId = env.ORCO_OIDC_CLIENT_ID?.trim() || (app ? app : undefined);
  const clientSecret = env.ORCO_OIDC_CLIENT_SECRET?.trim() ?? '';
  if (!clientId) throw new OrcoError('invalid', 'ORCO_OIDC_ISSUER needs ORCO_OIDC_CLIENT_ID (from registering Orco with the provider)');
  if (!clientSecret && !app) throw new OrcoError('invalid', 'ORCO_OIDC_ISSUER needs ORCO_OIDC_CLIENT_SECRET, unless ORCO_OIDC_APP sets up a public client with a company hub');
  publicUrl = publicUrl ?? env.ORCO_APP_BASE_URL;
  if (!publicUrl) throw new OrcoError('invalid', 'ORCO_OIDC_ISSUER needs ORCO_PUBLIC_URL (or ORCO_APP_BASE_URL): the provider sends people back to <it>/auth/oidc/callback');
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new OrcoError('invalid', 'ORCO_OIDC_ISSUER must be https (http only for a provider on this machine)');
  }
  const domains = (env.ORCO_OIDC_DOMAINS ?? '').split(',').map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
  return {
    issuer: issuer.replace(/\/+$/, ''),
    clientId,
    clientSecret,
    redirectUri: `${publicUrl.replace(/\/+$/, '')}/auth/oidc/callback`,
    label: env.ORCO_OIDC_LABEL?.trim().slice(0, 40) || url.hostname,
    domains,
    app,
  };
}

// Tashqi xizmatlar o'rniga vaqtinchalik Git repo va sinov buyruqlari.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ns-update-test-'));
  dirs.push(dir);
  const origin = join(dir, 'origin'),
    hub = join(dir, 'hub'),
    bin = join(dir, 'bin'),
    state = join(dir, 'state');
  for (const d of [origin, bin, state]) mkdirSync(d);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  const write = (path: string, value: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value);
  };
  git(origin, 'init', '-b', 'main');
  for (const script of ['auto-update.mjs', 'lib.mjs']) {
    const dest = join(origin, 'scripts/auto-update', script);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(resolve(import.meta.dirname, '..', script), dest);
  }
  write(join(origin, '.github/workflows/ci.yml'), 'jobs:\n  unit:\n');
  write(join(origin, 'hub.txt'), 'old');
  git(origin, 'add', '.');
  git(origin, 'commit', '-m', 'old');
  git(dir, 'clone', '-q', origin, hub);
  write(join(origin, 'hub.txt'), 'new');
  git(origin, 'commit', '-am', 'new');
  const sha = git(origin, 'rev-parse', 'HEAD');
  const compose = join(hub, 'infra/compose'),
    secrets = join(compose, 'secrets');
  mkdirSync(secrets, { recursive: true });
  write(join(compose, '.env'), 'PUBLIC_ORIGIN=https://test.invalid\n');
  write(join(secrets, 'admin_password'), 'test');
  function tool(name: string, body: string) {
    writeFileSync(join(bin, name), `#!${process.execPath}\n${body}`, { mode: 0o755 });
  }
  const trace = join(dir, 'trace');
  tool('gh', `console.log(JSON.stringify([{name:'unit',status:'completed',conclusion:'success'}]));`);
  tool('sleep', '');
  tool(
    'docker',
    `
    const fs=require('node:fs'), args=process.argv.slice(2);
    if(args.includes('psql')) console.log('0');
    if(args.includes('pg_dump')) {
      if(process.env.FAIL_DUMP) process.exit(1);
      fs.writeSync(1,Buffer.from('-- PostgreSQL database dump complete\\n'),0,36,257*1024*1024);
    }
    if(args.includes('--build')) {
      fs.appendFileSync(process.env.TRACE,'build\\n');
      if(process.env.CRASH_BUILD) process.kill(process.ppid,'SIGKILL');
    }
  `,
  );
  tool(
    'curl',
    `
    const fs=require('node:fs'), path=process.env.TRACE;
    if(!process.argv.includes('https://test.invalid/api/v1/healthz')) process.exit(1);
    const n=(fs.readFileSync(path,'utf8').match(/probe/g)||[]).length;
    fs.appendFileSync(path,'probe\\n');
    console.log(n===0?'<html/>\\n200 text/html':n===1?'{"db":"down","status":"degraded"}\\n503 application/json':'{"db":"ok","status":"ok"}\\n200 application/json');
  `,
  );
  const cycle = (extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, [join(hub, 'scripts/auto-update/auto-update.mjs')], {
      cwd: hub,
      encoding: 'utf8',
      timeout: 12000,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        NETSCHOOL_AUTO_UPDATE_DIR: state,
        TRACE: trace,
        ...extra,
      },
    });
  return { dir, hub, secrets, state, git, sha, cycle, tool, trace };
}

describe.skipIf(process.platform === 'win32')('hub update cycle', () => {
  test('an interrupted build resumes at the merged commit and checks actual API readiness', () => {
    const f = fixture();
    expect(f.cycle({ CRASH_BUILD: '1' }).signal).toBe('SIGKILL');
    expect(f.git(f.hub, 'rev-parse', 'HEAD')).toBe(f.sha);
    const saved = () => JSON.parse(readFileSync(join(f.state, 'state.json'), 'utf8'));
    expect(saved().pendingDeploy.sha).toBe(f.sha);
    const dump = readdirSync(f.secrets).find((n) => n.endsWith('.sql'));
    expect(statSync(join(f.secrets, dump ?? 'missing')).size).toBeGreaterThan(256 * 1024 * 1024);
    expect(f.cycle().status).toBe(0);
    expect(saved().deployed).toBe(f.sha);
    expect(saved().pendingDeploy).toBeUndefined();
    expect(readFileSync(f.trace, 'utf8').trim().split('\n')).toEqual(['build', 'build', 'probe', 'probe', 'probe']);
  });
  test('a failed dump preserves HEAD and publishes no partial SQL backup', () => {
    const f = fixture();
    const before = f.git(f.hub, 'rev-parse', 'HEAD');
    expect(f.cycle({ FAIL_DUMP: '1' }).status).toBe(1);
    expect(f.git(f.hub, 'rev-parse', 'HEAD')).toBe(before);
    expect(readdirSync(f.secrets)).toEqual(['admin_password']);
  });
  test('a new hub that returns HTTP 200 with the database down rolls back to the healthy commit', () => {
    const f = fixture();
    const before = f.git(f.hub, 'rev-parse', 'HEAD');
    const clock = join(f.dir, 'clock.cjs');
    writeFileSync(clock, 'let now = Date.now(); Date.now = () => (now += 60_000);');
    f.tool(
      'curl',
      `
      const newHub = require('node:fs').readFileSync('hub.txt', 'utf8') === 'new';
      console.log(JSON.stringify({ status: 'ok', db: newHub ? 'down' : 'ok' }));
      console.log('200 application/json');
    `,
    );
    expect(f.cycle({ NODE_OPTIONS: `--require="${clock}"` }).status).toBe(0);
    expect(f.git(f.hub, 'rev-parse', 'HEAD')).toBe(before);
    const saved = JSON.parse(readFileSync(join(f.state, 'state.json'), 'utf8'));
    expect(saved.failedSha).toBe(f.sha);
    expect(saved.pendingDeploy).toBeUndefined();
  });
  // Pin'ni ko'targan commit: hub eski MeshCentral va eski agentlar bilan qolib, keyin o'zini `dirty_checkout` deb to'xtatmasin.
  function pinBump() {
    const f = fixture();
    const origin = join(f.dir, 'origin'),
      mesh = join(f.dir, 'mesh'),
      path = 'infra/meshcentral/upstream';
    const local = ['-c', 'protocol.file.allow=always'];
    mkdirSync(mesh);
    // Har buyruq o'sha paytdagi pin bilan yoziladi: yig'ish eski manbadan bo'lsa ko'rinadi.
    const pin = `require('node:child_process').execFileSync('git',['rev-parse','HEAD'],{cwd:${JSON.stringify(join(f.hub, path))},encoding:'utf8'}).trim()`;
    const note = (what: string) => `require('node:fs').appendFileSync(process.env.TRACE,'${what} '+${pin}+'\\n');`;
    f.git(mesh, 'init', '-b', 'main');
    mkdirSync(join(mesh, 'agents'));
    writeFileSync(
      join(mesh, 'agents', 'check-releases.js'),
      `if(process.argv.slice(2).join(' ')!=='--output infra/meshcentral/agent-cache') process.exit(9);
      ${note('agents')} if((process.env.FAIL_AGENTS||'').split(' ').includes(${pin})) process.exit(1);`,
    );
    f.git(mesh, 'add', '.');
    f.git(mesh, 'commit', '-m', 'old');
    f.git(origin, ...local, 'submodule', 'add', mesh, path);
    f.git(origin, 'commit', '-m', 'add MeshCentral');
    f.git(f.hub, 'pull', '-q', '--ff-only');
    f.git(f.hub, ...local, 'submodule', 'update', '--init');
    const oldPin = f.git(mesh, 'rev-parse', 'HEAD');
    f.git(mesh, 'commit', '--allow-empty', '-m', 'new');
    const newPin = f.git(mesh, 'rev-parse', 'HEAD');
    f.git(join(origin, path), 'pull', '-q');
    f.git(origin, 'commit', '-am', 'bump MeshCentral');
    const before = f.git(f.hub, 'rev-parse', 'HEAD'),
      sha = f.git(origin, 'rev-parse', 'HEAD');
    f.tool(
      'docker',
      `const args=process.argv.slice(2);
      if(args.includes('psql')) console.log('0');
      if(args.includes('pg_dump')) console.log('-- PostgreSQL database dump complete');
      if(args.includes('--build')) { ${note('build')} }`,
    );
    // Yangi pin'dagi hub SICK_HUB bilan sog'lom bo'lmaydi.
    f.tool(
      'curl',
      `console.log(process.env.SICK_HUB && ${pin}==='${newPin}' ? '{"db":"down","status":"degraded"}' : '{"db":"ok","status":"ok"}');
      console.log('200 application/json');`,
    );
    const cycle = (extra: Record<string, string> = {}) =>
      f.cycle({
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'protocol.file.allow',
        GIT_CONFIG_VALUE_0: 'always',
        ...extra,
      });
    return {
      ...f,
      cycle,
      before,
      sha,
      oldPin,
      newPin,
      statePath: join(f.state, 'state.json'),
      saved: () => JSON.parse(readFileSync(join(f.state, 'state.json'), 'utf8')),
      calls: () => readFileSync(f.trace, 'utf8').trim().split('\n'),
      dirty: () => f.git(f.hub, 'status', '--porcelain', '--untracked-files=no'),
    };
  }
  test('a MeshCentral pin bump builds the new source with its agents and leaves the checkout clean', () => {
    const f = pinBump();
    expect(f.cycle().status).toBe(0);
    expect(f.calls()).toEqual([`agents ${f.newPin}`, `build ${f.newPin}`]);
    expect(f.saved().deployed).toBe(f.sha);
    expect(f.dirty()).toBe('');
  }, 30_000);
  test('a failed agent refresh rolls back to the old pin and its agents', () => {
    const f = pinBump();
    expect(f.cycle({ FAIL_AGENTS: f.newPin }).status).toBe(0);
    expect(f.calls()).toEqual([`agents ${f.newPin}`, `agents ${f.oldPin}`, `build ${f.oldPin}`]);
    expect(f.git(f.hub, 'rev-parse', 'HEAD')).toBe(f.before);
    expect(f.saved()).toMatchObject({ failedSha: f.sha });
    expect(f.saved().pendingDeploy).toBeUndefined();
    expect(f.dirty()).toBe('');
  }, 30_000);
  // Agentlar serveri javob bermasa eski hub umuman ko'tarilmay, har 5 daqiqada shu qadamda qotib qolardi.
  test('a rollback starts the old hub even when its agents cannot be downloaded', () => {
    const f = pinBump();
    const clock = join(f.dir, 'clock.cjs');
    writeFileSync(clock, 'let now = Date.now(); Date.now = () => (now += 60_000);');
    const env = { FAIL_AGENTS: f.oldPin, SICK_HUB: '1', NODE_OPTIONS: `--require="${clock}"` };
    expect(f.cycle(env).status).toBe(0);
    expect(f.calls()).toEqual([`agents ${f.newPin}`, `build ${f.newPin}`, `agents ${f.oldPin}`, `build ${f.oldPin}`]);
    expect(f.git(f.hub, 'rev-parse', 'HEAD')).toBe(f.before);
    expect(f.saved()).toMatchObject({ failedSha: f.sha });
    expect(f.saved().pendingDeploy).toBeUndefined();
    expect(readFileSync(join(f.state, 'auto-update.log'), 'utf8')).toContain('pnpm meshcentral:agents');
  }, 30_000);
  test('a deploy cut off between the merge and the submodule update resumes', () => {
    const f = pinBump();
    f.git(f.hub, 'pull', '-q', '--ff-only', '--no-recurse-submodules');
    expect(f.dirty()).toContain('infra/meshcentral/upstream');
    writeFileSync(f.statePath, JSON.stringify({ pendingDeploy: { prev: f.before, sha: f.sha, base: f.before } }));
    expect(f.cycle().status).toBe(0);
    expect(f.calls()).toEqual([`agents ${f.newPin}`, `build ${f.newPin}`]);
    expect(f.saved().deployed).toBe(f.sha);
    expect(f.dirty()).toBe('');
  }, 30_000);
  test('a release retry ships clean artifacts and cancels only replaced rollouts after a successful create', () => {
    const f = fixture();
    const sha = f.git(f.hub, 'rev-parse', 'HEAD');
    f.git(f.hub, 'remote', 'set-url', 'origin', f.hub);
    writeFileSync(join(f.hub, 'hub.txt'), 'dirty');
    writeFileSync(join(f.hub, 'local-only'), 'local');
    const saved = join(f.state, 'state.json');
    writeFileSync(saved, JSON.stringify({ release: { sha, base: sha, attempts: 0 } }));
    f.tool(
      'pnpm',
      `
      const fs = require('node:fs');
      if (process.argv.includes('release')) {
        if (fs.existsSync('local-only')) process.exit(1);
        fs.copyFileSync('hub.txt', 'netschool-test.nsu');
        fs.copyFileSync('hub.txt', 'netschool.zip');
        console.log("qo'lda o'rnatish (birinchi marta): " + process.cwd() + '/netschool.zip');
        console.log("paneldan yangilash: " + process.cwd() + '/netschool-test.nsu');
      }
    `,
    );
    f.tool(
      'curl',
      `
      const fs = require('node:fs');
      const method = process.argv[process.argv.indexOf('-X')+1];
      const path = new URL(process.argv.at(-1)).pathname;
      const action = id => ({id, status:'running', type:'update', packageName:'NetSchool',
        packageOs: id==='unix'?'linux':'windows', packageArch:'amd64',targets:[{deviceId:'pc',status:'pending'}]});
      fs.appendFileSync(process.env.TRACE,method+' '+path+'\\n');
      const id = path.split('/').at(-1);
      if(path.endsWith('/packages')) console.log('{"id":"package"}');
      else if(id==='actions' && method==='GET') console.log(JSON.stringify({actions:[action('unix'),action('win')]}));
      else if(id==='preview') console.log('{"deviceCount":2,"eligibleCount":1}');
      else if(id==='actions') {
        if(process.env.FAIL_CREATE) process.exit(22);
        console.log('{"id":"new"}');
      } else if(['new','unix','win'].includes(id)) console.log(JSON.stringify(action(id)));
    `,
    );
    expect(f.cycle({ FAIL_CREATE: '1' }).status).toBe(0);
    expect(readFileSync(f.trace, 'utf8')).not.toContain('/cancel');
    expect(JSON.parse(readFileSync(saved, 'utf8')).release.attempts).toBe(1);
    expect(f.cycle().status).toBe(0);
    const calls = readFileSync(f.trace, 'utf8');
    expect(calls).toContain('POST /api/v1/software/actions/win/cancel');
    expect(calls).not.toContain('/unix/cancel');
    expect(readFileSync(join(f.hub, 'apps/companion/out/netschool.zip'), 'utf8')).toBe('old');
    expect(JSON.parse(readFileSync(saved, 'utf8')).release).toBeUndefined();
    expect(existsSync(join(f.hub, 'local-only'))).toBe(true);
  });
});

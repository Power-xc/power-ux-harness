import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'install.mjs');
const made = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'skills-install-'));
  made.push(dir);
  return dir;
}

function install(dir, ...args) {
  const r = spawnSync(process.execPath, [SCRIPT, '--dir', dir, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
}

test('기본 설치는 .agents/skills 에 스킬 전체를 복사한다', () => {
  const dir = tmp();
  const { code, out } = install(dir);
  assert.equal(code, 0, out);
  assert.ok(existsSync(join(dir, '.agents/skills/ux-review/SKILL.md')));
  assert.ok(existsSync(join(dir, '.agents/skills/ux-review/references')));
  assert.ok(!existsSync(join(dir, '.claude')));
});

test('--tool both 는 두 위치에 설치한다', () => {
  const dir = tmp();
  assert.equal(install(dir, '--tool', 'both').code, 0);
  assert.ok(existsSync(join(dir, '.agents/skills/ux-review/SKILL.md')));
  assert.ok(existsSync(join(dir, '.claude/skills/ux-review/SKILL.md')));
});

test('--only 는 지정한 스킬만 설치한다', () => {
  const dir = tmp();
  const { code, out } = install(dir, '--only', 'ux-review,ux-review', '--tool', 'claude');
  assert.equal(code, 0, out);
  assert.deepEqual(readdirSync(join(dir, '.claude/skills')), [RECORD, 'ux-review']);
  const lines = out.match(/^설치 {2}.*$/gm);
  assert.equal(new Set(lines).size, lines.length, '두 번 적은 스킬도 한 번만 설치한다');
});

test('바뀐 파일은 --force 없이 보존하고 --force 로 덮어쓴다', () => {
  const dir = tmp();
  install(dir);
  const file = join(dir, '.agents/skills/ux-review/SKILL.md');
  writeFileSync(file, 'mine');
  const kept = install(dir);
  assert.equal(readFileSync(file, 'utf8'), 'mine');
  assert.match(kept.out, /충돌로 건너뛴 스킬 1/);
  assert.match(kept.out, /직접 고친 스킬은 두었습니다/);
  install(dir, '--force');
  assert.notEqual(readFileSync(file, 'utf8'), 'mine');
});

test('같은 이름의 다른 스킬이 있으면 폴더를 통째로 건너뛰어 파일을 섞지 않는다', () => {
  const dir = tmp();
  const own = join(dir, '.agents/skills/ux-review/SKILL.md');
  mkdirSync(dirname(own), { recursive: true });
  writeFileSync(own, 'another ux-review');
  const r = install(dir);
  assert.equal(readFileSync(own, 'utf8'), 'another ux-review');
  assert.equal(existsSync(join(dir, '.agents/skills/ux-review/references')), false);
  assert.ok(existsSync(join(dir, '.agents/skills/ux-a11y/SKILL.md')));
  assert.match(r.out, /충돌 {2}.*ux-review/);
});

const RECORD = `.${JSON.parse(readFileSync(join(SCRIPT, '..', '..', 'package.json'), 'utf8')).name}.json`;
const hashOf = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);

// 옛 버전이 설치한 파일처럼 만든다 — 파일 내용과 설치 기록을 함께 바꾼다
function asOldVersion(dir, files) {
  const root = join(dir, '.agents/skills');
  const record = JSON.parse(readFileSync(join(root, RECORD), 'utf8'));
  for (const [key, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, key)), { recursive: true });
    writeFileSync(join(root, key), text);
    record.files[key] = hashOf(text);
  }
  writeFileSync(join(root, RECORD), JSON.stringify(record));
  return (key) => join(root, key);
}

test('다시 설치하면 고치지 않은 파일은 새 버전으로 바꾸고 빠진 파일은 지운다', () => {
  const dir = tmp();
  install(dir);
  const at = asOldVersion(dir, {
    'ux-a11y/SKILL.md': 'old',
    'ux-a11y/references/gone.md': 'old',
    'ux-retired/SKILL.md': 'old',
  });
  const { code, out } = install(dir);
  assert.equal(code, 0, out);
  assert.notEqual(readFileSync(at('ux-a11y/SKILL.md'), 'utf8'), 'old');
  assert.ok(!existsSync(at('ux-a11y/references/gone.md')));
  assert.ok(!existsSync(at('ux-retired')));
  assert.match(out, /설치 0 · 갱신 1 · 삭제 2 · 충돌로 건너뛴 스킬 0/);
  assert.match(install(dir).out, /설치 0 · 갱신 0 · 삭제 0/);
});

test('직접 고친 파일은 새 버전에서 빠졌어도 지우지 않는다', () => {
  const dir = tmp();
  install(dir);
  const at = asOldVersion(dir, { 'ux-a11y/references/gone.md': 'old' });
  writeFileSync(at('ux-a11y/references/gone.md'), 'mine');
  assert.match(install(dir).out, /남김 {2}.*gone\.md/);
  assert.equal(readFileSync(at('ux-a11y/references/gone.md'), 'utf8'), 'mine');
  assert.ok(!readFileSync(at(RECORD), 'utf8').includes('gone.md'), '빠진 파일은 기록에서도 뺀다');
});

test('글자로 읽을 수 없는 바이트만 바뀌어도 고친 파일로 본다', () => {
  const dir = tmp();
  install(dir);
  const at = asOldVersion(dir, { 'ux-a11y/SKILL.md': Buffer.from([0xff]) });
  writeFileSync(at('ux-a11y/SKILL.md'), Buffer.from([0xfe]));
  assert.match(install(dir).out, /충돌로 건너뛴 스킬 1/);
});

test('이름의 대소문자만 바뀐 파일도 새 이름으로 설치한다', () => {
  for (const isEdited of [true, false]) {
    const dir = tmp();
    install(dir);
    const path = join(dir, '.agents/skills/ux-a11y/SKILL.md');
    const text = readFileSync(path, 'utf8');
    rmSync(path);
    const at = asOldVersion(dir, { 'ux-a11y/skill.md': isEdited ? 'old' : text });
    assert.match(install(dir).out, /충돌로 건너뛴 스킬 0/);
    assert.deepEqual(readdirSync(at('ux-a11y')).filter((name) => /^skill\.md$/i.test(name)), ['SKILL.md']);
    assert.equal(readFileSync(path, 'utf8'), text);
  }
});

test('기록에 적혀 있어도 이 하네스의 스킬이 아닌 파일은 지우지 않는다', () => {
  const dir = tmp();
  install(dir);
  const others = ['ux-a11y/../../../notes.md', '../../notes.md', 'my-skill/SKILL.md', 'my-skill/../ux-a11y/SKILL.md'];
  const audit = readFileSync(join(dir, '.agents/skills/ux-a11y/SKILL.md'), 'utf8');
  const at = asOldVersion(dir, Object.fromEntries(others.map((key) => [key, key.includes('a11y/S') ? audit : 'mine'])));
  const record = JSON.parse(readFileSync(at(RECORD), 'utf8'));
  writeFileSync(at(RECORD), JSON.stringify({ ...record, pending: record.files }));
  assert.match(install(dir).out, /갱신 0 · 삭제 0/);
  for (const key of others) assert.ok(existsSync(at(key)), key);
});

test('링크를 따라가 프로젝트 밖의 파일을 바꾸지 않는다', () => {
  const outside = tmp();
  for (const linked of ['ux-a11y', 'ux-a11y/references', 'ux-a11y/SKILL.md', RECORD]) {
    const dir = tmp();
    install(dir);
    const at = asOldVersion(dir, { 'ux-a11y/SKILL.md': 'old', 'ux-a11y/references/gone.md': 'old' });
    const target = join(outside, linked.replaceAll('/', '-'));
    renameSync(at(linked), target);
    symlinkSync(target, at(linked));
    const files = linked === 'ux-a11y' ? ['SKILL.md', 'references/gone.md'] : linked.endsWith('s') ? ['gone.md'] : [''];
    const before = files.map((name) => readFileSync(join(target, name), 'utf8'));
    const { code, out } = install(dir, '--force');
    assert.equal(code, 0, out);
    assert.deepEqual(files.map((name) => readFileSync(join(target, name), 'utf8')), before, linked);
    if (linked !== RECORD) assert.ok(lstatSync(at(linked)).isSymbolicLink() && /링크이거나/.test(out), `${linked}: 사용자의 링크도 그대로 둔다`);
  }
});

test('새 버전에서 빠진 스킬의 폴더가 링크면 그 너머의 파일을 지우지 않는다', () => {
  const [dir, outside] = [tmp(), tmp()];
  install(dir);
  const at = asOldVersion(dir, { 'ux-retired/SKILL.md': 'old' });
  renameSync(at('ux-retired'), join(outside, 'mine'));
  symlinkSync(join(outside, 'mine'), at('ux-retired'));
  assert.match(install(dir).out, /삭제 0/);
  assert.equal(readFileSync(join(outside, 'mine/SKILL.md'), 'utf8'), 'old');
});

test('도중에 실패해도 기록이 남아 다음 버전이 이어서 갱신한다', { skip: process.getuid?.() === 0 }, () => {
  const dir = tmp();
  install(dir);
  const at = asOldVersion(dir, { 'ux-a11y/SKILL.md': 'old', 'ux-writing/SKILL.md': 'old' });
  chmodSync(at('ux-writing'), 0o555);
  const failed = install(dir);
  chmodSync(at('ux-writing'), 0o755);
  assert.equal(failed.code, 1, failed.out);
  assert.match(failed.out, /오류: .*EACCES/);
  const { files } = JSON.parse(readFileSync(at(RECORD), 'utf8'));
  assert.equal(files['ux-a11y/SKILL.md'], hashOf(readFileSync(at('ux-a11y/SKILL.md'), 'utf8')));
  assert.match(install(dir).out, /갱신 1 · 삭제 0 · 충돌로 건너뛴 스킬 0/);
});

test('강제로 끝난 실행이 쓰던 파일은 더 새 버전에서도 직접 고친 파일로 보지 않는다', () => {
  const dir = tmp();
  install(dir);
  const at = asOldVersion(dir, { 'ux-a11y/SKILL.md': 'old', 'ux-writing/SKILL.md': 'old' });
  const record = JSON.parse(readFileSync(at(RECORD), 'utf8'));
  writeFileSync(at('ux-a11y/SKILL.md'), 'middle');
  writeFileSync(at(RECORD), JSON.stringify({ ...record, pending: { 'ux-a11y/SKILL.md': hashOf('middle'), 'ux-writing/SKILL.md': hashOf('middle') } }));
  const { pid } = spawnSync(process.execPath, ['-e', '']);
  const temps = [`ux-a11y/SKILL.md.${pid}.tmp`, `${RECORD}.${pid}.tmp`];
  for (const name of temps) writeFileSync(at(name), 'half');
  const others = ['ux-a11y/SKILL.md.tmp', `ux-a11y/SKILL.md.${process.pid}.tmp`];
  for (const name of others) writeFileSync(at(name), 'mine');
  assert.match(install(dir).out, /갱신 2 · 삭제 0 · 충돌로 건너뛴 스킬 0/);
  assert.ok(temps.every((name) => !existsSync(at(name))), '남은 임시 파일을 치운다');
  assert.ok(others.every((name) => existsSync(at(name))), '사용자의 파일과 지금 도는 설치의 임시 파일은 둔다');
  assert.equal(JSON.parse(readFileSync(at(RECORD), 'utf8')).pending, undefined);
});

test('기록할 수 없으면 파일을 바꾸기 전에 멈춘다', () => {
  const dir = tmp();
  install(dir);
  const at = asOldVersion(dir, { 'ux-a11y/SKILL.md': 'old' });
  rmSync(at(RECORD));
  mkdirSync(at(RECORD));
  const { code, out } = install(dir, '--force');
  assert.equal(code, 1, out);
  assert.equal(readFileSync(at('ux-a11y/SKILL.md'), 'utf8'), 'old');
});

test('줄바꿈만 다른 파일은 고친 것으로 보지 않는다', () => {
  const dir = tmp();
  install(dir);
  const file = join(dir, '.agents/skills/ux-a11y/SKILL.md');
  writeFileSync(file, readFileSync(file, 'utf8').replaceAll('\n', '\r\n'));
  assert.match(install(dir).out, /충돌로 건너뛴 스킬 0/);
});

test('설치 기록이 없는 옛 설치는 두고, --force 로 한 번 덮어쓰면 다음부터 갱신된다', () => {
  const dir = tmp();
  install(dir);
  const root = join(dir, '.agents/skills');
  rmSync(join(root, RECORD));
  writeFileSync(join(root, 'ux-a11y/SKILL.md'), 'old');
  const kept = install(dir);
  assert.equal(readFileSync(join(root, 'ux-a11y/SKILL.md'), 'utf8'), 'old');
  assert.match(kept.out, /설치 기록.*없는 스킬/);
  assert.match(install(dir, '--force').out, /갱신 1 .*충돌로 건너뛴 스킬 0/);
  const at = asOldVersion(dir, { 'ux-a11y/SKILL.md': 'old' });
  assert.match(install(dir).out, /갱신 1 /);
  assert.notEqual(readFileSync(at('ux-a11y/SKILL.md'), 'utf8'), 'old');
});

test('--only 는 다른 스킬의 설치 기록을 지우지 않는다', () => {
  const dir = tmp();
  install(dir);
  const before = readFileSync(join(dir, '.agents/skills', RECORD), 'utf8');
  install(dir, '--only', 'ux-a11y');
  assert.equal(readFileSync(join(dir, '.agents/skills', RECORD), 'utf8'), before);
});

test('--dry-run 은 파일을 만들지 않는다', () => {
  const dir = tmp();
  const { code, out } = install(dir, '--dry-run');
  assert.equal(code, 0, out);
  assert.ok(!existsSync(join(dir, '.agents')));
  assert.match(out, /설치 예정/);
  install(dir);
  const at = asOldVersion(dir, { 'ux-a11y/SKILL.md': 'old', 'ux-a11y/references/gone.md': 'old' });
  const record = readFileSync(at(RECORD), 'utf8');
  assert.match(install(dir, '--dry-run').out, /삭제 예정/);
  assert.ok(existsSync(at('ux-a11y/references/gone.md')) && readFileSync(at('ux-a11y/SKILL.md'), 'utf8') === 'old');
  assert.equal(readFileSync(at(RECORD), 'utf8'), record);
});

test('--dir 값의 공백을 지워 다른 폴더에 설치하지 않는다', () => {
  const dir = tmp();
  for (const name of ['my dir', 'my dir ']) mkdirSync(join(dir, name));
  assert.equal(install(join(dir, 'my dir ')).code, 0);
  assert.ok(existsSync(join(dir, 'my dir ', '.agents')) && !existsSync(join(dir, 'my dir', '.agents')));
});

test('값이 빠진 옵션과 없는 폴더는 설치하지 않고 종료 코드 2로 끝난다', () => {
  const dir = tmp();
  for (const args of [['--dir', '--dry-run'], ['--dir', ''], ['--only', ','], ['--dir', join(dir, 'typo')]]) {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 2, args.join(' '));
  }
  assert.ok(!existsSync(join(dir, '.agents')));
  assert.ok(!existsSync(join(dir, 'typo')));
});

test('알 수 없는 id 는 종료 코드 2로 실패한다', () => {
  const dir = tmp();
  const { code, out } = install(dir, '--only', 'ux-nope');
  assert.equal(code, 2);
  assert.match(out, /ux-nope/);
  assert.ok(!existsSync(join(dir, '.agents')));
});

test('--list 는 스킬 id 와 첫 문장을 출력한다', () => {
  const { code, out } = install(tmp(), '--list');
  assert.equal(code, 0);
  assert.match(out, /^ux-review {2}.+\.$/m);
});

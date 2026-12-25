#!/usr/bin/env node
// 스킬을 프로젝트의 .agents/skills 또는 .claude/skills 로 복사한다.
// 설치한 파일의 지문을 함께 남겨, 다음에 설치할 때 직접 고친 파일만 두고 나머지를 새 버전으로 바꾼다.
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKILLS_DIR = join(PACKAGE_ROOT, "skills");
const {
  name: PACKAGE,
  version: VERSION,
  homepage,
} = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8"));
const RECORD_FILE = `.${PACKAGE}.json`;
const SKILL_PREFIX = `${listSkillIds()[0].split("-")[0]}-`;
const FAILURE_CODE = 1;
const USAGE_ERROR_CODE = 2;
const TOOL_DIRS = { agents: ".agents/skills", claude: ".claude/skills" };
const TOOL_CHOICES = ["agents", "claude", "both"];
const FIRST_SENTENCE = /^.*?[.。](?=\s|$)/;

const USAGE = `사용법: npx github:${new URL(homepage).pathname.slice(1)} [옵션]

옵션:
  --tool <agents|claude|both>  설치 위치 (기본 agents)
                               agents → <dir>/.agents/skills  (Codex·Cursor·Gemini CLI·GitHub Copilot 등)
                               claude → <dir>/.claude/skills
  --only <id,id>               지정한 스킬만 설치
  --dir <프로젝트>             설치할 프로젝트 폴더 (기본 현재 폴더)
  --force                      직접 고친 파일도 덮어쓴다(없으면 그 스킬 폴더를 통째로 건너뜀)
  --dry-run                    파일을 쓰지 않고 할 일만 출력한다
  --list                       설치 가능한 스킬 목록을 출력한다
  -h, --help                   이 도움말

다시 실행하면 새 버전으로 갱신한다. 무엇을 설치했는지는 설치 위치의 ${RECORD_FILE} 에 남는다.`;

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = {
    tool: "agents",
    only: null,
    dir: process.cwd(),
    force: false,
    dryRun: false,
    list: false,
  };
  const valueOf = (i, flag) => {
    const value = argv[i + 1];
    if (!value?.trim() || value.startsWith("-")) throw new UsageError(`${flag} 값이 필요하다`);
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tool") opts.tool = valueOf(i++, arg);
    else if (arg === "--only")
      opts.only = valueOf(i++, arg)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    else if (arg === "--dir") opts.dir = resolve(valueOf(i++, arg));
    else if (arg === "--force") opts.force = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--list") opts.list = true;
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else throw new UsageError(`알 수 없는 옵션: ${arg}`);
  }
  if (!TOOL_CHOICES.includes(opts.tool)) throw new UsageError(`--tool 은 ${TOOL_CHOICES.join("|")} 중 하나여야 한다`);
  if (opts.only?.length === 0) throw new UsageError("--only 값이 필요하다");
  if (!statSync(opts.dir, { throwIfNoEntry: false })?.isDirectory()) throw new UsageError(`폴더가 없다: ${opts.dir}`);
  return opts;
}

function listSkillIds() {
  return readdirSync(SKILLS_DIR)
    .filter((n) => statSync(join(SKILLS_DIR, n)).isDirectory())
    .sort();
}

function descriptionOf(id) {
  const text = readFileSync(join(SKILLS_DIR, id, "SKILL.md"), "utf8");
  const m = text.match(/^description:\s*"?(.*?)"?\s*$/m);
  const description = m ? m[1] : "";
  return (description.match(FIRST_SENTENCE) ?? [description])[0];
}

function listFilesRecursive(dir, base = dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) listFilesRecursive(full, base, out);
    else out.push(full.slice(base.length + 1));
  }
  return out;
}

// 줄바꿈만 다른 파일(윈도우에서 받은 저장소)은 같은 파일로 본다
function digest(path) {
  const bytes = readFileSync(path, "latin1").replaceAll("\r\n", "\n");
  return createHash("sha256").update(bytes, "latin1").digest("hex").slice(0, 16);
}

const digestAt = (root, key) => (existsSync(join(root, key)) ? digest(join(root, key)) : null);

// 기록은 프로젝트에 든 파일이라 믿지 않는다. 이 하네스의 스킬 폴더 밖을 가리키는 항목을 받으면 남의 파일을 지울 수 있다.
function isOwnKey(key) {
  const parts = key.split("/");
  const isPlain = parts.length > 1 && !key.includes("\\") && !parts.some((part) => ["", ".", ".."].includes(part));
  return isPlain && key.startsWith(SKILL_PREFIX);
}

// 기록이 없거나 깨졌으면 아무것도 설치하지 않은 것으로 본다 — 그러면 다른 파일은 모두 직접 고친 것으로 보아 덮어쓰지 않는다.
// pending 은 쓰는 도중에 끊긴 실행이 쓰려던 내용이다. 지금 파일이 그것과 같으면 우리가 쓴 파일이다.
function readRecord(root) {
  const ownFiles = (files) => Object.entries(files ?? {}).filter(([key]) => isOwnKey(key));
  const isWritten = ([key, hash]) => !obstacleOn(root, key) && digestAt(root, key) === hash;
  try {
    const { files, pending } = JSON.parse(readFileSync(join(root, RECORD_FILE), "utf8"));
    return Object.fromEntries([...ownFiles(files), ...ownFiles(pending).filter(isWritten)]);
  } catch {
    return {};
  }
}

// 옆에 쓴 뒤 이름을 바꾼다. 도중에 멈춰도 잘린 파일이 남지 않고, 그 자리에 링크가 있어도 링크가 가리키는 파일은 그대로다.
function replaceFile(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, data, { flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function writeRecord(root, files, pending) {
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));
  replaceFile(join(root, RECORD_FILE), `${JSON.stringify({ version: VERSION, files: sorted, pending }, null, 2)}\n`);
}

function isRunning(pid) {
  try {
    return process.kill(pid, 0);
  } catch (e) {
    return e.code === "EPERM";
  }
}

// 강제로 끝난 실행이 남긴 임시 파일을 치운다. 지금 돌고 있는 다른 설치의 것은 둔다.
function sweepTemps(path) {
  const dir = dirname(path);
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    const pid = name.startsWith(`${basename(path)}.`)
      ? name.slice(basename(path).length).match(/^\.(\d+)\.tmp$/)?.[1]
      : null;
    if (pid && !isRunning(Number(pid))) rmSync(join(dir, name), { force: true });
  }
}

// 파일을 둘 자리에 링크나 종류가 다른 파일이 있으면 그 경로를 돌려준다. 링크를 따라가 쓰면 프로젝트 밖의 파일이 바뀐다.
function obstacleOn(root, key) {
  const parts = key.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const path = join(root, ...parts.slice(0, i));
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!(i < parts.length ? stat.isDirectory() : stat.isFile())) return path;
  }
  return null;
}

// 파일마다 할 일을 정한다: 설치 · 같음 · 갱신(설치한 그대로) · 충돌(직접 고침) · 막힘, 새 버전에서 빠진 파일은 삭제 · 남김(직접 고침) · 없음
// 빠진 파일을 앞에 둔다. 대소문자를 구분하지 않는 컴퓨터에서는 이름의 대소문자만 바뀐 파일이 같은 파일이라, 옛 이름을 지울 때 새 이름도 사라진다.
function planSkill(id, root, record) {
  const recordedAs = (key) =>
    Object.entries(record)
      .filter(([name]) => name.toLowerCase() === key.toLowerCase())
      .map(([, hash]) => hash);
  const srcDir = join(SKILLS_DIR, id);
  const files = (existsSync(srcDir) ? listFilesRecursive(srcDir) : []).map((rel) => {
    const key = [id, ...rel.split(sep)].join("/");
    const file = { key, dest: join(root, key), src: join(srcDir, rel), next: digest(join(srcDir, rel)) };
    const obstacle = obstacleOn(root, key);
    if (obstacle) return { ...file, dest: obstacle, action: "막힘" };
    if (!existsSync(file.dest)) return { ...file, action: "설치" };
    const now = digest(file.dest);
    const known = recordedAs(key).includes(now) ? "갱신" : "충돌";
    return { ...file, action: now === file.next ? "같음" : known };
  });
  const keys = new Set(files.map((f) => f.key));
  const goneAction = (key) => {
    if (obstacleOn(root, key)) return "남김";
    const now = digestAt(root, key);
    if (now === null) return "없음";
    return now === record[key] ? "삭제" : "남김";
  };
  const gone = Object.keys(record).filter((key) => key.startsWith(`${id}/`) && !keys.has(key));
  return [...gone.map((key) => ({ key, dest: join(root, key), action: goneAction(key) })), ...files];
}

function removeFile(path, root) {
  rmSync(path);
  for (let dir = dirname(path); dir !== root && readdirSync(dir).length === 0; dir = dirname(dir)) rmdirSync(dir);
}

// 직접 고친 파일이 하나라도 있으면 폴더를 통째로 건너뛴다 — 파일 단위로 섞으면 옛 SKILL.md와 새 references가 한 폴더에 남는다.
function skipReason(id, root, plan, record, opts) {
  const blocked = plan.find((f) => f.action === "막힘");
  if (blocked) {
    return { text: `${blocked.dest} — 링크이거나 종류가 다른 파일이라 ${id} 를 건너뜀 (설치하려면 지우고 다시 실행)` };
  }
  const conflicts = plan.filter((f) => f.action === "충돌");
  if (conflicts.length === 0 || opts.force) return null;
  const isRecorded = Object.keys(record).some((key) => key.startsWith(`${id}/`));
  const why = isRecorded ? "직접 고친 파일이 있어" : "내용이 다른 같은 이름의 스킬이 있어";
  const names = conflicts.map((f) => f.key.slice(id.length + 1)).join(", ");
  const text = `${join(root, id)} — ${why} 폴더를 통째로 건너뜀 (${names} · 덮어쓰려면 --force)`;
  return { text, hint: isRecorded ? "고침" : "모름" };
}

function applyFile({ key, src, dest, next, action }, root, record, opts, tally) {
  const isLost = action === "같음" && !existsSync(dest);
  const verb = action === "충돌" ? "갱신" : isLost ? "설치" : action;
  if (verb === "남김") console.log(`남김  ${dest} — 새 버전에서 빠졌지만 직접 고친 파일이라 두었다`);
  if (verb in tally) {
    if (!opts.dryRun && verb === "삭제") removeFile(dest, root);
    else if (!opts.dryRun && verb !== "남김") replaceFile(dest, readFileSync(src));
    if (verb !== "남김") console.log(`${verb}${opts.dryRun ? " 예정" : ""}  ${dest}`);
    tally[verb]++;
  }
  if (next) record[key] = next;
  else delete record[key];
}

// 쓰려는 내용을 먼저 기록하고, 실제로 바꾼 파일만큼만 고쳐 다시 적는다. 기록이 어긋나면 다음 버전이 새 파일을 「직접 고친 파일」로 오해한다.
function installTo(root, ids, opts, tally) {
  const record = readRecord(root);
  const before = JSON.stringify(record);
  const retired = Object.keys(record).map((key) => key.split("/")[0]);
  const work = [...new Set(opts.only ?? [...ids, ...retired])].flatMap((id) => {
    const plan = planSkill(id, root, record);
    const skip = skipReason(id, root, plan, record, opts);
    if (!skip) return plan;
    tally.skipped.push(skip);
    console.log(`충돌  ${skip.text}`);
    return [];
  });
  const pending = Object.fromEntries(work.filter((f) => f.next && f.action !== "같음").map((f) => [f.key, f.next]));
  const isWriting = !opts.dryRun && Object.keys(pending).length > 0;
  if (!opts.dryRun) [join(root, RECORD_FILE), ...work.filter((f) => f.next).map((f) => f.dest)].forEach(sweepTemps);
  if (isWriting) writeRecord(root, record, pending);
  try {
    for (const file of work) applyFile(file, root, record, opts, tally);
  } finally {
    if (isWriting || (!opts.dryRun && JSON.stringify(record) !== before)) writeRecord(root, record);
  }
}

function targetRoots(opts) {
  const tools = opts.tool === "both" ? ["agents", "claude"] : [opts.tool];
  return tools.map((t) => join(opts.dir, TOOL_DIRS[t]));
}

function printSkipped(skipped) {
  if (skipped.some((s) => s.hint === "고침"))
    console.log("\n직접 고친 스킬은 두었습니다. 새 버전을 쓰려면 고친 내용을 옮겨 적은 뒤 --force 로 덮어쓰세요.");
  if (skipped.some((s) => s.hint === "모름"))
    console.log(
      `\n설치 기록(${RECORD_FILE})이 없는 스킬은 옛 버전 그대로인지 직접 고친 것인지 알 수 없어 두었습니다. 고친 적이 없으면 --force 로 한 번 덮어쓰세요. 다음부터는 저절로 갱신됩니다.\n다른 곳에서 만든 같은 이름의 스킬이면 하나만 남기세요. 설명이 겹치면 어느 쪽이 켜질지 알 수 없습니다.`,
    );
}

function run(argv) {
  const opts = parseArgs(argv);
  if (opts.help) return console.log(USAGE);
  const all = listSkillIds();
  if (opts.list) {
    for (const id of all) console.log(`${id}  ${descriptionOf(id)}`);
    return;
  }
  const unknown = (opts.only ?? []).filter((id) => !all.includes(id));
  if (unknown.length > 0) {
    throw new UsageError(`알 수 없는 스킬: ${unknown.join(", ")}\n설치 가능: ${all.join(", ")}`);
  }
  const tally = { 설치: 0, 갱신: 0, 삭제: 0, 남김: 0, skipped: [] };
  const roots = targetRoots(opts);
  for (const root of roots) installTo(root, all, opts, tally);
  console.log(
    `${opts.dryRun ? "[dry-run] " : ""}설치 ${tally.설치} · 갱신 ${tally.갱신} · 삭제 ${tally.삭제} · 충돌로 건너뛴 스킬 ${tally.skipped.length} · 위치 ${roots.join(", ")}`,
  );
  printSkipped(tally.skipped);
}

try {
  run(process.argv.slice(2));
} catch (e) {
  if (e instanceof UsageError) {
    console.error(`오류: ${e.message}\n\n${USAGE}`);
    process.exit(USAGE_ERROR_CODE);
  }
  if (!e.syscall) throw e;
  console.error(`오류: 파일을 읽거나 쓸 수 없다 — ${e.message}\n고친 뒤 다시 실행하면 이어서 설치한다.`);
  process.exit(FAILURE_CODE);
}

// 本机路径统一在这里解析 —— 内核、测试、安装器都从这拿，谁的用户名、谁把东西装在哪个盘，
// 都不再写死在源码里。优先级一律是：环境变量 > she/local-paths.json（安装器写的）> 常见默认位置。
//
// 可用的环境变量（给想手动指定的人）：
//   QQ_BRIDGE_DIR       QQ 桥接（qq-bridge）目录
//   SHE_CLIPS_DIR       房间视频根目录（缺省是仓库里的 clips/）
//   SHE_PET_ID          桌面上那只角色的包名（%USERPROFILE%\.dsh\pets\ 下的文件夹名）
//   PET_PLUGIN_DIR      桌宠插件 dsh-pet 的目录（缺省自动找）
//   FFMPEG_BIN          ffmpeg / ffprobe 所在目录（缺省直接用 PATH 里的）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SHE_DIR = HERE;

/** 开头的 ~ 换成当前用户目录，其余原样返回。 */
export function expandHome(p) {
  if (typeof p !== 'string' || !p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** she/local-paths.json：安装器按这台机器的实际情况写下的路径。没有就当空。 */
export function localPaths() {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(HERE, 'local-paths.json'), 'utf8'));
    return o && typeof o === 'object' ? o : {};
  } catch {
    return {};
  }
}

/** 仓库根目录（she/ 的上一级）。 */
export function projectRoot() {
  return path.resolve(HERE, '..');
}

/**
 * QQ 桥接目录：环境变量 > 安装器记下的 local-paths.json > 官方默认安装位置 > 发布包自带的那份。
 * 最后这条兜底是为了「还没跑安装.bat 的新机器」也能直接找到包内的 qq-bridge/。
 */
export function bridgeDir() {
  const env = expandHome(process.env.QQ_BRIDGE_DIR);
  if (env) return path.resolve(env);
  const local = expandHome(localPaths().bridgeDir);
  if (local) return path.resolve(local);
  const official = path.join(os.homedir(), 'Documents', 'deepseek-harness', 'default-workspace', 'qq-bridge');
  if (fs.existsSync(path.join(official, 'package.json'))) return official;
  const bundled = path.join(projectRoot(), 'qq-bridge');
  if (fs.existsSync(path.join(bundled, 'package.json'))) return bundled;
  return official;
}
export const resolveBridgeDir = bridgeDir;

/**
 * 房间视频根目录。发布包里视频在仓库的 clips/；
 * 作者本机是 she/ 的上两级（桌面「镜头」），保留这条兜底。
 */
export function resolveClipsRoot() {
  const env = expandHome(process.env.SHE_CLIPS_DIR);
  if (env) return path.resolve(env);
  const local = expandHome(localPaths().clipsDir);
  if (local) return path.resolve(local);
  const sibling = path.join(projectRoot(), 'clips');
  if (fs.existsSync(path.join(sibling, '发呆循环'))) return sibling;
  return path.resolve(HERE, '../..');
}

function firstExisting(cands) {
  for (const c of cands) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

/** 桌宠插件 dsh-pet 的目录（动作视频 assets/ 在这里）。 */
export function petPluginDir() {
  const explicit = expandHome(process.env.PET_PLUGIN_DIR);
  if (explicit) return path.resolve(explicit);
  const nm = path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules');
  return firstExisting([path.join(nm, 'dsh-pet'), path.join(nm, '@linxin666', 'dsh-pet')])
    || path.join(nm, 'dsh-pet');
}

/** 桌宠插件的宿主入口 lib/index.js（patch-pet-modes.mjs 改的就是它）。 */
export function petPluginLib() {
  const explicit = expandHome(process.env.PET_LIB);
  if (explicit) return path.resolve(explicit);
  const nm = path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules');
  const dir = firstExisting([path.join(nm, '@linxin666', 'dsh-pet'), path.join(nm, 'dsh-pet')]);
  return path.join(dir || path.join(nm, 'dsh-pet'), 'lib', 'index.js');
}

/**
 * 桌面上那只角色的 pet.json。
 * 顺序：--pet=<包名> > SHE_PET_ID > local-paths.json 的 petId > pets/ 下第一个带 pet.json 的文件夹。
 * 角色包是各玩家自己装的（皮肤中心 / 自己做的），发布包不带任何角色包。
 */
export function petJsonPath() {
  const arg = process.argv.find((a) => a.startsWith('--pet='));
  const petsDir = path.join(os.homedir(), '.dsh', 'pets');
  let id = '';
  if (arg) id = arg.slice('--pet='.length).replace(/[\\/]/g, '');
  if (!id) id = String(process.env.SHE_PET_ID || '').trim();
  if (!id) id = String(localPaths().petId || '').trim();
  if (id) return path.join(petsDir, id, 'pet.json');
  let first = '';
  try {
    first = fs.readdirSync(petsDir).find((d) => fs.existsSync(path.join(petsDir, d, 'pet.json'))) || '';
  } catch { /* 没有 pets/ 目录 */ }
  return path.join(petsDir, first || 'whale-girl-refined', 'pet.json');
}

/** ffmpeg / ffprobe：装在别处就把 FFMPEG_BIN 指到那个目录，否则用 PATH 里的。 */
export function ffmpegBin(name) {
  const dir = expandHome(process.env.FFMPEG_BIN);
  if (dir) return path.join(dir, name + (process.platform === 'win32' ? '.exe' : ''));
  return name;
}

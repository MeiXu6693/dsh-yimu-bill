#!/usr/bin/env node
/**
 * 从当前 DSH 自带的 standard 预设重新生成「记账模式」的 plugins 列表。
 *
 * 「记账模式」（preset-yimu-bill）按设计是 standard 预设的逐行复制，只在末尾
 * 追加一行 dsh-yimu-bill/tools。DSH 升级时 standard 预设会增删或改名插件行
 * （例如 0.2.3-alpha.4 把 dsh-tool-office 换成 dsh-tool-document），静态复制
 * 就会指向不存在的包，preset 挂载失败，记账模式从菜单里消失。
 *
 * 本脚本以「当前 DSH 安装里的 standard.patch.yml」为唯一真源重写那段列表，
 * 并保留两处本地差异：
 *   1. tool-fs 的 applyPatch: false（见 ROW_OVERRIDES）；
 *   2. 末尾的 yimu-bill-tools 行（见 EXTRA_ROWS）。
 *
 * 用法（在装有 DSH 的环境里运行，例如 dsh-docker 镜像内）：
 *   node scripts/preset-sync.mjs --check            # 列表与当前 DSH 不一致时退出 1
 *   node scripts/preset-sync.mjs --write            # 重新生成 cordis.patch.yml
 *   node scripts/preset-sync.mjs --write --standard /path/to/standard.patch.yml
 *   node scripts/preset-sync.mjs --verify --resolve-from /data/dsh/profiles/web
 *
 * 选项：
 *   --file <path>      要改写的补丁文件，默认仓库根的 cordis.patch.yml
 *   --standard <path>  显式指定 DSH 的 standard.patch.yml
 *   --base <dir>       解析 @deepseek-ai/dsh-web-app 的基准目录，默认 DSH_INSTALL_DIR 或 cwd
 *   --check | --write  二选一
 *
 * @module scripts/preset-sync
 */

import { createRequire } from 'node:module'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 本仓库里的记账模式预设行 id。 */
export const PRESET_ROW_ID = 'preset-yimu-bill'
/** DSH 自带的标准模式预设行 id。 */
export const STANDARD_ROW_ID = 'preset-standard'

/**
 * 与 standard 不同、但必须逐版保留的本地覆盖。
 * `id` 是插件行 id；`entries` 是要塞进该行 `config:` 顶层的 YAML 子行（已去缩进）。
 */
export const ROW_OVERRIDES = Object.freeze([
  {
    id: 'tool-fs',
    entries: ['# Set false to drop the apply_patch tool beside edit.', 'applyPatch: false'],
  },
])

/** 追加在 standard 复制之后的本地行（相对 plugins 列表缩进）。 */
export const EXTRA_ROWS = Object.freeze([
  '- id: yimu-bill-tools',
  '  name: dsh-yimu-bill/tools',
  '  config:',
  '    toolPrefix: yimu_',
])

/** 仓库根目录。 */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 读取一行前导空格数。
 * @param {string} line yaml 行
 * @returns {number} 前导空格数
 */
function indentOf(line) {
  return line.length - line.trimStart().length
}

/**
 * 从补丁文本里找出某个预设声明行的 `plugins:` 列表块。
 * @param {string} text 整份补丁文本
 * @param {string} presetRowId 预设声明行 id（如 preset-yimu-bill）
 * @returns {{bodyStart:number, bodyEnd:number, pluginsIndent:number, itemIndent:number, body:string[]}}
 *   `bodyStart/bodyEnd` 是列表体在 `split('\n')` 结果里的半开区间。
 * @throws 找不到预设行或它没有 plugins 列表
 */
export function extractPluginsBlock(text, presetRowId) {
  const lines = text.split('\n')
  const rowIndex = lines.findIndex((line) => line.trim() === `- id: ${presetRowId}`)
  if (rowIndex < 0) throw new Error(`找不到预设行 - id: ${presetRowId}`)
  const rowIndent = indentOf(lines[rowIndex])

  let pluginsIndex = -1
  for (let i = rowIndex + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === '') continue
    if (indentOf(line) <= rowIndent) break
    if (/^\s*plugins:\s*$/.test(line)) {
      pluginsIndex = i
      break
    }
  }
  if (pluginsIndex < 0) throw new Error(`预设 ${presetRowId} 没有 plugins: 列表`)

  const pluginsIndent = indentOf(lines[pluginsIndex])
  let bodyEnd = pluginsIndex + 1
  while (bodyEnd < lines.length) {
    const line = lines[bodyEnd]
    if (line.trim() !== '' && indentOf(line) <= pluginsIndent) break
    bodyEnd += 1
  }

  let firstItem = -1
  for (let i = pluginsIndex + 1; i < bodyEnd; i += 1) {
    if (lines[i].trim() !== '') {
      firstItem = i
      break
    }
  }
  const itemIndent = firstItem < 0 ? pluginsIndent + 2 : indentOf(lines[firstItem])

  return {
    bodyStart: pluginsIndex + 1,
    bodyEnd,
    pluginsIndent,
    itemIndent,
    body: lines.slice(pluginsIndex + 1, bodyEnd),
  }
}

/**
 * 把一段列表体重新缩进到目标缩进。
 * @param {string[]} body 原列表体行
 * @param {number} fromIndent 原条目缩进
 * @param {number} toIndent 目标条目缩进
 * @returns {string[]} 重缩进后的行（去掉尾部空行）
 */
export function reindent(body, fromIndent, toIndent) {
  const trimmed = [...body]
  while (trimmed.length > 0 && trimmed[trimmed.length - 1].trim() === '') trimmed.pop()
  if (fromIndent === toIndent) return trimmed
  return trimmed.map((line) => {
    if (line.trim() === '') return line
    const drop = Math.max(0, Math.min(fromIndent, indentOf(line)) - toIndent)
    return drop > 0 ? line.slice(drop) : line
  })
}

/**
 * 找出列表体里某一行条目的范围。
 * @param {string[]} body 列表体
 * @param {number} itemIndent 条目缩进
 * @param {string} rowId 条目 id
 * @returns {{start:number, end:number, indent:number}|undefined} 条目行范围
 */
function findRowRange(body, itemIndent, rowId) {
  const start = body.findIndex((line) => indentOf(line) === itemIndent && line.trim() === `- id: ${rowId}`)
  if (start < 0) return undefined
  let end = start + 1
  while (end < body.length && (body[end].trim() === '' || indentOf(body[end]) > itemIndent)) end += 1
  return { start, end, indent: itemIndent }
}

/**
 * 在列表体里给某一行补上 config 覆盖；已存在同名键时保持不动。
 * @param {string[]} body 列表体（原地修改）
 * @param {number} itemIndent 条目缩进
 * @param {{id:string, entries:string[]}} override 覆盖定义
 * @returns {boolean} 是否写入
 */
export function applyRowOverride(body, itemIndent, override) {
  const range = findRowRange(body, itemIndent, override.id)
  if (range === undefined) return false
  const key = override.entries[override.entries.length - 1].split(':')[0].trim()
  for (let i = range.start; i < range.end; i += 1) {
    if (new RegExp(`^\\s*${key}:`).test(body[i])) return false
  }

  const pad = ' '.repeat(itemIndent + 2)
  const childPad = ' '.repeat(itemIndent + 4)
  const configIndex = body.findIndex(
    (line, index) => index >= range.start && index < range.end && indentOf(line) === itemIndent + 2 && /^config:\s*$/.test(line.trim()),
  )
  const inserted = override.entries.map((entry) => `${childPad}${entry}`)
  if (configIndex >= 0) {
    body.splice(configIndex + 1, 0, ...inserted)
    return true
  }
  const nameIndex = body.findIndex(
    (line, index) => index >= range.start && index < range.end && indentOf(line) === itemIndent + 2 && /^name:/.test(line.trim()),
  )
  const anchor = nameIndex >= 0 ? nameIndex + 1 : range.start + 1
  body.splice(anchor, 0, `${pad}config:`, ...inserted)
  return true
}

/**
 * 用 standard 的列表体组装记账模式的列表体。
 * @param {string[]} standardBody standard 预设的列表体
 * @param {number} standardIndent standard 条目缩进
 * @param {number} targetIndent 记账模式条目缩进
 * @returns {string[]} 新的列表体行
 */
export function composePluginsBody(standardBody, standardIndent, targetIndent) {
  const body = reindent(standardBody, standardIndent, targetIndent)
  for (const override of ROW_OVERRIDES) applyRowOverride(body, targetIndent, override)
  while (body.length > 0 && body[body.length - 1].trim() === '') body.pop()
  for (const row of EXTRA_ROWS) body.push(`${' '.repeat(targetIndent)}${row}`)
  body.push('')
  return body
}

/**
 * 列出列表体里的插件行 id。
 * @param {string[]} body 列表体
 * @param {number} itemIndent 条目缩进
 * @returns {string[]} 按出现顺序的行 id
 */
export function rowIds(body, itemIndent) {
  return body
    .filter((line) => indentOf(line) === itemIndent && line.trim().startsWith('- id: '))
    .map((line) => line.trim().slice('- id: '.length).trim())
}

/**
 * 列出列表体里每个插件行的 name（含 group 的子行，如 plan-mode）。
 *
 * 行是 `- id: …` + 紧接的 `name: …`；配置里的普通 `name:` 键没有前置的
 * `- id:`，不会被当成插件名。
 * @param {string[]} body 列表体
 * @returns {string[]} 按出现顺序的模块名
 */
export function rowNames(body) {
  const names = []
  for (let index = 0; index < body.length; index += 1) {
    const line = body[index]
    const rowMatch = /^(\s*)- id:\s*(\S+)\s*$/.exec(line)
    if (rowMatch === null) continue
    const rowIndent = rowMatch[1].length
    for (let cursor = index + 1; cursor < body.length; cursor += 1) {
      const candidate = body[cursor]
      if (candidate.trim() === '') continue
      if (indentOf(candidate) <= rowIndent) break
      const nameMatch = /^name:\s*(.+)$/.exec(candidate.trim())
      if (nameMatch !== null) {
        names.push(nameMatch[1].trim().replace(/^['"]|['"]$/g, ''))
        break
      }
    }
  }
  return names
}

/**
 * 校验补丁里的每一行插件都能从目标目录解析到。
 *
 * 这是「记账模式失效」最直接的静态判据：DSH 升级改名插件行后，复制出来的
 * 行会指向不存在的包，preset 挂载时整棵树失败。每个目录按 Node 规则找
 * `<目录>/node_modules`：profile 目录找插件，DSH 安装目录找 `@deepseek-ai/*`。
 * @param {{text:string, presetRowId?:string, resolveFrom:string|string[]}} options 待校验文本与解析基准
 * @returns {{ok:boolean, names:string[], failures:Array<{name:string,code:string,message:string}>}}
 *   解析结果
 */
export function verifyRowResolution(options) {
  const { text } = options
  const presetRowId = options.presetRowId ?? PRESET_ROW_ID
  const resolveFroms = (Array.isArray(options.resolveFrom) ? options.resolveFrom : [options.resolveFrom]).map((dir) => resolve(dir))
  const block = extractPluginsBlock(text, presetRowId)
  const names = rowNames(block.body)
  const require = createRequire(join(resolveFroms[0], 'package.json'))
  const failures = []
  for (const name of names) {
    if (name.startsWith('cordis:')) continue
    try {
      require.resolve(name, { paths: resolveFroms })
    } catch (error) {
      failures.push({
        name,
        code: error?.code ?? 'ERR_RESOLVE',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return { ok: failures.length === 0, names, failures }
}

/**
 * 生成新的补丁文本。
 * @param {string} sourceText 当前 cordis.patch.yml
 * @param {string} standardText 当前 DSH 的 standard.patch.yml
 * @param {{version?:string}} [options] DSH 版本，用于更新文件头注释
 * @returns {{text:string, changed:boolean, added:string[], removed:string[], sourceVersion:string|undefined}}
 *   新文本与行级差异
 */
export function syncPreset(sourceText, standardText, options = {}) {
  const ours = extractPluginsBlock(sourceText, PRESET_ROW_ID)
  const standard = extractPluginsBlock(standardText, STANDARD_ROW_ID)
  const nextBody = composePluginsBody(standard.body, standard.itemIndent, ours.itemIndent)

  const lines = sourceText.split('\n')
  const nextLines = [...lines.slice(0, ours.bodyStart), ...nextBody, ...lines.slice(ours.bodyEnd)]
  let text = nextLines.join('\n')

  const version = options.version?.trim()
  if (version) {
    text = text.replace(/(逐行复制 DSH )\S+( 的 standard 预设)/, `$1${version}$2`)
    text = text.replace(/(standard 预设来自 DSH )\S+/, `$1${version}`)
  }

  const before = rowIds(ours.body, ours.itemIndent)
  const after = rowIds(nextBody, ours.itemIndent)
  const added = after.filter((id) => !before.includes(id))
  const removed = before.filter((id) => !after.includes(id))
  return { text, changed: text !== sourceText, added, removed, sourceVersion: version }
}

/**
 * 定位当前 DSH 的 standard.patch.yml。
 * @param {{base?:string, standard?:string}} [options] 解析选项
 * @returns {{path:string, version:string|undefined}} 标准预设路径与其所属包版本
 * @throws 解析不到时抛错
 */
export function resolveStandardPreset(options = {}) {
  if (options.standard) {
    const path = resolve(options.standard)
    return { path, version: packageVersionNear(path) }
  }
  const bases = [options.base, process.env.DSH_INSTALL_DIR, process.cwd()].filter((value) => typeof value === 'string' && value !== '')
  const errors = []
  for (const base of bases) {
    try {
      const require = createRequire(join(resolve(base), 'package.json'))
      const manifest = require.resolve('@deepseek-ai/dsh-web-app/package.json')
      return { path: join(dirname(manifest), 'presets', 'standard.patch.yml'), version: packageVersionNear(manifest) }
    } catch (error) {
      errors.push(`${base}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(`解析不到 @deepseek-ai/dsh-web-app 的 standard.patch.yml（尝试过：${errors.join(' | ')}）`)
}

/**
 * 读取文件旁的 package.json 版本。
 * @param {string} file 包内文件路径
 * @returns {string|undefined} 版本号
 */
function packageVersionNear(file) {
  for (const candidate of [join(dirname(file), 'package.json'), join(dirname(dirname(file)), 'package.json')]) {
    try {
      const manifest = JSON.parse(readFileSync(candidate, 'utf8'))
      if (typeof manifest.version === 'string') return manifest.version
    } catch {
      /* 继续找下一个候选 */
    }
  }
  return undefined
}

/**
 * 命令行入口。
 * @returns {number} 进程退出码
 */
export function main(argv = process.argv.slice(2)) {
  const flag = (name) => {
    const index = argv.indexOf(name)
    return index >= 0 ? argv[index + 1] : undefined
  }
  const check = argv.includes('--check')
  const write = argv.includes('--write')
  const verify = argv.includes('--verify')
  if ([check, write, verify].filter(Boolean).length !== 1) {
    console.error(
      '用法：preset-sync.mjs --check | --write [--file <path>] [--standard <path>] [--base <dir>]\n' +
        '      preset-sync.mjs --verify [--file <path>] [--resolve-from <profile 目录>]',
    )
    return 2
  }

  const file = resolve(flag('--file') ?? join(REPO_ROOT, 'cordis.patch.yml'))

  if (verify) {
    const resolveFroms = argv.flatMap((arg, index) => (arg === '--resolve-from' ? [argv[index + 1]] : [])).filter(Boolean)
    const resolveFrom = resolveFroms.length > 0 ? resolveFroms : [process.env.DSH_PROFILE_DIR ?? REPO_ROOT]
    const result = verifyRowResolution({ text: readFileSync(file, 'utf8'), resolveFrom })
    console.log(`记账模式文件：${file}`)
    console.log(`解析基准：${resolveFrom.join(', ')}`)
    console.log(`插件行：${result.names.length} 行`)
    if (result.ok) {
      console.log('记账模式引用的插件全部可以解析')
      return 0
    }
    for (const failure of result.failures) {
      console.error(`无法解析：${failure.name}（${failure.code}）`)
    }
    console.error('记账模式引用的插件在当前 DSH 里不存在，预设会挂载失败；运行 --write 重新生成。')
    return 1
  }

  const standard = resolveStandardPreset({ base: flag('--base'), standard: flag('--standard') })
  const source = readFileSync(file, 'utf8')
  const standardText = readFileSync(standard.path, 'utf8')
  const result = syncPreset(source, standardText, { version: standard.version })

  const label = standard.version === undefined ? standard.path : `@deepseek-ai/dsh-web-app ${standard.version}`
  console.log(`standard 预设：${label}`)
  console.log(`standard 预设文件：${standard.path}`)
  console.log(`记账模式文件：${file}`)
  if (result.added.length > 0) console.log(`新增行：${result.added.join(', ')}`)
  if (result.removed.length > 0) console.log(`移除行：${result.removed.join(', ')}`)

  if (!result.changed) {
    console.log(check ? '记账模式的 plugins 列表与当前 DSH 一致' : '无需改写：已经是最新')
    return 0
  }
  if (check) {
    console.error('记账模式的 plugins 列表已落后于当前 DSH；运行 --write 重新生成，或让 image-compat 自动修复。')
    return 1
  }
  writeFileSync(file, result.text)
  console.log('已重新生成记账模式的 plugins 列表')
  return 0
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 2
  }
}

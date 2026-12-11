/**
 * scripts/preset-sync.mjs 的单元测试。
 *
 * 记账模式 = standard 预设的逐行复制；DSH 升级改名插件行后，复制会指向不
 * 存在的包，preset 挂载失败。这里固定「跟随 standard 重写 + 保留本地覆盖」
 * 的行为，避免自动修复脚本本身跑偏。
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { REPO_ROOT, extractPluginsBlock, syncPreset, verifyRowResolution } from '../scripts/preset-sync.mjs'

const CORDIS_PATCH = `# dsh-yimu-bill bundle patch。
#
#   2. preset-yimu-bill 记账模式：逐行复制 DSH 0.2.3-alpha.2 的 standard 预设（presets/standard.patch.yml），
#                       仅在 plugins 末尾追加 yimu-bill-tools。
#
- insert:
    - id: yimu-bill
      name: dsh-yimu-bill
      config:
        loginTtlMs: 120000

    - id: preset-yimu-bill
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: yimu-bill
        name: 记账模式
        order: 6
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
          - id: tool-fs
            name: '@deepseek-ai/dsh-tool-fs'
            config:
              # Set false to drop the apply_patch tool beside edit.
              applyPatch: false
          - id: tool-office
            name: '@deepseek-ai/dsh-tool-office'
          - id: yimu-bill-tools
            name: dsh-yimu-bill/tools
            config:
              toolPrefix: yimu_
`

const STANDARD_PATCH = `# Agent preset standard.
- insert:
    - id: preset-standard
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: standard
        order: 1
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
          - id: tool-fs
            name: '@deepseek-ai/dsh-tool-fs'
          - id: tool-document
            name: '@deepseek-ai/dsh-tool-document'
`

test('extractPluginsBlock 只取预设自己的 plugins 列表', () => {
  const ours = extractPluginsBlock(CORDIS_PATCH, 'preset-yimu-bill')
  const standard = extractPluginsBlock(STANDARD_PATCH, 'preset-standard')
  assert.equal(ours.itemIndent, 10)
  assert.equal(standard.itemIndent, 10)
  assert.match(ours.body.join('\n'), /- id: tool-office/)
  assert.match(standard.body.join('\n'), /- id: tool-document/)
  assert.doesNotMatch(ours.body.join('\n'), /loginTtlMs/)
})

test('syncPreset 跟随 standard 的新行改写，并保留本地覆盖与追加行', () => {
  const result = syncPreset(CORDIS_PATCH, STANDARD_PATCH, { version: '0.2.3-alpha.4' })
  assert.equal(result.changed, true)
  assert.deepEqual(result.added, ['tool-document'])
  assert.deepEqual(result.removed, ['tool-office'])
  assert.doesNotMatch(result.text, /dsh-tool-office/)
  assert.match(result.text, /- id: tool-document\n\s+name: '@deepseek-ai\/dsh-tool-document'/)
  // 本地覆盖保留在 tool-fs 上，且只出现一次。
  assert.equal(result.text.match(/applyPatch: false/g)?.length, 1)
  assert.match(result.text, /- id: tool-fs[\s\S]*?applyPatch: false[\s\S]*?- id: tool-document/)
  // 记账工具行仍追加在 standard 复制之后。
  assert.match(result.text, /- id: tool-document[\s\S]*- id: yimu-bill-tools[\s\S]*toolPrefix: yimu_/)
  // 头部注释记录的来源版本跟着更新。
  assert.match(result.text, /逐行复制 DSH 0\.2\.3-alpha\.4 的 standard 预设/)
})

test('syncPreset 幂等：再跑一次不再产生改动', () => {
  const first = syncPreset(CORDIS_PATCH, STANDARD_PATCH, { version: '0.2.3-alpha.4' })
  const second = syncPreset(first.text, STANDARD_PATCH, { version: '0.2.3-alpha.4' })
  assert.equal(second.changed, false)
  assert.deepEqual(second.added, [])
  assert.deepEqual(second.removed, [])
})

test('standard 增删行时顺序与内容逐行跟随', () => {
  const changed = STANDARD_PATCH.replace(
    "          - id: tool-fs\n            name: '@deepseek-ai/dsh-tool-fs'\n",
    "          - id: tool-fs\n            name: '@deepseek-ai/dsh-tool-fs'\n          - id: tool-jobs\n            name: '@deepseek-ai/dsh-tool-jobs'\n",
  )
  const result = syncPreset(CORDIS_PATCH, changed, {})
  assert.match(result.text, /- id: tool-jobs/)
  assert.deepEqual([...result.added].sort(), ['tool-document', 'tool-jobs'])
  // 新行插在 standard 的位置上（tool-fs 之后、tool-document 之前）。
  assert.match(result.text, /- id: tool-fs[\s\S]*- id: tool-jobs[\s\S]*- id: tool-document/)
})

test('命令行：--check 因漂移退出 1，--write 修好后 --check 通过', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preset-sync-'))
  try {
    const file = join(dir, 'cordis.patch.yml')
    const standard = join(dir, 'standard.patch.yml')
    writeFileSync(file, CORDIS_PATCH)
    writeFileSync(standard, STANDARD_PATCH)
    const script = join(REPO_ROOT, 'scripts', 'preset-sync.mjs')
    const run = (args) => {
      try {
        execFileSync(process.execPath, [script, ...args, '--file', file, '--standard', standard], { stdio: 'pipe' })
        return 0
      } catch (error) {
        return error.status ?? 1
      }
    }
    assert.equal(run(['--check']), 1)
    assert.equal(run(['--write']), 0)
    assert.match(readFileSync(file, 'utf8'), /dsh-tool-document/)
    assert.equal(run(['--check']), 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('verifyRowResolution 能点出镜像里不存在的插件行（含 group 子行）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preset-verify-'))
  try {
    mkdirSync(join(dir, 'node_modules', '@deepseek-ai', 'dsh-persona'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', '@deepseek-ai', 'dsh-persona', 'package.json'), '{"name":"@deepseek-ai/dsh-persona","version":"1.0.0","main":"index.js"}')
    writeFileSync(join(dir, 'node_modules', '@deepseek-ai', 'dsh-persona', 'index.js'), 'module.exports = {}\n')
    const text = `- insert:
    - id: preset-yimu-bill
      config:
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
          - id: planning
            name: cordis:group
            group: true
            config:
              - id: plan-mode
                name: '@deepseek-ai/dsh-plan-mode'
          - id: tool-office
            name: '@deepseek-ai/dsh-tool-office'
`
    const result = verifyRowResolution({ text, resolveFrom: dir })
    assert.equal(result.ok, false)
    assert.deepEqual(result.failures.map((failure) => failure.name).sort(), [
      '@deepseek-ai/dsh-plan-mode',
      '@deepseek-ai/dsh-tool-office',
    ])

    const healthy = text
      .replace("@deepseek-ai/dsh-plan-mode", "@deepseek-ai/dsh-persona")
      .replace("@deepseek-ai/dsh-tool-office", "@deepseek-ai/dsh-persona")
    assert.equal(verifyRowResolution({ text: healthy, resolveFrom: dir }).ok, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

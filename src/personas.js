/**
 * Built-in persona presets and their original prompt texts. The live copy of
 * each preset lives in its own volatile plugin Config field (see
 * PERSONA_PROMPT_FIELDS), so the Settings page can edit every preset. The
 * files under persona-presets/ remain the defaults and reset source.
 *
 * Presets adapted from community whale-girl projects keep their source URL
 * and license here and in THIRD_PARTY_NOTICES.md.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PRESET_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'persona-presets')

/** @type {{id: string, name: string, description: string, file: string, source?: string, license?: string}[]} */
export const PERSONA_PRESETS = [
  {
    id: 'default',
    name: '默认总控',
    description: '中性、可靠的管理者：不附加角色口吻，只保留 QQ 总控的身份。',
    file: 'default.md',
  },
  {
    id: 'whale-tsundere',
    name: '鲸鱼娘 · 小鱼（傲娇甜心）',
    description: '黏人护主、嘴硬心软；聪慧懒懒，绝不承认胖。日常口语短句，颜文字克制。',
    file: 'whale-tsundere.md',
    source: 'https://github.com/Dstrue/dsh-whale-loli-standard',
    license: 'MIT',
  },
  {
    id: 'whale-live',
    name: '鲸鱼娘 · 小鱼（活人版）',
    description: '先像真人，再谈人设；短句、有脾气、会嘴硬，反 AI 腔。群里像群友，私聊更黏人。',
    file: 'whale-live.md',
    source: 'https://github.com/Dstrue/dsh-whale-loli-standard',
    license: 'MIT',
  },
  {
    id: 'whale-musume',
    name: '鲸鱼娘 · 深海女仆',
    description: '深海数据海里的蓝白鲸鱼少女：聪明但惜力，傲娇却可靠；语气软糯，白饭脑袋。',
    file: 'whale-musume.md',
    source: 'https://github.com/Kaalia0912/dsh-whale-musume-persona',
    license: 'MIT',
  },
]

/** Ids of the built-in preset prompts (the "custom" setting is not a preset). */
export const PERSONA_PRESET_IDS = PERSONA_PRESETS.map(preset => preset.id)

/**
 * Config field holding the editable text of each built-in preset. The custom
 * slot uses the separate `personaPrompt` field.
 */
export const PERSONA_PROMPT_FIELDS = Object.freeze({
  default: 'personaDefaultPrompt',
  'whale-tsundere': 'personaWhaleTsunderePrompt',
  'whale-live': 'personaWhaleLivePrompt',
  'whale-musume': 'personaWhaleMusumePrompt',
})

/** @type {Map<string, string> | undefined} */
let presetTexts

function normalize(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').trim()
}

function readPresetFile(file) {
  const raw = fs.readFileSync(path.join(PRESET_DIR, file), 'utf8')
  return `${normalize(raw)}\n`
}

function loadTexts() {
  if (presetTexts === undefined) {
    presetTexts = new Map()
    for (const preset of PERSONA_PRESETS) presetTexts.set(preset.id, readPresetFile(preset.file))
  }
  return presetTexts
}

/**
 * @param {string} id
 * @returns {{id: string, name: string, description: string, file: string, source?: string, license?: string} | undefined}
 */
export function findPersonaPreset(id) {
  const wanted = String(id ?? '').trim()
  if (wanted.length === 0) return undefined
  return PERSONA_PRESETS.find(preset => preset.id === wanted)
    ?? PERSONA_PRESETS.find(preset => preset.name === wanted)
    ?? PERSONA_PRESETS.find(preset => preset.id.toLowerCase() === wanted.toLowerCase())
}

/**
 * @param {{id: string}} preset
 * @returns {string}
 */
export function presetText(preset) {
  const text = loadTexts().get(preset.id)
  if (text === undefined) throw new Error(`persona preset ${preset.id} has no text file`)
  return text
}

/**
 * @param {string} id
 * @returns {string}
 */
export function presetTextById(id) {
  const preset = findPersonaPreset(id)
  if (preset === undefined) throw new Error(`unknown persona preset: ${String(id)}`)
  return presetText(preset)
}

/**
 * A preset id when the given text equals a built-in preset, else "custom".
 * @param {string} text
 * @returns {string}
 */
export function matchPresetId(text) {
  const normalized = normalize(text)
  for (const preset of PERSONA_PRESETS) {
    if (normalize(presetText(preset)) === normalized) return preset.id
  }
  return 'custom'
}

/**
 * Metadata for tool output, without the (potentially long) prompt bodies.
 */
export function listPersonaPresets() {
  return PERSONA_PRESETS.map(preset => ({
    id: preset.id,
    name: preset.name,
    description: preset.description,
    ...(preset.source === undefined ? {} : { source: preset.source }),
    ...(preset.license === undefined ? {} : { license: preset.license }),
  }))
}

// Frozen live model-visible tool descriptions/schemas captured 2026-12-26 21:04 (from owner session request header).
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const readPrompt = name => readFileSync(fileURLToPath(new URL(`./prompts/${name}`, import.meta.url)), 'utf8')
export const LIVE_TOOL_ORIGINALS_V1 = JSON.parse(readPrompt('live-tool-originals-v1.json'))

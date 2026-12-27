// Frozen full DSH CUA prompt section captured from the live supervisor request on 2026-12-26.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const readPrompt = name => readFileSync(fileURLToPath(new URL(`./prompts/${name}`, import.meta.url)), 'utf8')
export const CUA_GUIDANCE_V1 = readPrompt('cua-guidance-v1.md')
export const CUA_GUIDANCE_V1_META = { chars: 16542, sha256: '353a3c12e9d450014adf64e5ce60cf75ff58201580d61803ac7af3f9dd47f3c4' }

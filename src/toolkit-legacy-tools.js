// Frozen original tool descriptions; runtime static descriptions become concise pointers.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const readPrompt = name => readFileSync(fileURLToPath(new URL(`./prompts/${name}`, import.meta.url)), 'utf8')
export const TOOL_ORIGINAL_DESCRIPTIONS = JSON.parse(readPrompt('toolkit-legacy-tools.json'))

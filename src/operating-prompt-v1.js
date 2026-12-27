// Frozen pre-toolkit operating-prompt backup. Only qq_toolkit manual data imports this.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const readPrompt = name => readFileSync(fileURLToPath(new URL(`./prompts/${name}`, import.meta.url)), 'utf8')
export const OPERATING_PROMPT_V1 = readPrompt('operating-prompt-v1.md')

import { readFile, writeFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

// The player runs directly under file://. It has no network or server dependency.
export async function writeReplay(directory) {
  const data = await readFile(join(directory, 'events.jsonl'), 'utf8')
  const events = []
  for (const line of data.split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line)
      if (Number.isFinite(e?.at) && typeof e.event === 'string') events.push(e)
    } catch {
      /* Preserve usable records if the final line was interrupted. */
    }
  }
  events.sort((a, b) => a.at - b.at)
  const json = JSON.stringify(events).replaceAll('<', '\\u003c')
  const page = await readFile(new URL('./replay.html', import.meta.url), 'utf8')
  const html = page.replace('__TERRA_EVENTS__', () => json)
  const output = join(directory, 'replay.html')
  const temp = join(directory, '.replay-' + randomUUID() + '.tmp')
  try {
    await writeFile(temp, html, { mode: 0o600, flag: 'wx' })
    await rename(temp, output)
    return output
  } finally {
    await unlink(temp).catch(() => {})
  }
}

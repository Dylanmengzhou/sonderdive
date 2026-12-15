// Cap the wire payload, not the lifetime of the local conversation. Old turns
// can be requested by their absolute index; do not silently evict the task origin.
export function contextWindow(context = [], budget = 24000) {
  let size = 0,
    start = context.length
  while (start) {
    const bytes = JSON.stringify(context[start - 1]).length
    if (size + bytes > budget && start < context.length) break
    size += bytes
    start--
  }
  if (!start) return { context }
  return {
    context: context.slice(start),
    earlier: {
      count: start,
      first: context[0],
      previews: context
        .slice(Math.max(0, start - 64), start)
        .map((entry, i) => ({
          index: Math.max(0, start - 64) + i,
          role: entry.role,
          excerpt: entry.text.slice(0, 80),
        })),
    },
  }
}

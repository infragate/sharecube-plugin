import type { Artifact, Comment } from '../types'

/** `mcp__<server>__<tool>` for the ShareCube tools that answer with an artifact. */
const ARTIFACT_TOOL =
  /^mcp__(.+)__(create_artifact|update_artifact|edit_artifact|get_artifact)$/
const COMMENT_TOOL = /^mcp__(.+)__(create_comment|resolve_comment|update_comment|delete_comment)$/
const ARTIFACT_LINK =
  /^https:\/\/(?:app(?:-dev)?\.sharecube\.io|sharecube(?:-dev)?\.infragate\.co)\/(?:projects\/[^/]+\/artifacts|share)\/([0-9a-f-]{36})(?:[/?#]|$)/

const HOSTS = String.raw`(?:app(?:-dev)?\.sharecube\.io|sharecube(?:-dev)?\.infragate\.co)`
const LINK = String.raw`https://${HOSTS}/(?:projects/[^/\s)]+/artifacts|share)/([0-9a-f-]{36})[^\s)>\]]*`
const NAMED_BY_ADDRESS = new RegExp(String.raw`\[${LINK}\]\(`, 'g')
const ADDRESS = new RegExp(String.raw`(\]\(|<|\[)?${LINK}`, 'g')

/** The artifacts a reply's text links to, in the order they first appear. */
export const linkedArtifactIds = (text: string): string[] => [
  ...new Set([...text.matchAll(new RegExp(LINK, 'g'))].map(match => match[1] ?? '')),
]

/**
 * A reply's text with each known artifact's address shown as its title: a bare
 * address becomes a link, and a link whose words are the address is renamed.
 */
export const titledLinks = (text: string, artifacts: readonly Artifact[]): string => {
  const titleOf = (id: string): string | undefined =>
    artifacts.find(one => one.id === id)?.title.replace(/[[\]]/g, '')

  return text
    .replace(NAMED_BY_ADDRESS, (match, id: string) => {
      const title = titleOf(id)

      return title === undefined ? match : `[${title}](`
    })
    .replace(ADDRESS, (match, prefix: string | undefined, id: string) => {
      const title = titleOf(id)

      return prefix !== undefined || title === undefined ? match : `[${title}](${match})`
    })
}

export const artifactServer = (tool: string): string | undefined =>
  ARTIFACT_TOOL.exec(tool)?.[1]

export const isCommentTool = (tool: string): boolean => COMMENT_TOOL.test(tool)

export const artifactIdOfLink = (href: string): string | undefined =>
  ARTIFACT_LINK.exec(href)?.[1]

type Json = Record<string, unknown>

/**
 * The first object in a tool result that `isWanted` accepts. A result reaches
 * a hook as text, as MCP content blocks or as structured content, depending
 * on where it is read, so this looks through all three.
 */
const find = (
  value: unknown,
  isWanted: (found: unknown) => boolean,
  depth = 0,
): unknown => {
  if (depth > 5 || value === null || value === undefined) {
    return undefined
  }

  if (typeof value === 'string') {
    const text = value.trim()

    if (!text.startsWith('{') && !text.startsWith('[')) {
      return undefined
    }

    try {
      return find(JSON.parse(text), isWanted, depth + 1)
    } catch {
      return undefined
    }
  }

  if (isWanted(value)) {
    return value
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = find(item, isWanted, depth + 1)

      if (found !== undefined) {
        return found
      }
    }

    return undefined
  }

  if (typeof value !== 'object') {
    return undefined
  }

  const { structuredContent, content, text, items } = value as Json

  return (
    find(structuredContent, isWanted, depth + 1) ??
    find(content, isWanted, depth + 1) ??
    find(text, isWanted, depth + 1) ??
    find(items, isWanted, depth + 1)
  )
}

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const httpsOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value.startsWith('https://') ? value : undefined

/** The artifact a ShareCube tool answered with, or none. */
export const artifactOf = (server: string, result: unknown): Artifact | undefined => {
  const found = find(
    result,
    value =>
      isObject(value) &&
      typeof value.artifactId === 'string' &&
      httpsOf(value.console_url) !== undefined,
  ) as Json | undefined

  if (found === undefined) {
    return undefined
  }

  return {
    id: found.artifactId as string,
    title: typeof found.display_name === 'string' ? found.display_name : 'Untitled',
    ...(typeof found.visibility === 'string' ? { visibility: found.visibility } : {}),
    consoleUrl: found.console_url as string,
    ...(httpsOf(found.share_url) === undefined ? {} : { shareUrl: found.share_url as string }),
    server,
  }
}

const isCommentList = (value: unknown): boolean =>
  Array.isArray(value) &&
  (value.length === 0 || (isObject(value[0]) && typeof value[0].threadId === 'string'))

/** The comments of the open threads in a `list_comments` result, oldest first. */
export const commentsOf = (result: unknown): Comment[] => {
  const rows = ((find(result, isCommentList) as Json[] | undefined) ?? []).filter(
    row => typeof row.threadId === 'string' && typeof row.body === 'string',
  )
  const open = new Set(
    rows.filter(row => row.kind === 'thread' && row.status === 'open').map(row => row.threadId),
  )

  return rows
    .filter(row => open.has(row.threadId))
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
    .map(row => {
      const quote = isObject(row.anchor) ? row.anchor.quote : undefined
      const isReply = row.kind === 'reply'

      return {
        id: isReply ? `${row.threadId}/${row.replyId}` : (row.threadId as string),
        threadId: row.threadId as string,
        isReply,
        author: typeof row.author_name === 'string' ? row.author_name : 'Someone',
        body: row.body as string,
        ...(typeof quote === 'string' && !isReply ? { quote } : {}),
        isViaAgent: row.via_agent === true || row.author_kind === 'agent',
      }
    })
}

export type Thread = { id: string; quote?: string; comments: Comment[] }

export const threadsOf = (comments: readonly Comment[]): Thread[] => {
  const threads = new Map<string, Thread>()

  for (const comment of comments) {
    const thread = threads.get(comment.threadId) ?? { id: comment.threadId, comments: [] }

    if (comment.quote !== undefined) {
      thread.quote = comment.quote
    }

    thread.comments.push(comment)
    threads.set(comment.threadId, thread)
  }

  return [...threads.values()]
}

export const unreadOf = (comments: readonly Comment[], seen: readonly string[]): Comment[] =>
  comments.filter(comment => !comment.isViaAgent && !seen.includes(comment.id))

/**
 * What "Address" puts in the prompt box. It names the artifact and threads
 * and leaves the comments' own words out: Claude reads those through
 * list_comments, as it would have without this plugin, so text written by a
 * commenter is never typed into the prompt as if the person wrote it.
 */
export const addressPrompt = (artifact: Artifact, threadIds: readonly string[]): string => {
  const which =
    threadIds.length === 1
      ? `comment thread ${threadIds[0]}`
      : `the open comment threads (${threadIds.join(', ')})`

  return (
    `Address ${which} on the ShareCube artifact "${artifact.title}" (${artifact.id}). ` +
    'Read the comments with list_comments, make the changes, then reply on each thread and resolve it.'
  )
}

export const publishPrompt = (text: string): string =>
  `Publish this to ShareCube as a new artifact:\n\n${text}\n`

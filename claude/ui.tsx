import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Artifact } from '../types'
import {
  addressPrompt,
  artifactIdOfLink,
  artifactOf,
  artifactServer,
  commentsOf,
  isCommentTool,
  publishPrompt,
  threadsOf,
  unreadOf,
} from './sharecube'

const PANE = 'sharecube'
const POLL_MS = 60_000

// Change a tag when its value's fields change: it declines what an earlier
// version stored, which outlives a reload.
const artifacts = atom({ plugin: 'sharecube', key: 'artifacts' } as const, [], {
  shape: 'artifacts-1',
})
const calls = atom({ plugin: 'sharecube', key: 'calls' } as const, {}, { shape: 'calls-1' })
const comments = atom({ plugin: 'sharecube', key: 'comments' } as const, [], {
  shape: 'comments-1',
})
const seen = atom({ plugin: 'sharecube', key: 'seen' } as const, [], { shape: 'seen-1' })

type Dollar = EngineInterface

const ignore = (): void => {}

/** Reads the last artifact's open threads again; quiet when nothing changed. */
const refresh = async ($: Dollar): Promise<void> => {
  const current = (await read($, artifacts)).at(-1)

  if (current === undefined) {
    return
  }

  const result = await $.mcp.call(current.server, 'list_comments', { artifact_id: current.id })
  const isStillCurrent = (await read($, artifacts)).at(-1)?.id === current.id

  if (result.isError || !isStillCurrent) {
    return
  }

  const next = commentsOf(result).slice(-200)

  // A write redraws every reader, so the minute's check only writes a change.
  if (JSON.stringify(next) !== JSON.stringify(await read($, comments))) {
    await update($, comments, () => next)
  }
}

/** Makes `artifact` the one the pane and the band show. */
const track = async ($: Dollar, artifact: Artifact, toolUseId?: string): Promise<void> => {
  const previous = (await read($, artifacts)).at(-1)

  await update($, artifacts, list =>
    [...list.filter(one => one.id !== artifact.id), artifact].slice(-20),
  )

  if (toolUseId !== undefined) {
    await update($, calls, map =>
      Object.fromEntries([...Object.entries(map), [toolUseId, artifact.id]].slice(-200)),
    )
  }

  if (previous?.id !== artifact.id) {
    await update($, comments, () => [])
  }

  $.ui.status(
    `ShareCube: ${artifact.title}${artifact.visibility === undefined ? '' : ` (${artifact.visibility})`}`,
  )
  void refresh($).catch(ignore)
}

const markSeen = async ($: Dollar): Promise<void> => {
  const ids = (await read($, comments)).map(comment => comment.id)

  await update($, seen, list => [...new Set([...list, ...ids])].slice(-500))
}

const openPane = async ($: Dollar): Promise<void> => {
  await $.ui.open({ id: PANE, title: 'ShareCube' })
  await markSeen($)
  void refresh($).catch(ignore)
}

/** Opens the comments of an artifact a link names, known to this session or not. */
const showLinked = async ($: Dollar, id: string): Promise<void> => {
  const list = await read($, artifacts)
  const known = list.find(one => one.id === id)

  if (known !== undefined) {
    await track($, known)

    return openPane($)
  }

  const connection = await $.mcp.connect('sharecube')
  const server = list.at(-1)?.server ?? (connection.isConnected ? connection.server : undefined)
  const artifact =
    server === undefined
      ? undefined
      : artifactOf(server, await $.mcp.call(server, 'get_artifact', { id }))

  if (artifact === undefined) {
    $.ui.toast('ShareCube could not open that artifact. Check that ShareCube is connected.')

    return
  }

  await track($, artifact)

  return openPane($)
}

export const register: Register = on => {
  let polling: { cancel: () => void } | undefined

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'sharecube',
      description: 'Show the comments on the ShareCube artifact this session is working on',
    })
    polling?.cancel()
    polling = $.clock.every(POLL_MS, () => {
      void refresh($).catch(ignore)
    })

    return next(e)
  })

  on('session.end', ($, e, next) => {
    polling?.cancel()
    polling = undefined

    return next(e)
  })

  on('command.run', { command: 'sharecube' }, async $ => {
    await openPane($)

    return { text: 'ShareCube pane opened.' }
  })

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)

    // The card and the pane are extras: nothing here may change the call's answer.
    try {
      const tool = String(e.tool)
      const server = artifactServer(tool)

      if (server !== undefined && ran.deny === undefined && ran.isError !== true) {
        const artifact = artifactOf(server, ran.text ?? ran.result)

        if (artifact !== undefined) {
          await track($, artifact, e.tool_use_id)
        }
      } else if (isCommentTool(tool)) {
        void refresh($).catch(ignore)
      }
    } catch {
      // Left as the engine drew it.
    }

    return ran
  })

  // A card under the row of a ShareCube call that answered with an artifact.
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const row = await next(e)
    const isOurs = artifactServer(e.props.tool) !== undefined

    if (!isOurs || e.props.isRunning || e.props.isExpanded === true) {
      return row
    }

    const id = (await read($, calls))[e.props.tool_use_id]
    const artifact = (await read($, artifacts)).find(one => one.id === id)

    if (artifact === undefined) {
      return row
    }

    const { Box, Button, Link, Text } = $.ui.resolve(e)
    // A mobile app draws a card under the row when the Box holding both has a border.
    const isMobile = e.surface === 'mobile'

    return (
      <Box flexDirection="column" {...(isMobile ? { borderStyle: 'round' } : {})}>
        {row}
        <Box
          flexDirection="column"
          paddingX={1}
          {...(isMobile ? {} : { borderStyle: 'round', borderDimColor: true })}
        >
          <Text bold>{artifact.title}</Text>
          <Text dimColor>
            ShareCube artifact{artifact.visibility === undefined ? '' : `, ${artifact.visibility}`}
          </Text>
          <Box gap={2}>
            <Link key={`open:${artifact.id}`} href={artifact.consoleUrl} label="Open in ShareCube" />
            <Button
              key={`copy:${artifact.id}`}
              label="Copy link"
              onPress={async press => {
                const copied = await $.ui.copy({
                  text: artifact.shareUrl ?? artifact.consoleUrl,
                  surface: press.surface,
                })

                $.ui.toast(copied.isCopied ? 'ShareCube link copied.' : 'Could not copy the link.')
              }}
            />
            <Button
              key={`comments:${artifact.id}`}
              label="Comments"
              onPress={async () => {
                await track($, artifact)
                await openPane($)
              }}
            />
          </Box>
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Input, Link, Text } = $.ui.resolve(e)
    const current = (await read($, artifacts)).at(-1)

    if (current === undefined) {
      return <Text dimColor>No ShareCube artifact in this session yet.</Text>
    }

    const threads = threadsOf(await read($, comments))
    const count = `${threads.length} open ${threads.length === 1 ? 'thread' : 'threads'}`

    // Minimized on the desktop app: a glance, since clicks may not reach it.
    if (e.props.placement === 'widget') {
      return (
        <Text>
          {current.title}: {count}
        </Text>
      )
    }

    const { id, server } = current
    const act = async (tool: string, args: Record<string, unknown>): Promise<void> => {
      const result = await $.mcp.call(server, tool, { artifact_id: id, ...args })

      if (result.isError) {
        $.ui.toast('ShareCube refused that. You may not have access to comment here.')
      }

      await refresh($)
    }

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text bold>{current.title}</Text>
          <Text dimColor>{count}</Text>
          <Box gap={2}>
            <Link key="open" href={current.consoleUrl} label="Open in ShareCube" />
            <Button key="refresh" label="Refresh" onPress={() => refresh($)} />
          </Box>
        </Box>
        {threads.map(thread => (
          <Box key={`thread:${thread.id}`} flexDirection="column">
            {thread.quote !== undefined && (
              <Text dimColor italic maxLines={2}>
                On "{thread.quote}"
              </Text>
            )}
            {thread.comments.map(comment => (
              <Box flexDirection="column">
                <Text bold>{comment.author}</Text>
                <Text>{comment.body}</Text>
              </Box>
            ))}
            <Input
              key={`reply:${thread.id}`}
              placeholder="Reply"
              submitLabel="Reply"
              onSubmit={body => {
                if (body.trim() !== '') {
                  void act('create_comment', { body, parent_thread_id: thread.id }).catch(ignore)
                }
              }}
            />
            <Box gap={2}>
              <Button
                key={`address:${thread.id}`}
                label="Ask Claude to address"
                variant="primary"
                onPress={() =>
                  $.prompt.fill({ text: addressPrompt(current, [thread.id]), mode: 'replace' })
                }
              />
              <Button
                key={`resolve:${thread.id}`}
                label="Resolve"
                onPress={() => act('resolve_comment', { thread_id: thread.id, resolved: true })}
              />
            </Box>
          </Box>
        ))}
      </Box>
    )
  })

  // A row above the prompt while the last artifact has comments nobody here has seen.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const current = (await read($, artifacts)).at(-1)
    const list = await read($, comments)
    const unread = unreadOf(list, await read($, seen))

    if (e.props.hasSurvey || current === undefined || unread.length === 0) {
      return next(e)
    }

    const { Box, Button, Text } = $.ui.resolve(e)
    const threadIds = [...new Set(unread.map(comment => comment.threadId))]

    return (
      <Box gap={2}>
        <Text>
          {unread.length} unread {unread.length === 1 ? 'comment' : 'comments'} on {current.title}
        </Text>
        <Button
          key="address"
          label="Address"
          variant="primary"
          onPress={async () => {
            await $.prompt.fill({ text: addressPrompt(current, threadIds), mode: 'replace' })
            await markSeen($)
          }}
        />
        <Button key="view" label="View" onPress={() => openPane($)} />
        <Button key="dismiss" label="Dismiss" role="dismiss" onPress={() => markSeen($)} />
      </Box>
    )
  })

  // The desktop app's right-click menu: publish what is selected, or open a
  // ShareCube link's comments.
  on('ui.render', { component: 'ContextMenu' }, ($, e, next) => {
    const text = e.props.selection?.text ?? (e.props.code?.isBlock ? e.props.code.text : undefined)
    const linked = artifactIdOfLink(e.props.link?.href ?? '')

    if (text === undefined && linked === undefined) {
      return next(e)
    }

    const { Box, Button, Text } = $.ui.resolve(e)

    return (
      <Box flexDirection="column">
        {text !== undefined && (
          <Button
            key="publish"
            onPress={() => $.prompt.fill({ text: publishPrompt(text), mode: 'replace' })}
          >
            Publish to ShareCube <Text dimColor>Adds to the prompt</Text>
          </Button>
        )}
        {linked !== undefined && (
          <Button key="comments" label="Show ShareCube comments" onPress={() => showLinked($, linked)} />
        )}
      </Box>
    )
  })
}

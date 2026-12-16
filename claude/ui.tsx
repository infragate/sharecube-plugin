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
  linkedArtifactIds,
  publishPrompt,
  threadsOf,
  titledLinks,
  unreadOf,
} from './sharecube'

const PANE = 'sharecube'
const POLL_MS = 60_000

// Change a tag when its value's fields change: it declines what an earlier
// version stored, which outlives a reload.
const artifacts = atom({ plugin: 'sharecube', key: 'artifacts' } as const, [], {
  shape: 'artifacts-1',
})
const comments = atom({ plugin: 'sharecube', key: 'comments' } as const, [], {
  shape: 'comments-1',
})
const seen = atom({ plugin: 'sharecube', key: 'seen' } as const, [], { shape: 'seen-1' })

type Dollar = EngineInterface

const ignore = (): void => {}

/** The tile a preview shows where the artifact's thumbnail will go: a page, drawn. */
const TILE =
  '<svg xmlns="http://www.w3.org/2000/svg" width="88" height="56" viewBox="0 0 88 56">' +
  '<rect width="88" height="56" rx="6" fill="#6249B5"/>' +
  '<rect x="26" y="9" width="36" height="38" rx="3" fill="#fff" fill-opacity=".95"/>' +
  '<rect x="31" y="15" width="18" height="3" rx="1.5" fill="#6249B5"/>' +
  '<rect x="31" y="22" width="26" height="2" rx="1" fill="#6249B5" fill-opacity=".45"/>' +
  '<rect x="31" y="27" width="26" height="2" rx="1" fill="#6249B5" fill-opacity=".45"/>' +
  '<rect x="31" y="32" width="20" height="2" rx="1" fill="#6249B5" fill-opacity=".45"/>' +
  '<rect x="31" y="39" width="12" height="4" rx="2" fill="#6249B5" fill-opacity=".8"/>' +
  '</svg>'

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
const track = async ($: Dollar, artifact: Artifact): Promise<void> => {
  const previous = (await read($, artifacts)).at(-1)

  await update($, artifacts, list =>
    [...list.filter(one => one.id !== artifact.id), artifact].slice(-20),
  )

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

    // The preview and the pane are extras: nothing here may change the call's answer.
    try {
      const tool = String(e.tool)
      const server = artifactServer(tool)

      if (server !== undefined && ran.deny === undefined && ran.isError !== true) {
        const artifact = artifactOf(server, ran.text ?? ran.result)

        if (artifact !== undefined) {
          await track($, artifact)
        }
      } else if (isCommentTool(tool)) {
        void refresh($).catch(ignore)
      }
    } catch {
      // Left as the engine drew it.
    }

    return ran
  })

  // A link preview under a reply that links to an artifact this session knows:
  // the long address becomes the artifact's title, and a card follows the text.
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    const ids = linkedArtifactIds(e.props.text)

    if (ids.length === 0) {
      return next(e)
    }

    const known = await read($, artifacts)
    const linked = ids.flatMap(id => known.find(one => one.id === id) ?? [])

    if (linked.length === 0) {
      return next(e)
    }

    const message = await next({
      ...e,
      props: { ...e.props, text: titledLinks(e.props.text, linked) },
    })
    const table = $.ui.resolve(e)
    const { Box, Button, Link, Text } = table
    const current = known.at(-1)
    const open = threadsOf(await read($, comments)).length

    return (
      <Box flexDirection="column" gap={1}>
        {message}
        {linked.slice(0, 3).map(artifact => {
          const threads =
            artifact.id === current?.id && open > 0
              ? `${open} open ${open === 1 ? 'thread' : 'threads'}`
              : undefined
          const meta = ['ShareCube', artifact.visibility, threads].filter(Boolean).join(' · ')

          return (
            <Box
              key={`preview:${artifact.id}`}
              flexDirection="row"
              alignItems="center"
              gap={2}
              paddingX={1}
              borderStyle="round"
              borderDimColor
            >
              {'Svg' in table && (
                <table.Svg source={TILE} alt="ShareCube artifact" width={88} height={56} />
              )}
              <Box flexDirection="column" flexGrow={1}>
                <Text weight="semibold">{artifact.title}</Text>
                <Text dimColor size="caption">
                  {meta}
                </Text>
              </Box>
              <Button
                key={`comments:${artifact.id}`}
                label="Comments"
                plain
                dimColor
                onPress={async () => {
                  await track($, artifact)
                  await openPane($)
                }}
              />
              <Link key={`open:${artifact.id}`} href={artifact.consoleUrl} label="Open" />
            </Box>
          )
        })}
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
        <Box flexDirection="row" alignItems="center" gap={2}>
          <Box flexDirection="column" flexGrow={1}>
            <Text weight="semibold" size="heading">
              {current.title}
            </Text>
            <Text dimColor size="caption">
              {[current.visibility, count].filter(Boolean).join(' · ')}
            </Text>
          </Box>
          <Button key="refresh" label="Refresh" plain dimColor onPress={() => refresh($)} />
          <Link key="open" href={current.consoleUrl} label="Open" />
        </Box>
        {threads.length === 0 && <Text dimColor>No open comments.</Text>}
        {threads.map(thread => (
          <Box
            key={`thread:${thread.id}`}
            flexDirection="column"
            gap={1}
            paddingX={1}
            borderStyle="round"
            borderDimColor
          >
            {thread.quote !== undefined && (
              <Text dimColor italic size="caption" maxLines={2}>
                "{thread.quote}"
              </Text>
            )}
            {thread.comments.map(comment => (
              <Box flexDirection="column">
                <Text weight="semibold" size="footnote">
                  {comment.author}
                </Text>
                <Text>{comment.body}</Text>
              </Box>
            ))}
            <Input
              key={`reply:${thread.id}`}
              placeholder="Reply"
              submitLabel="Send"
              onSubmit={body => {
                if (body.trim() !== '') {
                  void act('create_comment', { body, parent_thread_id: thread.id }).catch(ignore)
                }
              }}
            />
            <Box flexDirection="row" gap={2} justifyContent="flex-end">
              <Button
                key={`resolve:${thread.id}`}
                label="Resolve"
                plain
                dimColor
                onPress={() => act('resolve_comment', { thread_id: thread.id, resolved: true })}
              />
              <Button
                key={`address:${thread.id}`}
                label="Ask Claude to address"
                variant="primary"
                onPress={() =>
                  $.prompt.fill({ text: addressPrompt(current, [thread.id]), mode: 'replace' })
                }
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
      <Box flexDirection="row" alignItems="center" gap={2}>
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
        <Button key="view" label="View" plain onPress={() => openPane($)} />
        <Button key="dismiss" label="Dismiss" plain dimColor role="dismiss" onPress={() => markSeen($)} />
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

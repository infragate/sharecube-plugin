/** An artifact a ShareCube tool call of this session returned. */
export type Artifact = {
  id: string
  title: string
  visibility?: string
  consoleUrl: string
  shareUrl?: string
  /** The MCP server that answered, as the tool's name spells it. */
  server: string
}

/** One comment of an open thread: the thread's first comment, or a reply. */
export type Comment = {
  id: string
  threadId: string
  isReply: boolean
  author: string
  body: string
  quote?: string
  /** Posted by an agent for its author, so never unread. */
  isViaAgent: boolean
}

declare module 'claude-code' {
  interface PluginState {
    sharecube: {
      /** Oldest first; the last is the one the pane and the band show. */
      artifacts: Shaped<Artifact[]>
      /** Tool call id to artifact id, for the card under that call's row. */
      calls: Shaped<Record<string, string>>
      /** The open threads of the last artifact. */
      comments: Shaped<Comment[]>
      /** Comment ids the person has seen or dismissed. */
      seen: Shaped<string[]>
    }
  }
}

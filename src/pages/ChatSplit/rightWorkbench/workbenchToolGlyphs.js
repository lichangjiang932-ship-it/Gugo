import { FileDiff, FolderOpen, Globe2, TerminalSquare } from 'lucide-react'

/** One glyph per tool, shared by the entry page and the header switch. */
export const TOOL_GLYPHS = Object.freeze({
  files: FolderOpen,
  browser: Globe2,
  terminal: TerminalSquare,
  diff: FileDiff,
})

import { Fragment, useMemo, type ReactNode } from 'react'
import type { ShellTranslate } from '../i18n.js'
import {
  parseMarkdownBlocks,
  parseMarkdownInline,
  sanitizeMarkdownUrl,
  splitMarkdownFrontmatter,
  type MarkdownBlockNode,
  type MarkdownInlineToken,
} from './markdown-lite.js'
import { MermaidInlineBlock } from './MermaidInlineBlock.js'
import type { MermaidApiLike } from './runtime-loader.js'
import css from './DocumentMarkdownMermaid.module.css'

export interface DocumentMarkdownContentLike {
  readonly kind: string
  readonly text?: string
  readonly eof?: boolean
}

export interface DocumentMarkdownMermaidProps {
  readonly content: DocumentMarkdownContentLike
  readonly t: ShellTranslate
  /** Host-reported absolute file path of the previewed `.md` file for resolving relative images. */
  readonly documentAbsolutePath?: string
  /** Optional base URI override (defaults to `document.baseURI` / `window.location.href`). */
  readonly baseUri?: string
  readonly onOpenMermaidInCanvas?: (code: string, meta?: string) => void
  readonly mermaidApi?: MermaidApiLike
}

function isAbsoluteWorkspacePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\\\')
}

function directoryPrefixOf(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, '')
  if (trimmed === '') return ''
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1
  return trimmed.slice(0, cut)
}

function joinRelativeWorkspacePath(dirPrefix: string, relPath: string): string {
  const useBackslash = /^[A-Za-z]:\\/.test(dirPrefix) || dirPrefix.includes('\\')
  const sep = useBackslash ? '\\' : '/'
  const driveMatch = /^([A-Za-z]:)[/\\]/.exec(dirPrefix)
  const drivePrefix = driveMatch ? `${driveMatch[1]}${sep}` : dirPrefix.startsWith('/') ? '/' : ''
  const baseBody = drivePrefix ? dirPrefix.slice(drivePrefix.length) : dirPrefix

  const stack = baseBody.split(/[/\\]+/).filter((seg) => seg.length > 0 && seg !== '.')
  const relSegments = relPath.split(/[/\\]+/)
  for (const seg of relSegments) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (stack.length > 0) stack.pop()
    } else {
      stack.push(seg)
    }
  }
  return `${drivePrefix}${stack.join(sep)}`
}

/**
 * Resolve an authored Markdown image destination in a native workspace `.md` file preview,
 * mirroring DSH `ui-sidebar-documentpreview/src/client/markdown/path-images.ts` and
 * `@deepseek-ai/dsh-util-workspace-path`'s `fileMediaUrl` (`api/file?path=...`).
 */
export function resolveWorkspaceMarkdownImageUrl(
  baseUri: string | undefined,
  documentAbsolutePath: string | undefined,
  destination: string,
): string | undefined {
  const trimmed = destination.trim()
  if (!trimmed) return undefined

  const lower = trimmed.toLowerCase()
  // External HTTPS/HTTP or inline raster data URI: keep via existing safe URL check.
  if (lower.startsWith('https://') || lower.startsWith('http://') || lower.startsWith('data:')) {
    return sanitizeMarkdownUrl(trimmed, 'image') ?? undefined
  }

  // Reject unsafe schemes (javascript:, vbscript:, file:, etc.) while allowing Windows drive paths (`C:\...`).
  const suffixIdx = trimmed.search(/[?#]/u)
  const rawPathPart = suffixIdx === -1 ? trimmed : trimmed.slice(0, suffixIdx)
  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(rawPathPart)
  } catch {
    return undefined
  }
  if (decodedPath.length === 0) return undefined
  const isWindowsDrive = /^[A-Za-z]:[/\\]/u.test(decodedPath)
  if (!isWindowsDrive && /^[A-Za-z][A-Za-z\d+.-]*:/u.test(decodedPath)) {
    return undefined
  }

  let resolvedPath = decodedPath
  if (!isAbsoluteWorkspacePath(resolvedPath)) {
    if (!documentAbsolutePath) return undefined
    const dirPrefix = directoryPrefixOf(documentAbsolutePath)
    resolvedPath = joinRelativeWorkspacePath(dirPrefix, resolvedPath)
  }

  if (
    !isAbsoluteWorkspacePath(resolvedPath) ||
    /^[/\\]{2}/u.test(resolvedPath) ||
    /[\u0000-\u001f\u007f]/u.test(resolvedPath)
  ) {
    return undefined
  }

  const effectiveBase =
    baseUri ??
    (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI
      ? document.baseURI
      : typeof window !== 'undefined' && window.location?.href
        ? window.location.href
        : undefined)
  if (!effectiveBase) return undefined
  if (!/^https?:/u.test(effectiveBase) && !effectiveBase.startsWith('dsh-app://app/')) {
    return undefined
  }

  try {
    return new URL(`api/file?path=${encodeURIComponent(resolvedPath)}`, effectiveBase).href
  } catch {
    return undefined
  }
}

function renderInlineTokens(
  tokens: readonly MarkdownInlineToken[],
  keyPrefix: string,
  resolveImageSrc: (src: string) => string | undefined,
): ReactNode {
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${String(idx)}`
    switch (token.type) {
      case 'text':
        return <Fragment key={key}>{token.text}</Fragment>
      case 'code':
        return (
          <code key={key} className={css.inlineCode}>
            {token.text}
          </code>
        )
      case 'strong':
        return <strong key={key}>{renderInlineTokens(token.children, key, resolveImageSrc)}</strong>
      case 'em':
        return <em key={key}>{renderInlineTokens(token.children, key, resolveImageSrc)}</em>
      case 'del':
        return <del key={key}>{renderInlineTokens(token.children, key, resolveImageSrc)}</del>
      case 'link':
        return (
          <a
            key={key}
            className={css.link}
            href={token.href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {renderInlineTokens(token.children, key, resolveImageSrc)}
          </a>
        )
      case 'image': {
        const resolvedSrc = resolveImageSrc(token.src)
        if (!resolvedSrc) return <Fragment key={key}>{token.alt}</Fragment>
        return <img key={key} className={css.image} src={resolvedSrc} alt={token.alt} />
      }
    }
  })
}

const HEADING_CLASS_BY_LEVEL: Record<1 | 2 | 3 | 4 | 5 | 6, string | undefined> = {
  1: css.heading1,
  2: css.heading2,
  3: css.heading3,
  4: css.heading4,
  5: css.heading5,
  6: css.heading6,
}

function renderMarkdownBlock(
  block: MarkdownBlockNode,
  key: string,
  streaming: boolean,
  t: ShellTranslate,
  resolveImageSrc: (src: string) => string | undefined,
  onOpenMermaidInCanvas?: (code: string, meta?: string) => void,
  mermaidApi?: MermaidApiLike,
): ReactNode {
  switch (block.type) {
    case 'heading': {
      const Tag = `h${String(block.level)}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      return (
        <Tag key={key} className={HEADING_CLASS_BY_LEVEL[block.level]}>
          {renderInlineTokens(parseMarkdownInline(block.text), key, resolveImageSrc)}
        </Tag>
      )
    }
    case 'paragraph':
      return (
        <p key={key} className={css.paragraph}>
          {renderInlineTokens(parseMarkdownInline(block.text), key, resolveImageSrc)}
        </p>
      )
    case 'code': {
      const fallbackCode = (
        <pre className={css.codeBlock} data-lang={block.lang || undefined}>
          <code>{block.code}</code>
        </pre>
      )
      if (block.lang === 'mermaid') {
        return (
          <MermaidInlineBlock
            key={key}
            code={block.code}
            meta={block.meta || undefined}
            streaming={streaming}
            t={t}
            {...(mermaidApi ? { mermaidApi } : {})}
            {...(onOpenMermaidInCanvas
              ? { onOpenInCanvas: () => onOpenMermaidInCanvas(block.code, block.meta || undefined) }
              : {})}
          >
            {fallbackCode}
          </MermaidInlineBlock>
        )
      }
      return <Fragment key={key}>{fallbackCode}</Fragment>
    }
    case 'blockquote':
      return (
        <blockquote key={key} className={css.blockquote}>
          {block.blocks.map((child, idx) =>
            renderMarkdownBlock(
              child,
              `${key}-bq-${String(idx)}`,
              streaming,
              t,
              resolveImageSrc,
              onOpenMermaidInCanvas,
              mermaidApi,
            ),
          )}
        </blockquote>
      )
    case 'list': {
      const ListTag = block.ordered ? 'ol' : 'ul'
      return (
        <ListTag key={key} className={css.list}>
          {block.items.map((item, idx) => (
            <li key={`${key}-li-${String(idx)}`} className={css.listItem}>
              {item.checked !== undefined ? (
                <input type="checkbox" checked={item.checked} readOnly disabled />
              ) : null}{' '}
              {renderInlineTokens(
                parseMarkdownInline(item.text),
                `${key}-li-${String(idx)}`,
                resolveImageSrc,
              )}
            </li>
          ))}
        </ListTag>
      )
    }
    case 'table':
      return (
        <div key={key} className={css.tableWrap}>
          <table className={css.table}>
            <thead>
              <tr>
                {block.headers.map((header, idx) => (
                  <th
                    key={`${key}-th-${String(idx)}`}
                    className={css.th}
                    style={block.alignments[idx] ? { textAlign: block.alignments[idx]! } : undefined}
                  >
                    {renderInlineTokens(
                      parseMarkdownInline(header),
                      `${key}-th-${String(idx)}`,
                      resolveImageSrc,
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rIdx) => (
                <tr key={`${key}-tr-${String(rIdx)}`}>
                  {block.headers.map((_, cIdx) => (
                    <td
                      key={`${key}-td-${String(rIdx)}-${String(cIdx)}`}
                      className={css.td}
                      style={
                        block.alignments[cIdx] ? { textAlign: block.alignments[cIdx]! } : undefined
                      }
                    >
                      {renderInlineTokens(
                        parseMarkdownInline(row[cIdx] ?? ''),
                        `${key}-td-${String(rIdx)}-${String(cIdx)}`,
                        resolveImageSrc,
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    case 'hr':
      return <hr key={key} className={css.hr} />
  }
}

/**
 * Extension viewer for native workspace `.md` / `.markdown` files (`id: 'apsis-markdown-mermaid'`),
 * preserving DSH relative workspace image resolution while adding offline Mermaid preflight rendering.
 */
export function DocumentMarkdownMermaid({
  content,
  t,
  documentAbsolutePath,
  baseUri,
  onOpenMermaidInCanvas,
  mermaidApi,
}: DocumentMarkdownMermaidProps): ReactNode {
  const text = content.kind === 'text' && typeof content.text === 'string' ? content.text : ''
  const streaming = content.eof === false

  const split = useMemo(() => splitMarkdownFrontmatter(text), [text])
  const blocks = useMemo(() => parseMarkdownBlocks(split?.body ?? text), [split, text])
  const resolveImageSrc = useMemo(
    () => (src: string) => resolveWorkspaceMarkdownImageUrl(baseUri, documentAbsolutePath, src),
    [baseUri, documentAbsolutePath],
  )

  if (content.kind !== 'text') return null

  return (
    <div
      className={css.document}
      data-document-markdown=""
      data-apsis-doc-markdown-mermaid="true"
    >
      {split && split.source.trim().length > 0 ? (
        <pre className={css.frontmatter} data-document-frontmatter="">
          {split.source}
        </pre>
      ) : null}
      {blocks.map((block, idx) =>
        renderMarkdownBlock(
          block,
          `md-blk-${String(idx)}`,
          streaming,
          t,
          resolveImageSrc,
          onOpenMermaidInCanvas,
          mermaidApi,
        ),
      )}
    </div>
  )
}

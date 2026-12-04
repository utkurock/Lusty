// What changed in the review's scope after the reviewed tag, and whether each
// change is in the review's change log (M1-22).
//
// The review covers one tag. A commit after it that touches the contract or the
// money path is code the reviewer has not seen, and the grant's criterion is
// that every such change is documented and re-reviewed. Documenting it is the
// part a machine can hold anyone to: each commit after the tag that touches a
// path in `release/review-scope.json` needs a row in SECURITY-REVIEW.md §8,
// "Changes since the review".
//
// A commit is recorded when
//   • a row's first cell names it — a hash prefix of at least seven characters;
//   • or the commit itself adds a row to §8. A commit cannot name its own hash,
//     so the row that describes a change is allowed to arrive with it.
//
// Whether the change was re-reviewed is a column in that row and a human's
// call; this only refuses the change nobody wrote down.
//
// The gate guards itself too. Its own inputs — the scope file, the release
// manifests, the log, these scripts and the CI workflow that runs them — are
// always in scope, whatever the scope file says, and the scope is the union of
// the one at the tag and the one at HEAD, so a commit cannot shrink it to get
// itself past. §8 is append-only: a row that existed at the tag or at any later
// commit has to still be there at HEAD, and a row a commit added for itself
// counts only while it stays. Merge commits are examined like any other: a
// merge whose tree differs from every parent on a scope path brought in code
// of its own (git's history simplification leaves the others out).

import { execFileSync } from 'node:child_process'

const SECTION = /^##\s+8\.\s/m

/** The gate's own inputs: in scope whatever the scope file lists. */
export const CONTROL_PATHS = [
  'release',
  'scripts/review-diff.mjs',
  'scripts/lib/review-diff.mjs',
  '.github/workflows/ci.yml',
]

/** The rows of §8's table, as their trimmed text, header and divider left out. */
export function changeLogRows(markdown) {
  const start = markdown.search(SECTION)
  if (start < 0) return []
  const rest = markdown.slice(start).split('\n').slice(1)
  const end = rest.findIndex((l) => /^##\s/.test(l))
  const body = end < 0 ? rest : rest.slice(0, end)
  const table = body.map((l) => l.trim()).filter((l) => l.startsWith('|'))
  // The first line is the header and the second its divider. A placeholder
  // row — every cell empty or `*(none)*` — is not a change.
  return table.slice(2).filter((l) =>
    cells(l).some((c) => c !== '' && !/^\*\(.*\)\*$/.test(c)),
  )
}

function cells(row) {
  return row.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
}

function firstCell(row) {
  return cells(row)[0] ?? ''
}

/** Every commit hash prefix the change log names in its first column. */
export function loggedCommits(markdown) {
  const out = []
  for (const row of changeLogRows(markdown)) {
    for (const m of firstCell(row).matchAll(/\b[0-9a-f]{7,40}\b/gi)) out.push(m[0].toLowerCase())
  }
  return out
}

/** True when the commit's hash starts with one the log names. */
export function isLogged(sha, logged) {
  const full = sha.toLowerCase()
  return logged.some((prefix) => full.startsWith(prefix))
}

/** Rows present after a commit that were not present before it. */
export function addedRows(before, after) {
  const had = new Set(changeLogRows(before))
  return changeLogRows(after).filter((r) => !had.has(r))
}

/**
 * Runs the check against a repository.
 *
 * @returns {{ status: 'no-tag', tag: string }
 *   | { status: 'not-ancestor', tag: string }
 *   | { status: 'ok' | 'unrecorded', tag: string, changed: string[], unrecorded: { sha: string, subject: string }[] }}
 */
export function reviewDiff({ scope, git, scopeFile = 'release/review-scope.json' }) {
  const tag = scope.tag
  let tagCommit
  try {
    tagCommit = git(['rev-parse', '-q', '--verify', `refs/tags/${tag}^{commit}`]).trim()
  } catch {
    return { status: 'no-tag', tag }
  }
  try {
    git(['merge-base', '--is-ancestor', tagCommit, 'HEAD'])
  } catch {
    return { status: 'not-ancestor', tag }
  }

  const show = (rev, path) => {
    try {
      return git(['show', `${rev}:${path}`])
    } catch {
      return ''
    }
  }
  // The scope as it was when the review closed, unioned with today's: a
  // commit that narrows the scope file is still judged by the reviewed one.
  let tagScope = {}
  try {
    tagScope = JSON.parse(show(tagCommit, scopeFile) || '{}')
  } catch {
    tagScope = {}
  }
  const paths = [...new Set([...scope.paths, ...(tagScope.paths ?? []), ...CONTROL_PATHS, scope.log])]
  const tagExcludes = new Set(tagScope.exclude ?? scope.exclude ?? [])
  const excludes = (scope.exclude ?? []).filter((p) => tagExcludes.has(p))
  const pathspec = [...paths, ...excludes.map((p) => `:(exclude)${p}`)]
  const changed = git(['rev-list', '--reverse', `${tagCommit}..HEAD`, '--', ...pathspec])
    .split('\n')
    .filter(Boolean)

  const log = (rev) => show(rev, scope.log)
  const headLog = log('HEAD')
  const headRows = new Set(changeLogRows(headLog))
  const logged = loggedCommits(headLog)

  // Append-only: every row the log has held since the tag is still there.
  const logCommits = git(['rev-list', `${tagCommit}..HEAD`, '--', scope.log]).split('\n').filter(Boolean)
  const removed = new Set()
  for (const rev of [tagCommit, ...logCommits]) {
    for (const row of changeLogRows(log(rev))) if (!headRows.has(row)) removed.add(row)
  }

  const unrecorded = []
  for (const sha of changed) {
    if (isLogged(sha, logged)) continue
    const parent = git(['rev-parse', `${sha}^`]).trim()
    if (addedRows(log(parent), log(sha)).some((r) => headRows.has(r))) continue
    unrecorded.push({ sha, subject: git(['log', '-1', '--format=%s', sha]).trim() })
  }
  const status = removed.size ? 'rewritten' : unrecorded.length ? 'unrecorded' : 'ok'
  return { status, tag, changed, unrecorded, removed: [...removed] }
}

/** `git` in a directory, returning stdout and throwing on a non-zero exit. */
export function gitIn(cwd) {
  return (args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

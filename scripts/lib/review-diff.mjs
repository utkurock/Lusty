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

import { execFileSync } from 'node:child_process'

const SECTION = /^##\s+8\.\s/m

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
export function reviewDiff({ scope, git }) {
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

  const pathspec = [...scope.paths, ...(scope.exclude ?? []).map((p) => `:(exclude)${p}`)]
  const changed = git(['rev-list', '--no-merges', '--reverse', `${tagCommit}..HEAD`, '--', ...pathspec])
    .split('\n')
    .filter(Boolean)

  const show = (rev) => {
    try {
      return git(['show', `${rev}:${scope.log}`])
    } catch {
      return ''
    }
  }
  const logged = loggedCommits(show('HEAD'))

  const unrecorded = []
  for (const sha of changed) {
    if (isLogged(sha, logged)) continue
    if (addedRows(show(`${sha}^`), show(sha)).length > 0) continue
    unrecorded.push({ sha, subject: git(['log', '-1', '--format=%s', sha]).trim() })
  }
  return { status: unrecorded.length ? 'unrecorded' : 'ok', tag, changed, unrecorded }
}

/** `git` in a directory, returning stdout and throwing on a non-zero exit. */
export function gitIn(cwd) {
  return (args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

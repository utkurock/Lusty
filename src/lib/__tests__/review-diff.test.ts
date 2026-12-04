import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  addedRows,
  changeLogRows,
  gitIn,
  isLogged,
  loggedCommits,
  reviewDiff,
} from '../../../scripts/lib/review-diff.mjs'

const doc = (rows: string[]) => `# Security review

## 7. Findings

| id | Finding |
| --- | --- |
| R-01 | abc1234 is not a change |

---

## 8. Changes since the review

| Commit | What changed | Why | Re-reviewed |
| --- | --- | --- | --- |
${rows.join('\n')}

---

## 9. Summary
`

const placeholder = '| | *(none)* | | |'

describe('the change log', () => {
  it('reads only §8 and leaves out the placeholder', () => {
    expect(changeLogRows(doc([placeholder]))).toEqual([])
    expect(changeLogRows(doc(['| `1a2b3c4` | limits | review | yes |']))).toEqual([
      '| `1a2b3c4` | limits | review | yes |',
    ])
    expect(changeLogRows('# nothing here')).toEqual([])
  })

  it('names commits by the hashes in the first column only', () => {
    const md = doc(['| `1A2B3C4d` | fixes deadbeefcafe | x | no |', '| this commit | y | z | no |'])
    expect(loggedCommits(md)).toEqual(['1a2b3c4d'])
  })

  it('matches a commit by prefix, never by a short or foreign hash', () => {
    expect(isLogged('1a2b3c4d5e6f', ['1a2b3c4'])).toBe(true)
    expect(isLogged('1a2b3c4d5e6f', ['2a2b3c4'])).toBe(false)
  })

  it('sees the rows a commit added', () => {
    expect(addedRows(doc([placeholder]), doc(['| this commit | a | b | no |']))).toEqual([
      '| this commit | a | b | no |',
    ])
    expect(addedRows(doc(['| x | a | b | no |']), doc(['| x | a | b | no |']))).toEqual([])
  })
})

describe('the review scope', () => {
  it('names only paths that exist, so a rename cannot drop a file out of scope', () => {
    const scope = JSON.parse(readFileSync('release/review-scope.json', 'utf8'))
    const missing = [...scope.paths, ...scope.exclude, scope.log].filter((p: string) => !existsSync(p))
    expect(missing).toEqual([])
  })
})

describe('reviewDiff against a repository', () => {
  let dir: string
  let git: (args: string[]) => string
  const scope = {
    tag: 'rc-final',
    log: 'docs/SECURITY-REVIEW.md',
    paths: ['contracts/vault/src'],
    exclude: ['contracts/vault/src/test.rs'],
  }

  const write = (path: string, body: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), body)
  }
  const commit = (message: string) => {
    git(['add', '-A'])
    git(['commit', '-q', '-m', message])
    return git(['rev-parse', 'HEAD']).trim()
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'review-diff-'))
    git = gitIn(dir)
    git(['init', '-q', '-b', 'main'])
    git(['config', 'user.email', 'test@example.invalid'])
    git(['config', 'user.name', 'test'])
    git(['config', 'commit.gpgsign', 'false'])
    write('contracts/vault/src/lib.rs', 'v1')
    write('docs/SECURITY-REVIEW.md', doc([placeholder]))
    commit('reviewed')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('passes, and says so, before the tag exists', () => {
    expect(reviewDiff({ scope, git })).toEqual({ status: 'no-tag', tag: 'rc-final' })
  })

  it('passes when nothing in scope changed after the tag', () => {
    git(['tag', 'rc-final'])
    write('README.md', 'docs')
    write('contracts/vault/src/test.rs', 'a new test')
    commit('outside the scope')
    expect(reviewDiff({ scope, git })).toMatchObject({ status: 'ok', changed: [] })
  })

  it('fails on an unrecorded change and names it', () => {
    git(['tag', 'rc-final'])
    write('contracts/vault/src/lib.rs', 'v2')
    const sha = commit('change the contract')
    expect(reviewDiff({ scope, git })).toMatchObject({
      status: 'unrecorded',
      unrecorded: [{ sha, subject: 'change the contract' }],
    })
  })

  it('accepts a change recorded by hash in a later commit', () => {
    git(['tag', 'rc-final'])
    write('contracts/vault/src/lib.rs', 'v2')
    const sha = commit('change the contract')
    write('docs/SECURITY-REVIEW.md', doc([`| \`${sha.slice(0, 7)}\` | lib | finding | yes |`]))
    const record = commit('record it')
    // The log is in scope too; the commit that records the change adds a row,
    // so it records itself.
    expect(reviewDiff({ scope, git })).toMatchObject({ status: 'ok', changed: [sha, record] })
  })

  it('accepts a change that adds its own row', () => {
    git(['tag', 'rc-final'])
    write('contracts/vault/src/lib.rs', 'v2')
    write('docs/SECURITY-REVIEW.md', doc(['| this commit | lib | finding | pending |']))
    commit('change the contract and record it')
    expect(reviewDiff({ scope, git })).toMatchObject({ status: 'ok' })
  })

  it('does not count a row removed or rewritten as a record of the change', () => {
    write('docs/SECURITY-REVIEW.md', doc(['| `0000000` | old | x | yes |']))
    commit('an old row')
    git(['tag', 'rc-final'])
    write('contracts/vault/src/lib.rs', 'v2')
    write('docs/SECURITY-REVIEW.md', doc([placeholder]))
    commit('change the contract, drop the row')
    expect(reviewDiff({ scope, git })).toMatchObject({ status: 'rewritten', removed: ['| `0000000` | old | x | yes |'] })
  })

  it('does not accept a self-added row that a later commit deletes', () => {
    git(['tag', 'rc-final'])
    write('contracts/vault/src/lib.rs', 'v2')
    write('docs/SECURITY-REVIEW.md', doc(['| this commit | lib | finding | pending |']))
    commit('change the contract and record it')
    write('docs/SECURITY-REVIEW.md', doc([placeholder]))
    commit('quietly drop the row')
    expect(reviewDiff({ scope, git })).toMatchObject({ status: 'rewritten' })
  })

  it('examines a merge that brings in scope content of its own', () => {
    git(['tag', 'rc-final'])
    git(['checkout', '-q', '-b', 'side'])
    write('README.md', 'side work')
    commit('side work outside the scope')
    git(['checkout', '-q', 'main'])
    write('README.md', 'main work')
    commit('main work outside the scope')
    // The merge resolves the conflict and slips a contract change in with it.
    try {
      git(['merge', '-q', 'side', '-m', 'merge'])
    } catch {
      // conflict expected
    }
    write('README.md', 'merged')
    write('contracts/vault/src/lib.rs', 'changed inside the merge')
    git(['add', '-A'])
    git(['commit', '-q', '--no-edit'])
    const merge = git(['rev-parse', 'HEAD']).trim()
    expect(reviewDiff({ scope, git })).toMatchObject({ status: 'unrecorded', unrecorded: [{ sha: merge }] })
  })

  it('keeps the gate and the release record in scope, whatever the scope file lists', () => {
    git(['tag', 'rc-final'])
    write('scripts/lib/review-diff.mjs', '// weakened')
    const sha = commit('edit the gate')
    expect(reviewDiff({ scope, git })).toMatchObject({ status: 'unrecorded', unrecorded: [{ sha }] })
  })

  it('judges a commit by the scope at the tag, not one it narrowed', () => {
    write('release/review-scope.json', JSON.stringify(scope))
    commit('scope file')
    git(['tag', 'rc-final'])
    write('contracts/vault/src/lib.rs', 'v2')
    const sha = commit('change the contract')
    const narrowed = { ...scope, paths: [] }
    expect(reviewDiff({ scope: narrowed, git })).toMatchObject({ status: 'unrecorded', unrecorded: [{ sha }] })
  })

  it('refuses a tag that is not in the history', () => {
    git(['checkout', '-q', '-b', 'side'])
    write('contracts/vault/src/lib.rs', 'side')
    commit('elsewhere')
    git(['tag', 'rc-final'])
    git(['checkout', '-q', 'main'])
    expect(reviewDiff({ scope, git })).toEqual({ status: 'not-ancestor', tag: 'rc-final' })
  })
})

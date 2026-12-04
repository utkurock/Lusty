// Fails when the contract or the money path changed after the reviewed tag
// without a row in SECURITY-REVIEW.md §8 (M1-22). Run by CI on every push and
// pull request; the logic, and why a commit counts as recorded, is in
// scripts/lib/review-diff.mjs.
//
//   node scripts/review-diff.mjs
//
// The tag and the paths are in release/review-scope.json. Until the tag exists
// — before the review closes — there is nothing to compare against and the
// check passes, saying so.
//
// Needs the full history and the tags: a shallow clone has neither.

import { readFileSync } from 'node:fs'
import { gitIn, reviewDiff } from './lib/review-diff.mjs'

const scope = JSON.parse(readFileSync('release/review-scope.json', 'utf8'))
const result = reviewDiff({ scope, git: gitIn(process.cwd()) })

switch (result.status) {
  case 'no-tag':
    console.log(`review-diff: no tag ${result.tag} yet — the review has not closed, nothing to compare.`)
    break
  case 'not-ancestor':
    console.error(
      `review-diff: ${result.tag} is not an ancestor of HEAD. The reviewed commit is not in this ` +
        'history, so nothing here can be said to be the reviewed code plus recorded changes.',
    )
    process.exit(1)
  case 'ok':
    console.log(
      `review-diff: ${result.changed.length} commit(s) since ${result.tag} touch the review's scope; ` +
        `every one is in ${scope.log} §8.`,
    )
    break
  case 'rewritten':
    console.error(
      `review-diff: ${scope.log} §8 is append-only, and ${result.removed.length} row(s) it held since ` +
        `${result.tag} are gone at HEAD:\n`,
    )
    for (const r of result.removed) console.error(`  ${r}`)
    console.error('\nRestore them; correct a row by adding a new one that says so.')
    process.exit(1)
  case 'unrecorded':
    console.error(
      `review-diff: ${result.unrecorded.length} commit(s) since ${result.tag} change the contract or ` +
        `the money path and are not in ${scope.log} §8, "Changes since the review":\n`,
    )
    for (const c of result.unrecorded) console.error(`  ${c.sha.slice(0, 12)}  ${c.subject}`)
    console.error(
      '\nAdd a row for each — the commit, what changed, why, and whether it was re-reviewed — ' +
        'either in the same commit or naming it by hash.',
    )
    process.exit(1)
}

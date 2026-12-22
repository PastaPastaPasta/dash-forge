import { test, expect, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import { fixtureWriteBlocked, idFile, idOrEmpty, loadSeedPulls, repoUrl, shot, signedIn, unlock, skipWithoutFixture } from './helpers'

// needs the read fixture seeded on this network (e2e/network.ts)
skipWithoutFixture()

/**
 * forge-v2 WRITES, live on a devnet (real spend, a few thousandths of a DASH per run):
 *
 *   E2E_DEVNET=sakura E2E_WRITE=1 pnpm exec playwright test v2-writes.spec.ts
 *
 * One story, four identities from ~/.config/dash-forge/test-identities/devnet-<name>/, each in
 * its own browser context: OWNER creates a repo, COLLAB accepts its invite link, and OWNER adds
 * COLLAB as a writer; CONTRIB opens an
 * issue, comments and closes it as its author (a `transition`, asAuthor = its number); COLLAB labels
 * it with a member `event`;
 * CONTRIB stars and unstars the repo (the unstar is an index-only delete); OWNER approves the
 * fixture's open PR and finally removes COLLAB. Every write goes through the confirm dialog and
 * its cost preview, and the spend ledger in /settings records it.
 */

// The identities it signs as (E2E_IDENTITY_DIR, else the fixture pool); w6 approves the read
// fixture's open PR (`DEMO`, `loadSeedPulls().approved`), so a run under minted identities
// points E2E_V2_OWNER at their own copy.
const OWNER = idOrEmpty('OWNER')
const COLLAB = idOrEmpty('COLLAB')
const REPO = `e2e-${Date.now().toString(36)}`
const ISSUE_TITLE = `Browser-written issue ${REPO}`

test.skip(process.env['E2E_WRITE'] !== '1', 'live devnet writes: set E2E_WRITE=1')
test.skip(!['OWNER', 'COLLAB', 'CONTRIB'].every((n) => existsSync(idFile(n))), 'devnet test identities not found')
test.skip(fixtureWriteBlocked('demo') !== null, fixtureWriteBlocked('demo') ?? '')
test.describe.configure({ mode: 'serial', timeout: 240_000 })

/** Confirm the open dialog: it must show a cost, then report success and close. */
async function confirmWrite(page: Page, label: RegExp): Promise<void> {
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByTestId('cost-preview')).toBeVisible()
  await dialog.getByRole('button', { name: label }).click()
  await expect(dialog).toBeHidden({ timeout: 90_000 })
}

function repoPath(path: string, extra = ''): string {
  return `/repo/${path}${path ? '/' : ''}?owner=${OWNER}&name=${REPO}${extra}`
}

test('w1. owner creates a repo and sees the push commands', async ({ browser }) => {
  const page = await signedIn(browser, 'OWNER', '/new/')
  await page.getByLabel('Repository name').fill(REPO)
  // Not about members-only content: create without it (on by default where the browser holds a key).
  await page.getByTestId('new-members-details').evaluate((d) => ((d as HTMLDetailsElement).open = true))
  await page.getByTestId('repo-members-only').uncheck()
  await page.getByLabel('Description').fill('Created by the forge-v2 write spec')
  await expect(page.getByTestId('cost-preview')).toContainText('DASH')
  await page.getByRole('button', { name: 'Create repository' }).click()
  await confirmWrite(page, /sign & create/i)
  await expect(page.getByRole('region', { name: 'Empty repository' })).toBeVisible({ timeout: 90_000 })
  await expect(page.getByText(/^git remote add forge dash:\/\/[1-9A-HJ-NP-Za-km-z]{40,44} && git .* push forge HEAD:refs\/heads\/main$/)).toBeVisible()
  await shot(page, 'v2w-01-created')
})

test('w2. owner adds COLLAB as a writer, once COLLAB accepted the invitation', async ({ browser }) => {
  // RC1 consent (R-06): the member accepts the invitation link before the owner can add them;
  // the consent stands until deleted, so w8's re-grants need no second one.
  const invited = await signedIn(browser, 'COLLAB', repoPath('', '&invite=1'))
  const accept = invited.getByRole('button', { name: 'Accept invitation' })
  await expect(accept).toBeVisible({ timeout: 90_000 })
  await accept.click()
  await confirmWrite(invited, /sign & accept/i)
  await expect(invited.getByText(/You accepted the invitation/)).toBeVisible({ timeout: 60_000 })
  await invited.context().close()

  const page = await signedIn(browser, 'OWNER', repoPath('settings', '#collaborators'))
  await page.getByLabel('Identity ID').fill(COLLAB)
  await page.getByRole('radio', { name: 'Write', exact: true }).click()
  // The member form's Add comes first; a pending-invitation row below it has an Add of its own.
  await page.getByRole('button', { name: /^add$/i }).first().click()
  await confirmWrite(page, /sign & add/i)
  await expect(page.getByTestId('role-badge').filter({ hasText: /^Write$/i })).toBeVisible({ timeout: 60_000 })
  await shot(page, 'v2w-02-writer')
})

test('w3. contributor opens an issue, comments, and closes it as its author', async ({ browser }) => {
  const page = await signedIn(browser, 'CONTRIB', repoPath('issues'))
  await page.getByRole('button', { name: /new issue/i }).first().click()
  await page.getByLabel('Title', { exact: true }).fill(ISSUE_TITLE)
  await page.getByLabel('Description').fill('Written from the browser by the v2 write spec.')
  await expect(page.getByRole('dialog').getByTestId('cost-preview')).toBeVisible()
  await page.getByRole('button', { name: /submit issue/i }).click()
  await expect(page.getByRole('heading', { name: new RegExp(ISSUE_TITLE) })).toBeVisible({ timeout: 90_000 })
  await expect(page.getByText('#1').first()).toBeVisible()

  await page.getByLabel('Comment', { exact: true }).fill('A comment from the browser.')
  await page.getByRole('button', { name: /^comment$/i }).click()
  await expect(page.getByText('A comment from the browser.')).toBeVisible({ timeout: 90_000 })

  await page.getByRole('button', { name: /close issue/i }).click()
  await expect(page.getByRole('dialog')).toContainText('Closes the issue as its author')
  await confirmWrite(page, /close issue/i)
  await expect(page.getByTestId('issue-state')).toHaveText(/closed/i, { timeout: 60_000 })
  await shot(page, 'v2w-03-issue-closed')
})

test('w4. the writer labels the issue with a member event', async ({ browser }) => {
  const page = await signedIn(browser, 'COLLAB', repoPath('issue', '&number=1'))
  // The label picker (#81): a label the repo has not defined yet is created, then applied. The
  // repo is new, so the picker opens on "No labels in this repo yet" and one "Create a label".
  await page.getByRole('button', { name: /edit labels/i }).click()
  await expect(page.getByText('No labels in this repo yet')).toBeVisible()
  await page.getByRole('button', { name: 'Create a label', exact: true }).click()
  await page.getByLabel('Label name', { exact: true }).fill('triaged')
  await page.getByRole('button', { name: /create label/i }).click()
  await confirmWrite(page, /sign & create/i)
  await expect(page.getByLabel('Applied labels').locator('[data-label="triaged"]')).toBeVisible({ timeout: 90_000 })
  await shot(page, 'v2w-04-labelled')
})

test('w5. contributor stars and unstars the repo (index-only delete)', async ({ browser }) => {
  const page = await signedIn(browser, 'CONTRIB', repoPath(''))
  const star = page.getByRole('button', { name: /^star/i })
  await expect(star).toBeEnabled({ timeout: 60_000 })
  await star.click()
  await expect(page.getByRole('button', { name: /starred/i })).toBeVisible({ timeout: 90_000 })
  await expect(page.getByRole('button', { name: /starred/i })).toContainText('1')
  await page.getByRole('button', { name: /starred/i }).click()
  await expect(page.getByRole('button', { name: /^star/i })).toContainText('0', { timeout: 90_000 })
  await shot(page, 'v2w-05-unstarred')
})

test('w6. owner approves the fixture PR, then removes the writer', async ({ browser }) => {
  const page = await signedIn(browser, 'OWNER', repoUrl('pull', `&number=${loadSeedPulls().approved}`))
  await page.getByRole('button', { name: /^approve$/i }).click()
  await confirmWrite(page, /submit review/i)
  await expect(page.getByRole('region', { name: 'Approvals' })).toBeVisible()

  // A full navigation locks the key; the vault unlocks it again with the passphrase.
  const settings = page
  await settings.goto(repoPath('settings', '#collaborators'), { waitUntil: 'domcontentloaded' })
  await unlock(settings)
  await settings.getByRole('button', { name: /^actions for/i }).first().click()
  await settings.getByRole('menuitem', { name: /^remove from repo$/i }).click()
  await confirmWrite(settings, /sign & remove/i)
  await expect(settings.getByTestId('role-badge').filter({ hasText: /^Write$/i })).toHaveCount(0, { timeout: 60_000 })

  // The ledger lives in IndexedDB on this device, so it survives the reload.
  await settings.getByRole('banner').getByRole('button', { name: 'Account menu' }).click()
  await settings.getByRole('link', { name: /settings & spend/i }).click()
  // The ledger names the write for people since #84 (`spendKindLabel`: delete:writer → "delete writer").
  await expect(settings.getByTestId('spend-panel')).toContainText('delete writer', { timeout: 30_000 })
  await expect(settings.getByTestId('spend-panel')).toHaveAttribute('data-reconciled', 'true')
  await shot(settings, 'v2w-06-spend')
})

test('w7. star, unstar, star, unstar in a row (create and index-only delete share nonces)', async ({ browser }) => {
  const page = await signedIn(browser, 'CONTRIB', repoPath(''))
  for (let round = 0; round < 2; round++) {
    const star = page.getByRole('button', { name: /^star/i })
    await expect(star).toBeEnabled({ timeout: 60_000 })
    await star.click()
    await expect(page.getByRole('button', { name: /starred/i })).toContainText('1', { timeout: 90_000 })
    await page.getByRole('button', { name: /starred/i }).click()
    await expect(page.getByRole('button', { name: /^star/i })).toContainText('0', { timeout: 90_000 })
  }
  // No write error surfaced. Only the page's own alerts count: the security notice about keys added
  // by another context (a reused QA vault) is a role=alert above <main>, and Next's route
  // announcer is an empty alert region.
  await expect(page.locator('main').getByRole('alert').filter({ hasText: /\S/ })).toHaveCount(0)
})

test('w8. grant, revoke, grant, revoke a writer in a row', async ({ browser }) => {
  const page = await signedIn(browser, 'OWNER', repoPath('settings', '#collaborators'))
  for (let round = 0; round < 2; round++) {
    await page.getByLabel('Identity ID').fill(COLLAB)
    await page.getByRole('radio', { name: 'Write', exact: true }).click()
    await page.getByRole('button', { name: /^add$/i }).first().click()
    await confirmWrite(page, /sign & add/i)
    await expect(page.getByTestId('role-badge').filter({ hasText: /^Write$/i })).toBeVisible({ timeout: 60_000 })
    await page.getByRole('button', { name: /^actions for/i }).first().click()
    await page.getByRole('menuitem', { name: /^remove from repo$/i }).click()
    await confirmWrite(page, /sign & remove/i)
    await expect(page.getByTestId('role-badge').filter({ hasText: /^Write$/i })).toHaveCount(0, { timeout: 60_000 })
  }
})

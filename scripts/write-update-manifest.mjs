// Writes `latest.json` for one release and attaches it there:
// `node scripts/write-update-manifest.mjs <tag> [--dry-run]`. Safe to rerun: it reads the
// release as it is now and replaces the previous manifest. --dry-run prints it instead.
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MANIFEST_NAME,
  REPOSITORY,
  SIGNATURE_SUFFIX,
  buildUpdateManifest,
  missingPlatformsOf,
  signedArtifactsOf
} from './update-manifest.mjs'

const DRY_RUN_FLAG = '--dry-run'
// For a published release: every system must find its update there, so a gap fails the run.
const REQUIRE_EVERY_SYSTEM_FLAG = '--require-every-system'
const FLAGS = [DRY_RUN_FLAG, REQUIRE_EVERY_SYSTEM_FLAG]

const gh = (args) => execFileSync('gh', [...args, '--repo', REPOSITORY], { encoding: 'utf8' })

const releaseOf = (tag) =>
  JSON.parse(gh(['release', 'view', tag, '--json', 'assets,body,publishedAt']))

const signatureOf = (tag, artifactName) =>
  gh(['release', 'download', tag, '--pattern', artifactName + SIGNATURE_SUFFIX, '--output', '-'])

const uploadManifest = (tag, manifest) => {
  const dir = mkdtempSync(join(tmpdir(), 'bull-manifest-'))
  const file = join(dir, MANIFEST_NAME)
  try {
    writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n')
    gh(['release', 'upload', tag, file, '--clobber'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const attachManifest = (tag, manifest) => {
  const platforms = Object.keys(manifest.platforms)
  // An empty manifest would only turn "no update" into an error in every installed copy.
  if (platforms.length === 0) {
    console.log(`${tag} has no signed installer yet; ${MANIFEST_NAME} left as it is`)
    return
  }
  uploadManifest(tag, manifest)
  console.log(`attached ${MANIFEST_NAME} to ${tag}: ${platforms.join(', ')}`)
}

// A workflow command: GitHub shows it on the run and the run turns red, which sends a mail.
const failForMissingPlatforms = (tag, missing) => {
  console.log(
    `::error title=Update missing for ${missing.join(', ')}::${tag} is published, but installed ` +
      `copies on ${missing.join(', ')} find no update in ${MANIFEST_NAME} and report an error ` +
      `until it is rewritten. Attach the missing installer: run release-windows.yml or release-unix.yml again for the tag.`
  )
  process.exitCode = 1
}

const writeUpdateManifest = (tag, { isDryRun, isEverySystemRequired }) => {
  const release = releaseOf(tag)
  const assetNames = release.assets.map((asset) => asset.name)
  const signatures = Object.fromEntries(
    signedArtifactsOf(tag, assetNames).map((name) => [name, signatureOf(tag, name)])
  )
  const { body, publishedAt } = release
  const manifest = buildUpdateManifest({ tag, body, publishedAt, signatures })
  console.log(JSON.stringify(manifest, null, 2))
  // A dry run still checks below, so it shows what CI would report.
  if (!isDryRun) attachManifest(tag, manifest)
  const missing = missingPlatformsOf(manifest)
  if (isEverySystemRequired && missing.length > 0) failForMissingPlatforms(tag, missing)
}

const [tag] = process.argv.slice(2).filter((arg) => !FLAGS.includes(arg))
if (!tag) {
  console.error(`usage: node scripts/write-update-manifest.mjs <tag> [${FLAGS.join('] [')}]`)
  process.exit(1)
}
writeUpdateManifest(tag, {
  isDryRun: process.argv.includes(DRY_RUN_FLAG),
  isEverySystemRequired: process.argv.includes(REQUIRE_EVERY_SYSTEM_FLAG)
})

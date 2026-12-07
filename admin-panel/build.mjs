import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const directory = dirname(fileURLToPath(import.meta.url))
const outputDirectory = resolve(directory, 'dist')
const apiBaseUrl = process.env.API_BASE_URL

if (!apiBaseUrl) throw new Error('API_BASE_URL must be set for the admin site build.')

const apiUrl = new URL(apiBaseUrl)
if (!['http:', 'https:'].includes(apiUrl.protocol) ||
    apiUrl.protocol !== 'https:' && apiUrl.hostname !== 'localhost') {
  throw new Error('API_BASE_URL must use HTTPS except for localhost development.')
}

await rm(outputDirectory, { recursive: true, force: true })
await mkdir(outputDirectory, { recursive: true })
for (const file of ['index.html', 'styles.css', 'app.js']) {
  await cp(resolve(directory, file), resolve(outputDirectory, file))
}
await writeFile(
  resolve(outputDirectory, 'runtime-config.js'),
  `window.ELITE_ADMIN_CONFIG = Object.freeze(${JSON.stringify({ apiBaseUrl: apiUrl.origin })});\n`,
  'utf8',
)

const privateNames = [
  'ADMIN_ACCESS_CODE',
  'FIREBASE_SERVICE_ACCOUNT_JSON',
  'GOOGLE_APPLICATION_CREDENTIALS',
]
for (const file of await readdir(outputDirectory)) {
  const contents = await readFile(resolve(outputDirectory, file), 'utf8')
  if (privateNames.some((name) => contents.includes(name))) {
    throw new Error(`A private server variable was embedded in ${file}.`)
  }
}
console.log(`Built admin panel for ${apiUrl.origin}`)

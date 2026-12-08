#!/usr/bin/env node

import { parseArgs } from 'node:util'
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import Database from 'better-sqlite3'
import { inspectPhotoBytes } from '../worker/src/db/import.js'
import { ENTITY_NAMES, EXPORT_FORMAT, EXPORT_VERSION, sha256, stableStringify } from './d1-source-format.mjs'

const usage = `Usage: node scripts/export-d1-source.mjs --input <sqlite-file> --output <directory> [--photos <directory>]

Exports only the auth, profile, and Community Feed entities from an explicit SQLite source.
`

async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      input: { type: 'string' },
      output: { type: 'string' },
      photos: { type: 'string' },
    },
    allowPositionals: false,
    strict: true,
  })

  if (values.help) {
    process.stdout.write(usage)
    return
  }
  if (!values.input || !values.output) {
    throw new Error('Pass --input <sqlite-file> and --output <directory>.')
  }

  const inputPath = resolve(process.cwd(), values.input)
  const outputPath = resolve(process.cwd(), values.output)
  const photoRoot = values.photos ? resolve(process.cwd(), values.photos) : null
  const database = new Database(inputPath, { readonly: true, fileMustExist: true })
  database.pragma('query_only = ON')

  let entities
  let photos
  let photoContents
  try {
    const exists = database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_data'")
      .get()
    if (!exists) throw new Error('SQLite source has no app_data table.')

    const readValue = database.prepare('SELECT value FROM app_data WHERE key = ?')
    const stored = {}
    for (const key of [
      'subscriptions',
      'requests',
      'studentProfiles',
      'firebaseStudentLinks',
      'teacherProfiles',
      'staffAccounts',
      'community',
      'catalog',
      'newsReactions',
    ]) {
      const row = readValue.get(key)
      stored[key] = row ? JSON.parse(row.value) : null
    }
    ;({ entities, photos, photoContents } = await normalizeSource(stored, photoRoot))
  } finally {
    database.close()
  }

  await writeExport(outputPath, entities, photos, photoContents)
  const recordCount = Object.values(entities).reduce((sum, records) => sum + records.length, 0)
  process.stdout.write(`Exported ${Object.keys(entities).length} entity files, ${recordCount} records, and ${photos.length} photos.\n`)
}

async function normalizeSource(stored, photoRoot) {
  const requests = arrayValue(stored.requests)
  const subscriptions = arrayValue(stored.subscriptions?.codes).map((subscription) => {
    if (typeof subscription.code === 'string') {
      throw new Error('A source institute code is still unhashed; normalize it with the existing server before exporting.')
    }
    return {
      id: requireString(subscription.id, 'Subscription ID'),
      request_id: nullableString(subscription.requestId),
      email: nullableString(subscription.email),
      student_name: requireString(subscription.studentName, 'Subscription student name'),
      phone: nullableString(subscription.phone),
      grade: nullableString(subscription.grade),
      grade_id: nullableString(subscription.gradeId),
      subject_ids_json: jsonArray(subscription.subjectIds),
      subject_names_json: jsonArray(subscription.subjectNames),
      code_salt: nullableString(subscription.codeSalt),
      code_hash: nullableString(subscription.codeHash),
      active: subscription.active === false ? 0 : 1,
      created_at: nullableString(subscription.createdAt),
      updated_at: nullableString(subscription.updatedAt ?? subscription.createdAt),
    }
  })
  const subscriptionsByEmail = new Map(
    subscriptions
      .filter(({ email }) => email)
      .map((subscription) => [normalizeEmail(subscription.email), subscription]),
  )

  const studentProfiles = []
  const photos = []
  const photoContents = new Map()
  const sourceProfiles = stored.studentProfiles?.profiles
  if (sourceProfiles && typeof sourceProfiles === 'object' && !Array.isArray(sourceProfiles)) {
    for (const [email, sourceProfile] of Object.entries(sourceProfiles).sort(([a], [b]) => compareStrings(a, b))) {
      const profile = { ...sourceProfile }
      const photoFile = profile.photoFile
      delete profile.photoFile
      const subscription = subscriptionsByEmail.get(normalizeEmail(email))
      studentProfiles.push({
        subscription_id: subscription?.id ?? null,
        source_email: email,
        profile_json: stableStringify(profile).trim(),
        updated_at: nullableString(profile.updatedAt),
      })

      if (photoFile) {
        if (!/^[a-f0-9]{64}\.(png|jpg|webp)$/.test(photoFile)) {
          throw new Error('A profile photo has an invalid source filename.')
        }
        if (!photoRoot) throw new Error('Pass --photos <directory> for referenced profile photos.')
        if (!subscription) continue
        const path = resolve(photoRoot, photoFile)
        const root = resolve(photoRoot)
        const pathFromRoot = relative(root, path)
        if (pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) {
          throw new Error('A profile photo path is outside the supplied photo directory.')
        }
        const [realRoot, realPath] = await Promise.all([realpath(root), realpath(path)])
        const realPathFromRoot = relative(realRoot, realPath)
        if (realPathFromRoot === '..' ||
            realPathFromRoot.startsWith(`..${sep}`) ||
            isAbsolute(realPathFromRoot)) {
          throw new Error('A profile photo path is outside the supplied photo directory.')
        }
        const fileInfo = await stat(realPath)
        if (!fileInfo.isFile()) throw new Error('A referenced profile photo is not a regular file.')
        const bytes = await readFile(realPath)
        const sourceType = photoFile.endsWith('.jpg') ? 'image/jpeg' : `image/${photoFile.split('.').at(-1)}`
        const inspected = await inspectPhotoBytes(bytes, sourceType)
        const extension = inspected.contentType === 'image/jpeg' ? 'jpg' : inspected.contentType.slice('image/'.length)
        const file = `photos/${inspected.sha256}.${extension}`
        photos.push({
          subscription_id: subscription.id,
          file,
          content_type: inspected.contentType,
          size_bytes: inspected.sizeBytes,
          sha256: inspected.sha256,
        })
        photoContents.set(file, bytes)
      }
    }
  }

  const community = stored.community ?? {}
  const teachers = objectValue(stored.teacherProfiles?.teachers)
  const posts = arrayValue(community.posts).map((post) => {
    const ownerId = requireString(post.subscriptionId, 'Community post owner')
    const authorType = principalType(post.author, ownerId)
    const row = {
      id: requireString(post.id, 'Community post ID'),
      author_type: authorType,
      author_id: principalId(ownerId),
      author_snapshot_json: stableStringify(post.author ?? {}).trim(),
      text: requireString(post.text, 'Community post text'),
      hidden_at: nullableString(post.hiddenAt),
      created_at: nullableString(post.createdAt),
      updated_at: nullableString(post.updatedAt ?? post.createdAt),
    }
    return row
  })

  const comments = []
  const reactions = []
  for (const [postIndex, sourcePost] of arrayValue(community.posts).entries()) {
    for (const comment of arrayValue(sourcePost.comments)) {
      const commentId = requireString(comment.id, 'Community comment ID')
      comments.push({
        id: commentId,
        post_id: posts[postIndex].id,
        author_type: principalType(comment.author, ''),
        author_id: null,
        author_snapshot_json: stableStringify(comment.author ?? {}).trim(),
        text: requireString(comment.text, 'Community comment text'),
        created_at: nullableString(comment.createdAt),
      })
    }
    for (const ownerId of arrayValue(sourcePost.likes)) {
      const type = ownerId.startsWith('teacher:') ? 'teacher' : 'student'
      reactions.push({
        id: stableId('reaction', sourcePost.id, type, ownerId),
        post_id: sourcePost.id,
        owner_type: type,
        owner_id: principalId(ownerId),
        created_at: null,
      })
    }
  }

  const entities = {
    announcements: arrayValue(community.announcements).map((item) => ({
      id: requireString(item.id, 'Announcement ID'),
      text: requireString(item.text, 'Announcement text'),
      published_by_admin_id: nullableString(item.publishedByAdminId),
      created_at: nullableString(item.createdAt),
      archived_at: nullableString(item.archivedAt),
      edited_at: nullableString(item.editedAt),
    })),
    catalog_grades: arrayValue(stored.catalog?.grades).map((grade, position) => {
      const extra = { ...grade }
      for (const key of ['id', 'name', 'title', 'stage', 'schedule', 'subjects']) delete extra[key]
      return {
        id: String(grade.id),
        name: requireString(grade.name, 'Catalog grade name'),
        title: nullableString(grade.title),
        stage: nullableString(grade.stage),
        position,
        schedule_json: jsonArray(grade.schedule),
        extra_json: stableStringify(extra).trim(),
      }
    }),
    catalog_settings: [{
      id: '1',
      settings_json: stableStringify(objectValue(stored.catalog?.settings)).trim(),
      root_json: stableStringify(
        Object.fromEntries(Object.entries(objectValue(stored.catalog))
          .filter(([key]) => !['settings', 'grades', 'news', 'digitalCourses'].includes(key))),
      ).trim(),
    }],
    catalog_subjects: arrayValue(stored.catalog?.grades).flatMap((grade) =>
      arrayValue(grade.subjects).map((subject, position) => {
        const extra = { ...subject }
        for (const key of ['id', 'name', 'teachers', 'price', 'currency']) delete extra[key]
        return {
            grade_id: String(grade.id),
          id: requireString(subject.id, 'Catalog subject ID'),
          name: requireString(subject.name, 'Catalog subject name'),
          teachers_json: jsonArray(subject.teachers),
          price: Number(subject.price ?? 0),
          currency: nullableString(subject.currency),
          position,
          extra_json: stableStringify(extra).trim(),
        }
      }),
    ),
    community_bookmarks: arrayValue(community.bookmarks).map((item) => {
      const ownerId = requireString(item.subscriptionId, 'Bookmark owner')
      return {
        id: stableId('bookmark', item.postId, principalType(null, ownerId), ownerId),
        post_id: requireString(item.postId, 'Bookmark post ID'),
        owner_type: principalType(null, ownerId),
        owner_id: principalId(ownerId),
        created_at: nullableString(item.createdAt),
      }
    }),
    community_comments: comments,
    community_posts: posts,
    community_reactions: reactions,
    community_reports: arrayValue(community.reports).map((item) => {
      const ownerId = requireString(item.subscriptionId, 'Report owner')
      return {
        id: requireString(item.id, 'Report ID'),
        post_id: requireString(item.postId, 'Report post ID'),
        owner_type: principalType(null, ownerId),
        owner_id: principalId(ownerId),
        reason: nullableString(item.reason),
        status: item.resolvedAt ? 'resolved' : 'open',
        created_at: nullableString(item.createdAt),
        resolved_at: nullableString(item.resolvedAt),
        resolved_by: nullableString(item.resolvedBy),
      }
    }),
    firebase_student_links: Object.entries(objectValue(stored.firebaseStudentLinks?.users))
      .sort(([a], [b]) => compareStrings(a, b))
      .map(([uid, link]) => ({
        firebase_uid: uid,
        subscription_id: nullableString(link?.subscriptionId),
        email: nullableString(link?.email),
        created_at: nullableString(link?.linkedAt),
      })),
    news_items: arrayValue(stored.catalog?.news).map((item, position) => ({
      id: requireString(item.id, 'News item ID'),
      position,
      item_json: stableStringify(item).trim(),
    })),
    news_reactions: Object.entries(objectValue(stored.newsReactions?.reactions))
      .flatMap(([newsId, emails]) => arrayValue(emails).map((email) => {
        const owners = subscriptions.filter((item) => normalizeEmail(item.email) === normalizeEmail(email))
        if (owners.length !== 1) {
          throw new Error('A news reaction does not resolve to exactly one subscription.')
        }
        return {
          id: stableId('news-reaction', newsId, owners[0].id),
          news_id: requireString(newsId, 'News item ID'),
          subscription_id: owners[0].id,
          created_at: null,
        }
      })),
    notifications: arrayValue(community.notifications).map((item) => ({
      id: requireString(item.id, 'Notification ID'),
      subscription_id: requireString(item.subscriptionId, 'Notification owner'),
      type: requireString(item.type, 'Notification type'),
      reference_id: nullableString(item.referenceId),
      text: requireString(item.text, 'Notification text'),
      read_at: nullableString(item.readAt),
      created_at: nullableString(item.createdAt),
    })),
    registration_requests: requests.map((item) => ({
      id: requireString(item.id, 'Registration request ID'),
      name: requireString(item.name, 'Registration name'),
      email: requireString(item.email, 'Registration email'),
      phone: nullableString(item.phone),
      grade_id: nullableString(item.gradeId),
      grade_title: requireString(item.gradeTitle, 'Registration grade'),
      program_type: requireString(item.programType, 'Registration program'),
      subject_ids_json: jsonArray(item.subjectIds),
      subject_names_json: jsonArray(item.subjectNames),
      status: requireString(item.status, 'Registration status'),
      status_message: nullableString(item.statusMessage) ?? '',
      firebase_uid: nullableString(item.firebaseUid),
      created_at: nullableString(item.createdAt),
      updated_at: nullableString(item.updatedAt ?? item.createdAt),
    })),
    staff_accounts: arrayValue(stored.staffAccounts?.accounts).map((account) => {
      if (typeof account.code === 'string') {
        throw new Error('A staff access code is still unhashed; normalize it with the existing server before exporting.')
      }
      return {
        id: requireString(account.id, 'Staff account ID'),
        email: requireString(account.email, 'Staff email'),
        code_salt: requireString(account.codeSalt, 'Staff code salt'),
        code_hash: requireString(account.codeHash, 'Staff code hash'),
        display_name: nullableString(account.displayName),
        role: requireString(account.role, 'Staff role'),
        active: account.active === false ? 0 : 1,
        created_at: nullableString(account.createdAt),
        updated_at: nullableString(account.updatedAt ?? account.createdAt),
      }
    }),
    student_photos: [],
    student_profiles: studentProfiles,
    subscriptions,
    teacher_profiles: Object.entries(teachers)
      .sort(([a], [b]) => compareStrings(a, b))
      .map(([uid, teacher]) => {
        if (typeof teacher.code === 'string') {
          throw new Error('A teacher access code is still unhashed; normalize it with the existing server before exporting.')
        }
        const profile = { ...teacher }
        for (const key of ['email', 'displayName', 'active', 'createdAt', 'updatedAt']) delete profile[key]
        return {
          firebase_uid: uid,
          email: requireString(teacher.email, 'Teacher email'),
          display_name: nullableString(teacher.displayName),
          active: teacher.active === false ? 0 : 1,
          profile_json: stableStringify(profile).trim(),
          created_at: nullableString(teacher.createdAt),
          updated_at: nullableString(teacher.updatedAt ?? teacher.createdAt),
        }
      }),
  }

  for (const name of ENTITY_NAMES) {
    entities[name] ??= []
    entities[name].sort((a, b) => compareStrings(entityKey(name, a), entityKey(name, b)))
  }

  return {
    entities,
    photos: photos.sort((a, b) => compareStrings(a.subscription_id, b.subscription_id)),
    photoContents,
  }
}

async function writeExport(outputPath, entities, photos, photoContents) {
  const existing = await readdir(outputPath).catch((error) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (existing) throw new Error('Output directory must not already exist.')

  await mkdir(outputPath, { mode: 0o700 })
  await mkdir(join(outputPath, 'entities'), { mode: 0o700 })
  await mkdir(join(outputPath, 'photos'), { mode: 0o700 })
  const manifestEntities = {}
  for (const name of ENTITY_NAMES) {
    const contents = Buffer.from(stableStringify(entities[name]))
    const file = `entities/${name}.json`
    await writeFile(join(outputPath, file), contents, { mode: 0o600 })
    manifestEntities[name] = { file, count: entities[name].length, sha256: sha256(contents) }
  }
  for (const photo of photos) {
    const bytes = photoContents.get(photo.file)
    if (!bytes) throw new Error('Photo bytes are missing from the export.')
    await writeFile(join(outputPath, photo.file), bytes, { mode: 0o600 })
  }
  const manifest = {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    excluded_entities: {
      admin_sessions: 'Ephemeral session credentials are intentionally not migrated.',
      notification_devices: 'Firebase installation tokens are intentionally not exported.',
      staff_sessions: 'Ephemeral session credentials are intentionally not migrated.',
      student_sessions: 'Ephemeral session credentials are intentionally not migrated.',
    },
    entities: manifestEntities,
    photos,
  }
  await writeFile(join(outputPath, 'manifest.json'), stableStringify(manifest), { mode: 0o600 })
}

function entityKey(name, row) {
  if (name === 'catalog_subjects') return `${row.grade_id}:${row.id}`
  const keyFields = {
    announcements: 'id',
    catalog_grades: 'id',
    catalog_settings: 'id',
    catalog_subjects: 'id',
    community_bookmarks: 'id',
    community_comments: 'id',
    community_posts: 'id',
    community_reactions: 'id',
    community_reports: 'id',
    firebase_student_links: 'firebase_uid',
    news_items: 'id',
    news_reactions: 'id',
    notifications: 'id',
    registration_requests: 'id',
    staff_accounts: 'id',
    student_photos: 'subscription_id',
    student_profiles: 'subscription_id',
    subscriptions: 'id',
    teacher_profiles: 'firebase_uid',
  }
  return String(row[keyFields[name]] ?? '')
}

function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

function stableId(kind, ...parts) {
  return sha256([kind, ...parts].join('\0'))
}

function principalType(author, ownerId) {
  return author?.role === 'teacher' || ownerId.startsWith('teacher:') ? 'teacher' : 'student'
}

function principalId(ownerId) {
  return ownerId.startsWith('teacher:') ? ownerId.slice('teacher:'.length) : ownerId
}

function arrayValue(value) {
  return Array.isArray(value) ? value : []
}

function objectValue(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function normalizeEmail(value) {
  return String(value ?? '').trim().toLowerCase()
}

function jsonArray(value) {
  return stableStringify(Array.isArray(value) ? value : []).trim()
}

function nullableString(value) {
  return value === null || value === undefined ? null : String(value)
}

function requireString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} is missing or invalid.`)
  }
  return value
}

main().catch((error) => {
  console.error(`Error (E1001): ${error.message}`)
  process.exitCode = 1
})

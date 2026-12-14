import { Schema } from 'effect'
import { MessageId, NonBlank, Timestamp } from './ids.js'

export const AssetId = NonBlank.pipe(Schema.brand('AssetId'))
export type AssetId = typeof AssetId.Type

/** Where an asset lives semantically; `scratch` stays on disk only and is never indexed. */
export const AssetZone = Schema.Literals(['artifact', 'library'])
export type AssetZone = typeof AssetZone.Type
export const AssetAllocationZone = Schema.Literals(['artifact', 'library', 'scratch'])
export type AssetAllocationZone = typeof AssetAllocationZone.Type

export const AssetKind = Schema.Literals(['document', 'image', 'code', 'other'])
export type AssetKind = typeof AssetKind.Type

export const AssetStatus = Schema.Literals(['active', 'archived'])
export type AssetStatus = typeof AssetStatus.Type

export const AssetTitle = NonBlank.check(Schema.isMaxLength(160))
export const AssetSummary = Schema.String.check(Schema.isMaxLength(600))

export const AssetRecord = Schema.Struct({
  id: AssetId,
  relativePath: NonBlank,
  absolutePath: NonBlank,
  zone: AssetZone,
  kind: AssetKind,
  title: Schema.String,
  status: AssetStatus,
  inLibrary: Schema.Boolean,
  summary: Schema.NullOr(Schema.String),
  mimeType: Schema.String,
  bytes: Schema.Int,
  sha256: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  focusId: Schema.NullOr(Schema.String),
  messageId: Schema.NullOr(Schema.String),
  isDirectory: Schema.Boolean,
  fileCount: Schema.Int,
  createdAt: Timestamp,
  updatedAt: Timestamp,
})
export type AssetRecord = typeof AssetRecord.Type

export const AssetScope = Schema.Literals(['all', 'library', 'artifacts', 'archived'])
export type AssetScope = typeof AssetScope.Type

export const AssetListQuery = Schema.Struct({
  q: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  scope: Schema.optionalKey(AssetScope),
  zone: Schema.optionalKey(AssetZone),
  kind: Schema.optionalKey(AssetKind),
  threadId: Schema.optionalKey(NonBlank),
  focusId: Schema.optionalKey(NonBlank),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
})
export type AssetListQuery = typeof AssetListQuery.Type

export const AssetListResponse = Schema.Struct({
  items: Schema.Array(AssetRecord),
  total: Schema.Int,
  rootDir: NonBlank,
})
export type AssetListResponse = typeof AssetListResponse.Type

export const MessageBookmarkIds = Schema.Array(MessageId)

export const AssetDirectoryEntry = Schema.Struct({
  name: Schema.String,
  relativePath: NonBlank,
  bytes: Schema.Int,
  isDirectory: Schema.Boolean,
})
export type AssetDirectoryEntry = typeof AssetDirectoryEntry.Type

export const AssetContentResponse = Schema.Struct({
  asset: AssetRecord,
  contentType: Schema.Literals(['markdown', 'text', 'image', 'binary', 'directory']),
  textContent: Schema.optionalKey(Schema.String),
  truncated: Schema.optionalKey(Schema.Boolean),
  entries: Schema.optionalKey(Schema.Array(AssetDirectoryEntry)),
})
export type AssetContentResponse = typeof AssetContentResponse.Type

export const AssetUpdateInput = Schema.Struct({
  title: Schema.optionalKey(AssetTitle),
  inLibrary: Schema.optionalKey(Schema.Boolean),
  status: Schema.optionalKey(AssetStatus),
})
export type AssetUpdateInput = typeof AssetUpdateInput.Type

export const AssetAllocation = Schema.Struct({
  id: Schema.NullOr(AssetId),
  path: NonBlank,
  relativePath: NonBlank,
  zone: AssetAllocationZone,
})
export type AssetAllocation = typeof AssetAllocation.Type

export const AddLibraryFileInput = Schema.Struct({
  filename: NonBlank.check(Schema.isMaxLength(200)),
  contentBase64: Schema.String,
  title: Schema.optionalKey(AssetTitle),
})
export type AddLibraryFileInput = typeof AddLibraryFileInput.Type

/** Max size of one file uploaded straight into `library/`. */
export const maxLibraryUploadBytes = 20 * 1024 * 1024

/** Beyond this, an asset is something to open in Finder rather than to serve over HTTP. */
export const maxRawStreamBytes = 32 * 1024 * 1024

export const AssetPathToolInput = Schema.Struct({
  zone: Schema.Literals(['artifact', 'scratch']),
  title: AssetTitle,
  extension: Schema.optionalKey(NonBlank.check(Schema.isMaxLength(12))),
  filename: Schema.optionalKey(NonBlank.check(Schema.isMaxLength(200))),
  isDirectory: Schema.optionalKey(Schema.Boolean),
  focusId: Schema.optionalKey(NonBlank),
  summary: Schema.optionalKey(AssetSummary),
})
export type AssetPathToolInput = typeof AssetPathToolInput.Type

export const AssetToolAction = Schema.Literals(['search', 'list', 'promote', 'archive', 'restore'])
export type AssetToolAction = typeof AssetToolAction.Type

export const AssetToolInput = Schema.Struct({
  action: AssetToolAction,
  q: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  scope: Schema.optionalKey(AssetScope),
  kind: Schema.optionalKey(AssetKind),
  assetId: Schema.optionalKey(NonBlank),
  title: Schema.optionalKey(AssetTitle),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
})
export type AssetToolInput = typeof AssetToolInput.Type

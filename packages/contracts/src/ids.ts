import { Schema } from 'effect'

export const Timestamp = Schema.String.check(Schema.makeFilter((value) => Number.isFinite(Date.parse(value))))

export const NonBlank = Schema.String.check(Schema.isPattern(/\S/))
export const ProviderId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,63}$/))
export const AssistantName = NonBlank.check(Schema.isPattern(/^[^\p{Cc}\u2028\u2029]{1,32}(?![\s\S])/u))
export const ThinkingLevel = Schema.Literals(['minimal', 'low', 'medium', 'high', 'xhigh'])
export type ThinkingLevel = typeof ThinkingLevel.Type
export const HttpUrl = NonBlank.check(
  Schema.isMaxLength(2048),
  Schema.isPattern(/^https?:\/\/[^/?#\s<>()\[\]`"'\\\x00-\x1f\x7f-\x9f][^\s<>()\[\]`"'\\\x00-\x1f\x7f-\x9f]*$/i),
)
export type HttpUrl = typeof HttpUrl.Type
export const MessageId = NonBlank.pipe(Schema.brand('MessageId'))
export type MessageId = typeof MessageId.Type
export const ThreadId = NonBlank.pipe(Schema.brand('ThreadId'))
export type ThreadId = typeof ThreadId.Type
export const DecisionId = NonBlank.pipe(Schema.brand('DecisionId'))
export type DecisionId = typeof DecisionId.Type
export const MiniAppId = NonBlank.pipe(Schema.brand('MiniAppId'))
export type MiniAppId = typeof MiniAppId.Type
export const AmbientFragmentId = NonBlank.pipe(Schema.brand('AmbientFragmentId'))
export type AmbientFragmentId = typeof AmbientFragmentId.Type
export const ClientRequestId = NonBlank.pipe(Schema.brand('ClientRequestId'))
export type ClientRequestId = typeof ClientRequestId.Type
export const Version = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))
export const EventSeq = Version.pipe(Schema.brand('EventSeq'))
export type EventSeq = typeof EventSeq.Type

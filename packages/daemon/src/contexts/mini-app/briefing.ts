import { Effect, Schema } from 'effect'
import type { SqliteStore } from '../../platform/sqlite-store.js'
import type { MiniAppHost } from './domain.js'
import { PR_RADAR_ID } from './pr-radar.js'

const decodeSummary = Schema.decodeUnknownResult(Schema.Struct({
  fingerprint: Schema.String,
  alerts: Schema.Array(Schema.Struct({
    id: Schema.String,
    kind: Schema.Literals(['ci', 'review']),
    repo: Schema.String,
    number: Schema.Number,
    title: Schema.String,
  })),
}))

export function collectMiniAppBriefing(host: MiniAppHost['Service'], store: SqliteStore['Service']) {
  return Effect.gen(function* () {
    const outcome = yield* host.invokeHttp({
      appId: PR_RADAR_ID, method: 'GET', path: '/summary', source: 'agent',
    }).pipe(Effect.option)
    if (outcome._tag === 'None' || outcome.value.kind !== 'response' || outcome.value.status !== 200) return null
    const decoded = decodeSummary(outcome.value.body)
    if (decoded._tag === 'Failure' || decoded.success.alerts.length === 0) return null
    const { alerts, fingerprint } = decoded.success

    return yield* store.write(({ db, appendEvent }) => {
      const alreadyAnnounced = db.prepare<[string], { id: string }>(`
        SELECT DISTINCT prior.value AS id
        FROM events, json_each(events.summary_json, '$.alertIds') AS prior
        WHERE events.type = 'app.briefing' AND events.entity_id = ?
      `).all(PR_RADAR_ID)
      const publishedIds = new Set(alreadyAnnounced.map(({ id }) => id))
      const fresh = alerts.filter((alert) => !publishedIds.has(alert.id))
      if (fresh.length === 0) return null

      const ciFailures = fresh.filter((alert) => alert.kind === 'ci').length
      const pendingReviews = fresh.length - ciFailures
      const references = [...new Set(fresh.map(({ repo, number }) => `${repo}#${number}`))]
      const topics = [
        ciFailures ? `CI 失败 ${ciFailures} 个` : '',
        pendingReviews ? `待审阅 ${pendingReviews} 个` : '',
      ].filter(Boolean).join('，')
      const preview = `PR 盯盘新增${topics}。${references.slice(0, 5).join('、')}${references.length > 5 ? ' 等' : ''}`

      return appendEvent({
        type: 'app.briefing',
        entityId: PR_RADAR_ID,
        version: 1,
        summary: { preview, fingerprint, alertIds: fresh.map(({ id }) => id), ciFailures, pendingReviews, alerts: fresh },
      })
    })
  })
}

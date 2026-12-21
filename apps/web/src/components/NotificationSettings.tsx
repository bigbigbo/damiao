import { BellRing } from 'lucide-react'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { siteNotificationApi, type ConversationNotifications } from '../services/conversationNotifications.js'
import { Button } from './ui/button.js'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card.js'

export function NotificationSettings({ notifications }: { readonly notifications: ConversationNotifications }) {
  const prefs = useSyncExternalStore(notifications.subscribe, notifications.getPreferences, notifications.getPreferences)
  const [permission, setPermission] = useState(() => siteNotificationApi()?.permission)
  const [requesting, setRequesting] = useState(false)

  useEffect(() => {
    let disposed = false
    let status: PermissionStatus | undefined
    const update = () => setPermission(siteNotificationApi()?.permission)
    window.addEventListener('focus', update)
    document.addEventListener('visibilitychange', update)
    void window.navigator.permissions?.query({ name: 'notifications' }).then((result) => {
      if (disposed) return
      status = result
      status.addEventListener('change', update)
      update()
    }).catch(() => {})
    return () => {
      disposed = true
      status?.removeEventListener('change', update)
      window.removeEventListener('focus', update)
      document.removeEventListener('visibilitychange', update)
    }
  }, [])

  async function requestPermission() {
    const api = siteNotificationApi()
    if (api?.permission !== 'default') {
      setPermission(api?.permission)
      return
    }
    setRequesting(true)
    try {
      const result = await api.requestPermission()
      setPermission(result)
      if (result === 'granted') notifications.setPreference('desktopEnabled', true)
    } catch {
      setPermission(api.permission)
    } finally {
      setRequesting(false)
    }
  }

  const siteStatus = permission === 'granted'
    ? '已授权'
    : permission === 'denied' ? '已被浏览器拦截'
      : permission === 'default' ? '未授权' : '当前环境不支持'

  return (
    <Card data-testid="message-notification-settings">
      <CardHeader>
        <CardTitle className="flex items-center gap-1.5">
          <BellRing aria-hidden="true" className="size-4 text-[var(--damiao-text-muted)]" strokeWidth={1.5} />
          消息通知
        </CardTitle>
        <CardDescription>页面在前台时，只通过站内通知提醒其他会话的新消息。切到后台后，只通过浏览器站点通知提醒，避免重复打扰。</CardDescription>
      </CardHeader>
      <CardContent className="divide-y divide-[var(--damiao-border-hairline)] pb-3 text-xs">
        <div className="flex items-center justify-between gap-3 py-2.5">
          <span className="font-medium text-[var(--damiao-text-primary)]">站内通知</span>
          <Button
            role="switch"
            aria-label="站内通知"
            aria-checked={prefs.inAppEnabled}
            variant={prefs.inAppEnabled ? 'subtle' : 'outline'}
            onClick={() => notifications.setPreference('inAppEnabled', !prefs.inAppEnabled)}
          >
            {prefs.inAppEnabled ? '已开启' : '已关闭'}
          </Button>
        </div>
        <div className="flex items-center justify-between gap-3 py-2.5">
          <div>
            <div className="font-medium text-[var(--damiao-text-primary)]">浏览器站点通知</div>
            <p className="mt-0.5 text-[11px] leading-4 text-[var(--damiao-text-secondary)]" aria-live="polite">
              {siteStatus}{permission === 'denied' ? '，可在浏览器的站点设置中重新允许。' : ''}
            </p>
          </div>
          {permission === 'default' ? (
            <Button disabled={requesting} onClick={() => void requestPermission()}>
              {requesting ? '等待授权' : '授权通知'}
            </Button>
          ) : permission === 'granted' ? (
            <Button
              role="switch"
              aria-label="浏览器站点通知"
              aria-checked={prefs.desktopEnabled}
              variant={prefs.desktopEnabled ? 'subtle' : 'outline'}
              onClick={() => notifications.setPreference('desktopEnabled', !prefs.desktopEnabled)}
            >
              {prefs.desktopEnabled ? '已开启' : '已关闭'}
            </Button>
          ) : null}
        </div>
      </CardContent>
    </Card>
  )
}

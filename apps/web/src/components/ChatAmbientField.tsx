import type { Ref } from 'react'
import type { ChatAmbientMode } from '../tea/chatAmbient.js'

export function ChatAmbientField({
  mode,
  fieldRef,
}: {
  readonly mode: ChatAmbientMode
  readonly fieldRef?: Ref<HTMLDivElement>
}) {
  return (
    <div
      ref={fieldRef}
      aria-hidden="true"
      data-testid="chat-ambient-field"
      data-aura-mode={mode}
      data-aura-typing="false"
      className="damiao-aura-field pointer-events-none absolute inset-0 z-0 overflow-hidden"
    >
      <div className="damiao-aura-center-stage">
        <div className="damiao-aura-sprite-anchor">
          <div className="damiao-aura-sprite-hop">
            <div className="damiao-aura-sprite-drift">
              <div className="damiao-aura-center-bloom" />
              <div className="damiao-aura-sprite-core" />
              <div className="damiao-aura-center-grid-mask">
                <span className="damiao-aura-grid-color damiao-aura-grid-color-center" />
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="damiao-aura-edge-stage">
        <div className="damiao-aura-edge-marquee">
          <span className="damiao-aura-edge-wash" />
        </div>
        <div className="damiao-aura-edge-grid-mask">
          <span className="damiao-aura-grid-color damiao-aura-grid-color-edges" />
        </div>
      </div>
    </div>
  )
}

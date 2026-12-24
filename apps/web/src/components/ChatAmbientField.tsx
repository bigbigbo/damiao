import type { ChatAmbientMode } from '../tea/chatAmbient.js'

export function ChatAmbientField({ mode }: { readonly mode: ChatAmbientMode }) {
  return (
    <div
      aria-hidden="true"
      data-testid="chat-ambient-field"
      data-aura-mode={mode}
      className="damiao-aura-field pointer-events-none absolute inset-0 z-0 overflow-hidden"
    >
      <div className="damiao-aura-center-stage">
        <div className="damiao-aura-center-bloom">
          <span className="damiao-aura-blob damiao-aura-blob-blue" />
          <span className="damiao-aura-blob damiao-aura-blob-cyan" />
          <span className="damiao-aura-blob damiao-aura-blob-violet" />
          <span className="damiao-aura-blob damiao-aura-blob-magenta" />
        </div>
        <div className="damiao-aura-center-grid-mask">
          <span className="damiao-aura-grid-color damiao-aura-grid-color-center" />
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

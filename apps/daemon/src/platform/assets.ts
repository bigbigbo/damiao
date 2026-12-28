// esbuild flattens the daemon sources beside the packaged assets.
declare const DAMIAO_BUNDLED_ASSETS: string
export const daemonAssets = new URL(
  typeof DAMIAO_BUNDLED_ASSETS === 'string' ? DAMIAO_BUNDLED_ASSETS : '../../assets/',
  import.meta.url,
)

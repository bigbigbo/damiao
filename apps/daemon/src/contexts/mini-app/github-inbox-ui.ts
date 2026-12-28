import { daemonAssets } from '../../platform/assets.js'
import { loadBuiltinUi } from './builtin-ui.js'

export const githubInboxUi = loadBuiltinUi(new URL('mini-apps/github-inbox/', daemonAssets))

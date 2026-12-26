import { daemonAssets } from '../../platform/assets.js'
import { loadBuiltinUi } from './builtin-ui.js'

export const herdrPixelOfficeUi = loadBuiltinUi(new URL('mini-apps/herdr-pixel-office/', daemonAssets))

import type { ProviderCatalogItem } from '@damiao/contracts'
import { credentialLabels } from '../tea/providerAuth.js'
import { Badge } from './ui/badge.js'

export function CredentialBadges({ provider }: { readonly provider: ProviderCatalogItem }) {
  return <>{credentialLabels(provider).map((label) => <Badge key={label} variant="outline">{label}</Badge>)}</>
}

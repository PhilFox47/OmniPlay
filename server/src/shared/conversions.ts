/** A total conversion is composed from two immutable source archives. */
export type ConversionStrategy = 'auto' | 'overlay' | 'assets'
export interface ConversionRequest {
  kind: 'ddlc'
  baseArchive: string
  strategy: ConversionStrategy
  title?: string
}
export interface ConversionSource {
  kind: 'ddlc'
  baseArchive: string
  baseSha256: string
  strategy: 'overlay' | 'assets'
  title?: string
}

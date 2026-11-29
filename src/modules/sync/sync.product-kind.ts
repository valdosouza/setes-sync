import { HttpError } from '@shared/errors/http-error'

/**
 * Natureza do produto na sincronização (SETES-SYNC#10, 2026-11-29).
 *
 * O produto é UM só por id (PRO_CODIGO do Firebird) e a natureza é o
 * tb_product.kind: 'S' = serviço (/service/sincronize); 'P', 'M' e 'C' =
 * mercadoria (/merchandise/sincronize, ERP-DESKTOP-SINCRONIZADOR#8). Tipo
 * gravado fora de P/M/C/S conta como mercadoria (mesmo critério da
 * migration 087 do setes-api: mercadoria é `kind <> 'S'`).
 *
 * Produto já gravado que chega pelo endpoint da outra natureza é RECUSADO:
 * serviço não vira mercadoria e mercadoria não vira serviço — a natureza só
 * se acerta no cadastro do ERP Desktop (mesmo precedente da D-SY15). A troca
 * entre P, M e C segue livre (as três são mercadoria). A recusa olha o tipo
 * gravado com ou sem deleted = 'S'. Não é transitória: reenviar não cura.
 */
export type ProductNature = 'merchandise' | 'service'

const NATURE_LABEL: Record<ProductNature, string> = {
  merchandise: 'mercadoria',
  service:     'serviço',
}

export function natureOfKind(kind: string): ProductNature {
  return kind === 'S' ? 'service' : 'merchandise'
}

/**
 * Lança 409 PRODUCT_KIND_MISMATCH quando o produto já gravado (`storedKind`)
 * é da outra natureza. `storedKind` ausente = produto novo: passa.
 */
export function assertSameProductNature(
  id: number, storedKind: string | null | undefined, incoming: ProductNature, field: string
): void {
  if (storedKind === null || storedKind === undefined) return
  const stored = natureOfKind(storedKind)
  if (stored === incoming) return
  throw new HttpError(409,
    `Produto ${id} já está gravado como ${NATURE_LABEL[stored]} (kind '${storedKind}'); ` +
    `mercadoria e serviço não trocam pela sincronização`,
    [{ field, message: 'corrija o tipo do produto no ERP Desktop (SETES-SYNC#10)' }],
    'PRODUCT_KIND_MISMATCH')
}

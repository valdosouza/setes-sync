import { HttpError } from '@shared/errors/http-error'

/**
 * Bloco fiscal do cliente (tb_entity_tax) no recebimento — ENT.E7.P1 (PM-7,
 * plano de correção da migração do cadastro).
 *
 * Domínios (cópia consciente, sem importar módulo do setes-api):
 *  - indicador de IE do destinatário: 1, 2 e 9 (RF-NFE-99; setes-api
 *    entity-tax.types.ts IND_IE_DEST_CODES). A dedução do valor fora disso é do
 *    Sincronizador, que manda sempre 1, 2 ou 9 (ERP-DESKTOP-SINCRONIZADOR#10);
 *    aqui só se recusa o resto — nulo e vazio inclusive.
 *  - regime (CRT) do cliente: a lista de CRT do ERP Desktop, que a web adota
 *    (ERP-DESKTOP-SINCRONIZADOR#16), ou nulo = sem regime (#11). O setes-api
 *    passa a esta lista no setes-api:ENT.E9.P1 (hoje ainda tem os dois rótulos
 *    de Lucro Real e Presumido no lugar de "3 - Regime Normal", e não tem o 4).
 *    O regime do destinatário não vai à NF-e (RF-NFE-100): serve à busca da regra.
 */
export const IND_IE_DEST_CODES = ['1', '2', '9'] as const

export const CUSTOMER_TAX_REGIMES = [
  '1 - Simples Nacional',
  '2 - Simples Nacional - excesso de sublimite de receita bruta',
  '3 - Regime Normal',
  '4 - Simples Nacional - MEI',
] as const

/** undefined = chave ausente (não mexe); valor fora de 1, 2 e 9 (nulo e vazio inclusive) = 400. */
export function checkIndIeDest(value: string | null | undefined): string | undefined {
  if (value === undefined) return undefined
  const v = typeof value === 'string' ? value.trim() : value
  if (v !== null && (IND_IE_DEST_CODES as readonly string[]).includes(v)) return v
  throw new HttpError(400, 'Indicador de IE do destinatário fora de 1, 2 e 9',
    [{ field: 'entityTax.indIeDest', message: 'aceita só 1, 2 ou 9 (a dedução é do Sincronizador)' }],
    'ENTITY_TAX_IND_IE_DEST_INVALID')
}

/** undefined = chave ausente (não mexe); nulo = sem regime; fora da lista (vazio inclusive) = 400. */
export function checkCustomerTaxRegime(value: string | null | undefined): string | null | undefined {
  if (value === undefined || value === null) return value
  const v = value.trim()
  if ((CUSTOMER_TAX_REGIMES as readonly string[]).includes(v)) return v
  throw new HttpError(400, 'Regime tributário do cliente fora da lista da web',
    [{ field: 'entityTax.taxRegime', message: `aceita só: ${CUSTOMER_TAX_REGIMES.join(' | ')} ou nulo` }],
    'ENTITY_TAX_REGIME_INVALID')
}

export interface EntityTaxColumn {
  column: string
  /** undefined = ausente: fica fora do UPDATE e o INSERT usa o fallback. */
  value: unknown
  fallback: unknown
}

/**
 * INSERT … ON DUPLICATE KEY UPDATE de tb_entity_tax em que só as colunas
 * presentes são regravadas ("ausente não mexe", plano §3.6; como o vínculo da
 * forma de pagamento). Linha nova: a coluna ausente recebe o fallback.
 * deleted e updated_at seguem sempre regravados.
 */
export function buildEntityTaxUpsert(
  id: number, institutionId: number, cols: EntityTaxColumn[]
): { sql: string; params: unknown[] } {
  const names = cols.map(c => c.column)
  const updates = cols.filter(c => c.value !== undefined).map(c => `${c.column} = VALUES(${c.column})`)
  updates.push(`deleted = 'N'`, `updated_at = NOW()`)
  const sql =
    `INSERT INTO tb_entity_tax
       (id, tb_institution_id, ${names.join(', ')}, created_at, updated_at)
     VALUES (?, ?, ${names.map(() => '?').join(', ')}, NOW(), NOW())
     ON DUPLICATE KEY UPDATE
       ${updates.join(', ')}`
  const params = [id, institutionId, ...cols.map(c => (c.value === undefined ? c.fallback : c.value))]
  return { sql, params }
}

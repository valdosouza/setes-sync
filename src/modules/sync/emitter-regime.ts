import type { PoolConnection } from 'mysql2/promise'
import type { RegimeGroup } from './tax-rule-defaults'

/**
 * Regime tributário do EMITENTE (TRIB.E2.P1, desenho §4): lê o CRT do
 * estabelecimento em tb_entity_tax e o agrupa como o `crtGroup` do setes-api.
 *
 * Cópia consciente (sem importar módulo do setes-api) de:
 *  - fetchEmitterCrt  (setes-api tax-rules.service.ts)
 *  - getEntityTax     (setes-api shared/entity-tax/entity-tax.repository.ts)
 *  - parseCrt         (setes-api shared/entity-tax/entity-tax.types.ts)
 *  - crtGroup         (setes-api shared/tax-rule/pieces.ts)
 *
 * A entidade do emitente tem o MESMO id da instituição ("tb_institution.id É
 * a tb_entity.id", sync.entity.ts), por isso a linha é (id = institutionId,
 * tb_institution_id = institutionId), como no setes-api.
 *
 * Isolado neste arquivo de propósito: o setes-api vai tirar o regime do
 * emitente de tb_entity_tax e passar a ler do estabelecimento (GRUPO.E5.P1,
 * D-GE11/D-GE24); quando isso for implantado, só a origem muda aqui.
 *
 * Linha ausente ou CRT inválido = regime desconhecido (null): o padrão de
 * preenchimento não completa nada (não assume Simples).
 */

/** Primeiro caractere de tax_regime, se for '1', '2' ou '3'; senão null. */
export function parseCrt(taxRegime: string | null | undefined): string | null {
  const first = (taxRegime ?? '').trim().charAt(0)
  return ['1', '2', '3'].includes(first) ? first : null
}

/** Grupo do CRT: Simples (1/2) × Normal (3); null = desconhecido. */
export function crtGroup(crt: string | null | undefined): RegimeGroup {
  if (crt === '1' || crt === '2') return 'simples'
  if (crt === '3') return 'normal'
  return null
}

/** Lê o regime do emitente no schema do cliente. A conexão já fez USE no schema. */
export async function fetchEmitterRegime(
  conn: Pick<PoolConnection, 'query'>,
  institutionId: number
): Promise<RegimeGroup> {
  const [rows] = await conn.query<any[]>(
    `SELECT tax_regime AS taxRegime
       FROM tb_entity_tax
      WHERE id = ? AND tb_institution_id = ? AND deleted = 'N'
      LIMIT 1`,
    [institutionId, institutionId]
  )
  return crtGroup(parseCrt(rows[0]?.taxRegime))
}

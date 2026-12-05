import { PoolConnection } from 'mysql2/promise'
import { isGtin, gtinIdentity } from '@shared/validation'
import logger from '@shared/logger/logger'

/**
 * Unidade de venda de NÍVEL 1 da mercadoria (tb_merchandise_trade_unit — a que a NF-e da web lê: uCom/cEAN e,
 * sem designação, uTrib/cEANTrib). SETES-SYNC#11 (Valdo, 2026-11-30): o nível 1 segue SEMPRE a medida do
 * ERP Desktop e troca o que foi digitado na web. D-PR44 + §12 do prompt do cadastro de produtos: unidade e GTIN
 * do cliente sincronizado chegam pelo sync; `codebar` só vira GTIN com o DV GS1 e sem prefixo 2; gravação por
 * lista de colunas. setes-sync:PROD.E8.P1.
 *
 * O que NÃO se toca: níveis acima do 1, as designações de tb_merchandise (taxable_trade_level,
 * default_sale_trade_level) e a embalagem do nível (tb_package_id: nasce NULL e a linha existente fica como está).
 */

/**
 * O `codebar` da origem como GTIN do nível 1, ou null. Prefixo 2 = o primeiro dígito do código como veio
 * (balança e uso interno — D-PR17); as demais faixas restritas da GS1 ficam com a tabela de prefixos da emissão.
 */
export function syncGtin(codebar: string | null | undefined): string | null {
  const code = codebar?.trim() ?? ''
  if (code === '' || code.startsWith('2') || !isGtin(code)) return null
  return code
}

type Queryable = Pick<PoolConnection, 'query'>

/**
 * Cria ou atualiza o nível 1, dentro da transação do produto (conexão com `USE <schema>`; a tb_merchandise do
 * produto já gravada — FK). Fator 1 sempre. Produto excluído (`deleted = 'S'`) leva o nível 1 junto e o GTIN
 * fica livre; reativado, o nível volta. GTIN que já está noutro nível vivo do estabelecimento (UNIQUE
 * uq_mtu_live_gtin, D-PR19): o nível 1 é gravado SEM GTIN, com aviso no log — o produto sincroniza
 * (escolha S1 da ficha do PROD.E8.P1, "Sim, comece" do Valdo em 2026-12-05).
 */
export async function writeBaseTradeUnit(
  conn: Queryable, institutionId: number, merchandiseId: number, measureId: number,
  codebar: string | null | undefined, deleted: 'S' | 'N'
): Promise<void> {
  const [rows] = await conn.query<any[]>(
    `SELECT tb_measure_id, factor, gtin, deleted FROM tb_merchandise_trade_unit
      WHERE tb_institution_id = ? AND tb_merchandise_id = ? AND level = 1 LIMIT 1 FOR UPDATE`,
    [institutionId, merchandiseId]
  )
  const current = rows[0] as { tb_measure_id: number; factor: unknown; gtin: string | null; deleted: string } | undefined

  let gtin = syncGtin(codebar)
  if (gtin != null && deleted === 'N') {
    const [taken] = await conn.query<any[]>(
      `SELECT tb_merchandise_id, level FROM tb_merchandise_trade_unit
        WHERE tb_institution_id = ? AND live_gtin = ? AND NOT (tb_merchandise_id = ? AND level = 1) LIMIT 1`,
      [institutionId, gtinIdentity(gtin), merchandiseId]
    )
    if (taken.length) {
      logger.warn('GTIN já está com outro produto — nível 1 gravado sem GTIN (PROD.E8.P1, S1)', {
        institutionId, merchandiseId, gtin,
        heldBy: { merchandiseId: taken[0].tb_merchandise_id, level: taken[0].level },
      })
      gtin = null
    }
  }

  if (!current) {
    await conn.query(
      `INSERT INTO tb_merchandise_trade_unit
         (tb_institution_id, tb_merchandise_id, level, tb_measure_id, tb_package_id, factor, gtin,
          created_at, updated_at, deleted)
       VALUES (?, ?, 1, ?, NULL, 1, ?, NOW(), NOW(), ?)`,
      [institutionId, merchandiseId, measureId, gtin, deleted]
    )
    return
  }
  const same = Number(current.tb_measure_id) === measureId && Number(current.factor) === 1
    && (current.gtin ?? null) === gtin && current.deleted === deleted
  if (same) return
  await conn.query(
    `UPDATE tb_merchandise_trade_unit
        SET tb_measure_id = ?, factor = 1, gtin = ?, deleted = ?, updated_at = NOW()
      WHERE tb_institution_id = ? AND tb_merchandise_id = ? AND level = 1`,
    [measureId, gtin, deleted, institutionId, merchandiseId]
  )
}

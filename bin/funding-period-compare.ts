/*
INPUT_CURRENCY=USD yarn tsx ./bin/funding-period-compare.ts

分析不同借出天數在過去一天的 PR80 利率差異
用來判斷長天期是否值得
*/

// import first before other imports
import { getenv } from '../lib/dotenv.mjs'

import { Bitfinex, BitfinexSort, PlatformStatus } from '@taichunmin/bitfinex'
import _ from 'lodash'
import * as url from 'node:url'
import { inspect } from 'node:util'
import { dayjs } from '../lib/dayjs.mjs'
import { rateStringify } from '../lib/helper.mjs'
import { createLoggersByUrl } from '../lib/logger.mjs'

const loggers = createLoggersByUrl(import.meta.url)

function bigintAbs (a: bigint): bigint {
  return a < 0n ? -a : a
}

interface PeriodResult {
  period: number
  rate: number | null
  volume: number // USD
  thinVolume: boolean
}

async function calcPrRate (currency: string, period: number, rank: number): Promise<PeriodResult> {
  const yesterday = dayjs().add(-1, 'day').add(-1, 'second').toDate()
  const candles = await Bitfinex.v2CandlesHist({
    currency,
    limit: 10000,
    period,
    sort: BitfinexSort.DESC,
    start: yesterday,
    timeframe: '1m',
  })

  const ranges = _.chain(candles)
    .map(({ open, close, high, low, volume }) => _.map([
        _.min([open, close, high, low]),
        _.max([open, close, high, low]),
        volume,
      ], (num: number) => BigInt(_.round(num * 1e8))))
    .filter(([,, volume]) => volume > 0n)
    .sortBy([0, 1, 2])
    .value()

  for (let i = 1; i < ranges.length; i++) {
    const [low, high, volume] = ranges[i]
    if (low !== ranges[i - 1][0] || high !== ranges[i - 1][1]) continue
    ranges[i - 1][2] += volume
    ranges.splice(i, 1)
    i--
  }

  if (ranges.length === 0) return { period, rate: null, volume: 0, thinVolume: true }

  let [lowestRate, highestRate, totalVolume] = [ranges[0][0], ranges[0][1], 0n]
  for (const [low, high, volume] of ranges) {
    if (high > highestRate) highestRate = high
    if (low < lowestRate) lowestRate = low
    totalVolume += volume
  }

  const rankBig = BigInt(_.round(rank * 1e8))
  const ctx: Record<string, any> = { start: lowestRate, end: highestRate }
  while (ctx.start <= ctx.end) {
    ctx.mid = (ctx.start + ctx.end) / 2n
    ctx.midVol = 0n
    for (const [low, high, volume] of ranges) {
      if (ctx.mid < low) break
      ctx.midVol += ctx.mid >= high ? volume : (volume * (ctx.mid - low + 1n) / (high - low + 1n))
    }
    ctx.midRank = ctx.midVol * BigInt(1e8) / totalVolume
    const diff = bigintAbs((ctx.midRank - rankBig) as any)
    if (_.isNil(ctx.targetRate) || diff < ctx.targetRankDiff) {
      ctx.targetRate = ctx.mid
      ctx.targetRankDiff = diff
    }
    if (ctx.midRank === rankBig) break
    if (rankBig < ctx.midRank) ctx.end = ctx.mid - 1n
    else ctx.start = ctx.mid + 1n
  }

  return { period, rate: Number(ctx.targetRate) / 1e8, volume: Number(totalVolume) / 1e8, thinVolume: false }
}

export async function main (): Promise<void> {
  const currency = getenv('INPUT_CURRENCY', 'USD')
  const rank = Number(getenv('INPUT_RANK', '0.8'))
  // 低於最大成交量 5% 視為量太薄
  const thinVolumeThreshold = Number(getenv('INPUT_THIN_THRESHOLD', '0.05'))

  if ((await Bitfinex.v2PlatformStatus()).status === PlatformStatus.MAINTENANCE) {
    loggers.error('Bitfinex API is in maintenance mode')
    return
  }

  const periods = [2, 3, 5, 7, 10, 14, 20, 30, 45, 60, 90, 120]
  const results: PeriodResult[] = []

  for (const period of periods) {
    results.push(await calcPrRate(currency, period, rank))
  }

  // 以最大成交量為基準，標記量太薄的天數
  const maxVolume = _.max(results.map(r => r.volume)) ?? 1
  for (const r of results) {
    if (r.volume < maxVolume * thinVolumeThreshold) r.thinVolume = true
  }

  const W = 55
  console.log(`\n${currency} PR${Math.round(rank * 100)} 各天數利率比較 (過去一天)`)
  console.log('='.repeat(W))
  console.log('天數  | APR      | 成交量 (USD)     | 備註')
  console.log('-'.repeat(W))
  for (const { period, rate, volume, thinVolume } of results) {
    const aprStr = rate == null ? 'N/A     ' : `${(rate * 365 * 100).toFixed(2)}%`.padEnd(8)
    const volStr = volume === 0 ? 'N/A' : `${_.round(volume).toLocaleString()}`
    const note = thinVolume ? ' ⚠ 量太薄' : ''
    console.log(`${String(period).padStart(3)}d  | ${aprStr} | ${volStr.padStart(15)} |${note}`)
  }
  console.log('='.repeat(W))
  console.log(`※ 低於最大成交量 ${thinVolumeThreshold * 100}% 標記為量太薄，PR80 數字不可靠`)

  // 過濾量太薄後的有效結果
  const valid = results.filter(r => !r.thinVolume && r.rate != null)
  if (valid.length > 0) {
    const rates = _.sortBy(valid.map(r => r.rate!))
    const q1 = rates[Math.floor(rates.length * 0.25)]
    const q3 = rates[Math.floor(rates.length * 0.75)]
    const iqr = q3 - q1
    const toApr = (r: number) => `${(r * 365 * 100).toFixed(2)}%`
    console.log(`\n有效天數 APR 分布 (已排序): ${rates.map(toApr).join(' / ')}`)
    console.log(`IQR 範圍: ${toApr(q1)} ~ ${toApr(q3)}  (IQR = ${toApr(iqr)})`)
    console.log(`中位數: ${toApr(rates[Math.floor(rates.length * 0.5)])}`)
  }
}

class NotMainModuleError extends Error {}
try {
  if (!_.startsWith(import.meta.url, 'file:')) throw new NotMainModuleError()
  const modulePath = url.fileURLToPath(import.meta.url)
  if (process.argv[1] !== modulePath) throw new NotMainModuleError()
  await main()
} catch (err) {
  if (!(err instanceof NotMainModuleError)) {
    loggers.error(inspect(err))
    process.exit(1)
  }
}

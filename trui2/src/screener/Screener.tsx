import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  fetchStockScreener, ScreenerPeriod, ScreenerResult, ScreenerRow,
} from '../data/index'
import { searchVariants } from '../searchLayout'

interface Props {
  // Клик по строке: открыть тикер в разделе «График» на интервале, подходящем
  // выбранному периоду скринера.
  onOpenTicker: (ticker: string, period: ScreenerPeriod) => void
}

const PERIODS: { key: ScreenerPeriod; label: string; hint: string }[] = [
  { key: 'day', label: 'День', hint: 'Текущий торговый день (с последних доступных данных)' },
  { key: 'week', label: 'Неделя', hint: 'Последние 7 календарных дней' },
  { key: 'month', label: 'Месяц', hint: 'Последние 30 календарных дней' },
]

type SortKey =
  | 'secid'
  | 'close'
  | 'changePct'
  | 'turnover'
  | 'trades'
  | 'netTurnover'
  | 'buyShare'
  | 'amplitudePct'

type SortDir = 'asc' | 'desc'

type TrendFilter = 'all' | 'up' | 'down'

interface SortState {
  key: SortKey
  dir: SortDir
}

const NUMBER_SORT_KEYS: SortKey[] = [
  'close', 'changePct', 'turnover', 'trades', 'netTurnover', 'buyShare', 'amplitudePct',
]

// --- Форматирование --------------------------------------------------------

const rubFmt = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })

function fmtPrice(n: number, decimals: number): string {
  const digits = Math.min(6, Math.max(0, decimals))
  return n.toLocaleString('ru-RU', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

// Компактный рублёвый формат: 1.2 млрд ₽ / 350.5 млн ₽ / 12.3 тыс ₽.
function fmtRub(n: number): string {
  const sign = n < 0 ? '-' : ''
  const a = Math.abs(n)
  if (a >= 1e9) return sign + rubFmt.format(a / 1e9) + ' млрд ₽'
  if (a >= 1e6) return sign + rubFmt.format(a / 1e6) + ' млн ₽'
  if (a >= 1e3) return sign + rubFmt.format(a / 1e3) + ' тыс ₽'
  return sign + Math.round(a) + ' ₽'
}

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('ru-RU')
}

function fmtPct(n: number, digits = 2): string {
  return (n >= 0 ? '+' : '') + n.toFixed(digits) + '%'
}

const mskDateTime = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

function fmtMsk(ts: number): string {
  return mskDateTime.format(new Date(ts))
}

function changeColor(n: number): string {
  if (n > 0) return '#1B8A4B'
  if (n < 0) return '#D64541'
  return '#606060'
}

// --- Компонент -------------------------------------------------------------

export default function Screener({ onOpenTicker }: Props) {
  const [period, setPeriod] = useState<ScreenerPeriod>('day')
  const [data, setData] = useState<ScreenerResult>({ rows: [], periodStart: null, periodEnd: null })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  const [search, setSearch] = useState('')
  const [minTurnoverText, setMinTurnoverText] = useState('')
  const [trend, setTrend] = useState<TrendFilter>('all')
  const [sort, setSort] = useState<SortState>({ key: 'turnover', dir: 'desc' })

  // Порядковый номер запроса: устаревший ответ (пользователь быстро переключил
  // период) не должен перетирать свежие данные.
  const requestSeq = useRef(0)

  useEffect(() => {
    const seq = ++requestSeq.current
    setLoading(true)
    setError(null)
    fetchStockScreener(period)
      .then(result => {
        if (seq !== requestSeq.current) return
        setData(result)
      })
      .catch(e => {
        if (seq !== requestSeq.current) return
        console.error(e)
        setError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (seq === requestSeq.current) setLoading(false)
      })
  }, [period, reloadKey])

  const minTurnover = useMemo(() => {
    const n = Number(minTurnoverText.replace(',', '.'))
    return Number.isFinite(n) && n > 0 ? n : 0
  }, [minTurnoverText])

  // Смена периода: старые строки сразу убираем, иначе под подсвеченным новым
  // табом висят цифры прошлого периода (и неверные счётчики) до ответа или
  // навсегда, если запрос упал. Обновление того же периода (⟳) строки сохраняет.
  function selectPeriod(next: ScreenerPeriod) {
    if (next === period) return
    setData({ rows: [], periodStart: null, periodEnd: null })
    setPeriod(next)
  }

  const visibleRows = useMemo(() => {
    const variants = searchVariants(search)
    const filtered = data.rows.filter(row => {
      if (row.turnover < minTurnover * 1e6) return false
      if (trend === 'up' && row.changePct <= 0) return false
      if (trend === 'down' && row.changePct >= 0) return false
      if (variants.length > 0) {
        const haystack = [row.secid, row.shortname, row.name, row.emitentTitle]
          .join('\n')
          .toLowerCase()
        if (!variants.some(q => haystack.includes(q))) return false
      }
      return true
    })

    const dir = sort.dir === 'asc' ? 1 : -1
    const sorted = [...filtered]
    sorted.sort((a, b) => {
      if (sort.key === 'secid') {
        return a.secid.localeCompare(b.secid) * dir
      }
      const av = a[sort.key] as number
      const bv = b[sort.key] as number
      if (av === bv) return a.secid.localeCompare(b.secid)
      return (av - bv) * dir
    })
    return sorted
  }, [data.rows, search, minTurnover, trend, sort])

  function toggleSort(key: SortKey) {
    setSort(prev => {
      if (prev.key === key) {
        return { key, dir: prev.dir === 'desc' ? 'asc' : 'desc' }
      }
      // Числовые колонки удобнее сначала смотреть по убыванию, тикер — по возрастанию.
      return { key, dir: NUMBER_SORT_KEYS.includes(key) ? 'desc' : 'asc' }
    })
  }

  function sortIndicator(key: SortKey): string {
    if (sort.key !== key) return ''
    return sort.dir === 'asc' ? ' ▲' : ' ▼'
  }

  const periodLabel = PERIODS.find(p => p.key === period)?.label ?? period
  const dataRange = data.periodEnd != null
    ? `${data.periodStart != null ? fmtMsk(data.periodStart) + ' — ' : ''}${fmtMsk(data.periodEnd)} МСК`
    : ''

  return (
    <div className="screener">
      <div className="screener-header">
        <h3 className="screener-title">Скринер акций</h3>
        <span className="screener-subtitle">
          {loading
            ? 'Загрузка…'
            : dataRange !== ''
              ? `Период: ${periodLabel}, данные: ${dataRange}`
              : 'Нет данных'}
        </span>
      </div>

      <div className="screener-toolbar">
        <div className="screener-periods">
          {PERIODS.map(p => (
            <button
              key={p.key}
              onClick={() => selectPeriod(p.key)}
              className={period === p.key ? 'active' : ''}
              title={p.hint}
            >
              {p.label}
            </button>
          ))}
        </div>

        <input
          type="search"
          className="screener-search"
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Поиск по тикеру или названию…"
        />

        <label className="screener-filter" title="Показывать только бумаги с оборотом не меньше указанного">
          <span>оборот ≥</span>
          <input
            type="number"
            min={0}
            step={1}
            value={minTurnoverText}
            onChange={e => setMinTurnoverText(e.target.value)}
            placeholder="0"
            style={{ width: 64 }}
          />
          <span>млн ₽</span>
        </label>

        <label className="screener-filter" title="Фильтр по изменению цены за период">
          <span>тренд</span>
          <select value={trend} onChange={e => setTrend(e.target.value as TrendFilter)}>
            <option value="all">все</option>
            <option value="up">растущие</option>
            <option value="down">падающие</option>
          </select>
        </label>

        <button
          className="screener-refresh"
          onClick={() => setReloadKey(k => k + 1)}
          disabled={loading}
          title="Перезагрузить данные"
        >
          ⟳ Обновить
        </button>

        <span className="screener-count">
          {visibleRows.length} из {data.rows.length}
        </span>
      </div>

      {error != null && (
        <div className="screener-error">
          Не удалось загрузить данные: {error}
        </div>
      )}

      <div className="screener-table-wrap">
        <table className="screener-table">
          <thead>
            <tr>
              <th className="screener-col-idx">#</th>
              <th className="screener-col-ticker" onClick={() => toggleSort('secid')}>
                Тикер{sortIndicator('secid')}
              </th>
              <th className="num" onClick={() => toggleSort('close')} title="Цена последней сделки за период">
                Цена{sortIndicator('close')}
              </th>
              <th className="num" onClick={() => toggleSort('changePct')} title="Изменение цены: последняя цена к первой за период">
                Изм., %{sortIndicator('changePct')}
              </th>
              <th className="num" onClick={() => toggleSort('turnover')} title="Оборот в рублях за период (val)">
                Оборот{sortIndicator('turnover')}
              </th>
              <th className="num" onClick={() => toggleSort('trades')} title="Количество сделок за период">
                Сделок{sortIndicator('trades')}
              </th>
              <th className="num" onClick={() => toggleSort('netTurnover')} title="Нетто активных сделок: покупки − продажи (val_b − val_s)">
                Нетто{sortIndicator('netTurnover')}
              </th>
              <th className="num" onClick={() => toggleSort('buyShare')} title="Доля покупок в обороте активных сделок: val_b / (val_b + val_s)">
                Покупки, %{sortIndicator('buyShare')}
              </th>
              <th className="num" onClick={() => toggleSort('amplitudePct')} title="Амплитуда: (high − low) / low за период">
                Амплитуда{sortIndicator('amplitudePct')}
              </th>
              <th className="num" title="Средневзвешенная цена за период: Σ(pr_vwap × объём) / Σобъём, взвешено по объёму в лотах">VWAP</th>
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row, i) => (
              <ScreenerTr key={row.secid} row={row} index={i + 1} period={period} onOpenTicker={onOpenTicker} />
            ))}
            {loading && data.rows.length === 0 && (
              <tr>
                <td colSpan={10} className="screener-empty">Загрузка…</td>
              </tr>
            )}
            {!loading && visibleRows.length === 0 && (
              <tr>
                <td colSpan={10} className="screener-empty">
                  {data.rows.length === 0 ? 'Нет данных за выбранный период' : 'Ничего не найдено по заданным фильтрам'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="screener-hint">
        Клик по строке — открыть инструмент в разделе «График». Клик по заголовку колонки — сортировка.
      </div>
    </div>
  )
}

interface RowProps {
  row: ScreenerRow
  index: number
  period: ScreenerPeriod
  onOpenTicker: (ticker: string, period: ScreenerPeriod) => void
}

function ScreenerTr({ row, index, period, onOpenTicker }: RowProps) {
  return (
    <tr
      className="screener-row"
      onClick={() => onOpenTicker(row.secid, period)}
      title={`Открыть график ${row.secid}`}
    >
      <td className="screener-col-idx">{index}</td>
      <td className="screener-col-ticker">
        <span className="screener-ticker">{row.secid}</span>
        <span className="screener-name">{row.shortname || row.name}</span>
      </td>
      <td className="num">{fmtPrice(row.close, row.decimals)}</td>
      <td className="num" style={{ color: changeColor(row.changePct) }}>{fmtPct(row.changePct)}</td>
      <td className="num">{fmtRub(row.turnover)}</td>
      <td className="num">{fmtInt(row.trades)}</td>
      <td className="num" style={{ color: changeColor(row.netTurnover) }}>{fmtRub(row.netTurnover)}</td>
      <td className="num" style={{ color: changeColor(row.buyShare - 50) }}>{row.buyShare.toFixed(1)}%</td>
      <td className="num">{row.amplitudePct.toFixed(2)}%</td>
      <td className="num">{fmtPrice(row.vwap, row.decimals)}</td>
    </tr>
  )
}

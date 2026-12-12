import React, { useEffect, useLayoutEffect, useState, useRef } from 'react'
import { Chart, init, dispose, registerIndicator, registerOverlay, CandleTooltipLegendsCustomCallback, Period, TooltipLegend, Point, OverlayEvent, OverlayFigure, PaneOptions } from 'klinecharts'
import Layout from '../Layout'
import TickerSelector from './TickerSelector'
import { fetchCandles, fetchLatestTime, fetchMetric, fetchMarketShares, IntervalType, SuperCandle, fetchFizOI, fetchFuturesExpirations, FuturesExpiration, resolveFutoiTicker, resolveSecGroup, SEC_GROUP_TO_TABLE, FutOIData, FutOISource, FizOIResult, MetricPoint, isGapBar, mapRealBars, realBars, intervalMs } from '../data/index'
import { makeMetricIndicator, MetricIndicatorSpec, setMetricValues, appendMetricValues, clearMetricValues, removeMetricValues } from './metricIndicator'
import {
  volumeProfileConfig, isVolumeProfileInterval, hitTestVolumeProfile, VpBarHit,
  VOLUME_PROFILE_INDICATOR_NAME, VOLUME_PROFILE_PANE_ID, VpAlign, VpRowSize,
  resetVolumeProfileCache,
} from './volumeProfile'
import {
  FixedLevel, LevelType, LevelsConfig, LevelStatus, LevelExtendData,
  loadFixedLevels, saveFixedLevels, loadLevelsConfig, saveLevelsConfig,
  newLevelId, syncFixedLevels, setLevelEventHandlers, clearSelectedLevel, normalizeLevelsConfig,
  LEVEL_PALETTE,
} from './levels'
import LevelsManager, { nextPaletteColor } from './LevelsManager'

// Легенды тултипа свечи по умолчанию (как во встроенном шаблоне). Нужны, чтобы
// для баров-разрывов (неторговых дней) отдавать пустой список вместо NaN-полей.
const DEFAULT_CANDLE_TOOLTIP_LEGENDS: TooltipLegend[] = [
  { title: 'time', value: '{time}' },
  { title: 'open', value: '{open}' },
  { title: 'high', value: '{high}' },
  { title: 'low', value: '{low}' },
  { title: 'close', value: '{close}' },
  { title: 'volume', value: '{volume}' },
]

const klineStyle = {
  candle: {
    tooltip: {
      legend: {
        template: ((data) =>
          isGapBar(data.current) ? [] : DEFAULT_CANDLE_TOOLTIP_LEGENDS) as CandleTooltipLegendsCustomCallback,
      },
    },
  },
}

// «Зебра» панелей: все панели прозрачные, поэтому на белом фоне соседние
// индикаторные графики визуально сливаются. Красим подложку каждой второй
// панели в едва заметный серый — канвас панели прозрачный (очищается
// clearRect), так что цвет контейнера виден и не мешает рисованию.
// Панель свечей всегда остаётся белой, индикаторные панели чередуются.
const ZEBRA_PANE_COLOR = 'rgba(0, 0, 0, 0.04)'
const CANDLE_PANE_ID = 'candle_pane'
const X_AXIS_PANE_ID = 'x_axis_pane'
// Класс «водяного знака» — крупной подписи с названием индикатора справа.
const PANE_WATERMARK_CLASS = 'pane-watermark'

// Кегль подписи: короткие названия («VOL», «Спред VWAP») читаются крупно,
// длинные (SQL-выражения метрик) уменьшаются, чтобы влезть в панель.
function paneWatermarkFontSize (text: string): number {
  if (text.length <= 16) return 26
  if (text.length <= 24) return 22
  if (text.length <= 36) return 18
  if (text.length <= 56) return 15
  return 13
}

// Крупная полупрозрачная подпись в правой части панели. Штатные легенды
// klinecharts видны только под курсором, а взгляд обычно прикован к правому
// краю графика (последние свечи) — подпись отвечает на вопрос «что это за
// панель», не требуя наводить мышь. Подпись — обычный DOM-элемент поверх
// канваса, поэтому не мешает событиям (pointer-events: none).
function setPaneWatermark (chart: Chart, paneId: string, text: string): void {
  const dom = chart.getDom(paneId, 'main')
  if (dom == null) return
  let el = dom.querySelector<HTMLElement>(`.${PANE_WATERMARK_CLASS}`)
  if (text === '') {
    el?.remove()
    return
  }
  if (el == null) {
    el = document.createElement('div')
    el.className = PANE_WATERMARK_CLASS
    Object.assign(el.style, {
      position: 'absolute',
      right: '16px',
      top: '50%',
      transform: 'translateY(-50%)',
      maxWidth: '75%',
      pointerEvents: 'none',
      userSelect: 'none',
      whiteSpace: 'nowrap',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      textAlign: 'right',
      lineHeight: '1.1',
      fontWeight: '600',
      letterSpacing: '0.02em',
      color: 'rgba(0, 0, 0, 0.08)',
    })
    dom.appendChild(el)
  }
  if (el.textContent !== text) {
    el.textContent = text
    el.style.fontSize = `${paneWatermarkFontSize(text)}px`
  }
}

// Подложка-«зебра» + подписи панелей. Вызывается при любом изменении состава
// панелей (включение/выключение индикаторов, метрики, смена тикера/интервала)
// и при перетаскивании панелей.
function refreshPaneDecorations (chart: Chart): void {
  const panes = (chart.getPaneOptions() as PaneOptions[])
    .filter(pane => pane.id !== X_AXIS_PANE_ID)
    .sort((a, b) => a.order - b.order)
  let indicatorIndex = 0
  for (const pane of panes) {
    // Позиция 'root' — вся панель целиком (график + ось Y), чтобы полоса
    // выглядела цельной, а не обрывалась на оси.
    const dom = chart.getDom(pane.id, 'root')
    if (pane.id === CANDLE_PANE_ID) {
      if (dom != null) dom.style.backgroundColor = ''
      setPaneWatermark(chart, pane.id, '')
      continue
    }
    if (dom != null) {
      dom.style.backgroundColor = indicatorIndex % 2 === 0 ? ZEBRA_PANE_COLOR : ''
    }
    indicatorIndex++
    // Название берём у индикатора панели (shortName задан при регистрации),
    // поэтому подпись автоматически появляется и у SQL-метрик, и у профиля
    // объёма — без дублирования списка имён в коде.
    const names = chart.getIndicators({ paneId: pane.id })
      .map(indicator => indicator.shortName || indicator.name)
      .filter(name => name !== '')
    setPaneWatermark(chart, pane.id, names.join(' · '))
  }
}

type VolumeIndicatorId = 'VOL' | 'volume_bs' | 'volume_bs_cum' | 'oi' | 'oi_const' | 'fiz_imbalance' | 'pr_vwap_spread'

interface VolumeIndicatorDef {
  id: VolumeIndicatorId
  label: string
  indicatorName: string
  paneId: string
  requiresOI: boolean
  // Тип ОИ для индикаторов, требующих данных: собственный ОИ инструмента или
  // взвешенные бумаги, входящие в индекс. По умолчанию 'own'.
  oiKind?: 'own' | 'constituents'
  // Интервалы, на которых индикатор скрыт (недоступен).
  hiddenOn?: string[]
}

// Все индикаторы объёма показываются друг под другом на отдельных панелях,
// каждый можно независимо включать/выключать чекбоксом.
const VOLUME_INDICATORS: VolumeIndicatorDef[] = [
  { id: 'VOL', label: 'Объем', indicatorName: 'VOL', paneId: 'pane_vol', requiresOI: false },
  { id: 'volume_bs', label: 'Активные сделки', indicatorName: 'volume_bs', paneId: 'pane_volume_bs', requiresOI: false },
  { id: 'volume_bs_cum', label: 'Накопл. объём активных сделок', indicatorName: 'volume_bs_cum', paneId: 'pane_volume_bs_cum', requiresOI: false, hiddenOn: [IntervalType.Week, IntervalType.Month] },
  { id: 'oi', label: 'Открытый интерес', indicatorName: 'fiz_oi', paneId: 'pane_oi', requiresOI: true, oiKind: 'own' },
  { id: 'oi_const', label: 'ОИ акций индекса', indicatorName: 'fiz_oi_const', paneId: 'pane_oi_const', requiresOI: true, oiKind: 'constituents' },
  { id: 'fiz_imbalance', label: 'Дисбаланс ОИ', indicatorName: 'fiz_imbalance', paneId: 'pane_fiz_imbalance', requiresOI: true, oiKind: 'own' },
  { id: 'pr_vwap_spread', label: 'Спред VWAP', indicatorName: 'pr_vwap_spread', paneId: 'pane_pr_vwap_spread', requiresOI: false },
]

const DEFAULT_ENABLED: Record<VolumeIndicatorId, boolean> = {
  VOL: true,
  volume_bs: true,
  volume_bs_cum: true,
  oi: true,
  oi_const: true,
  fiz_imbalance: true,
  pr_vwap_spread: true,
}

// Доступны ли данные ОИ, требуемые индикатором: свой ряд инструмента или
// ряд взвешенных бумаг индекса.
function isIndicatorOIReady(ind: VolumeIndicatorDef, ownAvailable: boolean, constAvailable: boolean): boolean {
  if (!ind.requiresOI) return true
  return ind.oiKind === 'constituents' ? constAvailable : ownAvailable
}

// Периодическая подгрузка новых свечей: как часто опрашиваем источник и сколько
// последних баров перезапрашиваем (перекрытие нужно, чтобы обновлялась ещё
// формирующаяся крайняя свеча).
const REALTIME_POLL_MS = 10_000
const REALTIME_WINDOW_BARS = 4
// Если с последней загруженной свечи прошло больше баров, чем это, считаем, что
// вкладка долго не опрашивалась (сон/троттлинг), и перезагружаем окно целиком.
// Это и бэкфиллит пропущенные свечи, и не даёт пошагово пересчитывать десятки
// тысяч баров-разрывов (что подвешивало бы UI).
const REALTIME_MAX_APPEND_BARS = 200

// Ряд ОИ: map для внутридневных FUTOI-таймслотов либо daily для дневных срезов
// (iss_openpositions) с forward-fill на графике.
interface FizOISeries {
  map: Map<number, FizOIPoint>
  daily: FizOIDailyPoint[]
  dailyMode: boolean
}

// OI физлиц (FUTOI) по собственному инструменту, заполняется перед созданием
// индикаторов fiz_oi/fiz_imbalance.
let fizOIOwn: FizOISeries = { map: new Map(), daily: [], dailyMode: false }
// OI акций, входящих в индекс (взвешенно) — отдельный ряд для индикатора fiz_oi_const.
let fizOIConst: FizOISeries = { map: new Map(), daily: [], dailyMode: false }

// Даты экспирации фьючерсов, чей ОИ нарисован на графике. own — собственные
// фьючерсы инструмента (панели «Открытый интерес» и «Дисбаланс ОИ»), const —
// фьючерсы бумаг, входящих в индекс (панель «ОИ акций индекса»). Метки помогают
// читать скачки ОИ: в день экспирации ближней серии позиции перетекают в
// следующую. Заполняется из tr.security_info (last_tradedate).
let ownExpirations: FuturesExpiration[] = []
let constExpirations: FuturesExpiration[] = []

// Показывать ли метки экспираций (чекбокс в меню).
let expirationsEnabled = true

// Текущий интервал графика — нужен calc-функции volume_bs_cum, чтобы выбрать
// период накопления (торговый день МСК на внутридневных, неделя на дневках).
// Модульная переменная рассчитана на единственный экземпляр чарта (как и
// fizOIOwn/fizOIConst выше).
let currentInterval = IntervalType.Hour

// Дата в таймзоне МСК (Europe/Moscow, UTC+3 без DST) в формате YYYY-MM-DD.
// Собираем через formatToParts, чтобы не зависеть от локали/движка ('en-CA'
// выдаёт YYYY-MM-DD только де-факто, а не по спецификации).
const mskDayParts = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Europe/Moscow',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

function mskDateKey(ts: number): string {
  const parts = mskDayParts.formatToParts(new Date(ts))
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')}`
}

// Время суток в МСК (HH:MM) — ключ «того же времени суток» для сравнения объёма.
const mskTimeParts = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Europe/Moscow',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

function mskTimeKey(ts: number): string {
  const parts = mskTimeParts.formatToParts(new Date(ts))
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? ''
  // Некоторые движки отдают '24' вместо '00' при hour12:false.
  const hour = get('hour') === '24' ? '00' : get('hour')
  return `${hour}:${get('minute')}`
}

// Понедельник недели (в МСК) для заданного timestamp, в формате YYYY-MM-DD.
function mskMonday(ts: number): string {
  const dateKey = mskDateKey(ts)
  const d = new Date(dateKey + 'T00:00:00Z')
  const diff = (d.getUTCDay() + 6) % 7 // 0 = понедельник
  d.setUTCDate(d.getUTCDate() - diff)
  return d.toISOString().slice(0, 10)
}

// Ключ периода. На внутридневных интервалах это календарный день МСК (вечерняя
// сессия 19:00–23:50 остаётся в своей дате), на дневках — неделя (понедельник).
// Используется и для накопления в volume_bs_cum, и для разделителей периодов.
function periodKey(ts: number): string {
  if (currentInterval === IntervalType.Day) {
    return mskMonday(ts)
  }
  return mskDateKey(ts)
}

// --- Разрывы за неторговые дни ---------------------------------------------
// Бар-разрыв — объект с валидным timestamp. open/close = NaN, поэтому свеча не
// рисуется (canvas игнорирует нечисловые координаты), а high/low берём равными
// последней известной цене: так штатный расчёт диапазона y-оси (Math.min/max по
// low/high) остаётся конечным и не требует переопределения. Собственные расчёты
// пропускают такие бары через isGapBar (маркер — нечисловой open).
function gapBar(timestamp: number, price: number): SuperCandle {
  return { timestamp, open: NaN, high: price, low: price, close: NaN, volume: 0 }
}

// Номер календарного дня (МСК, UTC+3 без DST) от эпохи — для разницы дат.
function mskDayNumber(ts: number): number {
  return Math.floor((ts + 3 * 60 * 60 * 1000) / 86400000)
}

// Ширина одного пропущенного дня в барах текущего интервала: считаем торговый
// день девятичасовым (основная сессия), а не по фактическому числу баров в
// данных (они включают вечернюю сессию и растягивают разрыв). Для дневного
// интервала день не может быть уже одного бара.
const GAP_DAY_MS = 9 * 60 * 60 * 1000

function gapBarsPerTradingDay(interval: string): number {
  return Math.max(1, Math.round(GAP_DAY_MS / intervalMs(interval)))
}

// Жёсткий предел на один разрыв: дыра в данных (а не выходные) не должна
// порождать сотни тысяч баров-разрывов и подвешивать вкладку.
const MAX_GAP_SLOTS = 2000

// Вставляет бары-разрывы за неторговые дни и внутридневные пропуски. Целый
// пропущенный календарный день (МСК) занимает столько слотов, сколько баров в
// девятичасовом торговом дне; ночные паузы между соседними днями разрывом не
// считаются. Если же две свечи в один и тот же день стоят дальше, чем на шаг
// интервала, — это внутридневной пропуск, слоты не добавляем. rightBoundaryTs —
// timestamp крайней левой уже загруженной свечи (при докрутке истории влево),
// чтобы не потерять разрыв на стыке батчей. Недели и месяцы уже агрегируют дни,
// поэтому для них разрывы не строим.
function withGaps(candles: SuperCandle[], interval: string, rightBoundaryTs?: number): SuperCandle[] {
  if (interval === IntervalType.Week || interval === IntervalType.Month) return candles
  if (candles.length === 0) return candles

  const barsPerDay = gapBarsPerTradingDay(interval)
  const step = intervalMs(interval)
  const out: SuperCandle[] = []

  const pushGaps = (fromTs: number, toTs: number, refPrice: number) => {
    const maxSlots = Math.floor((toTs - fromTs) / step) - 1
    if (maxSlots <= 0) return
    const missingDays = mskDayNumber(toTs) - mskDayNumber(fromTs) - 1
    let slots: number
    if (missingDays > 0) {
      // Пропущены целые календарные дни (выходные/праздники).
      slots = Math.min(missingDays * barsPerDay, maxSlots, MAX_GAP_SLOTS)
    } else if (missingDays === -1) {
      // Пропуск внутри одного дня — ширина равна числу пропущенных баров.
      slots = Math.min(maxSlots, MAX_GAP_SLOTS)
    } else {
      // Соседние календарные дни (ночная пауза) — разрывом не считаем.
      return
    }
    for (let k = 0; k < slots; k++) {
      out.push(gapBar(fromTs + step * (k + 1), refPrice))
    }
  }

  for (const c of candles) {
    const prev = out.length > 0 ? out[out.length - 1] : null
    if (prev != null) {
      pushGaps(prev.timestamp, c.timestamp, prev.close)
    }
    out.push(c)
  }
  const last = candles[candles.length - 1]
  if (rightBoundaryTs != null && rightBoundaryTs > last.timestamp) {
    pushGaps(last.timestamp, rightBoundaryTs, last.close)
  }
  return out
}

interface FizOIPoint {
  fiz_long: number | null
  fiz_short: number | null
  ruble_long: number | null
  ruble_short: number | null
  share: number | null
  oi_imbalance: number | null
}

interface FizOIDailyPoint {
  timestamp: number
  point: FizOIPoint
}

function fmtRubles(n: number): string {
  const sign = n < 0 ? '-' : ''
  const a = Math.abs(n)
  if (a >= 1e9) return sign + (a / 1e9).toFixed(1) + ' млрд ₽'
  if (a >= 1e6) return sign + (a / 1e6).toFixed(1) + ' млн ₽'
  if (a >= 1e3) return sign + (a / 1e3).toFixed(1) + ' тыс ₽'
  return sign + Math.round(a) + ' ₽'
}

// Текст тултипа профиля объёма: цена, объём, % от дневного объёма, дельта
// покупок/продаж и служебные пометки.
function formatVpHit(hit: VpBarHit, chart: Chart): string[] {
  const pricePrecision = chart.getSymbol()?.pricePrecision ?? 2
  const lines: string[] = []
  lines.push(`Цена: ${hit.price.toFixed(pricePrecision)}`)
  lines.push(`Объём: ${Math.round(hit.total).toLocaleString('ru-RU')} (${(hit.pct * 100).toFixed(1)}%)`)
  if (hit.hasBuySell) {
    const delta = Math.round(hit.buy - hit.sell)
    lines.push(`Buy: ${Math.round(hit.buy).toLocaleString('ru-RU')}, Sell: ${Math.round(hit.sell).toLocaleString('ru-RU')}`)
    lines.push(`Дельта: ${delta >= 0 ? '+' : ''}${delta.toLocaleString('ru-RU')}`)
  }
  if (hit.isPoc) lines.push('POC')
  if (hit.inValueArea) lines.push('в зоне стоимости')
  return lines
}

function toFizOIPoint(d: FutOIData): FizOIPoint {
  // Для агрегата по индексу контракты разных инструментов несопоставимы по
  // номиналу, поэтому долю физлиц и дисбаланс считаем в ₽ (по стоимости
  // контрактов), а не по «сырым» контрактам. Если цены нет — откатываемся на
  // контракты.
  const hasRuble = d.ruble_long != null && d.ruble_short != null
    && d.ruble_total_long != null && d.ruble_total_short != null
  let share: number | null
  let oi_imbalance: number | null
  if (hasRuble) {
    const total = (d.ruble_total_long as number) + (d.ruble_total_short as number)
    share = total > 0 ? Math.min(100, ((d.ruble_long as number) + (d.ruble_short as number)) / total * 100) : null
    const sum = (d.ruble_long as number) + (d.ruble_short as number)
    oi_imbalance = sum > 0 ? ((d.ruble_long as number) - (d.ruble_short as number)) / sum : null
  } else {
    const total = d.total_long + d.total_short
    share = total > 0 ? Math.min(100, (d.fiz_long + d.fiz_short) / total * 100) : null
    const sum = d.fiz_long + d.fiz_short
    oi_imbalance = sum > 0 ? (d.fiz_long - d.fiz_short) / sum : null
  }
  return {
    fiz_long: d.fiz_long,
    fiz_short: d.fiz_short,
    ruble_long: d.ruble_long,
    ruble_short: d.ruble_short,
    share,
    oi_imbalance,
  }
}

function emptyFizOIPoint(): FizOIPoint {
  return { fiz_long: null, fiz_short: null, ruble_long: null, ruble_short: null, share: null, oi_imbalance: null }
}

// Мержит результат fetchFizOI в модульный ряд. replace=true — новый
// инструмент/интервал (сброс), иначе — докрутка вперёд (добавление точек).
function applyFizOIResult(series: FizOISeries, result: FizOIResult, replace: boolean) {
  if (replace) {
    series.map = new Map()
    series.daily = []
  }
  series.dailyMode = result.isDaily
  if (result.isDaily) {
    // Докрутка вперёд перезапрашивает перекрывающийся диапазон — дедуплицируем
    // по timestamp, чтобы массив не разрастался дублями.
    const seen = new Set(series.daily.map(p => p.timestamp))
    for (const d of result.data) {
      if (seen.has(d.timestamp)) continue
      seen.add(d.timestamp)
      series.daily.push({ timestamp: d.timestamp, point: toFizOIPoint(d) })
    }
    series.daily.sort((a, b) => a.timestamp - b.timestamp)
  } else {
    for (const d of result.data) {
      series.map.set(d.timestamp, toFizOIPoint(d))
    }
  }
}

// Для дневных срезов тянем последнее известное значение на весь день
// (сплошная горизонтальная линия), т.к. внутри дня данных нет.
function forwardFillDailyPoint(series: FizOISeries, ts: number): FizOIPoint {
  let lo = 0, hi = series.daily.length - 1, ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (series.daily[mid].timestamp <= ts) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return ans >= 0 ? series.daily[ans].point : emptyFizOIPoint()
}

type ActiveTradesPoint = SuperCandle & { val_net?: number }

function fmtLots(n: number | undefined): string {
  return (n ?? 0).toLocaleString('ru-RU')
}

// Объём с MA (5/10/20). Переопределяем встроенный VOL, чтобы средние считались
// только по реальным барам и не размывались барами-разрывами.
interface VolPoint {
  volume: number
  open: number
  close: number
  ma1?: number
  ma2?: number
  ma3?: number
}

const VOL_MA_PARAMS = [5, 10, 20]

registerIndicator<VolPoint | null>({
  name: 'VOL',
  shortName: 'VOL',
  series: 'volume',
  calcParams: VOL_MA_PARAMS,
  shouldFormatBigNumber: true,
  precision: 0,
  minValue: 0,
  figures: [
    { key: 'ma1', title: 'MA5: ', type: 'line' },
    { key: 'ma2', title: 'MA10: ', type: 'line' },
    { key: 'ma3', title: 'MA20: ', type: 'line' },
    {
      key: 'volume',
      title: 'VOLUME: ',
      type: 'bar',
      baseValue: 0,
      styles: (params) => {
        const override = params.indicator.styles?.bars?.[0]
        const base = params.defaultStyles?.bars?.[0]
        const noChange = override?.noChangeColor ?? base?.noChangeColor ?? '#76808F'
        const current = params.data.current
        let color = noChange
        if (current != null && Number.isFinite(current.open) && Number.isFinite(current.close)) {
          color = current.close > current.open
            ? override?.upColor ?? base?.upColor ?? noChange
            : current.close < current.open
              ? override?.downColor ?? base?.downColor ?? noChange
              : noChange
        }
        return { color }
      },
    },
  ],
  calc: dataList => {
    const realVolumes: number[] = []
    return mapRealBars<VolPoint>(dataList, c => {
      const volume = c.volume ?? 0
      realVolumes.push(volume)
      const point: VolPoint = { volume, open: c.open, close: c.close }
      VOL_MA_PARAMS.forEach((p, i) => {
        if (realVolumes.length >= p) {
          let sum = 0
          for (let k = realVolumes.length - p; k < realVolumes.length; k++) {
            sum += realVolumes[k]
          }
          ;(point as unknown as Record<string, number>)[`ma${i + 1}`] = sum / p
        }
      })
      return point
    })
  },
})

registerIndicator<ActiveTradesPoint | null>({
  name: 'volume_bs',
  shortName: 'Активные сделки',
  series: 'volume',
  precision: 0,
  shouldFormatBigNumber: true,
  figures: [
    {
      key: 'val_net',
      title: 'нетто (₽): ',
      type: 'bar',
      baseValue: 0,
      styles: (params) => {
        const net = params.data.current?.val_net ?? 0
        return { color: net >= 0 ? 'green' : 'red' }
      },
    }
  ],
  // Нет данных по покупкам/продажам (напр. дневные свечи индекса из
  // index_candles) — не рисуем фантомную нулевую панель.
  calc: dataList => mapRealBars<ActiveTradesPoint>(dataList, c =>
    (c.val_b == null && c.val_s == null)
      ? { ...c }
      : { ...c, val_net: (c.val_b ?? 0) - (c.val_s ?? 0) }),
  createTooltipDataSource: ({ indicator, crosshair }) => {
    const legends: TooltipLegend[] = []
    const data = crosshair.dataIndex != null
      ? indicator.result[crosshair.dataIndex]
      : undefined
    if (data?.val_net != null) {
      legends.push({ title: 'нетто: ', value: fmtRubles(data.val_net) })
      legends.push({ title: 'vol_b (лоты): ', value: fmtLots(data?.volume_b) })
      legends.push({ title: 'vol_s (лоты): ', value: fmtLots(data?.volume_s) })
      if (data?.val_b != null) {
        legends.push({ title: 'val_b: ', value: fmtRubles(data.val_b) })
      }
      if (data?.val_s != null) {
        legends.push({ title: 'val_s: ', value: fmtRubles(data.val_s) })
      }
    }
    return { name: 'Активные сделки', calcParamsText: '', features: [], legends }
  },
})

// Кумулятивная сумма разностей (vol_b - vol_s) с начала периода:
// на внутридневных интервалах — с начала торгового дня (МСК), на дневках —
// с начала недели. Рисуется красными/зелёными столбиками.
type VolBsCumPoint = SuperCandle & { net?: number }

registerIndicator<VolBsCumPoint | null>({
  name: 'volume_bs_cum',
  shortName: 'Накопл. объём активных сделок',
  series: 'volume',
  precision: 0,
  shouldFormatBigNumber: true,
  figures: [
    {
      key: 'net',
      title: 'vol_b - vol_s: ',
      type: 'bar',
      baseValue: 0,
      styles: (params) => {
        const v = params.data.current?.net ?? 0
        return { color: v >= 0 ? 'green' : 'red' }
      },
    },
  ],
  // ВАЖНО: klinecharts вызывает calc на полном отсортированном списке данных при
  // каждом изменении (init/forward). Кумулятивная сумма пересчитывается с нуля,
  // поэтому корректность зависит от идемпотентного полного прохода по списку.
  calc: dataList => {
    let cum = 0
    let prevKey = ''
    return mapRealBars<VolBsCumPoint>(dataList, c => {
      const key = periodKey(c.timestamp)
      if (key !== prevKey) {
        cum = 0
        prevKey = key
      }
      // Нет данных по покупкам/продажам (напр. интервал 1m или тикер из
      // tr.candles) — не рисуем фантомный нулевой бар.
      if (c.volume_b == null && c.volume_s == null) {
        return { ...c }
      }
      cum += (c.volume_b ?? 0) - (c.volume_s ?? 0)
      return { ...c, net: cum }
    })
  },
  createTooltipDataSource: ({ indicator, crosshair }) => {
    const legends: TooltipLegend[] = []
    const data = crosshair.dataIndex != null
      ? indicator.result[crosshair.dataIndex]
      : undefined
    if (data?.net != null) {
      legends.push({ title: 'vol_b - vol_s: ', value: fmtLots(data.net) })
    }
    return { name: 'Накопл. объём активных сделок', calcParamsText: '', features: [], legends }
  },
})

// Открытый интерес физлиц в рублях (данные FUTOI из tr.futoi)
registerIndicator<FizOIPoint | null>({
  name: 'fiz_oi',
  shortName: 'Открытый интерес физлиц',
  series: 'volume',
  precision: 0,
  shouldFormatBigNumber: true,
  figures: [
    { key: 'ruble_long', title: 'ОИ физлиц (лонг, ₽): ', type: 'line', styles: () => ({ color: "#26A69A" })},
    { key: 'ruble_short', title: 'ОИ физлиц (шорт, ₽): ', type: 'line', styles: () => ({ color: "#EF5350" })},
  ],
  calc: dataList => mapRealBars<FizOIPoint>(dataList, c => {
    if (fizOIOwn.dailyMode) {
      return forwardFillDailyPoint(fizOIOwn, c.timestamp)
    }
    return fizOIOwn.map.get(c.timestamp) ?? emptyFizOIPoint()
  }),
  createTooltipDataSource: ({ indicator, crosshair }) => {
    const legends: TooltipLegend[] = []
    const data = crosshair.dataIndex != null
      ? indicator.result[crosshair.dataIndex]
      : undefined
    if (data?.ruble_long != null) {
      legends.push({ title: 'Лонг=', value: fmtRubles(data.ruble_long) })
    }
    if (data?.ruble_short != null) {
      legends.push({ title: 'Шорт=', value: fmtRubles(data.ruble_short) })
    }
    if (data?.share != null) {
      legends.push({ title: 'Доля физлиц=', value: `${data.share.toFixed(1)}%` })
    }
    return { name: 'ОИ физлиц', calcParamsText: '', features: [], legends }
  },
})

// Открытый интерес физлиц по акциям, входящим в индекс (взвешенно как в индексе).
// Отдельный индикатор от fiz_oi (собственный ОИ индекса).
registerIndicator<FizOIPoint | null>({
  name: 'fiz_oi_const',
  shortName: 'ОИ акций индекса',
  series: 'volume',
  precision: 0,
  shouldFormatBigNumber: true,
  figures: [
    { key: 'ruble_long', title: 'ОИ физлиц (лонг, ₽): ', type: 'line', styles: () => ({ color: "#26A69A" })},
    { key: 'ruble_short', title: 'ОИ физлиц (шорт, ₽): ', type: 'line', styles: () => ({ color: "#EF5350" })},
  ],
  calc: dataList => mapRealBars<FizOIPoint>(dataList, c => {
    if (fizOIConst.dailyMode) {
      return forwardFillDailyPoint(fizOIConst, c.timestamp)
    }
    return fizOIConst.map.get(c.timestamp) ?? emptyFizOIPoint()
  }),
  createTooltipDataSource: ({ indicator, crosshair }) => {
    const legends: TooltipLegend[] = []
    const data = crosshair.dataIndex != null
      ? indicator.result[crosshair.dataIndex]
      : undefined
    if (data?.ruble_long != null) {
      legends.push({ title: 'Лонг=', value: fmtRubles(data.ruble_long) })
    }
    if (data?.ruble_short != null) {
      legends.push({ title: 'Шорт=', value: fmtRubles(data.ruble_short) })
    }
    if (data?.share != null) {
      legends.push({ title: 'Доля физлиц=', value: `${data.share.toFixed(1)}%` })
    }
    return { name: 'ОИ акций индекса', calcParamsText: '', features: [], legends }
  },
})

// Дисбаланс позиций физлиц: (fiz_long - fiz_short) / (fiz_long + fiz_short)
registerIndicator<FizOIPoint | null>({
  name: 'fiz_imbalance',
  shortName: 'Дисбаланс физлиц',
  series: 'volume',
  precision: 2,
  minValue: -1,
  maxValue: 1,
  figures: [
    {
      key: 'oi_imbalance',
      title: 'imbalance: ',
      type: 'bar',
      baseValue: 0,
      styles: (params) => {
        const v = params.data.current?.oi_imbalance ?? 0
        return { color: v >= 0 ? 'green' : 'red' }
      },
    }
  ],
  calc: dataList => mapRealBars<FizOIPoint>(dataList, c => {
    if (fizOIOwn.dailyMode) {
      return forwardFillDailyPoint(fizOIOwn, c.timestamp)
    }
    return fizOIOwn.map.get(c.timestamp) ?? emptyFizOIPoint()
  }),
  createTooltipDataSource: ({ indicator, crosshair }) => {
    const legends: TooltipLegend[] = []
    const data = crosshair.dataIndex != null
      ? indicator.result[crosshair.dataIndex]
      : undefined
    if (data?.oi_imbalance != null) {
      legends.push({ title: 'imbalance: ', value: data.oi_imbalance.toFixed(3) })
    }
    if (data?.ruble_long != null) {
      legends.push({ title: 'Лонг=', value: fmtRubles(data.ruble_long) })
    }
    if (data?.ruble_short != null) {
      legends.push({ title: 'Шорт=', value: fmtRubles(data.ruble_short) })
    }
    if (data?.share != null) {
      legends.push({ title: 'Доля физлиц=', value: `${data.share.toFixed(1)}%` })
    }
    return { name: 'Дисбаланс физлиц', calcParamsText: '', features: [], legends }
  },
})

// Спред между средней ценой покупателей и продавцов: pr_vwap_b - pr_vwap_s
type SpreadPoint = SuperCandle & { spread?: number }

registerIndicator<SpreadPoint | null>({
  name: 'pr_vwap_spread',
  shortName: 'Спред VWAP',
  series: 'normal',
  precision: 2,
  figures: [
    {
      key: 'spread',
      title: 'спред (₽): ',
      type: 'bar',
      baseValue: 0,
      styles: (params) => {
        const v = params.data.current?.spread ?? 0
        return { color: v >= 0 ? 'green' : 'red' }
      },
    },
  ],
  calc: dataList => mapRealBars<SpreadPoint>(dataList, c => {
    const b = c.pr_vwap_b
    const s = c.pr_vwap_s
    return {
      ...c,
      spread: (b != null && s != null) ? b - s : undefined,
    }
  }),
  createTooltipDataSource: ({ indicator, crosshair }) => {
    const legends: TooltipLegend[] = []
    const data = crosshair.dataIndex != null
      ? indicator.result[crosshair.dataIndex]
      : undefined
    if (data?.spread != null) {
      legends.push({ title: 'спред: ', value: `${data.spread.toFixed(2)} ₽` })
    }
    if (data?.pr_vwap_b != null) {
      legends.push({ title: 'VWAP покуп.: ', value: data.pr_vwap_b.toFixed(2) })
    }
    if (data?.pr_vwap_s != null) {
      legends.push({ title: 'VWAP продаж: ', value: data.pr_vwap_s.toFixed(2) })
    }
    return { name: 'Спред VWAP', calcParamsText: '', features: [], legends }
  },
})

// Вертикальная пунктирная линия-разделитель на всю высоту панели свечей.
// Используется для визуального отделения торговых дней (внутридневные интервалы)
// и недель (дневной интервал).
registerOverlay({
  name: 'periodSeparator',
  totalStep: 1,
  needDefaultPointFigure: false,
  needDefaultXAxisFigure: false,
  needDefaultYAxisFigure: false,
  createPointFigures: ({ chart, coordinates, bounding }) => {
    if (coordinates.length === 0) {
      return []
    }
    // dataIndexToCoordinate возвращает центр бара, а разделитель должен лежать
    // в середине зазора между свечами — сдвигаем на половину шага влево.
    const x = coordinates[0].x - chart.getBarSpace().halfBar
    return [{
      type: 'line',
      attrs: {
        coordinates: [
          { x, y: 0 },
          { x, y: bounding.height },
        ],
      },
      styles: { style: 'dashed', color: 'rgba(148, 148, 148, 0.5)', size: 1, dashedValue: [4, 4] },
      ignoreEvent: true,
    }]
  },
})

// Вертикальная метка даты экспирации фьючерса: пунктирная линия на всю высоту
// панели ОИ и подпись контракта у верхнего края. Один оверлей рисует все метки
// панели: points — даты, extendData — подписи (по одной на точку).
const EXPIRATION_LABEL_MIN_GAP = 56 // px: при мелком зуме подписи идут через одну

registerOverlay<string[]>({
  name: 'expirationMarkers',
  totalStep: 1,
  needDefaultPointFigure: false,
  needDefaultXAxisFigure: false,
  needDefaultYAxisFigure: false,
  createPointFigures: ({ chart, coordinates, overlay, bounding }) => {
    if (coordinates.length === 0) {
      return []
    }
    const labels: string[] = Array.isArray(overlay.extendData) ? overlay.extendData : []
    // Точка — центр бара; экспирация начинается с границы дня, поэтому сдвигаем
    // линию к левому краю бара (как разделитель периодов).
    const halfBar = chart.getBarSpace().halfBar
    // Линия живёт ровно на высоту панели ОИ, к которой привязан оверлей.
    const figures: OverlayFigure[] = []
    let lastLabelX = -Infinity
    for (let i = 0; i < coordinates.length; i++) {
      const x = coordinates[i].x - halfBar
      figures.push({
        type: 'line',
        attrs: {
          coordinates: [
            { x, y: 0 },
            { x, y: bounding.height },
          ],
        },
        styles: { style: 'dashed', color: 'rgba(25, 118, 210, 0.55)', size: 1, dashedValue: [3, 3] },
        ignoreEvent: true,
      })
      const label = labels[i] ?? ''
      if (label !== '' && x - lastLabelX >= EXPIRATION_LABEL_MIN_GAP) {
        lastLabelX = x
        figures.push({
          type: 'text',
          attrs: { x: x + 2, y: 4, text: label, align: 'left', baseline: 'top' },
          styles: {
            color: '#1565C0',
            size: 10,
            backgroundColor: 'rgba(255, 255, 255, 0.78)',
            paddingLeft: 2,
            paddingRight: 2,
            paddingTop: 1,
            paddingBottom: 1,
          },
          ignoreEvent: true,
        })
      }
    }
    return figures
  },
})

// Полупрозрачная заливка выходных. Один оверлей рисует все участки: точки идут
// парами (начало, конец) на каждый выходной участок.
registerOverlay({
  name: 'weekendHighlight',
  totalStep: 2,
  needDefaultPointFigure: false,
  needDefaultXAxisFigure: false,
  needDefaultYAxisFigure: false,
  createPointFigures: ({ chart, coordinates, bounding }) => {
    const halfBar = chart.getBarSpace().halfBar
    const figures = []
    for (let i = 0; i + 1 < coordinates.length; i += 2) {
      // Заливаем от левого края первой свечи до правого края последней.
      const x0 = coordinates[i].x - halfBar
      const x1 = coordinates[i + 1].x + halfBar
      figures.push({
        type: 'polygon',
        attrs: {
          coordinates: [
            { x: x0, y: 0 },
            { x: x1, y: 0 },
            { x: x1, y: bounding.height },
            { x: x0, y: bounding.height },
          ],
        },
        styles: { style: 'fill', color: 'rgba(255, 183, 77, 0.12)' },
        ignoreEvent: true,
      })
    }
    return figures
  },
})

// Полупрозрачные рамки вокруг свечей с заметным объёмом. Один оверлей рисует
// сразу все подсвеченные свечи: точки идут парами (high, low) на каждую свечу.
registerOverlay({
  name: 'volumeHighlights',
  totalStep: 2,
  needDefaultPointFigure: false,
  needDefaultXAxisFigure: false,
  needDefaultYAxisFigure: false,
  createPointFigures: ({ chart, coordinates }) => {
    const halfBar = chart.getBarSpace().halfBar
    const figures = []
    for (let i = 0; i + 1 < coordinates.length; i += 2) {
      const x = coordinates[i].x
      const yTop = Math.min(coordinates[i].y, coordinates[i + 1].y)
      const yBottom = Math.max(coordinates[i].y, coordinates[i + 1].y)
      figures.push({
        type: 'polygon',
        attrs: {
          coordinates: [
            { x: x - halfBar, y: yTop },
            { x: x + halfBar, y: yTop },
            { x: x + halfBar, y: yBottom },
            { x: x - halfBar, y: yBottom },
          ],
        },
        styles: {
          style: 'stroke_fill',
          color: 'rgba(255, 179, 0, 0.15)',
          borderColor: 'rgba(255, 179, 0, 0.9)',
          borderSize: 1,
        },
        ignoreEvent: true,
      })
    }
    return figures
  },
})

// Доля рынка (в рублях) по умолчанию, при которой свеча считается заметной.
const DEFAULT_SHARE_THRESHOLD = 0.20
// Порог аномалии собственного объёма: объём должен быть строго выше
// mean + ANOMALY_SIGMA * std (см. base.cut).
const ANOMALY_SIGMA = 2
// Окно «среднеисторического» объёма: 60 дней.
const VOLUME_WINDOW_MS = 60 * 24 * 60 * 60 * 1000
// Минимум наблюдений в окне, чтобы считать аномалию осмысленной.
const MIN_BASELINE_SAMPLES = 5
// Страховка от лавины подсветок при слишком низком пороге доли рынка.
const MAX_HIGHLIGHTS = 300

// Окно базы объёма. Не меньше 60 дней, но для недель/месяцев расширяется так,
// чтобы в него помещалось MIN_BASELINE_SAMPLES баров (иначе аномалия мертва).
function baselineWindowMs(): number {
  return Math.max(VOLUME_WINDOW_MS, MIN_BASELINE_SAMPLES * intervalMs(currentInterval))
}

// Доля инструмента в суммарном обороте всех акций по каждому таймслоту (0..1).
// Заполняется из БД вместе со свечами; пусто для не-акций и интервала 1m.
let marketShares = new Map<number, number>()

// Таймслоты, которые надо подсветить: доля рынка >= порога ИЛИ аномалия объёма.
let highlightTimes = new Set<number>()

// База для сравнения объёма на каждый таймслот: средний объём в то же время
// суток за последние 60 дней и порог аномалии mean + ANOMALY_SIGMA*std.
// Для дневок/недель/месяцев «время суток» не различается — одна группа.
let volumeBaseline = new Map<number, { mean: number; cut: number }>()

// Внутридневные интервалы — сравниваем в пределах одного времени суток.
function isIntraday(): boolean {
  return currentInterval !== IntervalType.Day
    && currentInterval !== IntervalType.Week
    && currentInterval !== IntervalType.Month
}

// Оборот свечи в рублях (val_b + val_s). Объём сравниваем в деньгах, а не в
// лотах: лоты между разными бумагами несопоставимы.
function candleTurnover(c: SuperCandle): number {
  return (c.val_b ?? 0) + (c.val_s ?? 0)
}

// Для каждой свечи считает среднее (и порог аномалии) по свечам того же времени
// суток за предшествующие 60 дней. Скользящее окно по каждой группе за O(N).
function computeVolumeBaselines(dataList: SuperCandle[]): Map<number, { mean: number; cut: number }> {
  const intraday = isIntraday()
  const windowMs = baselineWindowMs()
  const result = new Map<number, { mean: number; cut: number }>()
  const groups = new Map<string, { ts: number[]; val: number[]; start: number; sum: number; sumsq: number }>()
  for (const c of realBars(dataList)) {
    const key = intraday ? mskTimeKey(c.timestamp) : ''
    let group = groups.get(key)
    if (group == null) {
      group = { ts: [], val: [], start: 0, sum: 0, sumsq: 0 }
      groups.set(key, group)
    }
    const turnover = candleTurnover(c)
    const cutoff = c.timestamp - windowMs
    while (group.start < group.ts.length && group.ts[group.start] < cutoff) {
      const old = group.val[group.start]
      group.sum -= old
      group.sumsq -= old * old
      group.start++
    }
    const count = group.ts.length - group.start
    if (count >= MIN_BASELINE_SAMPLES) {
      const mean = group.sum / count
      const variance = Math.max(0, group.sumsq / count - mean * mean)
      result.set(c.timestamp, { mean, cut: mean + ANOMALY_SIGMA * Math.sqrt(variance) })
    }
    group.ts.push(c.timestamp)
    group.val.push(turnover)
    group.sum += turnover
    group.sumsq += turnover * turnover
  }
  return result
}

// Текстовое объяснение, почему свеча подсвечена (для всплывашки при наведении).
// Галочкой помечен критерий, который сработал.
function describeVolumeHighlight(timestamp: number, turnover: number, shareThreshold: number): string[] {
  const lines: string[] = []
  const share = marketShares.get(timestamp)
  if (share != null) {
    const hit = share >= shareThreshold ? ' ✓' : ''
    lines.push(`Доля рынка: ${(share * 100).toFixed(1)}%${hit}`)
  }
  const base = volumeBaseline.get(timestamp)
  if (base != null && base.mean > 0) {
    const ratio = turnover / base.mean
    const pct = (ratio - 1) * 100
    const sign = pct >= 0 ? '+' : ''
    const hit = turnover > base.cut ? ' ✓' : ''
    const windowDays = Math.round(baselineWindowMs() / (24 * 60 * 60 * 1000))
    const suffix = isIntraday() ? `за ${windowDays} дн. в это время` : `за ${windowDays} дн.`
    lines.push(`Оборот: ${fmtRubles(turnover)} (×${ratio.toFixed(2)}, ${sign}${pct.toFixed(0)}% к среднему ${suffix})${hit}`)
  }
  return lines
}

// Мержит доли рынка (Map.set дедуплицирует по таймслоту). Полный сброс делается
// синхронно при пересоздании чарта, поэтому здесь всегда только добавление —
// так поздний ответ init не затирает доли, догруженные вперёд.
function applyMarketShares(points: MetricPoint[]) {
  for (const p of points) {
    marketShares.set(p.timestamp, p.value)
  }
}

// Пересчитывает множество подсвечиваемых таймслотов по загруженным свечам.
function recomputeHighlightTimes(chart: Chart, shareThreshold: number) {
  const dataList = chart.getDataList() as SuperCandle[]
  const next = new Set<number>()
  volumeBaseline = computeVolumeBaselines(dataList)
  for (const c of realBars(dataList)) {
    const share = marketShares.get(c.timestamp)
    const byShare = share != null && share >= shareThreshold
    const base = volumeBaseline.get(c.timestamp)
    const byAnomaly = base != null && candleTurnover(c) > base.cut
    if (byShare || byAnomaly) {
      next.add(c.timestamp)
    }
  }
  highlightTimes = next
}

// id единственного оверлея (создаётся лениво, живёт между синками).
interface PointsOverlayState {
  overlayId: string | null
}

// Рисует набор фигур одним оверлеем (точки идут парами). Пустой набор удаляет
// оверлей: override не умеет очищать точки (пустой массив игнорируется).
function syncPointsOverlay(chart: Chart, state: PointsOverlayState, name: string, points: Array<{ timestamp: number; value?: number }>) {
  if (points.length === 0) {
    if (state.overlayId != null) {
      chart.removeOverlay({ id: state.overlayId })
      state.overlayId = null
    }
    return
  }
  if (state.overlayId == null) {
    const overlayId = chart.createOverlay({ name, points }) as string | null
    if (overlayId != null) {
      state.overlayId = overlayId
    }
    return
  }
  chart.overrideOverlay({ id: state.overlayId, points })
}

// Перерисовывает рамки видимых подсвеченных свечей в одном оверлее. Вне видимого
// диапазона рамки не рисуются (иначе при мелком зуме их могут быть тысячи).
function syncVolumeHighlights(chart: Chart, state: PointsOverlayState) {
  const dataList = chart.getDataList() as SuperCandle[]
  const points: Array<{ timestamp: number; value: number }> = []
  if (dataList.length > 0 && highlightTimes.size > 0) {
    const range = chart.getVisibleRange()
    const from = Math.max(0, range.realFrom)
    const to = Math.min(dataList.length - 1, range.realTo - 1)
    for (let i = from; i <= to && points.length < MAX_HIGHLIGHTS * 2; i++) {
      const c = dataList[i]
      if (!isGapBar(c) && highlightTimes.has(c.timestamp)) {
        points.push({ timestamp: c.timestamp, value: c.high })
        points.push({ timestamp: c.timestamp, value: c.low })
      }
    }
  }
  syncPointsOverlay(chart, state, 'volumeHighlights', points)
}

// true, если таймстамп попадает на субботу или воскресенье (по МСК).
function isWeekend(ts: number): boolean {
  return isWeekendDayNumber(mskDayNumber(ts))
}

// Рисует вертикальные разделители на границах периодов для уже загруженных
// свечей. Отслеживает уже созданные timestamps, чтобы не плодить дубли при
// подгрузке истории вперёд.
function syncPeriodSeparators(chart: Chart, createdSeparators: Set<number>) {
  const dataList = chart.getDataList() as SuperCandle[]
  if (currentInterval === IntervalType.Week || currentInterval === IntervalType.Month) {
    return
  }
  let prevKey = ''
  for (const c of realBars(dataList)) {
    const key = periodKey(c.timestamp)

    // Разделитель на границе периода (день/неделя).
    if (prevKey !== '' && key !== prevKey && !createdSeparators.has(c.timestamp)) {
      createdSeparators.add(c.timestamp)
      chart.createOverlay({ name: 'periodSeparator', points: [{ timestamp: c.timestamp }] })
    }

    prevKey = key
  }
}

// ---------------------------------------------------------------------------
// Метки дат экспирации фьючерсов на панелях ОИ
// ---------------------------------------------------------------------------

// Сливает новые даты экспирации в накопитель окна (по ключу дата+контракт):
// история подгружается вперёд, и старые метки должны оставаться на месте.
function mergeExpirations(target: FuturesExpiration[], fresh: FuturesExpiration[]): FuturesExpiration[] {
  if (fresh.length === 0) {
    return target
  }
  const byKey = new Map<string, FuturesExpiration>()
  for (const m of target) byKey.set(`${m.date}|${m.secid}`, m)
  for (const m of fresh) byKey.set(`${m.date}|${m.secid}`, m)
  return Array.from(byKey.values()).sort(
    (a, b) => a.date.localeCompare(b.date) || a.secid.localeCompare(b.secid),
  )
}

// Подпись метки. У собственных фьючерсов — имя контракта ('MIX-12.25'), у бумаг
// индекса в один день истекает несколько десятков контрактов, поэтому там —
// их количество.
function expirationLabel(marks: FuturesExpiration[], kind: 'own' | 'const'): string {
  if (kind === 'const') {
    const n = new Set(marks.map(m => m.secid)).size
    return n === 1 ? marks[0].shortname : `эксп. ${n} фьюч.`
  }
  return Array.from(new Set(marks.map(m => m.shortname))).join(', ')
}

// Панели, на которых размечаются экспирации, и какой ряд ОИ они показывают:
// fiz_oi и fiz_imbalance — собственный ОИ инструмента, fiz_oi_const — ОИ бумаг
// индекса (у них свои, более редкие по смыслу даты).
const EXPIRATION_PANES: Array<{ paneId: string; kind: 'own' | 'const' }> = [
  { paneId: 'pane_oi', kind: 'own' },
  { paneId: 'pane_fiz_imbalance', kind: 'own' },
  { paneId: 'pane_oi_const', kind: 'const' },
]

interface ExpirationOverlayState {
  id: string
  // Ключ набора точек: если не изменился, оверлей не трогаем (иначе лишняя
  // перерисовка всего чарта на каждом тике опроса).
  key: string
}

// Привязка дат экспирации к барам: линия ставится на первый реальный бар дня
// экспирации — дальше видно, как позиции ближней серии перетекают в следующую.
// Бары-разрывы пропускаем (линия на синтетическом баре висела бы в пустоте),
// даты старше загруженного окна — тоже.
function snapExpirations(
  chart: Chart,
  marks: FuturesExpiration[],
  kind: 'own' | 'const',
): { points: Array<{ timestamp: number }>, labels: string[] } {
  const dataList = chart.getDataList() as SuperCandle[]
  const points: Array<{ timestamp: number }> = []
  const groups: FuturesExpiration[][] = []
  const firstReal = dataList.find(c => !isGapBar(c))
  if (firstReal == null) {
    return { points, labels: [] }
  }
  const firstDate = mskDateKey(firstReal.timestamp)
  let cursor = 0
  for (const mark of marks) {
    if (mark.date < firstDate) continue
    while (cursor < dataList.length) {
      const bar = dataList[cursor]
      if (!isGapBar(bar) && mskDateKey(bar.timestamp) >= mark.date) break
      cursor++
    }
    if (cursor >= dataList.length) break
    const ts = dataList[cursor].timestamp
    if (points.length > 0 && points[points.length - 1].timestamp === ts) {
      groups[groups.length - 1].push(mark)
    } else {
      points.push({ timestamp: ts })
      groups.push([mark])
    }
  }
  return { points, labels: groups.map(g => expirationLabel(g, kind)) }
}

// Перерисовывает метки экспираций на панелях ОИ. Панели появляются и исчезают
// вместе с индикаторами, поэтому вызовов два: после загрузки/догрузки данных и
// при переключении индикаторов.
function syncExpirationMarkers(chart: Chart, state: Map<string, ExpirationOverlayState>) {
  for (const pane of EXPIRATION_PANES) {
    const entry = state.get(pane.paneId)
    const marks = pane.kind === 'const' ? constExpirations : ownExpirations
    const active = expirationsEnabled
      && marks.length > 0
      && chart.getIndicators({ paneId: pane.paneId }).length > 0
    const snapped = active ? snapExpirations(chart, marks, pane.kind) : { points: [], labels: [] }
    if (snapped.points.length === 0) {
      if (entry != null) {
        chart.removeOverlay({ id: entry.id })
        state.delete(pane.paneId)
      }
      continue
    }
    const key = snapped.points.map((p, i) => `${p.timestamp}|${snapped.labels[i]}`).join(';')
    if (entry != null && entry.key === key) {
      continue
    }
    if (entry != null) {
      const updated = chart.overrideOverlay({ id: entry.id, points: snapped.points, extendData: snapped.labels })
      if (updated) {
        state.set(pane.paneId, { id: entry.id, key })
        continue
      }
      state.delete(pane.paneId)
    }
    const id = chart.createOverlay({
      name: 'expirationMarkers',
      paneId: pane.paneId,
      points: snapped.points,
      extendData: snapped.labels,
      lock: true,
    }) as string | null
    if (id != null) {
      state.set(pane.paneId, { id, key })
    }
  }
}

// Выходной ли календарный день с номером d (дней от эпохи; UTC-полночь этого
// номера совпадает с датой МСК).
function isWeekendDayNumber(d: number): boolean {
  const day = new Date(d * 86400000).getUTCDay()
  return day === 0 || day === 6
}

// Есть ли среди пропущенных календарных дней разрыва суббота/воскресенье.
// Пропущенные дни считаем по граничным реальным свечам; на краю загруженных
// данных (одной границы нет) — по датам самих баров-разрывов.
function gapHasWeekend(before: SuperCandle | null, after: SuperCandle | null, startTs: number, endTs: number): boolean {
  if (before != null && after != null) {
    const a = mskDayNumber(before.timestamp)
    const b = mskDayNumber(after.timestamp)
    // Внутридневной пропуск: обе свечи в один день — выходной ли сам этот день.
    if (a === b) {
      return isWeekendDayNumber(a)
    }
    for (let d = a + 1; d < b; d++) {
      if (isWeekendDayNumber(d)) return true
    }
    return false
  }
  // Край загруженных данных: проверяем дни, покрытые разрывом, включительно.
  const a = mskDayNumber(startTs)
  const b = mskDayNumber(endTs)
  for (let d = a; d <= b; d++) {
    if (isWeekendDayNumber(d)) return true
  }
  return false
}

// Полупрозрачная заливка выходных (сб/вс). Подсвечиваем и реальные бары
// выходной сессии, и неторговые выходные (сжатые бары-разрывы, среди
// пропущенных дней которых есть выходной); ширина заливки совпадает с шириной
// участка. Все участки рисуются одним оверлеем, поэтому дубли при подгрузке
// истории вперёд невозможны.
function syncWeekendHighlights(chart: Chart, state: PointsOverlayState) {
  if (currentInterval === IntervalType.Week || currentInterval === IntervalType.Month) {
    return
  }
  const dataList = chart.getDataList() as SuperCandle[]
  const weekendish = new Array<boolean>(dataList.length).fill(false)

  // Реальные свечи выходного дня (торги выходной сессии).
  for (let i = 0; i < dataList.length; i++) {
    if (!isGapBar(dataList[i]) && isWeekend(dataList[i].timestamp)) {
      weekendish[i] = true
    }
  }
  // Неторговые участки, содержащие выходной день.
  let i = 0
  while (i < dataList.length) {
    if (!isGapBar(dataList[i])) {
      i++
      continue
    }
    let j = i
    while (j < dataList.length && isGapBar(dataList[j])) {
      j++
    }
    const before = i > 0 ? dataList[i - 1] : null
    const after = j < dataList.length ? dataList[j] : null
    if (gapHasWeekend(before, after, dataList[i].timestamp, dataList[j - 1].timestamp)) {
      for (let k = i; k < j; k++) {
        weekendish[k] = true
      }
    }
    i = j
  }
  // Склеиваем подряд идущие выходные бары в пары точек (начало, конец участка).
  const points: Array<{ timestamp: number }> = []
  i = 0
  while (i < dataList.length) {
    if (!weekendish[i]) {
      i++
      continue
    }
    let j = i
    while (j < dataList.length && weekendish[j]) {
      j++
    }
    points.push({ timestamp: dataList[i].timestamp })
    points.push({ timestamp: dataList[j - 1].timestamp })
    i = j
  }
  syncPointsOverlay(chart, state, 'weekendHighlight', points)
}

function intervalToPeriod(interval: string): Period {
  switch (interval) {
    case IntervalType.Minute:
      return { span: 1, type: 'minute' }
    case IntervalType.FiveMinutes:
      return { span: 5, type: 'minute' }
    case IntervalType.Hour:
      return { span: 1, type: 'hour' }
    case IntervalType.Day:
      return { span: 1, type: 'day' }
    case IntervalType.Week:
      return { span: 1, type: 'week' }
    case IntervalType.Month:
      return { span: 1, type: 'month' }
    default:
      throw new Error("Unsupported interval type")
  }
}

function readQuery() {
  const params = new URLSearchParams(window.location.search)
  const validIntervals = Object.values(IntervalType)
  const interval = params.get('interval') ?? ''
  return {
    ticker: params.get('ticker') ?? 'ROSN',
    interval: validIntervals.includes(interval) ? interval : IntervalType.Hour,
  }
}

// Радиус попадания курсора в линию уровня по вертикали (px) — для ПКМ-удаления
// и защиты от дублей при ручном рисовании.
const LEVEL_HIT_TOLERANCE_PX = 6

// Сравнение карт статусов, чтобы не перерисовывать панель уровней на каждый
// рефреш данных (статус обычно не меняется).
function sameStatusRecord(a: Record<string, LevelStatus>, b: Record<string, LevelStatus>): boolean {
  const ak = Object.keys(a)
  const bk = Object.keys(b)
  if (ak.length !== bk.length) return false
  for (const key of bk) {
    if (a[key] !== b[key]) return false
  }
  return true
}

export default function ChartType () {
  const [initial] = useState(readQuery)
  const [ticker, setTicker] = useState(initial.ticker)
  const [interval, setInterval] = useState(initial.interval)
  const [enabled, setEnabled] = useState<Record<VolumeIndicatorId, boolean>>(DEFAULT_ENABLED)
  const [oiAvailable, setOIAvailable] = useState(false)
  const [constituentsOIAvailable, setConstituentsOIAvailable] = useState(false)
  const [metrics, setMetrics] = useState<MetricIndicatorSpec[]>([])
  const [metricInput, setMetricInput] = useState('')
  const [superTable, setSuperTable] = useState<string | null>(null)
  const [dataError, setDataError] = useState<string | null>(null)
  // Доля рынка считается только для акций (sec_group='stock_shares').
  const [stockSharesAvailable, setStockSharesAvailable] = useState(false)
  const [highlightVolume, setHighlightVolume] = useState(true)
  // Порог доли рынка в процентах (число + черновик строки для поля ввода,
  // чтобы можно было стереть значение и набрать новое).
  const [shareThresholdPct, setShareThresholdPct] = useState(DEFAULT_SHARE_THRESHOLD * 100)
  const [shareThresholdText, setShareThresholdText] = useState(String(DEFAULT_SHARE_THRESHOLD * 100))
  // Daily Volume Profile: показ профиля и его настройки.
  const [showVolumeProfile, setShowVolumeProfile] = useState(false)
  // Метки дат экспирации фьючерсов на панелях ОИ.
  const [showExpirations, setShowExpirations] = useState(true)
  const [vpRowSize, setVpRowSize] = useState<VpRowSize>('auto')
  const [vpValueAreaPct, setVpValueAreaPct] = useState(volumeProfileConfig.valueAreaPct)
  const [vpValueAreaText, setVpValueAreaText] = useState(String(volumeProfileConfig.valueAreaPct))
  const [vpOnlyPoc, setVpOnlyPoc] = useState(volumeProfileConfig.showOnlyPoc)
  const [vpValueAreaLines, setVpValueAreaLines] = useState(volumeProfileConfig.showValueAreaLines)
  const [vpSplitBuySell, setVpSplitBuySell] = useState(volumeProfileConfig.splitBuySell)
  const [vpAlign, setVpAlign] = useState<VpAlign>(volumeProfileConfig.align)
  // Зафиксированные уровни PbD (POC/VAH/VAL/ручные) для текущего тикера,
  // настройки менеджера и вычисленные статусы для панели.
  const [levels, setLevels] = useState<FixedLevel[]>(() => loadFixedLevels(initial.ticker))
  const [levelsConfig, setLevelsConfigState] = useState<LevelsConfig>(() => loadLevelsConfig())
  const [levelStatuses, setLevelStatuses] = useState<Record<string, LevelStatus>>({})
  const [levelsOpen, setLevelsOpen] = useState(true)
  // Мини-меню уровня (цвет / удалить) и режим ручного рисования.
  const [levelMenu, setLevelMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  const [levelDrawMode, setLevelDrawMode] = useState(false)
  // Профиль доступен только на внутридневных интервалах.
  const vpAvailable = isVolumeProfileInterval(interval)
  const chart = useRef<Chart | null>(null)
  const levelsRef = useRef(levels)
  const levelsConfigRef = useRef(levelsConfig)
  // Перерисовка уровней (назначается в основном эффекте, когда чарт создан).
  const refreshLevelsRef = useRef<() => void>(() => {})
  // Контейнер графика — нужен для координат мини-меню и рисования.
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  // Источники ОИ для текущего инструмента: собственные фьючерсы инструмента
  // (futoiOwnSourcesRef) и взвешенные бумаги, входящие в индекс
  // (futoiConstSourcesRef). Пустой массив — соответствующего ОИ нет.
  const futoiOwnSourcesRef = useRef<FutOISource[]>([])
  const futoiConstSourcesRef = useRef<FutOISource[]>([])
  // Оверлеи меток экспирации по панелям ОИ (paneId -> оверлей и ключ точек).
  const expirationOverlaysRef = useRef(new Map<string, ExpirationOverlayState>())
  // Значения, читаемые из колбэков чарта, которые не пересоздаются при смене
  // состояния (включена ли подсветка, порог доли рынка 0..1).
  const highlightVolumeRef = useRef(highlightVolume)
  const shareThresholdRef = useRef(shareThresholdPct / 100)
  // Показ профиля объёма и его доступность на текущем интервале.
  const showVolumeProfileRef = useRef(showVolumeProfile)
  const vpAvailableRef = useRef(vpAvailable)
  // Единственные оверлеи подсветки/заливки; пересоздаются вместе с чартом.
  const volumeHighlightStateRef = useRef<PointsOverlayState>({ overlayId: null })
  const weekendHighlightStateRef = useRef<PointsOverlayState>({ overlayId: null })
  // Пересчёт множества подсветок + отрисовка (назначается в основном эффекте).
  const refreshVolumeHighlightsRef = useRef<() => void>(() => {})
  // Всплывашка с причиной подсветки. Содержимое (без координат) в state — чтобы
  // не перерисовывать список контролов на каждое движение мыши; позиция —
  // напрямую через DOM-реф.
  const [volumeTip, setVolumeTip] = useState<string[] | null>(null)
  const volumeTipKeyRef = useRef<number | null>(null)
  const volumeTipElRef = useRef<HTMLDivElement | null>(null)
  const volumeTipCoordRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 })

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    params.set('ticker', ticker)
    params.set('interval', interval)
    window.history.replaceState(null, '', `${window.location.pathname}?${params.toString()}`)
  }, [ticker, interval])

  // Позиционирование всплывашки рядом с курсором (в координатах контейнера
  // чарта). Храним в рефе, чтобы колбэк чарта не зависел от пересоздания.
  // Ширины кэшируются при смене содержимого, чтобы не читать layout на каждое
  // движение мыши (в hot-path только запись transform).
  const volumeTipSizeRef = useRef({ parentWidth: 0, tipWidth: 0 })
  const placeVolumeTipRef = useRef<() => void>(() => {})
  placeVolumeTipRef.current = () => {
    const el = volumeTipElRef.current
    if (el == null) return
    const { x, y } = volumeTipCoordRef.current
    const { parentWidth, tipWidth } = volumeTipSizeRef.current
    const offset = 12
    const maxLeft = parentWidth - tipWidth - 4
    const left = Math.min(Math.max(4, x + offset), Math.max(4, maxLeft))
    el.style.transform = `translate(${Math.round(left)}px, ${Math.round(y + offset)}px)`
  }

  const hideVolumeTipRef = useRef<() => void>(() => {})
  hideVolumeTipRef.current = () => {
    if (volumeTipKeyRef.current !== null) {
      volumeTipKeyRef.current = null
      setVolumeTip(null)
    }
  }

  // useLayoutEffect — чтобы первый кадр с контентом сразу был на месте (без
  // «вспышки» у левого верхнего угла). Меряем ширины один раз на контент.
  useLayoutEffect(() => {
    if (volumeTip == null) return
    const el = volumeTipElRef.current
    if (el != null) {
      volumeTipSizeRef.current = {
        tipWidth: el.offsetWidth,
        parentWidth: el.parentElement?.clientWidth ?? 0,
      }
      placeVolumeTipRef.current()
    }
  }, [volumeTip])

  // Всплывашка Volume Profile — та же механика, отдельные state/refs.
  const [vpTip, setVpTip] = useState<{ title: string; lines: string[] } | null>(null)
  const vpTipKeyRef = useRef<string | null>(null)
  const vpTipElRef = useRef<HTMLDivElement | null>(null)
  const vpTipCoordRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 })
  const vpTipSizeRef = useRef({ parentWidth: 0, tipWidth: 0 })
  const placeVpTipRef = useRef<() => void>(() => {})
  placeVpTipRef.current = () => {
    const el = vpTipElRef.current
    if (el == null) return
    const { x, y } = vpTipCoordRef.current
    const { parentWidth, tipWidth } = vpTipSizeRef.current
    const offset = 12
    const maxLeft = parentWidth - tipWidth - 4
    const left = Math.min(Math.max(4, x + offset), Math.max(4, maxLeft))
    el.style.transform = `translate(${Math.round(left)}px, ${Math.round(y + offset)}px)`
  }

  const hideVpTipRef = useRef<() => void>(() => {})
  hideVpTipRef.current = () => {
    if (vpTipKeyRef.current !== null) {
      vpTipKeyRef.current = null
      setVpTip(null)
    }
  }

  useLayoutEffect(() => {
    if (vpTip == null) return
    const el = vpTipElRef.current
    if (el != null) {
      vpTipSizeRef.current = {
        tipWidth: el.offsetWidth,
        parentWidth: el.parentElement?.clientWidth ?? 0,
      }
      placeVpTipRef.current()
    }
  }, [vpTip])

  // --- Зафиксированные уровни PbD -----------------------------------------

  // Записать новый список уровней: обновить state/ref, сохранить в localStorage
  // и перерисовать оверлеи (если чарт уже создан).
  const updateLevels = (next: FixedLevel[]) => {
    levelsRef.current = next
    setLevels(next)
    saveFixedLevels(ticker, next)
    refreshLevelsRef.current()
  }

  const updateLevelsConfig = (patch: Partial<LevelsConfig>) => {
    const next = normalizeLevelsConfig({ ...levelsConfigRef.current, ...patch })
    levelsConfigRef.current = next
    setLevelsConfigState(next)
    saveLevelsConfig(next)
    refreshLevelsRef.current()
  }

  const removeLevel = (id: string) => {
    setLevelMenu(menu => (menu != null && menu.id === id ? null : menu))
    updateLevels(levelsRef.current.filter(l => l.id !== id))
  }
  const toggleLevelVisible = (id: string) => {
    updateLevels(levelsRef.current.map(l => l.id === id ? { ...l, visible: !l.visible } : l))
  }
  const changeLevelColor = (id: string, color: string) => {
    updateLevels(levelsRef.current.map(l => l.id === id ? { ...l, color } : l))
  }
  const cycleLevelColor = (id: string) => {
    updateLevels(levelsRef.current.map(l => l.id === id ? { ...l, color: nextPaletteColor(l) } : l))
  }
  const clearLevels = () => {
    setLevelMenu(null)
    updateLevels([])
  }

  // Материализует уровень по строке профиля объёма: тип определяется по
  // POC/VAH/VAL, а если строка внутри зоны — берётся ближайшая ключевая линия.
  const createLevelFromHit = (hit: VpBarHit) => {
    const candidates: Array<{ type: LevelType; price: number }> = [
      { type: 'POC', price: hit.pocPrice },
      { type: 'VAH', price: hit.vah },
      { type: 'VAL', price: hit.val },
    ]
    let type: LevelType = 'POC'
    let price = hit.pocPrice
    if (hit.isPoc) {
      type = 'POC'
      price = hit.pocPrice
    } else if (hit.isVah) {
      type = 'VAH'
      price = hit.vah
    } else if (hit.isVal) {
      type = 'VAL'
      price = hit.val
    } else {
      let best = Infinity
      for (const candidate of candidates) {
        const distance = Math.abs(hit.price - candidate.price)
        if (distance < best) {
          best = distance
          type = candidate.type
          price = candidate.price
        }
      }
    }
    const level: FixedLevel = {
      id: newLevelId(),
      ticker,
      type,
      price,
      startTimestamp: hit.dayStartTimestamp,
      endTimestamp: hit.dayEndTimestamp,
      sourceDay: hit.dayKey,
      visible: true,
      createdAt: Date.now(),
    }
    const duplicate = levelsRef.current.find(l =>
      l.sourceDay === level.sourceDay && l.type === level.type && Math.abs(l.price - level.price) < 1e-6)
    if (duplicate == null) {
      updateLevels([...levelsRef.current, level])
    }
  }

  // Колбэки оверлеев уровней хранятся в refs, чтобы регистрировать их один раз,
  // но всегда читать актуальное состояние.
  const onLevelClickRef = useRef<(event: OverlayEvent<LevelExtendData>) => void>(() => {})
  const onLevelPressedMoveEndRef = useRef<(event: OverlayEvent<LevelExtendData>) => void>(() => {})
  const onLevelDeleteRef = useRef<(id: string) => void>(() => {})

  // Клик по линии — быстрое меню (цвет/удалить) у курсора.
  onLevelClickRef.current = event => {
    const c = chart.current
    const wrap = wrapperRef.current
    const mainDom = c?.getDom('candle_pane', 'main')
    if (c == null || wrap == null || mainDom == null) return
    const mainRect = mainDom.getBoundingClientRect()
    const wrapRect = wrap.getBoundingClientRect()
    // Держим мини-меню внутри области графика (примерная ширина меню ~180px).
    const maxX = Math.max(4, wrap.clientWidth - 180)
    const maxY = Math.max(4, wrap.clientHeight - 24)
    const x = mainRect.left - wrapRect.left + (event.x ?? 0)
    const y = mainRect.top - wrapRect.top + (event.y ?? 0)
    setLevelMenu({
      id: event.overlay.id,
      x: Math.min(Math.max(4, x), maxX),
      y: Math.min(Math.max(12, y), maxY),
    })
  }
  // Перетаскивание уровня меняет только цену; время старта остаётся прежним —
  // после синхронизации точка возвращается на исходный X.
  onLevelPressedMoveEndRef.current = event => {
    const value = event.overlay.points[0]?.value
    if (typeof value !== 'number' || !Number.isFinite(value)) return
    updateLevels(levelsRef.current.map(l => l.id === event.overlay.id ? { ...l, price: value } : l))
  }
  onLevelDeleteRef.current = id => {
    removeLevel(id)
  }

  useEffect(() => {
    setLevelEventHandlers({
      onClick: event => onLevelClickRef.current(event),
      onPressedMoveEnd: event => onLevelPressedMoveEndRef.current(event),
      onDelete: id => onLevelDeleteRef.current(id),
    })
  }, [])

  // Уровень, чья линия лежит ближе всего к пикселю Y (для ПКМ-удаления и чтобы
  // ручное рисование не плодило дубль поверх существующей линии).
  const findLevelAtPixelY = (c: Chart, y: number): FixedLevel | null => {
    let best: FixedLevel | null = null
    let bestDist = Infinity
    for (const level of levelsRef.current) {
      if (!level.visible) continue
      const coord = (c.convertToPixel([{ value: level.price }], { paneId: 'candle_pane' }) as Array<{ y?: number }>)[0]
      const levelY = coord?.y
      if (typeof levelY !== 'number') continue
      const dist = Math.abs(levelY - y)
      if (dist <= LEVEL_HIT_TOLERANCE_PX && dist < bestDist) {
        bestDist = dist
        best = level
      }
    }
    return best
  }

  // ПКМ: по существующему уровню — удалить; по бару/линии профиля объёма —
  // зафиксировать новый уровень POC/VAH/VAL.
  const handleWrapperContextMenu = (event: React.MouseEvent) => {
    const c = chart.current
    if (c == null) return
    event.preventDefault()
    const mainDom = c.getDom('candle_pane', 'main')
    if (mainDom == null) return
    const rect = mainDom.getBoundingClientRect()
    const x = event.clientX - rect.left
    const y = event.clientY - rect.top
    if (x < 0 || y < 0 || x > rect.width || y > rect.height) return
    const existing = findLevelAtPixelY(c, y)
    if (existing != null) {
      removeLevel(existing.id)
      return
    }
    // Профиль (и его POC/VAH/VAL) должен быть показан на внутридневном интервале.
    if (!showVolumeProfileRef.current || !vpAvailableRef.current) return
    const hit = hitTestVolumeProfile(c, x, y)
    if (hit == null) return
    createLevelFromHit(hit)
  }

  // Режим ручного рисования: клик по графику задаёт цену и дату старта.
  const handleWrapperClick = (event: React.MouseEvent) => {
    if (!levelDrawMode) return
    // Клики по всплывающему мини-меню не должны ставить уровень.
    if (event.target instanceof Element && event.target.closest('.level-quick-menu') != null) return
    const c = chart.current
    if (c == null) return
    const mainDom = c.getDom('candle_pane', 'main')
    if (mainDom == null) return
    const rect = mainDom.getBoundingClientRect()
    const x = event.clientX - rect.left
    const y = event.clientY - rect.top
    if (x < 0 || y < 0 || x > rect.width || y > rect.height) return
    // Клик по существующей линии — не создаём дубль.
    if (findLevelAtPixelY(c, y) != null) return
    const point = (c.convertFromPixel([{ x, y }], { paneId: 'candle_pane' }) as Array<Partial<Point>>)[0]
    const ts = point?.timestamp
    const value = point?.value
    if (typeof ts !== 'number' || typeof value !== 'number' || !Number.isFinite(value)) return
    const level: FixedLevel = {
      id: newLevelId(),
      ticker,
      type: 'MANUAL',
      price: value,
      startTimestamp: ts,
      endTimestamp: null,
      visible: true,
      createdAt: Date.now(),
    }
    updateLevels([...levelsRef.current, level])
    setLevelDrawMode(false)
  }

  // Закрытие мини-меню кликом вне него.
  useEffect(() => {
    if (levelMenu == null) return
    const close = () => setLevelMenu(null)
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [levelMenu])

  const toggleIndicator = (id: VolumeIndicatorId) => {
    setEnabled(prev => ({ ...prev, [id]: !prev[id] }))
  }

  const addMetric = () => {
    const expression = metricInput.trim()
    if (!expression) return
    const spec = makeMetricIndicator(expression)
    setMetrics(prev => [...prev, spec])
    setMetricInput('')
  }

  const removeMetric = (id: number) => {
    const spec = metrics.find(f => f.id === id)
    if (spec) {
      chart.current?.removeIndicator({ paneId: spec.paneId })
      removeMetricValues(spec.key)
    }
    setMetrics(prev => prev.filter(f => f.id !== id))
  }

  // Уровни хранятся по тикеру: при его смене синхронно подменяем список, чтобы
  // основной эффект инициализации чарта сразу отрисовал нужные уровни.
  useEffect(() => {
    const loaded = loadFixedLevels(ticker)
    levelsRef.current = loaded
    setLevels(loaded)
    setLevelStatuses({})
    setLevelMenu(null)
    setLevelDrawMode(false)
    clearSelectedLevel()
  }, [ticker])

  // Основной эффект: инициализация чарта и загрузка данных
  useEffect(() => {
    let cancelled = false

    // Чарт пересоздаётся — старые оверлеи/выделение/меню больше не актуальны.
    clearSelectedLevel()
    setLevelMenu(null)
    setOIAvailable(false)
    setConstituentsOIAvailable(false)
    setDataError(null)
    setSuperTable(null)
    setStockSharesAvailable(false)
    clearMetricValues()
    fizOIOwn = { map: new Map(), daily: [], dailyMode: false }
    fizOIConst = { map: new Map(), daily: [], dailyMode: false }
    futoiOwnSourcesRef.current = []
    futoiConstSourcesRef.current = []
    ownExpirations = []
    constExpirations = []
    expirationOverlaysRef.current = new Map()
    marketShares = new Map()
    highlightTimes = new Set()
    volumeBaseline = new Map()
    // Профиль объёма кэшируется по данным — сбрасываем при смене инструмента.
    resetVolumeProfileCache()
    currentInterval = interval

    // Резолвим группу инструмента: по ней определяется таблица суперсвечей (для
    // UI и SQL-метрик) и участие в рыночном ранжировании по доле оборота.
    const secGroupPromise = resolveSecGroup(ticker)
    secGroupPromise.then(group => {
      if (!cancelled) setSuperTable(group ? SEC_GROUP_TO_TABLE[group] ?? null : null)
    }).catch(() => {
      if (!cancelled) setSuperTable(null)
    })

    chart.current = init("real-time-k-line", { styles: klineStyle })
    // Разделители периодов уже созданные для текущего чарта (сбрасываются вместе
    // с пересозданием чарта при смене тикера/интервала).
    const createdSeparators = new Set<number>()
    // Старые оверлеи уничтожены вместе с чартом — начинаем с чистого состояния.
    volumeHighlightStateRef.current = { overlayId: null }
    weekendHighlightStateRef.current = { overlayId: null }

    // Пересчитываем множество подсветок и рисуем его для видимого диапазона.
    const refreshVolumeHighlights = () => {
      if (cancelled || !chart.current) return
      if (!highlightVolumeRef.current) {
        hideVolumeTipRef.current()
        return
      }
      recomputeHighlightTimes(chart.current, shareThresholdRef.current)
      syncVolumeHighlights(chart.current, volumeHighlightStateRef.current)
      // Тултип не закрываем, если наведённая свеча всё ещё подсвечена (иначе он
      // пропадал бы при подгрузке истории), но обновляем текст; если критерий
      // пропал — закрываем.
      const openKey = volumeTipKeyRef.current
      if (openKey != null) {
        if (!highlightTimes.has(openKey)) {
          hideVolumeTipRef.current()
        } else {
          const candle = (chart.current.getDataList() as SuperCandle[]).find(c => c.timestamp === openKey)
          if (candle != null) {
            setVolumeTip(describeVolumeHighlight(openKey, candleTurnover(candle), shareThresholdRef.current))
          }
        }
      }
    }
    refreshVolumeHighlightsRef.current = refreshVolumeHighlights

    // Отрисовка зафиксированных уровней и обновление их статусов по свечам.
    const refreshLevels = () => {
      if (cancelled || !chart.current) return
      const statuses = syncFixedLevels(
        chart.current,
        levelsRef.current,
        levelsConfigRef.current,
        chart.current.getDataList(),
      )
      const record: Record<string, LevelStatus> = {}
      statuses.forEach((status, id) => { record[id] = status })
      setLevelStatuses(prev => (sameStatusRecord(prev, record) ? prev : record))
    }
    refreshLevelsRef.current = refreshLevels

    // При скролле/зуме множество подсветок не меняется — только перерисовываем
    // видимую часть одним оверлеем.
    const resyncVisibleHighlights = () => {
      if (cancelled || !chart.current) return
      if (highlightVolumeRef.current) {
        syncVolumeHighlights(chart.current, volumeHighlightStateRef.current)
      }
    }
    chart.current?.subscribeAction('onVisibleRangeChange', resyncVisibleHighlights)

    // Панели можно перетаскивать (меняется порядок) — пересобираем «зебру»,
    // чтобы полосатость всегда чередовалась сверху вниз, а подписи оставались
    // при своих панелях.
    const onPaneDrag = () => {
      if (cancelled || !chart.current) return
      refreshPaneDecorations(chart.current)
    }
    chart.current?.subscribeAction('onPaneDrag', onPaneDrag)

    // Всплывашки при наведении: профиль объёма (если показан) и подсветка
    // «тяжёлой» свечи. Оба обрабатываются независимо, чтобы одно не глушило
    // другое.
    volumeTipKeyRef.current = null
    setVolumeTip(null)
    vpTipKeyRef.current = null
    setVpTip(null)
    const onCrosshairChange = (data?: unknown) => {
      if (cancelled) return
      const c = chart.current
      const cr = data as { x?: number; y?: number; paneId?: string } | undefined
      // Обе подсказки показываем только для панели свечей; на индикаторных
      // панелях те же бары, но другой Y.
      if (!c || cr?.paneId !== 'candle_pane' || typeof cr.x !== 'number' || typeof cr.y !== 'number') {
        hideVolumeTipRef.current()
        hideVpTipRef.current()
        return
      }
      const x = cr.x
      const y = cr.y

      // --- Volume Profile ---
      if (showVolumeProfileRef.current && vpAvailableRef.current) {
        const hit = hitTestVolumeProfile(c, x, y)
        if (hit != null) {
          vpTipCoordRef.current = { x, y }
          if (vpTipKeyRef.current !== hit.key) {
            vpTipKeyRef.current = hit.key
            setVpTip({ title: 'Volume Profile', lines: formatVpHit(hit, c) })
          } else {
            placeVpTipRef.current()
          }
        } else {
          hideVpTipRef.current()
        }
      } else {
        hideVpTipRef.current()
      }

      // Обе подсказки рисуются в одной точке, поэтому профиль имеет приоритет:
      // пока он показан, подсказку подсветки объёма не выводим.
      if (vpTipKeyRef.current !== null) {
        hideVolumeTipRef.current()
        return
      }

      // --- Подсветка «тяжёлой» свечи ---
      if (!highlightVolumeRef.current) {
        hideVolumeTipRef.current()
        return
      }
      const point = (c.convertFromPixel([{ x }], { paneId: 'candle_pane' }) as Array<Partial<Point>>)[0]
      const dataIndex = point?.dataIndex
      if (dataIndex == null || dataIndex < 0) {
        hideVolumeTipRef.current()
        return
      }
      const candle = (c.getDataList() as SuperCandle[])[Math.round(dataIndex)]
      if (candle == null || isGapBar(candle) || !highlightTimes.has(candle.timestamp)) {
        hideVolumeTipRef.current()
        return
      }
      volumeTipCoordRef.current = { x, y }
      if (volumeTipKeyRef.current !== candle.timestamp) {
        volumeTipKeyRef.current = candle.timestamp
        setVolumeTip(describeVolumeHighlight(candle.timestamp, candleTurnover(candle), shareThresholdRef.current))
      } else {
        placeVolumeTipRef.current()
      }
    }
    chart.current?.subscribeAction('onCrosshairChange', onCrosshairChange)

    // Даты экспирации фьючерсов для разметки панелей ОИ. Не критичны для самих
    // данных: ошибка здесь не должна ломать загрузку ОИ, поэтому только лог.
    // После подгрузки метки перерисовываются (сам ряд ОИ к этому моменту уже
    // известен).
    async function loadExpirations(sources: FutOISource[], till: Date, kind: 'own' | 'const', bars?: number) {
      if (sources.length === 0) return
      try {
        const list = await fetchFuturesExpirations(sources, till, interval, bars)
        if (cancelled || list.length === 0) return
        if (kind === 'own') {
          ownExpirations = mergeExpirations(ownExpirations, list)
        } else {
          constExpirations = mergeExpirations(constExpirations, list)
        }
        if (chart.current) {
          syncExpirationMarkers(chart.current, expirationOverlaysRef.current)
        }
      } catch (error) {
        console.error('Ошибка загрузки дат экспирации:', error)
      }
    }

    // Загружаем OI физлиц для диапазона и резолвим источники FUTOI (для init-загрузки).
    // Две независимые группы: собственный ОИ инструмента и ОИ бумаг индекса.
    async function loadOI(till: Date, candles: SuperCandle[]) {
      const futures = candles.some(c => c.oi_close !== undefined)
      const resolution = await resolveFutoiTicker(ticker, futures)
      if (cancelled) return
      futoiOwnSourcesRef.current = resolution.own
      futoiConstSourcesRef.current = resolution.constituents
      // Разметку тянем параллельно с ОИ, не задерживая его загрузку.
      loadExpirations(resolution.own, till, 'own')
      loadExpirations(resolution.constituents, till, 'const')
      if (resolution.own.length > 0) {
        const oiResult = await fetchFizOI(resolution.own, till, interval)
        if (cancelled) return
        const available = oiResult.data.length > 0
        setOIAvailable(available)
        if (available) {
          applyFizOIResult(fizOIOwn, oiResult, true)
        }
      } else {
        setOIAvailable(false)
      }
      if (resolution.constituents.length > 0) {
        const oiResult = await fetchFizOI(resolution.constituents, till, interval)
        if (cancelled) return
        const available = oiResult.data.length > 0
        setConstituentsOIAvailable(available)
        if (available) {
          applyFizOIResult(fizOIConst, oiResult, true)
        }
      } else {
        setConstituentsOIAvailable(false)
      }
    }

    // Докрутка OI вперёд при подгрузке истории (bars ограничивает окно при
    // периодическом обновлении). Оба ряда — в отдельных try/catch.
    async function loadOIForward(till: Date, bars?: number) {
      loadExpirations(futoiOwnSourcesRef.current, till, 'own', bars)
      loadExpirations(futoiConstSourcesRef.current, till, 'const', bars)
      if (futoiOwnSourcesRef.current.length > 0) {
        try {
          const oiResult = await fetchFizOI(futoiOwnSourcesRef.current, till, interval, bars)
          if (!cancelled) {
            applyFizOIResult(fizOIOwn, oiResult, false)
          }
        } catch (error) {
          console.error('Ошибка загрузки OI:', error)
        }
      }
      if (futoiConstSourcesRef.current.length > 0) {
        try {
          const oiResult = await fetchFizOI(futoiConstSourcesRef.current, till, interval, bars)
          if (!cancelled) {
            applyFizOIResult(fizOIConst, oiResult, false)
          }
        } catch (error) {
          console.error('Ошибка загрузки OI акций индекса:', error)
        }
      }
    }

    // Загружаем SQL-метрики для диапазона (отдельные запросы, см. fetchMetric).
    async function loadMetrics(till: Date) {
      for (const m of metrics) {
        try {
          const points = await fetchMetric(ticker, till, interval, m.expression)
          if (cancelled) return
          setMetricValues(m.key, points)
        } catch (error) {
          console.error('Ошибка загрузки метрики:', error)
          if (!cancelled) setDataError(error instanceof Error ? error.message : String(error))
        }
      }
    }

    // Докрутка SQL-метрик вперёд при подгрузке истории (bars ограничивает окно
    // при периодическом обновлении).
    async function loadMetricsForward(till: Date, bars?: number) {
      for (const m of metrics) {
        try {
          const points = await fetchMetric(ticker, till, interval, m.expression, bars)
          if (cancelled) return
          appendMetricValues(m.key, points)
        } catch (error) {
          console.error('Ошибка загрузки метрики:', error)
        }
      }
    }

    // Доля инструмента в обороте всех акций. Считается только для акций
    // (sec_group='stock_shares') и не на 1m: исходные суперсвечи 5-минутные,
    // поэтому минутные таймслоты не совпадут со свечами графика.
    async function loadMarketShares(till: Date, bars?: number) {
      try {
        if (interval === IntervalType.Minute) {
          setStockSharesAvailable(false)
          return
        }
        const group = await secGroupPromise
        if (cancelled) return
        const available = group === 'stock_shares'
        setStockSharesAvailable(available)
        if (!available) return
        const points = await fetchMarketShares(ticker, till, interval, bars)
        if (cancelled) return
        applyMarketShares(points)
      } catch (error) {
        console.error('Ошибка загрузки долей рынка:', error)
      }
    }

    // Таймер периодической подгрузки новых свечей (заводится в subscribeBar).
    let pollTimer: ReturnType<typeof setTimeout> | null = null
    const stopPolling = () => {
      if (pollTimer !== null) {
        clearTimeout(pollTimer)
        pollTimer = null
      }
    }

    chart.current?.setSymbol({ ticker, pricePrecision: 2, volumePrecision: 0 })
    chart.current?.setPeriod(intervalToPeriod(interval))
    chart.current?.setDataLoader({
      getBars: ({ type, timestamp, callback }) => {
        if (type === 'init') {
          fetchLatestTime()
            .then(async latestTime => {
              const candles = await fetchCandles(ticker, latestTime, interval)
              if (cancelled) return
              try {
                await loadOI(latestTime, candles)
              } catch (error) {
                console.error('Ошибка загрузки данных:', error)
              }
              await loadMetrics(latestTime)
              loadMarketShares(latestTime).then(refreshVolumeHighlights)
              if (cancelled) return
              callback(withGaps(candles, interval), { forward: true, backward: false })
              // Отрисовка не должна отклонять промис: иначе .catch ниже вызвал
              // бы callback повторно и завёл вторую цепочку опроса.
              try {
                if (chart.current) {
                  syncPeriodSeparators(chart.current, createdSeparators)
                  syncWeekendHighlights(chart.current, weekendHighlightStateRef.current)
                  syncExpirationMarkers(chart.current, expirationOverlaysRef.current)
                }
                refreshVolumeHighlights()
                refreshLevels()
              } catch (error) {
                console.error('Ошибка отрисовки:', error)
              }
            })
            .catch(error => {
              console.error('Ошибка загрузки данных:', error)
              if (!cancelled) {
                setDataError(error instanceof Error ? error.message : String(error))
                callback([], { forward: false, backward: false })
              }
            })
        } else if (type === 'forward' && timestamp != null) {
          fetchCandles(ticker, new Date(timestamp), interval)
            .then(async candles => {
              if (cancelled) return
              if (candles.length > 0) {
                await loadOIForward(new Date(timestamp))
                await loadMetricsForward(new Date(timestamp))
                loadMarketShares(new Date(timestamp)).then(refreshVolumeHighlights)
              }
              if (cancelled) return
              callback(withGaps(candles, interval, timestamp), { forward: candles.length !== 0, backward: false })
              try {
                if (chart.current) {
                  syncPeriodSeparators(chart.current, createdSeparators)
                  syncWeekendHighlights(chart.current, weekendHighlightStateRef.current)
                  syncExpirationMarkers(chart.current, expirationOverlaysRef.current)
                }
                refreshVolumeHighlights()
                refreshLevels()
              } catch (error) {
                console.error('Ошибка отрисовки:', error)
              }
            })
            .catch(error => {
              console.error('Ошибка загрузки данных:', error)
              if (!cancelled) {
                setDataError(error instanceof Error ? error.message : String(error))
                callback([], { forward: false, backward: false })
              }
            })
        } else {
          callback([], { forward: false, backward: false })
        }
      },
      // KLineChart вызывает subscribeBar сразу после начальной загрузки и
      // unsubscribeBar — при setDataLoader. При смене тикера/интервала эффект
      // пересоздаёт чарт, а при dispose unsubscribeBar не вызывается вовсе —
      // в обоих случаях таймер гасит cleanup эффекта. Пока
      // подписка активна — периодически тянем хвост свечей и доливаем их через
      // updateBar: бар с существующим timestamp заменяет последнюю свечу, с
      // новым — добавляется. Перед доливкой обновляем OI/метрики/доли, иначе
      // индикаторы посчитают новые бары по старым данным.
      subscribeBar: ({ callback: updateBar }) => {
        stopPolling()
        const schedule = () => {
          if (!cancelled) {
            pollTimer = setTimeout(poll, REALTIME_POLL_MS)
          }
        }
        const poll = async () => {
          // В фоновой вкладке не опрашиваем; после возврата следующий тик
          // сам решит, нужна ли полная перезагрузка (см. REALTIME_MAX_APPEND_BARS).
          if (cancelled || document.hidden) {
            schedule()
            return
          }
          let reloaded = false
          try {
            const till = new Date()
            const step = intervalMs(interval)
            const c = chart.current
            // Последняя загруженная реальная свеча — к ней пристраиваем новые,
            // чтобы не потерять разрывы на неторговых днях.
            let anchor: SuperCandle | null = null
            if (c) {
              const existing = c.getDataList() as SuperCandle[]
              for (let i = existing.length - 1; i >= 0; i--) {
                if (!isGapBar(existing[i])) { anchor = existing[i]; break }
              }
            }

            // Опорный момент — не стенные часы, а последняя доступная свеча
            // (её даёт пробный запрос хвоста). Иначе в неторговое время
            // (ночь/выходные/холл) разрыв от anchor до "сейчас" всегда больше
            // порога, и resetData зацикливается без задержки.
            let candles = await fetchCandles(ticker, till, interval, REALTIME_WINDOW_BARS)
            if (cancelled) return
            if (candles.length === 0) return
            const newestTs = candles[candles.length - 1].timestamp
            const spanBars = anchor != null
              ? Math.ceil((newestTs - anchor.timestamp) / step) + 1
              : REALTIME_WINDOW_BARS

            if (anchor != null && spanBars > REALTIME_MAX_APPEND_BARS) {
              // Долгая пауза с реальным пропуском рыночных данных (сон/
              // троттлинг): перезагружаем окно целиком, чтобы догрузить
              // пропущенные свечи и разрывы одним batch-коллбэком.
              c?.resetData()
              reloaded = true
              return
            }

            const bars = Math.max(REALTIME_WINDOW_BARS, spanBars)
            if (spanBars > REALTIME_WINDOW_BARS) {
              candles = await fetchCandles(ticker, till, interval, bars)
              if (cancelled) return
              if (candles.length === 0) return
            }

            await loadOIForward(till, bars)
            await loadMetricsForward(till, bars)
            await loadMarketShares(till, bars)
            if (cancelled) return
            if (c) {
              const seq = anchor != null ? withGaps([anchor, ...candles], interval) : candles
              for (let i = anchor != null ? 1 : 0; i < seq.length; i++) {
                updateBar(seq[i])
              }
              syncPeriodSeparators(c, createdSeparators)
              syncWeekendHighlights(c, weekendHighlightStateRef.current)
              syncExpirationMarkers(c, expirationOverlaysRef.current)
            }
            refreshVolumeHighlights()
            refreshLevels()
          } catch (error) {
            console.error('Ошибка обновления данных:', error)
          } finally {
            if (!reloaded) {
              schedule()
            }
          }
        }
        // Первый тик — с той же задержкой: после resetData это гарантирует
        // backoff и исключает зацикливание, а сразу после init опрос избыточен.
        schedule()
      },
      unsubscribeBar: () => {
        stopPolling()
      },
    })

    return () => {
      cancelled = true
      stopPolling()
      refreshLevelsRef.current = () => {}
      if (chart.current) {
        chart.current.unsubscribeAction('onVisibleRangeChange', resyncVisibleHighlights)
        chart.current.unsubscribeAction('onPaneDrag', onPaneDrag)
        chart.current.unsubscribeAction('onCrosshairChange', onCrosshairChange)
        dispose(chart.current)
        chart.current = null
      }
    }
  }, [ticker, interval, metrics])

  // Включение/выключение подсветки и смена порога доли рынка.
  useEffect(() => {
    highlightVolumeRef.current = highlightVolume
    shareThresholdRef.current = shareThresholdPct / 100
    const c = chart.current
    if (!c) return
    if (highlightVolume) {
      refreshVolumeHighlightsRef.current()
    } else {
      hideVolumeTipRef.current()
      syncPointsOverlay(c, volumeHighlightStateRef.current, 'volumeHighlights', [])
    }
  }, [highlightVolume, shareThresholdPct, ticker, interval])

  // Показ/скрытие меток экспирации на панелях ОИ.
  useEffect(() => {
    expirationsEnabled = showExpirations
    const c = chart.current
    if (!c) return
    syncExpirationMarkers(c, expirationOverlaysRef.current)
  }, [showExpirations, ticker, interval])

  // Синхронизация индикаторов с чартом: для каждого включённого индикатора
  // держим свою панель, для выключенного — убираем панель.
  useEffect(() => {
    const c = chart.current
    if (!c) return
    for (const ind of VOLUME_INDICATORS) {
      const hidden = ind.hiddenOn?.includes(interval) ?? false
      const shouldShow = enabled[ind.id] && isIndicatorOIReady(ind, oiAvailable, constituentsOIAvailable) && !hidden
      const isShown = c.getIndicators({ paneId: ind.paneId }).length > 0
      if (shouldShow && !isShown) {
        c.createIndicator({ name: ind.indicatorName, paneId: ind.paneId })
      } else if (!shouldShow && isShown) {
        c.removeIndicator({ paneId: ind.paneId })
      }
    }
    // Daily Volume Profile — индикатор поверх свечей (на панели candle_pane).
    const vpShouldShow = showVolumeProfile && isVolumeProfileInterval(interval)
    const vpShown = c.getIndicators({ paneId: VOLUME_PROFILE_PANE_ID, name: VOLUME_PROFILE_INDICATOR_NAME }).length > 0
    if (vpShouldShow && !vpShown) {
      c.createIndicator({ name: VOLUME_PROFILE_INDICATOR_NAME, paneId: VOLUME_PROFILE_PANE_ID })
    } else if (!vpShouldShow && vpShown) {
      c.removeIndicator({ paneId: VOLUME_PROFILE_PANE_ID, name: VOLUME_PROFILE_INDICATOR_NAME })
    }
    // Индикаторы по SQL-метрике — одна панель на метрику.
    for (const f of metrics) {
      const isShown = c.getIndicators({ paneId: f.paneId }).length > 0
      if (!isShown) {
        c.createIndicator({ name: f.indicatorName, paneId: f.paneId })
      }
    }
    // Состав панелей изменился — заново раскрашиваем «зебру» и обновляем
    // подписи с названиями индикаторов. Метки экспираций привязаны к панелям
    // ОИ, поэтому их тоже перерисовываем.
    refreshPaneDecorations(c)
    syncExpirationMarkers(c, expirationOverlaysRef.current)
  }, [enabled, oiAvailable, constituentsOIAvailable, ticker, interval, metrics, showVolumeProfile])

  // Синхронизация настроек профиля объёма и принудительная перерисовка чарта
  // (draw-колбэк читает модульную конфигурацию).
  useEffect(() => {
    showVolumeProfileRef.current = showVolumeProfile
    vpAvailableRef.current = vpAvailable
    volumeProfileConfig.rowSize = vpRowSize
    volumeProfileConfig.valueAreaPct = vpValueAreaPct
    volumeProfileConfig.showOnlyPoc = vpOnlyPoc
    volumeProfileConfig.showValueAreaLines = vpValueAreaLines
    volumeProfileConfig.splitBuySell = vpSplitBuySell
    volumeProfileConfig.align = vpAlign
    // Настройки изменились — сбрасываем открытую подсказку, чтобы она не висела
    // со старыми данными до следующего движения мыши.
    hideVpTipRef.current()
    chart.current?.resize()
  }, [showVolumeProfile, vpAvailable, vpRowSize, vpValueAreaPct, vpOnlyPoc, vpValueAreaLines, vpSplitBuySell, vpAlign, ticker, interval])

  // Высота контейнера растёт вместе с числом включённых индикаторов,
  // чтобы основной график не сжимался.
  const visibleIndicatorCount = VOLUME_INDICATORS.filter(
    ind => enabled[ind.id] && isIndicatorOIReady(ind, oiAvailable, constituentsOIAvailable) && !(ind.hiddenOn?.includes(interval) ?? false)
  ).length
  const containerHeight = 480 + visibleIndicatorCount * 100 + metrics.length * 100

  return (
    <Layout title={`${ticker} ${interval}`} style={{ height: containerHeight }}>
      <TickerSelector onSelect={setTicker} />
      <div className="k-line-chart-menu-container">
        <button onClick={_ => setInterval(IntervalType.FiveMinutes)} style={{ backgroundColor: interval === IntervalType.FiveMinutes ? '#4CAF50' : '' }}>5m</button>
        <button onClick={_ => setInterval(IntervalType.Hour)} style={{ backgroundColor: interval === IntervalType.Hour ? '#4CAF50' : '' }}>hour</button>
        <button onClick={_ => setInterval(IntervalType.Day)} style={{ backgroundColor: interval === IntervalType.Day ? '#4CAF50' : '' }}>day</button>
        <button onClick={_ => setInterval(IntervalType.Week)} style={{ backgroundColor: interval === IntervalType.Week ? '#4CAF50' : '' }}>week</button>
        <button onClick={_ => setInterval(IntervalType.Month)} style={{ backgroundColor: interval === IntervalType.Month ? '#4CAF50' : '' }}>month</button>

        <label
          style={{ marginLeft: 12, display: 'inline-flex', alignItems: 'center', cursor: 'pointer' }}
          title="Подсвечивать свечи с долей ≥ порога от оборота всех акций ИЛИ с оборотом (₽) выше mean+2σ своей истории за то же время суток"
        >
          <input
            type="checkbox"
            checked={highlightVolume}
            onChange={_ => setHighlightVolume(v => !v)}
          />
          <span style={{ paddingLeft: 4 }}>Подсветка объёма</span>
        </label>
        <label
          style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', cursor: 'pointer' }}
          title="Вертикальные метки дат экспирации фьючерсов на панелях ОИ: в эти дни позиции ближней серии перетекают в следующую и ОИ меняется скачком"
        >
          <input
            type="checkbox"
            checked={showExpirations}
            onChange={_ => setShowExpirations(v => !v)}
          />
          <span style={{ paddingLeft: 4 }}>Экспирации</span>
        </label>
        <label
          style={{
            marginLeft: 8,
            display: 'inline-flex',
            alignItems: 'center',
            cursor: stockSharesAvailable ? 'pointer' : 'not-allowed',
            opacity: stockSharesAvailable ? 1 : 0.5,
          }}
          title={
            stockSharesAvailable
              ? "Порог доли рынка: свеча подсвечивается, если оборот инструмента ≥ X% оборота всех акций"
              : "Доля рынка считается только для акций"
          }
        >
          <span style={{ paddingRight: 4 }}>доля рынка ≥</span>
          <input
            type="number"
            min={1}
            max={100}
            step={1}
            value={shareThresholdText}
            disabled={!stockSharesAvailable}
            onChange={e => {
              const text = e.target.value
              setShareThresholdText(text)
              if (text.trim() === '') return
              const n = Number(text)
              if (!Number.isFinite(n)) return
              setShareThresholdPct(Math.min(100, Math.max(1, Math.round(n))))
            }}
            onBlur={() => setShareThresholdText(String(shareThresholdPct))}
            style={{ width: 56, height: 24 }}
          />
          <span style={{ paddingLeft: 4 }}>%</span>
        </label>

        <span style={{ paddingLeft: 12, paddingRight: 6 }}>Индикаторы:</span>
        {VOLUME_INDICATORS.map(ind => {
          const oiDisabled = ind.requiresOI && !isIndicatorOIReady(ind, oiAvailable, constituentsOIAvailable)
          const hidden = ind.hiddenOn?.includes(interval) ?? false
          const disabled = oiDisabled || hidden
          return (
            <label
              key={ind.id}
              style={{
                marginRight: 12,
                display: 'inline-flex',
                alignItems: 'center',
                cursor: disabled ? 'not-allowed' : 'pointer',
                opacity: disabled ? 0.5 : 1,
              }}
              title={
                oiDisabled
                  ? (ind.oiKind === 'constituents' ? "Нет данных по ОИ акций индекса" : "Нет данных по открытому интересу")
                  : (hidden ? "Индикатор недоступен на этом интервале" : ind.label)
              }
            >
              <input
                type="checkbox"
                checked={enabled[ind.id]}
                disabled={disabled}
                onChange={_ => toggleIndicator(ind.id)}
              />
              <span style={{ paddingLeft: 4 }}>{ind.label}</span>
            </label>
          )
        })}
      </div>
      <div className="k-line-chart-menu-container" style={{ flexWrap: 'wrap', gap: 4 }}>
        <label
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            cursor: vpAvailable ? 'pointer' : 'not-allowed',
            opacity: vpAvailable ? 1 : 0.5,
            marginRight: 8,
          }}
          title={vpAvailable ? "Профиль объёма за день (POC / Value Area) поверх свечей" : "Профиль объёма доступен только на внутридневных интервалах (1m/5m/hour)"}
        >
          <input
            type="checkbox"
            checked={showVolumeProfile}
            disabled={!vpAvailable}
            onChange={_ => setShowVolumeProfile(v => !v)}
          />
          <span style={{ paddingLeft: 4 }}>Профиль объёма</span>
        </label>
        {vpAvailable && showVolumeProfile && (
          <>
            <select
              value={String(vpRowSize)}
              onChange={e => setVpRowSize(e.target.value === 'auto' ? 'auto' : Number(e.target.value) as 1 | 2 | 5 | 10)}
              title="Шаг цены (Row Size): 'АВТО' подбирает шаг под масштаб, число — множитель тика"
              style={{ height: 24, marginRight: 8 }}
            >
              <option value="auto">Row: авто</option>
              <option value="1">Row: 1 tick</option>
              <option value="2">Row: 2 ticks</option>
              <option value="5">Row: 5 ticks</option>
              <option value="10">Row: 10 ticks</option>
            </select>
            <label style={{ display: 'inline-flex', alignItems: 'center', marginRight: 8, cursor: 'pointer' }} title="Доля дневного объёма, попадающая в зону стоимости (Value Area)">
              <input
                type="checkbox"
                checked={vpOnlyPoc}
                onChange={_ => setVpOnlyPoc(v => !v)}
              />
              <span style={{ paddingLeft: 4 }}>только POC</span>
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', marginRight: 8, cursor: 'pointer' }} title="Показывать границы зоны стоимости VAH/VAL">
              <input
                type="checkbox"
                checked={vpValueAreaLines}
                onChange={_ => setVpValueAreaLines(v => !v)}
              />
              <span style={{ paddingLeft: 4 }}>VA-линии</span>
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', marginRight: 8, cursor: 'pointer' }} title="Разделять объём в баре на покупки (зелёный) и продажи (красный)">
              <input
                type="checkbox"
                checked={vpSplitBuySell}
                onChange={_ => setVpSplitBuySell(v => !v)}
              />
              <span style={{ paddingLeft: 4 }}>Buy/Sell</span>
            </label>
            <select
              value={vpAlign}
              onChange={e => setVpAlign(e.target.value as VpAlign)}
              title="Выравнивание профиля: по левому или правому краю дневной сессии"
              style={{ height: 24, marginRight: 8 }}
            >
              <option value="left">Слева</option>
              <option value="right">Справа</option>
            </select>
            <label style={{ display: 'inline-flex', alignItems: 'center', cursor: 'pointer' }} title="VA %">
              <span style={{ paddingRight: 4 }}>VA</span>
              <input
                type="number"
                min={1}
                max={100}
                step={1}
                value={vpValueAreaText}
                onChange={e => {
                  const text = e.target.value
                  setVpValueAreaText(text)
                  if (text.trim() === '') return
                  const n = Number(text)
                  if (!Number.isFinite(n)) return
                  setVpValueAreaPct(Math.min(100, Math.max(1, Math.round(n))))
                }}
                onBlur={() => setVpValueAreaText(String(vpValueAreaPct))}
                style={{ width: 52, height: 24 }}
              />
              <span style={{ paddingLeft: 4 }}>%</span>
            </label>
          </>
        )}
      </div>
      <div className="k-line-chart-menu-container">
        <button
          onClick={_ => setLevelDrawMode(v => !v)}
          style={{ backgroundColor: levelDrawMode ? '#FFB300' : '' }}
          title="Нарисовать горизонтальный уровень: клик по графику задаёт цену и дату старта"
        >
          ＋ Уровень
        </button>
        <span style={{ paddingLeft: 6 }}>
          {levelDrawMode
            ? 'Кликните по графику, чтобы поставить уровень в этой точке'
            : 'ПКМ по бару профиля объёма — зафиксировать POC/VAH/VAL'}
        </span>
      </div>
      <LevelsManager
        levels={levels}
        statuses={levelStatuses}
        config={levelsConfig}
        precision={2}
        open={levelsOpen}
        onToggleOpen={() => setLevelsOpen(v => !v)}
        onToggleVisible={toggleLevelVisible}
        onDelete={removeLevel}
        onCycleColor={cycleLevelColor}
        onConfigChange={updateLevelsConfig}
        onClear={clearLevels}
      />
      <div className="k-line-chart-menu-container">
        <span style={{ paddingRight: 6 }}>SQL-метрика:</span>
        <input
          type="text"
          value={metricInput}
          placeholder="sum(val_b) - sum(val_s)"
          onChange={e => setMetricInput(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') addMetric() }}
          title={`Агрегатное выражение над сырыми колонками таблицы ${superTable ?? 'super_*'}. Группировка по timeslot, поэтому нужен агрегат (sum/argMax/...). Примеры: sum(vol_b)-sum(vol_s), argMax(pr_close,time)-argMax(pr_open,time)`}
          style={{ height: 24, padding: '0 6px', marginRight: 8, width: 260 }}
        />
        <button onClick={addMetric}>Добавить</button>
        {superTable != null && <span style={{ paddingLeft: 8 }}>{superTable}</span>}
      </div>
      {dataError != null && (
        <div className="k-line-chart-menu-container" style={{ color: '#EF5350' }}>
          {dataError}
        </div>
      )}
      {metrics.length > 0 && (
        <div className="k-line-chart-menu-container">
          <span style={{ paddingRight: 6 }}>Свои метрики:</span>
          {metrics.map(f => (
            <span key={f.id} style={{ marginRight: 8, display: 'inline-flex', alignItems: 'center' }}>
              <span>{f.expression}</span>
              <button
                onClick={_ => removeMetric(f.id)}
                style={{ backgroundColor: '#EF5350', marginLeft: 4 }}>
                ✕
              </button>
            </span>
          ))}
        </div>
      )}
      <div
        ref={wrapperRef}
        className="k-line-chart-wrapper"
        onContextMenu={handleWrapperContextMenu}
        onClick={handleWrapperClick}
        onMouseLeave={() => {
          hideVolumeTipRef.current()
          hideVpTipRef.current()
        }}
        onMouseMove={e => {
          // На осях/разделителях klinecharts сбрасывает кроссхейр без колбэка,
          // поэтому прячем подсказку, как только курсор ушёл с области свечей.
          if (volumeTipKeyRef.current === null && vpTipKeyRef.current === null) return
          const mainDom = chart.current?.getDom('candle_pane', 'main')
          if (mainDom == null || !mainDom.contains(e.target as Node)) {
            hideVolumeTipRef.current()
            hideVpTipRef.current()
          }
        }}
      >
        <div id="real-time-k-line" className="k-line-chart" />
        {volumeTip != null && (
          <div ref={volumeTipElRef} className="volume-highlight-tip">
            <div className="volume-highlight-tip-title">Подсвечено</div>
            {volumeTip.length === 0
              ? <div>—</div>
              : volumeTip.map((line, i) => <div key={i}>{line}</div>)}
          </div>
        )}
        {vpTip != null && (
          <div ref={vpTipElRef} className="volume-highlight-tip">
            <div className="volume-highlight-tip-title">{vpTip.title}</div>
            {vpTip.lines.map((line, i) => <div key={i}>{line}</div>)}
          </div>
        )}
        {levelMenu != null && (
          <div
            className="level-quick-menu"
            style={{ left: levelMenu.x, top: levelMenu.y }}
            onMouseDown={e => e.stopPropagation()}
          >
            {LEVEL_PALETTE.map(color => (
              <button
                key={color}
                className="level-quick-color"
                style={{ backgroundColor: color }}
                title="Сменить цвет уровня"
                onClick={() => {
                  const id = levelMenu.id
                  setLevelMenu(null)
                  changeLevelColor(id, color)
                }}
              />
            ))}
            <button
              className="level-quick-delete"
              title="Удалить уровень"
              onClick={() => removeLevel(levelMenu.id)}
            >
              🗑
            </button>
          </div>
        )}
      </div>
    </Layout>
  )
}

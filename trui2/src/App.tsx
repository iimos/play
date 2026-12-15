import React, { useEffect, useState } from 'react'
import ChartType from './chart/ChartType'
import Screener from './screener/Screener'
import { IntervalType } from './data/index'
import type { ScreenerPeriod } from './data/index'

import './app.css'

type Section = 'chart' | 'screener'

// Период скринера -> интервал графика, на котором сводка читается естественно.
// Явная карта, а не `interval: period`: значения периодов и интервалов совпадают
// случайно, и при изменении любого из них связка молча сломалась бы (readQuery
// отбрасывает неизвестный интервал и график открывается на hour).
const PERIOD_TO_INTERVAL: Record<ScreenerPeriod, string> = {
  day: IntervalType.Day,
  week: IntervalType.Week,
  month: IntervalType.Month,
}

const SECTIONS: { key: Section; label: string; title: string }[] = [
  { key: 'chart', label: 'График', title: 'Свечной график с индикаторами и метриками' },
  { key: 'screener', label: 'Скринер акций', title: 'Таблица акций рынка MOEX с метриками за период' },
]

// Раздел хранится в URL (?view=...), чтобы ссылку можно было сохранить и
// перезагрузить страницу без потери контекста. График дополнительно держит в
// query свои ticker/interval (см. ChartType).
function readSection(): Section {
  return new URLSearchParams(window.location.search).get('view') === 'screener'
    ? 'screener'
    : 'chart'
}

function writeUrl(updates: Record<string, string>, remove: string[] = []) {
  const params = new URLSearchParams(window.location.search)
  for (const key of remove) params.delete(key)
  for (const [key, value] of Object.entries(updates)) params.set(key, value)
  const qs = params.toString()
  window.history.replaceState(null, '', `${window.location.pathname}${qs ? '?' + qs : ''}`)
}

function App() {
  const [section, setSection] = useState<Section>(readSection)

  // Навигация «назад/вперёд» браузера: replaceState её не порождает, но прямые
  // переходы по ссылкам с другим ?view= — да.
  useEffect(() => {
    const onPopState = () => setSection(readSection())
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  function go(next: Section) {
    if (next === 'chart') {
      // Без явного тикера график откроется на последнем выбранном (из URL).
      writeUrl({ view: 'chart' })
    } else {
      writeUrl({ view: 'screener' })
    }
    setSection(next)
  }

  function openTicker(ticker: string, period: ScreenerPeriod) {
    writeUrl({ view: 'chart', ticker, interval: PERIOD_TO_INTERVAL[period] })
    setSection('chart')
  }

  return (
    <div className="app-shell">
      <nav className="app-nav">
        <span className="app-nav-brand">trui</span>
        {SECTIONS.map(s => (
          <button
            key={s.key}
            className={`app-nav-tab${section === s.key ? ' active' : ''}`}
            onClick={() => go(s.key)}
            title={s.title}
          >
            {s.label}
          </button>
        ))}
      </nav>
      <div className="app">
        {section === 'chart' ? <ChartType /> : <Screener onOpenTicker={openTicker} />}
      </div>
    </div>
  )
}

export default App

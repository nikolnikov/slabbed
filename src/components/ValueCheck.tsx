import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ApiError, api } from '../api'
import { SearchIcon, SparkleIcon } from '../icons'
import type { CardValue, PhotoValue, ValueCard, ValueGroup, ValueMatch, ValueParallel } from '../types'
import { blobToDataUrl } from '../utils'
import { PhotoCropper } from './PhotoCropper'
import type { CropShape } from './PhotoCropper'
import { PhotoInput } from './PhotoInput'
import { Spinner } from './Spinner'

const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
const formatMoney = (value: number | null) => (value === null ? '—' : money.format(value))

const formatDate = (date: string | null) =>
  date ? new Date(date).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : ''

const cardTitle = (card: ValueCard) =>
  [card.year, card.manufacturer, card.releaseName, card.name, card.number && `#${card.number}`].filter(Boolean).join(' ')

// A set name worth showing beside the release (CardSight calls the main set "Base Set" or "Base").
const setLabel = (card: ValueCard) => (card.setName && !/^base( set)?$/i.test(card.setName) ? card.setName : null)

type GroupKey = 'raw' | `${string} ${string}`

// The rows shown, in order; other graders and grades are left out for now.
const SHOWN_ROWS: { key: GroupKey; label: string; grader?: string; grade?: number }[] = [
  { key: 'raw', label: 'Raw' },
  ...[10, 9, 8, 7, 6, 5].map((grade) => ({ key: `PSA ${grade}` as GroupKey, label: `PSA ${grade}`, grader: 'PSA', grade })),
]

const NO_SALES: ValueGroup = { estimate: null, estimateFrom: 0, soldCount: 0, lowestAsk: null, sales: [] }

const groupKey = (group: { grader: string; grade: string }): GroupKey => `${group.grader} ${group.grade}`

export function ValueCheck() {
  const [photo, setPhoto] = useState<PhotoValue>(null)
  const [cropping, setCropping] = useState<Blob | null>(null)
  const [cropShape, setCropShape] = useState<CropShape>('slab')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Searching CardSight's catalog by name, when a photo can't be matched (or instead of one).
  const [search, setSearch] = useState<{
    query: string
    /** null until searched; the query they answer, so typing doesn't show stale results as current. */
    results: { query: string; cards: ValueCard[] } | null
    loading: boolean
    /** True while the AI reads the photo for a query to start from. */
    reading: boolean
    error: string | null
    /** A slab's grade read off the photo, kept for the card picked from the results. */
    grading: ValueMatch['grading']
  } | null>(null)

  // The latest search state, for the photo read that finishes after the user may have typed.
  const searchRef = useRef(search)
  useEffect(() => {
    searchRef.current = search
  })

  const [match, setMatch] = useState<ValueMatch | null>(null)
  // The card being priced: the match, or an alternative picked instead.
  const [card, setCard] = useState<ValueCard | null>(null)
  const [parallel, setParallel] = useState<string | null>(null)
  // Parallels of the other possible cards, loaded when one is picked instead of the match.
  const [altParallels, setAltParallels] = useState<Record<string, ValueParallel[]>>({})
  // Sales for one card + parallel. Kept with the request they answer, so switching card or
  // parallel shows loading again instead of the previous card's sales.
  const [loaded, setLoaded] = useState<{ request: string; value?: CardValue; error?: string } | null>(null)
  const [view, setView] = useState<'value' | 'sales'>('value')
  // Which row's recent sales are listed, chosen for one request; null starts on the default row.
  const [picked, setPicked] = useState<{ request: string; key: GroupKey } | null>(null)

  const cardId = card?.id ?? null
  const request = cardId ? `${cardId}:${parallel ?? 'base'}` : null
  useEffect(() => {
    if (!cardId || !request) return
    let stale = false
    api.cardValue(cardId, parallel).then(
      (value) => !stale && setLoaded({ request, value }),
      (err: unknown) => !stale && setLoaded({ request, error: err instanceof ApiError ? err.message : "Couldn't load sales" })
    )
    return () => {
      stale = true
    }
  }, [cardId, parallel, request])

  const current = loaded?.request === request ? loaded : null
  const value = current?.value ?? null
  const valueError = current?.error ?? null

  // Starts on the row matching the slab in the photo, if it has sales; otherwise raw.
  const slabRow = (() => {
    const grading = match?.grading
    if (!value || !grading?.grade) return undefined
    return value.graded.find(
      (g) => g.grader.toUpperCase() === grading.company.toUpperCase() && parseFloat(g.grade) === parseFloat(grading.grade!)
    )
  })()
  const slabKey = slabRow && SHOWN_ROWS.some((row) => row.key === groupKey(slabRow)) ? groupKey(slabRow) : 'raw'
  const selected: GroupKey = picked?.request === request ? picked.key : slabKey
  const setSelected = (key: GroupKey) => request && setPicked({ request, key })

  const identify = async () => {
    if (photo?.kind !== 'new') return
    setError(null)
    setBusy(true)
    try {
      const result = await api.identifyForValue(photo.blob)
      setMatch(result)
      setCard(result.card)
      setParallel(result.parallel)
      setAltParallels({})
    } catch (err) {
      // Not recognized: search for it instead. A slab's label text (from CardSight) is searched right
      // away, while the app's AI reads the card for a fuller search (CardSight's label read can drop
      // the card number or keep PSA's abbreviations, like "ARCH.RESV.").
      if (err instanceof ApiError && err.status === 404) {
        const query = typeof err.data.query === 'string' ? err.data.query : ''
        const grading = (err.data.grading as ValueMatch['grading'] | undefined) ?? null
        setError(err.message)
        setSearch({ query, results: null, loading: false, reading: true, error: null, grading })
        if (query) void runSearch(query, grading, true)
        void suggestFromPhoto(photo.blob, grading)
      } else {
        setError(err instanceof ApiError ? err.message : "Couldn't identify the card")
      }
    } finally {
      setBusy(false)
    }
  }

  // Reads the player, set, year and number off the photo (slow: often 10s or more) and searches for
  // them, unless something was typed in the meantime.
  const suggestFromPhoto = async (photoBlob: Blob, grading: ValueMatch['grading']) => {
    const read = await blobToDataUrl(photoBlob)
      .then((url) => api.identifyCard([url]))
      .then(({ card }) => (card.player ? [card.year, card.brand, card.player, card.cardNumber].filter(Boolean).join(' ') : ''))
      .catch(() => '')
    const doneReading = () => setSearch((prev) => prev && { ...prev, reading: false })
    const now = searchRef.current
    // Gone (they went back) or typed in: leave it alone.
    if (!now?.reading) return
    if (!read || read.toLowerCase() === now.query.toLowerCase()) return doneReading()
    try {
      const { cards } = await api.searchValueCards(read)
      if (!searchRef.current?.reading) return
      // Nothing found: keep the label search's results if it found any; otherwise show what the AI
      // read, which is easier to edit than PSA's abbreviated label.
      if (cards.length === 0 && searchRef.current.results?.cards.length) return doneReading()
      setSearch((prev) => prev && { ...prev, query: read, results: { query: read, cards }, loading: false, reading: false, error: null, grading })
    } catch {
      doneReading()
    }
  }

  // `keepReading` lets a slab label's search run while the AI is still reading the photo.
  const runSearch = async (query: string, grading: ValueMatch['grading'], keepReading = false) => {
    setSearch((prev) => ({ query, results: null, loading: true, reading: keepReading && !!prev?.reading, error: null, grading }))
    try {
      const { cards } = await api.searchValueCards(query)
      // Only if this is still the search shown (the AI's search may have replaced it).
      setSearch((prev) => (prev && prev.query === query ? { ...prev, results: { query, cards }, loading: false } : prev))
    } catch (err) {
      setSearch((prev) =>
        prev && prev.query === query
          ? { ...prev, loading: false, error: err instanceof ApiError ? err.message : "Couldn't search" }
          : prev
      )
    }
  }

  const submitSearch = (event: FormEvent) => {
    event.preventDefault()
    if (search && search.query.trim().length >= 2) void runSearch(search.query.trim(), search.grading)
  }

  // A card picked from the search results is priced like a photo match, with its parallels to pick from.
  const pickResult = async (picked: ValueCard) => {
    const grading = search?.grading ?? null
    setBusy(true)
    const parallels = await api.cardParallels(picked.id).then(
      (result) => result.parallels,
      () => [] as ValueParallel[]
    )
    // A result that is one parallel of the card starts on that parallel.
    const pickedParallel = picked.parallelName
      ? (parallels.find((p) => p.name.toLowerCase() === picked.parallelName!.toLowerCase())?.id ?? null)
      : null
    // A parallel result's numbering is the parallel's, which the parallel picker shows instead.
    const card = { ...picked, parallelName: null, numberedTo: picked.parallelName ? null : picked.numberedTo }
    setMatch({ confidence: 'High', matchedLabel: false, card, parallels, parallel: pickedParallel, alternatives: [], grading })
    setCard(card)
    setParallel(pickedParallel)
    setAltParallels({})
    setSearch(null)
    setError(null)
    setBusy(false)
  }

  const startOver = () => {
    setMatch(null)
    setCard(null)
    setLoaded(null)
    setView('value')
    setPhoto(null)
    setError(null)
    setSearch(null)
  }

  if (busy) {
    return (
      <section className="add-card add-card--busy">
        <div className="add-card__header">
          <h1 className="page-title">Card value</h1>
        </div>
        <div className="add-card__busy">
          <Spinner label="Identifying card…" />
          <p>Identifying card…</p>
        </div>
      </section>
    )
  }

  if (search && (!match || !card)) {
    return (
      <section className="add-card value-check">
        <h1 className="page-title">Card value</h1>
        {error && <p className="notice">{error}</p>}
        <form className="value-check__search" onSubmit={submitSearch}>
          <label className="field">
            <span className="field__label">Search for the card</span>
            <input
              className="field__input"
              type="search"
              placeholder={search.reading ? 'Reading the card…' : 'e.g. 2016 Donruss Randall Cunningham'}
              value={search.query}
              onChange={(event) => setSearch({ ...search, query: event.target.value, reading: false })}
              autoFocus={!search.query}
            />
          </label>
          <button type="submit" className="button button--primary" disabled={search.query.trim().length < 2 || search.loading}>
            <SearchIcon /> Search
          </button>
        </form>
        <p className="muted value-check__search-hint">
          {search.reading
            ? search.query
              ? 'Reading the label for a closer match…'
              : 'Reading the card to fill this in…'
            : 'Player plus the year, set or card number works best.'}
        </p>

        {search.loading && <Spinner label="Searching…" />}
        {search.error && <p className="notice notice--error" role="alert">{search.error}</p>}
        {!search.loading && search.results && search.results.cards.length === 0 && (
          <p className="muted">No cards found for "{search.results.query}". Try fewer words, or add the year or set.</p>
        )}
        {!search.loading && search.results && search.results.cards.length > 0 && (
          <ul className="value-check__results">
            {search.results.cards.map((result) => (
              <li key={`${result.id}:${result.parallelName ?? ''}`}>
                <button type="button" className="value-check__result" onClick={() => pickResult(result)}>
                  <span className="value-check__result-title">{cardTitle(result)}</span>
                  {(setLabel(result) || result.parallelName) && (
                    <span className="muted">
                      {[
                        setLabel(result),
                        result.parallelName && `${result.parallelName}${result.numberedTo ? ` /${result.numberedTo}` : ''}`,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}

        <div className="card-form__actions">
          <button type="button" className="button button--ghost" onClick={startOver}>
            Back
          </button>
        </div>
      </section>
    )
  }

  if (!match || !card) {
    return (
      <section className="add-card">
        <h1 className="page-title">Card value</h1>
        {error && <p className="notice notice--error" role="alert">{error}</p>}
        <div className="ai-identify">
          <p className="muted">
            Take or upload a photo of the card's front to see what it's selling for, raw and graded. For slabs, keep the
            label in the photo so the grade is read too.
          </p>
          <div className="card-form__photos value-check__photo">
            <PhotoInput label="Card" value={photo} onChange={setPhoto} onOriginal={setCropping} />
          </div>
          <div className="card-form__actions">
            <button
              type="button"
              className="button button--ghost"
              onClick={() => setSearch({ query: '', results: null, loading: false, reading: false, error: null, grading: null })}
            >
              <SearchIcon /> Search by name
            </button>
            <button type="button" className="button button--primary" disabled={!photo} onClick={identify}>
              <SparkleIcon /> Check value
            </button>
          </div>
        </div>
        {cropping && (
          <PhotoCropper
            label="card"
            photo={cropping}
            shape={cropShape}
            onShapeChange={setCropShape}
            onDone={(blob) => {
              setPhoto({ kind: 'new', blob, src: URL.createObjectURL(blob) })
              setCropping(null)
            }}
            onCancel={() => setCropping(null)}
          />
        )}
      </section>
    )
  }

  const isOriginal = card.id === match.card.id
  const parallels = isOriginal ? match.parallels : (altParallels[card.id] ?? [])

  const pickCard = (next: ValueCard) => {
    setCard(next)
    setParallel(next.id === match.card.id ? match.parallel : null)
    if (next.id === match.card.id || altParallels[next.id]) return
    api.cardParallels(next.id).then(
      ({ parallels }) => setAltParallels((loaded) => ({ ...loaded, [next.id]: parallels })),
      // Without its parallels the card can still be priced as the base card.
      (err: unknown) => console.warn("Couldn't load parallels", err)
    )
  }
  const alternatives = [match.card, ...match.alternatives].filter((c) => c.id !== card.id)
  const groups: { key: GroupKey; label: string; group: ValueGroup }[] = value
    ? SHOWN_ROWS.map(({ key, label, grader, grade }) => ({
        key,
        label,
        group:
          key === 'raw'
            ? value.raw
            : (value.graded.find((g) => g.grader.toUpperCase() === grader && parseFloat(g.grade) === grade) ?? NO_SALES),
      }))
    : []
  const shown = groups.find((g) => g.key === selected) ?? groups[0]

  return (
    <section className="add-card value-check">
      <h1 className="page-title">Card value</h1>

      <div className="value-check__card">
        {photo && <img className="value-check__thumb" src={photo.src} alt="" />}
        <div className="value-check__identity">
          <h2 className="value-check__title">{cardTitle(card)}</h2>
          {setLabel(card) && <p className="muted">{setLabel(card)}</p>}
          <p className="value-check__tags">
            {card.numberedTo && <span className="value-check__tag">/{card.numberedTo}</span>}
            {card.attributes.map((attribute) => (
              <span key={attribute} className="value-check__tag">
                {attribute}
              </span>
            ))}
            {match.grading && (
              <span className="value-check__tag value-check__tag--grade">
                {[match.grading.company, match.grading.grade, match.grading.condition].filter(Boolean).join(' ')}
                {match.grading.certNumber && ` · Cert #${match.grading.certNumber}`}
              </span>
            )}
          </p>
          {isOriginal && match.matchedLabel && <p className="muted">Matched to the slab label.</p>}
          {isOriginal && !match.matchedLabel && match.confidence !== 'High' && (
            <p className="muted">{match.confidence} confidence match. Check it's the right card.</p>
          )}
        </div>
      </div>

      {parallels.length > 0 && (
        <label className="field value-check__parallel">
          <span className="field__label">Parallel</span>
          <select className="field__input" value={parallel ?? ''} onChange={(event) => setParallel(event.target.value || null)}>
            <option value="">Base card</option>
            {parallels.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {p.numberedTo ? ` /${p.numberedTo}` : ''}
                {p.confidence ? ` (${p.confidence.toLowerCase()} match)` : ''}
              </option>
            ))}
          </select>
        </label>
      )}

      {valueError && <p className="notice notice--error" role="alert">{valueError}</p>}
      {!value && !valueError && <Spinner label="Loading sales…" />}

      {value && shown && (
        <>
          <div className="segmented value-check__tabs" role="tablist" aria-label="Card value">
            {(
              [
                ['value', 'Card value'],
                ['sales', 'Sales'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={view === key}
                className={`segmented__option${view === key ? ' segmented__option--active' : ''}`}
                onClick={() => setView(key)}
              >
                {label}
              </button>
            ))}
          </div>

          {view === 'value' ? (
            <>
              <div className="value-check__estimate">
                <span className="value-check__estimate-label">Estimated value · {shown.label}</span>
                <span className="value-check__estimate-price">{formatMoney(shown.group.estimate)}</span>
                <span className="muted">
                  {shown.group.estimate === null
                    ? 'No recent sales'
                    : `Median of the last ${shown.group.estimateFrom} sale${shown.group.estimateFrom === 1 ? '' : 's'}`}
                  {shown.group.lowestAsk !== null && ` · Lowest Buy It Now ask ${formatMoney(shown.group.lowestAsk)}`}
                </span>
              </div>

              <table className="value-check__table">
                <thead>
                  <tr>
                    <th scope="col">Condition</th>
                    <th scope="col">Est. value</th>
                    <th scope="col">Sales</th>
                  </tr>
                </thead>
                <tbody>
                  {groups.map(({ key, label, group }) => (
                    <tr
                      key={key}
                      className={key === shown.key ? 'value-check__row--selected' : undefined}
                      onClick={() => setSelected(key)}
                    >
                      <th scope="row">
                        <button type="button" className="value-check__row-button" aria-pressed={key === shown.key}>
                          {label}
                        </button>
                      </th>
                      <td>{formatMoney(group.estimate)}</td>
                      <td>{group.soldCount}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : (
            <>
              <label className="field value-check__parallel">
                <span className="field__label">Condition</span>
                <select
                  className="field__input"
                  value={shown.key}
                  onChange={(event) => setSelected(event.target.value as GroupKey)}
                >
                  {groups.map(({ key, label, group }) => (
                    <option key={key} value={key}>
                      {label} ({group.soldCount} sale{group.soldCount === 1 ? '' : 's'})
                    </option>
                  ))}
                </select>
              </label>

              {shown.group.sales.length === 0 ? (
                <p className="muted">No recent {shown.key === 'raw' ? 'raw' : shown.label} sales.</p>
              ) : (
                <ul className="value-check__sales">
                  {shown.group.sales.map((sale, index) => (
                    <li key={`${sale.url ?? sale.title}-${index}`} className="value-check__sale">
                      <span className="value-check__sale-price">{money.format(sale.price)}</span>
                      <span className="value-check__sale-title">
                        {sale.url ? (
                          <a href={sale.url} target="_blank" rel="noopener noreferrer">
                            {sale.title ?? 'View listing'}
                          </a>
                        ) : (
                          (sale.title ?? 'Sale')
                        )}
                      </span>
                      <span className="muted value-check__sale-meta">
                        {formatDate(sale.date)} · {sale.source}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </>
      )}

      {alternatives.length > 0 && (
        <details className="value-check__alternatives">
          <summary>Not the right card?</summary>
          <ul>
            {alternatives.map((alt) => (
              <li key={alt.id}>
                <button
                  type="button"
                  className="button button--ghost"
                  onClick={() => pickCard(alt)}
                >
                  {cardTitle(alt)}
                  {setLabel(alt) && ` (${setLabel(alt)})`}
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}

      {value && (
        <p className="muted value-check__source">
          Sales data from CardSight AI{value.since && `, ${formatDate(value.since)} to today`}.
        </p>
      )}

      <div className="card-form__actions">
        <button type="button" className="button button--primary" onClick={startOver}>
          Check another card
        </button>
      </div>
    </section>
  )
}

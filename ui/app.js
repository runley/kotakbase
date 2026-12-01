import * as ext from './extensions.js'
import * as player from './player.js'
import { parseRelease, releaseTags, audioLanguages, subLanguages, rankByLanguage, pickAuto, forThisEntry, otherEntryWords, unplayableAudio, entryNumbers, withTvdbNumbers } from './release.js'
import { LANGS, SIGNS } from './lang.js'
import { fromMal, malAnime } from './mal.js'
import { createSync } from './anilist-sync.js'
import { openRoom, parseCode, formatCode, inviteLink, newCode, validPin } from './room.js'
import { t, setLanguage, pickLanguage, language, LANGUAGES } from './i18n.js'
import { STATS_QUERY, SAMPLE, sampleHistory, crowd, habits } from './stats.js'
import { rank, diverse, taste } from './recommend.js'
import { pickSeries, chapterRows, titlesOf } from './manga.js'
import { openReader } from './reader.js'

const DISCORD = false // off for now, see createDiscord in main.js


const $app = document.getElementById('app')
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
// parsed once, then kept in memory: progress() etc. are read per card, many times a render
// (callers that change a loaded object save it right after, so the copy here stays the saved one)
const stored = new Map()
const load = (key, def) => {
  if (!stored.has(key)) { try { stored.set(key, JSON.parse(localStorage.getItem(key))) } catch { stored.set(key, null) } }
  return stored.get(key) ?? def
}
let sync = null // AniList sync (anilist-sync.js): queues what changed, only while signed in
let mangaSync = null // the same for the manga list
// Manga mode (the logo box switches it): the same pages on AniList's manga, with its own list, progress, ratings and
// history under "manga:" keys. The player, Watch Together, Schedule and Stats stay anime-only.
let manga = load('mode', 'anime') === 'manga'
const K = (key, mg = manga) => mg ? 'manga:' + key : key
const save = (key, val) => {
  localStorage.setItem(key, JSON.stringify(val))
  stored.set(key, val)
  if (key === 'progress' || key === 'list' || key === 'scores') sync?.changed()
  if (key === 'manga:progress' || key === 'manga:list' || key === 'manga:scores') mangaSync?.changed()
}
const unstore = key => { localStorage.removeItem(key); stored.delete(key) }
// 1.0.1 and older rated 1-5 stars (also after importing an old backup): now a 1-100 score. A star rating that came
// from AniList keeps AniList's exact score (a 75 stays 75, not 80), so the change sends nothing.
if (localStorage.getItem('ratings') !== null) {
  const synced = load('anilistBase', null)?.entries ?? {}
  const fromStars = (id, n) => { const s = synced[id]?.score; return s && Math.min(5, Math.max(1, Math.round(s / 20))) === n ? s : n * 20 }
  save('scores', { ...Object.fromEntries(Object.entries(load('ratings', {})).map(([id, n]) => [id, fromStars(id, n)])), ...load('scores', {}) })
  unstore('ratings')
}
// A brand-new install: every start saves the extension list (once extensions.js has booted them, after this runs),
// so a profile without one has never run Kotakbase. Updated installs always have it.
const firstLaunch = localStorage.getItem('extensions') === null
// the app's language: Settings → Language, else the system's (when Kotakbase has it), else English
await setLanguage(pickLanguage(load('language', null), navigator.languages))
document.documentElement.lang = language()
window.native.setLanguage(language())


// ---- AniList ----
const FIELDS = `id idMal type title { romaji english native userPreferred } synonyms coverImage { large extraLarge color } bannerImage
  description(asHtml: false) episodes chapters volumes countryOfOrigin format status season seasonYear averageScore genres duration
  nextAiringEpisode { episode } startDate { year month day } tags { name rank isMediaSpoiler }`
// Just what cards and the home hero show, for long lists (home rows, View More, search): a top-100 list with
// descriptions and tags is several times bigger. The show page and anything needing the rest fetch FIELDS (see full).
const LIST_FIELDS = `id type title { romaji english native userPreferred } coverImage { large extraLarge color } bannerImage
  episodes chapters format status season seasonYear averageScore genres nextAiringEpisode { episode } startDate { year month day }`
const full = m => !!m && 'synonyms' in m // fetched with FIELDS, not LIST_FIELDS

async function anilist (query, variables = {}, tries = 0) {
  const res = await fetch('https://graphql.anilist.co', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables }) })
  // AniList allows ~30-90 requests a minute; past that it says 429 and when to come back (a minute at most)
  if (res.status === 429 && tries < 2) {
    await new Promise(resolve => setTimeout(resolve, Math.min(60, Number(res.headers.get('Retry-After')) || 60) * 1000))
    return anilist(query, variables, tries + 1)
  }
  const json = await res.json()
  if (json.errors) throw new Error(json.errors[0].message)
  return json.data
}
// type: the mode's by default; null for lookups by id, which find anime and manga alike
const page = (args, vars, variables, { perPage = 30, pageNum = 1, fields = FIELDS, type = manga ? 'MANGA' : 'ANIME' } = {}) => anilist(`query${vars ? `(${vars})` : ''} { Page(page: ${pageNum}, perPage: ${perPage}) { media(${type ? `type: ${type}, ` : ''}isAdult: false, ${args}) { ${fields} } } }`, variables).then(d => d.Page.media)
// The first `limit` results of a list query; AniList hands out at most 50 per request, so the top 100 takes two.
// Home lists: shown instantly from what was saved last time, and re-downloaded once per app start in the background
// (saved for the next visit), so they're fresh each launch and every later visit that day needs no download.
// Your own rows aren't cached here: they come from local data.
const listCache = new Map() // query → promise of the list, for this app start
function top (args, vars, variables, limit) {
  const type = manga ? 'MANGA' : 'ANIME'
  const key = 'list:' + JSON.stringify([type, args, variables, limit, LIST_FIELDS.length]) // LIST_FIELDS: a code change re-fetches
  if (listCache.has(key)) return listCache.get(key)
  const download = () => {
    const promise = fetchTop(args, vars, variables, limit, type)
    promise.then(list => {
      // drop lists unused for 30 days (e.g. last season's) or saved with other fields by an older version; storage full → memory only
      for (const k of Object.keys(localStorage)) {
        if (k.startsWith('list:') && k !== key && (JSON.parse(k.slice(5)).at(-1) !== LIST_FIELDS.length || !(Date.now() - load(k, null)?.at < 30 * 24 * 3600 * 1000))) unstore(k)
      }
      try { save(key, { at: Date.now(), list }) } catch {}
    }, () => {})
    return promise
  }
  const saved = load(key, null)
  if (saved) {
    listCache.set(key, Promise.resolve(remember(saved.list, saved.at)))
    download().then(list => listCache.set(key, Promise.resolve(list)), () => {}) // keep the saved one if it fails
  } else {
    const promise = download()
    listCache.set(key, promise)
    promise.catch(() => listCache.delete(key))
  }
  return listCache.get(key)
}
async function fetchTop (args, vars, variables, limit, type) {
  // AniList now and then answers a busy moment with an empty list; these lists are never really empty, so ask once more
  const get = async pageNum => {
    const opts = { perPage: Math.min(50, limit), pageNum, fields: LIST_FIELDS, type }
    const list = await page(args, vars, variables, opts)
    return list.length ? list : new Promise(resolve => setTimeout(() => resolve(page(args, vars, variables, opts)), 1000))
  }
  const pages = await Promise.all(Array.from({ length: Math.ceil(limit / 50) }, (_, i) => get(i + 1)))
  return remember(pages.flat().slice(0, limit))
}
const cache = new Map()
const cacheAt = new Map() // when each show's details were fetched
// a list's lighter copy never replaces full details already here
const remember = (list, at = Date.now()) => { list.forEach(m => { if (full(m) || !full(cache.get(m.id))) { cache.set(m.id, m); cacheAt.set(m.id, at) } }); return list }
const ROW_LIMIT = 20 // cards per home row; "View More" shows up to 100
const trending = (limit = ROW_LIMIT) => top('sort: TRENDING_DESC', '', undefined, limit)
const allTimePopular = (limit = ROW_LIMIT) => top('sort: POPULARITY_DESC', '', undefined, limit)
// [season, year] now (December counts as next year's winter, like AniList), and the one after it
const thisSeason = () => {
  const d = new Date()
  return [['WINTER', 'WINTER', 'SPRING', 'SPRING', 'SPRING', 'SUMMER', 'SUMMER', 'SUMMER', 'FALL', 'FALL', 'FALL', 'WINTER'][d.getMonth()], d.getMonth() === 11 ? d.getFullYear() + 1 : d.getFullYear()]
}
const nextSeason = () => {
  const [s, y] = thisSeason()
  return s === 'FALL' ? ['WINTER', y + 1] : [{ WINTER: 'SPRING', SPRING: 'SUMMER', SUMMER: 'FALL' }[s], y]
}
const bySeason = ([s, y], limit) => top('sort: POPULARITY_DESC, season: $s, seasonYear: $y', '$s: MediaSeason, $y: Int', { s, y }, limit)
const seasonal = (limit = ROW_LIMIT) => bySeason(thisSeason(), limit)
const upcoming = (limit = ROW_LIMIT) => bySeason(nextSeason(), limit) // "Fuel the Hype": most followed already = most awaited
// Saved details of every show you've watched, listed or have in History, so Continue Watching, Your List and History
// appear instantly and still work while AniList is down. Loaded at start; refreshed from AniList once per app start.
const SAVED = 'shows' // id -> [details, when fetched]
const launched = Date.now()
for (const [m, at] of Object.values(load(SAVED, {}))) remember([m], at)
let persistTimer
function persistShows () {
  clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    const keep = new Set([false, true].flatMap(mg => [...Object.keys(progress(mg)).map(Number), ...myList(mg), ...load(K('history', mg), []).map(h => h.id)]))
    const out = {}
    for (const id of keep) if (full(cache.get(id))) out[id] = [cache.get(id), cacheAt.get(id)]
    try { save(SAVED, out) } catch {} // storage full: they're still kept for this session
  }, 1000)
}
async function fetchIds (ids) {
  const chunks = []
  for (let i = 0; i < ids.length; i += 50) chunks.push(ids.slice(i, i + 50))
  remember((await Promise.all(chunks.map(c => page('id_in: $ids', '$ids: [Int]', { ids: c }, { perPage: 50, type: null })))).flat())
  persistShows()
}
// MyAnimeList's details (official API) when AniList can't answer; the MAL id comes from the saved copy or ani.zip.
// Remembered as fetched at time 0, so AniList is asked again as soon as it's back. Rows asking for the same show at
// once share one request (they go out one at a time). Off when no MyAnimeList Client ID was set up.
const malPending = new Map()
// urgent: a show being opened, asked for at once rather than behind the rows still loading in the background
function malFallback (id, urgent = false) {
  if (urgent) return malDetails(id, true)
  if (!malPending.has(id)) malPending.set(id, malDetails(id).finally(() => malPending.delete(id)))
  return malPending.get(id)
}
async function malDetails (id, urgent = false) {
  if (!window.native.malClientId) throw new Error(t('MyAnimeList fallback is off (no Client ID)'))
  const zip = await aniZip(id)
  const mal = cache.get(id)?.idMal ?? zip.mappings?.mal_id
  if (!mal) throw new Error(t('No MyAnimeList id for this show'))
  const m = fromMal(id, await malAnime(mal, window.native.malClientId, { urgent }), zip)
  if (m.isAdult) throw new Error('Adult title')
  remember([m], 0)
  persistShows()
  return m
}
const refreshing = new Set() // saved shows already being refreshed this app start
// onProgress(done, total): called as MyAnimeList fills in shows one by one (only when that fallback is used)
async function byIds (ids, onProgress) {
  if (!ids.length) return []
  // shows loaded this session or saved from an earlier one show straight away; only the others are asked for
  const missing = ids.filter(id => !full(cache.get(id)))
  if (missing.length) {
    try { await fetchIds(missing) } catch (e) {
      // AniList down: MyAnimeList, one show at a time (slower, but saved shows need nothing)
      let done = 0
      onProgress?.(0, missing.length)
      const got = await Promise.all(missing.map(id => malFallback(id).catch(() => null).finally(() => onProgress?.(++done, missing.length))))
      if (!got.some(Boolean) && missing.length === ids.length) throw e
    }
  }
  // copies saved by an earlier app start are refreshed in the background, once; a failure keeps the saved copy
  const stale = ids.filter(id => cacheAt.get(id) < launched && !refreshing.has(id))
  if (stale.length) { stale.forEach(id => refreshing.add(id)); fetchIds(stale).catch(() => stale.forEach(id => refreshing.delete(id))) }
  return ids.map(id => cache.get(id)).filter(Boolean)
}
// A show's page needs current details (episode count, next airing episode), so anything older than 5 minutes is
// fetched again; the cached copy is the fallback if that fails, and MyAnimeList if there's no copy at all.
async function media (id) {
  if (!full(cache.get(id)) || Date.now() - cacheAt.get(id) > 5 * 60 * 1000) {
    try { remember(await page('id: $id', '$id: Int', { id }, { type: null })); persistShows() } catch (e) {
      if (!full(cache.get(id))) await malFallback(id, true).catch(() => { throw e })
    }
  }
  return cache.get(id)
}

// Asked once per app start: the show page's Similar and Related tabs, and the Recommended row
const tabCache = new Map()
function once (key, fetch) {
  if (!tabCache.has(key)) {
    const promise = fetch()
    promise.catch(() => tabCache.delete(key))
    tabCache.set(key, promise)
  }
  return tabCache.get(key)
}
// AniList's user recommendations, best rated first
const similar = id => once('similar' + id, () =>
  anilist(`query($id: Int) { Media(id: $id) { recommendations(sort: RATING_DESC, perPage: 30) { nodes { mediaRecommendation { isAdult ${FIELDS} } } } } }`, { id })
    .then(d => remember(d.Media.recommendations.nodes.map(n => n.mediaRecommendation).filter(r => r && !r.isAdult))))
// The whole franchise, not just direct neighbours: follow seasons, side stories, spin-offs etc. outward one hop per
// request two hops at a time (crossovers via shared characters are left out), then list them in release order.
// "OTHER" links count too (Slime's first movie is only linked that way), except music videos, but aren't followed
// further, since they also link loosely related works.
const FRANCHISE = ['PREQUEL', 'SEQUEL', 'PARENT', 'SIDE_STORY', 'SPIN_OFF', 'ALTERNATIVE', 'SUMMARY', 'COMPILATION']
const related = id => once('related' + id, async () => {
  const type = manga ? 'MANGA' : 'ANIME'
  const seen = new Set([id])
  let next = [id]
  while (next.length && seen.size < 100) { // shortcut: stops at 100 entries, enough for any but the very longest franchises
    const edges = 'relations { edges { relationType node { id type format isAdult REST } } }'
    const d = await anilist(`query($ids: [Int]) { Page(perPage: 50) { media(id_in: $ids) { ${edges.replace('REST', edges.replace(' REST', ''))} } } }`, { ids: next.slice(0, 50) })
    next = []
    const anime = e => e.node.type === type && !e.node.isAdult // the same kind: anime, or manga
    const inFranchise = e => anime(e) && FRANCHISE.includes(e.relationType)
    const loose = e => anime(e) && e.relationType === 'OTHER' && e.node.format !== 'MUSIC'
    for (const e of d.Page.media.flatMap(x => x.relations.edges)) {
      if (loose(e)) seen.add(e.node.id)
      if (!inFranchise(e)) continue
      seen.add(e.node.id) // its own relations came in the same answer
      for (const e2 of e.node.relations.edges) {
        if (seen.has(e2.node.id)) continue
        if (inFranchise(e2)) { seen.add(e2.node.id); next.push(e2.node.id) } else if (loose(e2)) seen.add(e2.node.id)
      }
    }
  }
  seen.delete(id)
  const date = m => (m.startDate.year ?? 9999) * 10000 + (m.startDate.month ?? 12) * 100 + (m.startDate.day ?? 31)
  return (await byIds([...seen])).sort((x, y) => date(x) - date(y))
})

const isManga = m => m.type === 'MANGA'
// a manga's "episodes" are its chapters (Infinity: still running, so no total yet)
const epCount = m => isManga(m) ? m.chapters || Infinity : m.episodes ?? (m.nextAiringEpisode ? m.nextAiringEpisode.episode - 1 : 1)
const showHref = m => `#/${isManga(m) ? 'manga' : 'anime'}/${m.id}`
// episodes out so far: an airing show's planned total hasn't all aired yet
const airedCount = m => m.nextAiringEpisode ? m.nextAiringEpisode.episode - 1 : epCount(m)
// Japanese: the romaji title, which is what AniList's search finds (it doesn't match Japanese script); otherwise English
const title = m => (language() === 'ja' && m.title.romaji) || (m.title.english ?? m.title.userPreferred ?? m.title.romaji)
const FORMAT = { TV: 'TV Series', TV_SHORT: 'TV Short', MOVIE: 'Movie', OVA: 'OVA', ONA: 'ONA', SPECIAL: 'Special' }
const MANGA_FORMAT = { MANGA: 'Manga', NOVEL: 'Light Novel', ONE_SHOT: 'One Shot' }
const fmt = f => FORMAT[f] ? t(FORMAT[f]) : MANGA_FORMAT[f] ? t(MANGA_FORMAT[f]) : (f ?? '')
const STATUS = { RELEASING: 'Releasing', FINISHED: 'Finished', NOT_YET_RELEASED: 'Not yet released', CANCELLED: 'Cancelled', HIATUS: 'On hiatus' }
const SEASON = { WINTER: 'Winter', SPRING: 'Spring', SUMMER: 'Summer', FALL: 'Fall' }

// ---- local state: list + watch progress ----
// mg: anime (false) or manga (true); the current mode's when left out. A manga's "episode" is the chapter you're on.
const myList = mg => load(K('list', mg), [])
const progress = mg => load(K('progress', mg), {}) // id -> { episode, time, duration, at }
const scores = mg => load(K('scores', mg), {}) // id -> your 1-100 score, AniList's scale
// Set progress by hand from an episode card: everything up to and including n watched, or n onwards unwatched
function markWatched (m, n) {
  const entry = n < epCount(m) ? { episode: n + 1, time: 0, duration: 1 } : { episode: n, time: 1, duration: 1, ...(m.status === 'FINISHED' && { finished: true }) }
  save(K('progress'), { ...progress(), [m.id]: { ...entry, at: Date.now() } })
}
function markUnwatched (m, n) {
  ;(manga ? mangaSync : sync)?.unwatch(m.id) // the one change that also lowers AniList's progress
  const all = progress()
  if (n <= 1) delete all[m.id]
  else all[m.id] = { episode: n, time: 0, duration: 1, at: Date.now() }
  save(K('progress'), all)
}
function toggleList (id) {
  const list = myList()
  save(K('list'), list.includes(id) ? list.filter(x => x !== id) : [id, ...list])
}

// ---- views ----
// nope: a "Not interested" ✕ on the card (Recommended); an object, so .map(card) passing an index can't set it
// The cover: AniList's "large" (230px wide) unless the card is wider in screen pixels; sizes is --card-w in style.css
function card (m, { nope } = {}) {
  const p = progress()[m.id]
  return `<a class="card" href="${showHref(m)}">
    ${nope ? `<button class="card-x" data-nope="${m.id}" title="${t('Not interested')}" aria-label="${t('Not interested in {title}', { title: esc(title(m)) })}">✕</button>` : ''}
    <img loading="lazy" src="${esc(m.coverImage.large)}" srcset="${esc(m.coverImage.large)} 230w, ${esc(m.coverImage.extraLarge)} 460w" sizes="clamp(140px, 7vw, 230px)" alt="">
    ${p && epCount(m) < Infinity ? `<div class="bar" style="width:${Math.min(100, (p.episode - 1 + p.time / (p.duration || 1)) / epCount(m) * 100)}%"></div>` : ''}
    <div class="t"><i style="background:${esc(m.coverImage.color ?? '#888')}"></i>${esc(title(m))}</div>
    <div class="m"><span>${esc(m.seasonYear ?? m.startDate?.year ?? '')}</span><span>${esc(fmt(m.format))}</span></div>
  </a>`
}
// Rows of your own picks get "Surprise me" (opens a random one); Recommended cards get a "Not interested" ✕
const SURPRISE = ['list', 'recommended']
const surprise = kind => SURPRISE.includes(kind) ? `<button class="more surprise" data-surprise="${kind}">${t('Surprise me')}</button>` : ''
// "Popular this season" leads with a lime tile, which also opens the full list, in place of the row's heading
const seasonName = () => ['Winter', 'Winter', 'Spring', 'Spring', 'Spring', 'Summer', 'Summer', 'Summer', 'Fall', 'Fall', 'Fall', 'Winter'][new Date().getMonth()]
const popularThis = () => ({ Winter: t('Popular this Winter'), Spring: t('Popular this Spring'), Summer: t('Popular this Summer'), Fall: t('Popular this Fall') })[seasonName()]
// "Fuel the Hype" (next season's shows) leads with one too
const LEAD = { season: () => [popularThis(), t('The most-followed shows of the season')], upcoming: () => [t('Fuel the Hype'), t("Next season's most-awaited shows")] }
const tile = kind => { const [head, line] = LEAD[kind](); return `<a class="tile" href="#/more/${kind}"><b>${head}</b><span>${line}</span><span class="tile-go">${t('View all →')}</span></a>` }
// a short row's empty end: a lime tile filling the rest of the width, with a quip taken in turn (so rows next to each
// other differ), starting somewhere new each app start
const PICK_QUIPS = [
  () => [t('Sharper picks'), t('Score the shows you finish, and these get closer to your taste.')],
  () => [t("That's all for now"), t('Finish a few more shows and this row grows.')],
  () => [t('Your taste, mapped'), t('These come from the genres and tags of the shows you loved most.')],
  () => [t('Not feeling one?'), t("Hit ✕ on it and it won't come back.")],
  () => [t('Want more like these?'), t('Open any of them and check its Similar tab.')],
  () => [t('Still learning you'), t('Every show you finish and score teaches these rows something new.')]
]
const MORE_QUIPS = [
  () => [t('Looking for more?'), t("See what everyone's watching right now"), 'trending', `${t('Trending Now')} →`],
  () => [t('Room for one more'), t("This season's most-followed shows are one click away"), 'season', t('View all →')],
  () => [t('Need a new obsession?'), t('The all-time favorites are a good place to start'), 'popular', `${t('All Time Popular')} →`]
]
let quip = Math.floor(Math.random() * 60)
function fillTile (kind) {
  if (['continue', 'list'].includes(kind)) {
    const [head, line, more, go] = MORE_QUIPS[quip++ % MORE_QUIPS.length]()
    return `<a class="tile fill" href="#/more/${more}"><b>${head}</b><span>${line}</span><span class="tile-go">${go}</span></a>`
  }
  if (!['recommended', 'because'].includes(kind)) return ''
  const [head, line] = PICK_QUIPS[quip++ % PICK_QUIPS.length]()
  return `<div class="tile fill"><b>${head}</b><span>${line}</span></div>`
}
// "Because you watched…" rows have no "View More": the row is all of them
const row = (name, list, kind) => list.length ? `<section class="row">${kind in LEAD ? '' : `<div class="row-head"><h2>${esc(name)}</h2>${kind === 'because' ? '' : `<span class="row-links">${surprise(kind)}<a class="more" href="#/more/${kind}">${t('View More')}</a></span>`}</div>`}<div class="cards">${kind in LEAD ? tile(kind) : ''}${list.slice(0, ROW_LIMIT).map(m => card(m, { nope: kind === 'recommended' || kind === 'because' })).join('')}${list.length < ROW_LIMIT ? fillTile(kind) : ''}</div></section>` : ''

// "Your List" toggle: outlined bookmark, filled once saved
const listButton = (m, cls) => {
  const inList = myList().includes(m.id)
  return `<button class="${cls} list-btn ${inList ? 'on' : ''}" data-list="${m.id}" aria-pressed="${inList}" aria-label="${t('Save to Your List')}" title="${t('Save to Your List')}"><svg viewBox="0 0 24 24"><path d="M6 3.5h12v17l-6-4.5-6 4.5z"/></svg></button>`
}
const plain = s => (s ?? '').replace(/<[^>]*>/g, '')

// The home page's big box: where you left off, or (nothing started yet) the top trending show
function featureBox (m, p) {
  const ep = p ? Math.min(p.episode, epCount(m)) : 1
  const single = epCount(m) === 1 // a movie or one-off: no episode number
  const left = p && p.duration > 1 && p.time > 0 ? Math.max(1, Math.round((p.duration - p.time) / 60)) : 0
  const pct = p && p.duration > 1 ? Math.min(100, p.time / p.duration * 100) : 0
  const about = [m.seasonYear ?? m.startDate?.year, fmt(m.format), ...(m.genres ?? []).slice(0, 3).map(g => t(g))].filter(Boolean).join(' · ')
  return `<img class="box-cover" src="${esc(m.coverImage.extraLarge)}" alt="">
    <div class="box-body">
      <span class="kicker">${p ? t('Continue watching') : t('Trending now')}</span>
      <h1><a href="#/anime/${m.id}">${esc(title(m))}</a></h1>
      <p class="muted">${p ? `${single ? t('Movie') : t('Episode {n}', { n: ep })}${left ? ` · ${t('{n} min left', { n: left })}` : ''}` : esc(about)}</p>
      ${p ? `<div class="meter" aria-hidden="true"><i style="width:${pct}%"></i></div>` : ''}
      <div class="actions">
        <button class="btn" data-watch="${m.id}">${p ? (single ? t('Resume') : t('Resume episode {n}', { n: ep })) : t('Watch now')}</button>
        <a class="btn ghost" href="#/anime/${m.id}">${t('All episodes')}</a>
        ${listButton(m, 'sq')}
      </div>
    </div>`
}

// Manga's big box: the chapter you're on (no reader yet: the button marks it read), or the top trending manga
function mangaBox (m, p) {
  const ch = p?.episode ?? 1
  const total = epCount(m)
  const about = [m.startDate?.year, fmt(m.format), ...(m.genres ?? []).slice(0, 3).map(g => t(g))].filter(Boolean).join(' · ')
  return `<img class="box-cover" src="${esc(m.coverImage.extraLarge)}" alt="">
    <div class="box-body">
      <span class="kicker">${p ? t('Continue reading') : t('Trending now')}</span>
      <h1><a href="${showHref(m)}">${esc(title(m))}</a></h1>
      <p class="muted">${p ? t('Chapter {n}', { n: ch }) : esc(about)}</p>
      ${p && total < Infinity ? `<div class="meter" aria-hidden="true"><i style="width:${Math.min(100, (ch - 1) / total * 100)}%"></i></div>` : ''}
      <div class="actions">
        ${!p ? '' : ext.hasManga() ? `<button class="btn" data-read-ch="${m.id}">${t('Read chapter {n}', { n: ch })}</button>` : `<button class="btn" data-read="${m.id}">${t('Mark chapter {n} read', { n: ch })}</button>`}
        <a class="btn ${p ? 'ghost' : ''}" href="${showHref(m)}">${t('Details')}</a>
        ${listButton(m, 'sq')}
      </div>
    </div>`
}

// The home page's "Airing today" box: today's episodes of the shows you follow (the Schedule page's data)
function todayBox (items) {
  const end = new Date()
  end.setHours(24, 0, 0, 0)
  const list = items.filter(s => s.airingAt * 1000 < end).slice(0, 5)
  const time = at => new Date(at * 1000).toLocaleTimeString(language(), { hour: 'numeric', minute: '2-digit' })
  return `<h2>${t('Airing today')}</h2>
    ${list.map(s => `<a class="today" href="#/anime/${s.media.id}"><time>${time(s.airingAt)}</time><span><b>${esc(title(s.media))}</b><span class="muted">${t('Episode {n}', { n: s.episode })}${s.airingAt * 1000 < Date.now() ? ` · ${t('out now')}` : ''}</span></span></a>`).join('') || `<p class="muted">${t('None of your shows air today.')}</p>`}
    <a class="more" href="#/schedule">${t('Full schedule →')}</a>`
}

async function home () {
  // each row is drawn as soon as it's in, so one slow AniList answer (Recommended takes two) holds up only its own row
  // your own rows say they're loading when they have shows to show, and count MyAnimeList's progress if AniList is down
  const loading = (k, done, total) => {
    const p = $app.querySelector(`[data-row="${k}"] [data-loading]`)
    if (p) p.textContent = t("AniList isn't responding, so these come from MyAnimeList one show at a time: {done} of {total}…", { done, total })
  }
  const cont = continueWatching((done, total) => loading(0, done, total))
  const yours = byIds(myList().slice(0, ROW_LIMIT), (done, total) => loading(manga ? 1 : 2, done, total))
  // manga has no seasons, so no seasonal rows
  const rows = manga
    ? [
        [t('Continue Reading'), cont.then(l => l.slice(0, ROW_LIMIT)), 'continue'],
        [t('Your List'), yours, 'list'],
        [t('Trending Now'), trending(), 'trending'],
        [t('All Time Popular'), allTimePopular(), 'popular']
      ]
    : [
        [t('Continue Watching'), cont.then(l => l.slice(0, ROW_LIMIT)), 'continue'],
        [popularThis(), seasonal(), 'season'],
        [t('Your List'), yours, 'list'],
        [t('Trending Now'), trending(), 'trending'],
        [t('All Time Popular'), allTimePopular(), 'popular'],
        [t('Fuel the Hype'), upcoming(), 'upcoming']
      ]
  rows.push([t('Recommended For You'), recommended().catch(() => []), 'recommended'], ['', becauseRows().catch(() => []), 'because'])
  const hasShows = rows.map(([, , kind]) => kind === 'continue' ? Object.values(progress()).some(p => !p.hidden) : kind === 'list' && myList().length > 0)
  $app.innerHTML = `<section class="bento" aria-label="${t('Overview')}"><div class="box box-feature"></div><div class="box box-today"><h2>${t('Airing today')}</h2><p class="muted">${t('Loading…')}</p></div></section>
    ${rows.map(([name], k) => `<div data-row="${k}">${hasShows[k] ? `<section class="row"><h2>${esc(name)}</h2><p class="muted" data-loading>${t('Loading…')}</p></section>` : ''}</div>`).join('')}`
  const bento = $app.firstElementChild // this drawing of the page, to notice it was replaced meanwhile
  const filled = rows.map(([name, list, kind], k) => list.then(l => kind === 'because'
    ? l.map(([d, shows]) => row(t('Because you watched {title}', { title: title(d) }), shows, kind)).join('')
    : row(name, l, kind), e => `<section class="row"><h2>${esc(name)}</h2><p class="err">${esc(e.message)}</p></section>`)
    .then(html => { if (bento.isConnected) $app.querySelector(`[data-row="${k}"]`).outerHTML = html }))
  const feature = bento.querySelector('.box-feature')
  cont.catch(() => []).then(async l => {
    const m = l[0] ?? (await trending().catch(() => [])).find(x => x.bannerImage)
    if (!bento.isConnected) return
    if (m) feature.innerHTML = (manga ? mangaBox : featureBox)(m, l[0] ? progress()[m.id] : null)
    else feature.remove()
  })
  const today = bento.querySelector('.box-today')
  if (!manga) weekSchedule(false).then(items => { if (bento.isConnected) today.innerHTML = todayBox(items) },
    () => { if (bento.isConnected) today.innerHTML = `<h2>${t('Airing today')}</h2><p class="muted">${t("The schedule isn't available right now.")}</p><a class="more" href="#/schedule">${t('Full schedule →')}</a>` })
  await Promise.all(filled) // the router restores the scroll position once the rows are there
}

const continueIds = mg => Object.entries(progress(mg)).sort((a, b) => b[1].at - a[1].at).map(([id]) => Number(id))
// a show is done once its final episode is 90% watched and it has finished airing (older entries carry no flag, so check)
const isFinished = m => { const p = progress()[m.id]; return !!p && (p.finished || (m.status === 'FINISHED' && p.episode >= epCount(m) && p.time >= p.duration * 0.9)) }
// hidden: removed from the row by the user; watching again saves a new entry without the flag, so it comes back
const inContinueWatching = m => { const p = progress()[m.id]; return !!p && !p.hidden && !isFinished(m) }
const continueWatching = async onProgress => (await byIds(continueIds(), onProgress)).filter(inContinueWatching)

// "Recommended For You" and the "Because you watched…" rows: candidates are what AniList users recommend for your
// best-liked finished shows plus the best-rated shows in your top genres, saved for a day; recommend.js ranks them
// by how close each is to the shows you finished (started-but-unfinished ones don't count), weighted by your scores.
// Nothing you've already started, from the same franchise, or marked "Not interested".
const REC_FIELDS = `${LIST_FIELDS} tags { name rank isMediaSpoiler } relations { edges { relationType node { id } } }`
const REC_POOL = 'recPool' // { key, at, list, recBy: [[id, how many of your shows it's recommended for]], franchise: ids }
const compact = ({ relations, ...m }) => ({ ...m, tags: m.tags.filter(x => !x.isMediaSpoiler).slice(0, 10), related: relations.edges.filter(e => FRANCHISE.includes(e.relationType)).map(e => e.node.id) })
// your finished shows, best liked first, then the most recently watched
const likedFirst = done => {
  const sc = scores()
  const at = id => progress()[id]?.at ?? 0
  return [...done].sort((x, y) => taste(sc[y.id]) - taste(sc[x.id]) || at(y.id) - at(x.id))
}
function recPool (seeds, genres) {
  const key = JSON.stringify([seeds, genres])
  const saved = load(K(REC_POOL), null)
  if (saved?.key === key && Date.now() - saved.at < 24 * 3600_000) return Promise.resolve(saved)
  return once(K(REC_POOL) + key, async () => {
    const recs = await Promise.all(seeds.map(id => anilist(`query($id: Int) { Media(id: $id) { recommendations(sort: RATING_DESC, perPage: 25) { nodes { mediaRecommendation { isAdult ${REC_FIELDS} } } } } }`, { id })
      .then(d => d.Media.recommendations.nodes.map(n => n.mediaRecommendation).filter(r => r && !r.isAdult)).catch(() => [])))
    const best = await page('sort: SCORE_DESC, genre_in: $g, id_not_in: $seen, popularity_greater: 20000', '$g: [String], $seen: [Int]', { g: genres, seen: continueIds() }, { perPage: 50, fields: REC_FIELDS }).catch(() => [])
    // the franchises of shows you've started, two links out (a movie linked only to the second season of one you
    // finished), so their sequels and movies aren't recommended
    // shortcut: the 100 shows you watched last; more would take a request per 50
    const hop = (edges, other) => edges.filter(e => FRANCHISE.includes(e.relationType) || (other && e.relationType === 'OTHER')).map(e => e.node) // OTHER: first link only, like related()
    const started = continueIds().slice(0, 100)
    const franchise = new Set()
    for (let i = 0; i < started.length; i += 50) {
      const shows = await anilist(`query($ids: [Int]) { Page(perPage: 50) { media(id_in: $ids) { id relations { edges { relationType node { id relations { edges { relationType node { id } } } } } } } } }`, { ids: started.slice(i, i + 50) })
        .then(d => d.Page.media, () => [])
      for (const n of shows.flatMap(m => hop(m.relations.edges, true))) { franchise.add(n.id); hop(n.relations.edges).forEach(x => franchise.add(x.id)) }
    }
    const recBy = new Map()
    for (const m of recs.flat()) recBy.set(m.id, (recBy.get(m.id) ?? 0) + 1)
    const list = [...new Map([...recs.flat(), ...best].map(m => [m.id, compact(m)])).values()]
    if (!list.length) throw new Error(t('AniList unreachable'))
    const pool = { key, at: Date.now(), list, recBy: [...recBy], franchise: [...franchise] }
    try { save(K(REC_POOL), pool) } catch {} // storage full: kept for this app start only
    return pool
  })
}
async function recommendations () {
  const done = (await byIds(continueIds())).filter(isFinished)
  if (!done.length) return { ranked: [], done }
  const sc = scores()
  const genres = new Map()
  for (const m of done) for (const g of m.genres) genres.set(g, (genres.get(g) ?? 0) + taste(sc[m.id]))
  const g = [...genres].filter(([, w]) => w > 0).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([k]) => k)
  const seeds = likedFirst(done).filter(m => taste(sc[m.id]) > 0).slice(0, 6).map(m => m.id)
  const pool = await recPool(seeds, g)
  remember(pool.list, pool.at)
  const nope = new Set(load(K('notInterested'), []))
  const ranked = rank(done, pool.list.filter(m => !nope.has(m.id)), { scores: sc, seen: [...continueIds(), ...pool.franchise ?? []], recBy: new Map(pool.recBy) })
  return { ranked, done }
}
const recommended = async () => diverse((await recommendations()).ranked).map(r => r.m)
// up to three rows, for your best-liked finished shows with at least 5 shows closest to them
async function becauseRows () {
  const { ranked, done } = await recommendations()
  return likedFirst(done).map(d => [d, ranked.filter(r => r.because === d.id).map(r => r.m)]).filter(([, l]) => l.length >= 5).slice(0, 3)
}

// Shows you follow: in Continue Watching (not removed or finished) or Your List. Notifications and the schedule use these.
const followedIds = (mg = manga) => [...new Set([...continueIds(mg).filter(id => !progress(mg)[id].hidden && !progress(mg)[id].finished), ...myList(mg)])]

// New-episode notifications: on start and every 30 minutes, ask AniList (fresh, not the cache) how many episodes of
// your airing shows are out; a show that has more than last time gets a Windows notification. A show seen for the
// first time is only noted, so turning this on doesn't announce every show's back catalogue.
async function checkNewEpisodes () {
  if (!load('notify', true)) return
  const ids = followedIds(false)
  const shows = []
  for (let i = 0; i < ids.length; i += 50) shows.push(...await page('id_in: $ids, status: RELEASING', '$ids: [Int]', { ids: ids.slice(i, i + 50) }, { perPage: 50, type: 'ANIME' }))
  remember(shows)
  const seen = load('airedSeen', {})
  const fresh = [] // [show, newest episode]
  for (const m of shows) {
    const n = airedCount(m)
    if (seen[m.id] != null && n > seen[m.id]) fresh.push([m, n])
    seen[m.id] = n
  }
  save('airedSeen', seen)
  // one notification however many came out, so they don't pile up on the desktop
  if (fresh.length === 1) {
    const [[m, n]] = fresh
    const note = new Notification(title(m), { body: t('Episode {n} is out', { n }), icon: m.coverImage.extraLarge })
    note.onclick = () => { window.native.focus(); location.hash = `#/anime/${m.id}` }
  } else if (fresh.length) {
    const note = new Notification(t('New episodes'), { body: newEpisodesText(fresh.map(([m]) => title(m))), icon: fresh[0][0].coverImage.extraLarge })
    note.onclick = () => { window.native.focus(); location.hash = '#/' } // Continue Watching / Your List are at the top
  }
}
// "A and B", "A, B and C", "A, B and 3 more"
function newEpisodesText (names) {
  const list = new Intl.ListFormat(language(), { type: 'conjunction' })
  if (names.length <= 3) return list.format(names)
  return t('{names} and {n} more', { names: names.slice(0, 2).join(', '), n: names.length - 2 })
}
setTimeout(() => { checkNewEpisodes().catch(() => {}); setInterval(() => checkNewEpisodes().catch(() => {}), 30 * 60 * 1000) }, 15000)
window.native.closeToTray(load('closeToTray', true)) // Settings → Closing the window
// the first time the window is closed, say where it went (it only hides to the tray)
window.native.on('hidden', () => {
  if (load('trayHint', false)) return
  save('trayHint', true)
  new Notification(t('Kotakbase is still running'), { body: t("It's in the tray by the clock, still checking for new episodes. Right-click its icon to quit.") })
})

// The next 7 days of episodes from the start of today, for the shows you follow or (all) everything airing; asked once
// per app start and day (the Schedule page and the home page's "Airing today" box share it)
function weekSchedule (all) {
  const ids = followedIds(false)
  if (!all && !ids.length) return Promise.resolve([])
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const from = today / 1000
  return once(`schedule${all}${from}${ids}`, async () => {
    const out = []
    for (let p = 1; p <= 6; p++) { // shortcut: at most 300 episodes, more than any real week
      const d = await anilist(`query($p: Int, $from: Int, $to: Int${all ? '' : ', $ids: [Int]'}) { Page(page: $p, perPage: 50) { pageInfo { hasNextPage }
        airingSchedules(airingAt_greater: $from, airingAt_lesser: $to, sort: TIME${all ? '' : ', mediaId_in: $ids'}) { episode airingAt media { isAdult ${FIELDS} } } } }`, { p, from, to: from + 7 * 86400, ...(!all && { ids }) })
      out.push(...d.Page.airingSchedules.filter(s => !s.media.isAdult))
      if (!d.Page.pageInfo.hasNextPage) break
    }
    remember(out.map(s => s.media))
    return out
  })
}

// Airing schedule: the next 7 days of episodes, for the shows you follow or for everything airing
async function schedulePage () {
  const all = !!history.state?.scheduleAll
  const ids = followedIds(false)
  const tabs = `<div class="tabbar"><button class="${all ? '' : 'on'}" data-all="">${t('Following')}</button><button class="${all ? 'on' : ''}" data-all="1">${t('All airing')}</button></div>`
  $app.innerHTML = `<div class="page hist-page"><h2>${t('Schedule')}</h2>${tabs}<p class="muted">${t('Loading…')}</p></div>`
  $app.onclick = e => { const b = e.target.closest('[data-all]'); if (b) { history.replaceState({ ...history.state, scheduleAll: !!b.dataset.all }, ''); schedulePage() } }
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const items = await weekSchedule(all)
  if (location.hash !== '#/schedule' || !!history.state?.scheduleAll !== all) return // moved on meanwhile
  const day = at => { const d = Math.round((new Date(at * 1000).setHours(0, 0, 0, 0) - today) / 864e5); return d === 0 ? t('Today') : d === 1 ? t('Tomorrow') : new Date(at * 1000).toLocaleDateString(language(), { weekday: 'long', month: 'long', day: 'numeric' }) }
  const until = at => { const s = at - Date.now() / 1000; return s <= 0 ? t('Aired') : s < 3600 ? t('in {m}m', { m: Math.ceil(s / 60) }) : s < 86400 ? t('in {h}h {m}m', { h: Math.floor(s / 3600), m: Math.floor(s % 3600 / 60) }) : '' }
  let html = ''
  let current = ''
  for (const s of items) {
    if (day(s.airingAt) !== current) { current = day(s.airingAt); html += `<h3 class="hist-day">${esc(current)}</h3>` }
    html += `<a class="hist" href="#/anime/${s.media.id}">
      <img src="${esc(s.media.coverImage.large)}" alt="" loading="lazy">
      <span class="hist-main"><b>${esc(title(s.media))}</b><span class="muted">${s.media.episodes ? t('Episode {n} of {total}', { n: s.episode, total: s.media.episodes }) : t('Episode {n}', { n: s.episode })}</span></span>
      <time>${new Date(s.airingAt * 1000).toLocaleTimeString(language(), { hour: 'numeric', minute: '2-digit' })}<br><span class="muted">${until(s.airingAt)}</span></time>
    </a>`
  }
  const empty = all ? t('Nothing airing this week.') : ids.length ? t('None of your shows air in the next 7 days.') : t('Shows in Continue Watching or Your List that are airing show up here.')
  $app.querySelector('.page').innerHTML = `<h2>${t('Schedule')}</h2>${tabs}${html || `<p class="muted">${empty}</p>`}`
}

// History page: every watched episode, newest first, grouped by day
async function historyPage () {
  const history = load(K('history'), []).slice().reverse()
  $app.innerHTML = `<div class="page"><h2>${t('History')}</h2><p class="muted">${t('Loading…')}</p></div>`
  const shows = new Map((await byIds([...new Set(history.map(h => h.id))])).map(m => [m.id, m]))
  const day = at => new Date(at).toLocaleDateString(language(), { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
  let html = ''
  let current = ''
  for (const h of history) {
    const m = shows.get(h.id)
    if (!m) continue
    if (day(h.at) !== current) { current = day(h.at); html += `<h3 class="hist-day">${esc(current)}</h3>` }
    html += `<a class="hist" href="${showHref(m)}">
      <img src="${esc(m.coverImage.large)}" alt="" loading="lazy">
      <span class="hist-main"><b>${esc(title(m))}</b><span class="muted">${isManga(m) ? t('Chapter {n}', { n: h.episode }) : t('Episode {n}', { n: h.episode })}${h.finished ? ` <span class="badge">${t('Finished')}</span>` : ''}</span></span>
      <time>${new Date(h.at).toLocaleTimeString(language(), { hour: 'numeric', minute: '2-digit' })}</time>
    </a>`
  }
  $app.innerHTML = `<div class="page hist-page"><h2>${t('History')}</h2>${html || `<p class="muted">${manga ? t('Chapters you read show up here.') : t('Episodes you watch show up here.')}</p>`}</div>`
}

// Stats page: AniList's numbers for the account, scores against everyone's, and when you watch, from Kotakbase's own
// history. Signed out (or the sign-in expired), it's drawn from made-up numbers, blurred, under a sign-in card.
async function statsPage () {
  $app.innerHTML = `<div class="page"><h2>${t('Stats')}</h2><p class="muted">${t('Loading…')}</p></div>`
  const account = await window.native.anilist.account()
  if (!account.user || account.expired) return drawStats(SAMPLE, sampleHistory(), account)
  const r = await window.native.anilist.query(STATS_QUERY, { userId: account.user.id })
  if (r.status === 401) return route() // the sign-in just expired: the locked page asks again
  if (r.status !== 200) throw new Error(r.status === 0 ? t('AniList unreachable') : `AniList: ${r.error || r.status}`)
  return drawStats(r.data, load('history', []))
}
// locked: the account (signed out or expired) when drawing the preview
async function drawStats (data, history, locked) {
  const user = data.User
  const s = user.statistics.anime
  const lists = data.MediaListCollection.lists
  const shows = new Map(lists.flatMap(l => l.entries).map(e => [e.media.id, e]))
  const num = (n, digits = 0) => Number(n).toLocaleString(language(), { maximumFractionDigits: digits })
  const time = min => new Intl.DurationFormat(language(), { style: 'narrow' }).format(min < 60 ? { minutes: min } : { days: Math.floor(min / 1440), hours: Math.floor(min % 1440 / 60) })
  const toggles = (panel, modes, on) => `<div class="tabbar">${modes.map(([k, l]) => `<button data-stats="${panel}:${k}" class="${k === on ? 'on' : ''}">${t(l)}</button>`).join('')}</div>`
  const state = { radar: 'hours', timeline: 'count', board: 'genres' }

  const planned = s.statuses.find(x => x.status === 'PLANNING')?.minutesWatched ?? 0
  const strip = [[num(s.count), t('Anime')], [num(s.episodesWatched), t('Episodes')], [num(s.minutesWatched / 1440, 1), t('Days watched')],
    [num(planned / 1440, 1), t('Days planned')], [num(s.meanScore, 1), t('Mean score')], [num(s.standardDeviation, 1), t('Std deviation')]]

  const radar = () => {
    const key = state.radar === 'hours' ? 'minutesWatched' : 'count'
    const top = s.genres.slice().sort((a, b) => b[key] - a[key]).slice(0, 8)
    if (top.length < 3) return `<p class="muted">${t('Not enough shows yet.')}</p>`
    const max = top[0][key] || 1
    const pt = (i, k) => { const a = -Math.PI / 2 + i * 2 * Math.PI / top.length; return [150 + Math.cos(a) * 110 * k, 150 + Math.sin(a) * 110 * k].map(v => v.toFixed(1)).join() }
    return `<svg class="radar" viewBox="-50 0 400 300" role="img" aria-label="${t('Taste profile')}">
      ${[1 / 3, 2 / 3, 1].map(k => `<polygon class="grid-line" points="${top.map((_, i) => pt(i, k)).join(' ')}"/>`).join('')}
      <polygon class="shape" points="${top.map((g, i) => pt(i, Math.max(0.04, g[key] / max))).join(' ')}"/>
      ${top.map((g, i) => { const [x, y] = pt(i, 1.2).split(','); return `<text x="${x}" y="${+y + 4}">${esc(t(g.genre))}</text>` }).join('')}</svg>`
  }

  const c = crowd(lists)
  const crowdPanel = !c
    ? `<p class="muted">${t('Rate shows on AniList to compare your scores with everyone else’s.')}</p>`
    : `<div class="stats-row"><div><b class="stats-num accent">${c.diff > 0 ? '+' : ''}${num(c.diff, 1)}</b><span class="muted">${t('vs. the AniList average')}</span></div>
        <div><b class="stats-num">${num(c.gems)}</b><span class="muted">${t('hidden gems you rated 80+')}</span></div></div>
      <div class="crowd">${c.rows.map(x => `<a href="#/anime/${x.media.id}"><img src="${esc(x.media.coverImage.large)}" alt="" loading="lazy"><b>${esc(title(x.media))}</b>
        <span class="muted">${t('you {score} · avg {avg}', { score: x.you, avg: x.avg })}</span>
        <span class="diverge"><i class="${x.diff > 0 ? 'up' : 'down'}" style="width:${Math.min(50, Math.abs(x.diff))}%"></i></span>
        <span class="${x.diff > 0 ? 'accent' : ''}">${x.diff > 0 ? '+' : ''}${x.diff}</span></a>`).join('')}</div>`
  const verdict = !c ? '' : c.diff > 3 ? t('Generous critic') : c.diff < -3 ? t('Harsh critic') : t('Fair critic')

  const years = s.releaseYears.slice().sort((a, b) => a.releaseYear - b.releaseYear)
  const timeline = () => {
    if (!years.length) return `<p class="muted">${t('Not enough shows yet.')}</p>`
    const first = years[0].releaseYear
    // every year in the range (0 where none), except for mean score, where an empty year has no score at all
    const all = state.timeline === 'score' ? years.filter(y => y.meanScore) : Array.from({ length: years.at(-1).releaseYear - first + 1 }, (_, i) => years.find(y => y.releaseYear === first + i) ?? { releaseYear: first + i, count: 0, meanScore: 0, minutesWatched: 0, mediaIds: [] })
    const val = y => state.timeline === 'hours' ? y.minutesWatched / 60 : state.timeline === 'score' ? y.meanScore : y.count
    const watched = new Map(s.startYears.map(y => [y.startYear, y.count]))
    const max = Math.max(1, ...all.map(val), ...(state.timeline === 'count' ? watched.values() : []))
    // drawn at the panel's real width so text stays its normal size
    const W = $app.querySelector('[data-panel="timeline"]')?.clientWidth || 1000
    const H = 240
    const x = i => 20 + i * (W - 40) / Math.max(1, all.length - 1)
    const y = v => H - 24 - v * (H - 54) / max
    const line = all.map((d, i) => `${x(i).toFixed(1)},${y(val(d)).toFixed(1)}`)
    const dashed = state.timeline === 'count' ? all.map((d, i) => watched.has(d.releaseYear) ? `${x(i).toFixed(1)},${y(watched.get(d.releaseYear)).toFixed(1)}` : '').filter(Boolean) : []
    // the user's favourite show of up to 4 of the busiest years, at least a quarter of the chart apart so labels don't overlap
    const best = d => d.mediaIds.map(id => shows.get(id)).filter(e => e?.score).sort((a, b) => b.score - a.score)[0]
    const labelled = new Set()
    for (const d of all.slice().sort((a, b) => b.count - a.count)) {
      if (labelled.size < 4 && best(d) && [...labelled].every(o => Math.abs(o.releaseYear - d.releaseYear) >= all.length / 4)) labelled.add(d)
    }
    const short = s => s.length > 30 ? s.slice(0, 29) + '…' : s
    const step = Math.ceil(all.length / Math.max(2, Math.floor(W / 90)))
    return `<svg class="timeline" viewBox="0 0 ${W} ${H + 20}" role="img" aria-label="${t('Timeline')}">
      <path class="area" d="M${line.join(' L')} L${x(all.length - 1)},${y(0)} L${x(0)},${y(0)}Z"/>
      <polyline class="line" points="${line.join(' ')}"/>${dashed.length > 1 ? `<polyline class="dashed" points="${dashed.join(' ')}"/>` : ''}
      ${all.map((d, i) => `<circle cx="${x(i)}" cy="${y(val(d))}" r="3.5"><title>${d.releaseYear}: ${num(val(d), 1)}</title></circle>
        ${(all.length - 1 - i) % step ? '' : `<text class="axis" x="${x(i)}" y="${H + 12}">${d.releaseYear}</text>`}
        ${labelled.has(d) ? `<text class="label" x="${x(i)}" y="${y(val(d)) - 12}" text-anchor="${i > all.length - 3 ? 'end' : i < 2 ? 'start' : 'middle'}">${esc(short(title(best(d).media)))}</text>` : ''}`).join('')}</svg>`
  }
  const oldYear = years.find(y => y.mediaIds.some(id => shows.has(id)))
  const oldest = oldYear && { year: oldYear.releaseYear, show: shows.get(oldYear.mediaIds.find(id => shows.has(id))) }
  const bestYear = years.filter(y => y.count >= 3 && y.meanScore).sort((a, b) => b.meanScore - a.meanScore)[0]
  const timelineNote = `<p class="stats-note muted"><span><b class="accent">—</b> ${t('released that year')}</span>${s.startYears.length ? `<span><b>- -</b> ${t('watched that year')}</span>` : ''}
    ${oldest ? `<span>${t('Oldest: {title} ({year})', { title: esc(title(oldest.show.media)), year: oldest.year })}</span>` : ''}
    ${bestYear ? `<span>${t('Best year: {year} · avg {score}', { year: bestYear.releaseYear, score: num(bestYear.meanScore, 1) })}</span>` : ''}</p>`

  const h = habits(history)
  const binge = h.binge && !locked && (await byIds([h.binge.id]).catch(() => []))[0]
  const level = n => n ? Math.min(4, Math.ceil(n / 2)) : 0 // 1-2 episodes, 3-4, 5-6, 7+
  const today = new Date()
  const dayTip = (n, i) => `${t('{n} episodes', { n })} · ${new Date(today.getFullYear(), today.getMonth(), today.getDate() - (h.days.length - 1 - i)).toLocaleDateString(language(), { weekday: 'short', month: 'short', day: 'numeric' })}`
  const habitsPanel = `<div class="heat">${h.days.map((n, i) => `<i class="l${level(n)}" role="img" aria-label="${esc(dayTip(n, i))}" data-tip="${esc(dayTip(n, i))}"></i>`).join('')}</div>
    <div class="stats-row">${[[t('{n} episodes', { n: h.episodes }), t('last 26 weeks')], [t('{n} days', { n: h.streak }), t('longest streak')],
      ...(h.hour === null ? [] : [[new Date(2000, 0, 1, h.hour).toLocaleTimeString(language(), { hour: 'numeric' }), t('peak time')],
        [new Date(2026, 0, 4 + h.weekday).toLocaleDateString(language(), { weekday: 'long' }), t('busiest day')]]),
      ...(binge ? [[t('{n} episodes', { n: h.binge.n }), t('biggest binge · {title}', { title: esc(title(binge)) })]] : [])]
      .map(([n, l]) => `<div><b>${n}</b><span class="muted">${l}</span></div>`).join('')}</div>`

  const RANKS = { genres: ['Genres', x => t(x.genre)], tags: ['Tags', x => x.tag.name], studios: ['Studios', x => x.studio.name], voiceActors: ['Voice actors', x => x.voiceActor.name.userPreferred] }
  const board = () => {
    const rows = s[state.board].slice(0, 6)
    const max = rows[0]?.count || 1
    return `<table class="board"><tr><th>#</th><th></th><th>${t('Count')}</th><th>${t('Score')}</th><th>${t('Time')}</th></tr>
      ${rows.map((x, i) => `<tr><td class="accent">${i + 1}</td><td>${esc(RANKS[state.board][1](x))}</td><td>${x.count}<span class="bar" style="width:${x.count / max * 48}px"></span></td>
        <td>${x.meanScore ? num(x.meanScore, 1) : '–'}</td><td class="muted">${time(x.minutesWatched)}</td></tr>`).join('')}</table>`
  }

  const gate = !locked
    ? ''
    : `<div class="stats-gate"><div class="stats-gate-card" role="dialog" aria-labelledby="stats-gate-title">
      <h2 id="stats-gate-title">${t('See your anime stats')}</h2>
      ${locked.configured === false
        ? `<p class="muted">${t("AniList sync isn't set up in this build (no AniList Client ID).")}</p>`
        : `<p class="muted">${locked.expired ? t('Your AniList sign-in expired or was revoked, so nothing is being synced.') : t('Sign in with AniList to see your genres, how your scores compare with everyone else’s, and when you watch.')}</p>
          <p class="err"></p><button class="btn" data-stats-signin>${locked.expired ? t('Sign in again') : t('Sign in with AniList')}</button>`}
    </div></div>`
  $app.innerHTML = `<div class="page stats-wrap">${gate}<div class="stats ${locked ? 'locked' : ''}" ${locked ? 'aria-hidden="true" inert' : ''}>
    <section class="stats-box stats-head"><img src="${esc(user.avatar.large)}" alt=""><div><b>${esc(user.name)}</b><span class="muted">AniList</span></div>
      <div class="stats-strip">${strip.map(([n, l], i) => `<div><b class="stats-num ${i ? '' : 'accent'}">${n}</b><span class="muted">${l}</span></div>`).join('')}</div></section>
    <div class="stats-cols">
      <section class="stats-box"><div class="stats-title"><h3>${t('Taste profile')}</h3>${toggles('radar', [['hours', 'Hours'], ['count', 'Count']], state.radar)}</div><div data-panel="radar">${radar()}</div></section>
      <section class="stats-box"><div class="stats-title"><h3>${t('You vs. the crowd')}</h3>${verdict ? `<span class="badge">${verdict}</span>` : ''}</div>${crowdPanel}</section>
    </div>
    <section class="stats-box"><div class="stats-title"><h3>${t('Timeline')}</h3>${toggles('timeline', [['count', 'Titles'], ['hours', 'Hours'], ['score', 'Mean score']], state.timeline)}</div><div data-panel="timeline"></div>${timelineNote}</section>
    <div class="stats-cols wide-left">
      <section class="stats-box"><div class="stats-title"><h3>${t('Watch habits')}</h3><span class="muted">${t('From Kotakbase’s history')}</span></div>${habitsPanel}</section>
      <section class="stats-box"><div class="stats-title"><h3>${t('Top 6')}</h3>${toggles('board', Object.entries(RANKS).map(([k, [l]]) => [k, l]), state.board)}</div><div data-panel="board">${board()}</div></section>
    </div></div></div>`
  const draw = { radar, timeline, board }
  const timelinePanel = $app.querySelector('[data-panel="timeline"]')
  new ResizeObserver(() => { timelinePanel.innerHTML = timeline() }).observe(timelinePanel) // drawn at its width, now and on resize
  $app.onclick = async e => {
    const signin = e.target.closest('[data-stats-signin]')
    if (signin) {
      signin.disabled = true
      signin.textContent = t('Waiting for AniList…')
      const r = await sync.signIn()
      if (r.ok) return route()
      signin.disabled = false
      signin.textContent = locked.expired ? t('Sign in again') : t('Sign in with AniList')
      $app.querySelector('.stats-gate .err').textContent = r.error
      return
    }
    const b = e.target.closest('[data-stats]')
    if (!b) return
    const [panel, mode] = b.dataset.stats.split(':')
    state[panel] = mode
    b.parentElement.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b))
    $app.querySelector(`[data-panel="${panel}"]`).innerHTML = draw[panel]()
  }
}

// "View More": a home row in full. AniList rows show their top 100; your own rows (progress, list) show everything.
const MORE = {
  continue: ['Continue Watching', continueWatching],
  hidden: ['Removed from Continue Watching', async () => (await byIds(continueIds())).filter(m => progress()[m.id].hidden && !isFinished(m))],
  list: ['Your List', () => byIds(myList())],
  recommended: ['Recommended For You', recommended],
  season: ['Popular This Season', () => seasonal(100)],
  trending: ['Trending Now', () => trending(100)],
  popular: ['All Time Popular', () => allTimePopular(100)],
  upcoming: ['Fuel the Hype', () => upcoming(100)]
}
async function morePage (kind) {
  const [key, load] = MORE[kind] ?? MORE.trending
  const name = kind === 'season' ? popularThis() : manga && kind === 'continue' ? t('Continue Reading') : t(key)
  $app.innerHTML = `<div class="page"><h2>${esc(name)}</h2><p class="muted">${t('Loading…')}</p></div>`
  const list = await load()
  // shows taken out of Continue Watching can be found (and opened, then put back) from there
  const hiddenLink = kind === 'continue' && Object.values(progress()).some(p => p.hidden) ? `<a class="more" href="#/more/hidden">${t('Removed shows')}</a>` : ''
  const help = kind === 'hidden' ? `<p class="muted">${t('Open a show and press ↺ to put it back. Watching it again also brings it back.')}</p>` : ''
  $app.innerHTML = `<div class="page"><div class="row-head"><h2>${esc(name)}</h2><span class="row-links">${hiddenLink}${list.length ? surprise(kind) : ''}</span></div>${help}<div class="grid">${list.map(m => card(m, { nope: kind === 'recommended' })).join('') || `<p class="muted">${t('Nothing here yet.')}</p>`}</div></div>`
}

// Search page filters: [key, label, AniList argument, its GraphQL type, options as [value, label]]
const GENRES = ['Action', 'Adventure', 'Comedy', 'Drama', 'Ecchi', 'Fantasy', 'Horror', 'Mahou Shoujo', 'Mecha', 'Music', 'Mystery', 'Psychological', 'Romance', 'Sci-Fi', 'Slice of Life', 'Sports', 'Supernatural', 'Thriller']
const thisYear = new Date().getFullYear()
const FILTERS = [
  ['genre', 'Genre', 'genre', 'String', GENRES.map(g => [g, g])],
  ['year', 'Year', 'startDate_like', 'String', Array.from({ length: thisYear + 2 - 1960 }, (_, i) => String(thisYear + 1 - i)).map(y => [y + '%', y])],
  ['season', 'Season', 'season', 'MediaSeason', Object.entries(SEASON)],
  ['format', 'Format', 'format', 'MediaFormat', Object.entries(FORMAT)],
  ['status', 'Status', 'status', 'MediaStatus', [['RELEASING', 'Airing'], ['FINISHED', 'Finished'], ['NOT_YET_RELEASED', 'Not yet aired']]],
  ['sort', 'Sort', null, null, [['POPULARITY_DESC', 'Popularity'], ['SCORE_DESC', 'Score'], ['TRENDING_DESC', 'Trending'], ['START_DATE_DESC', 'Newest'], ['TITLE_ROMAJI', 'Title']]]
]
async function search () {
  // what was searched is kept in this page's history entry, so Back from a show returns to the same results
  const state = { q: '', ...history.state?.search }
  // manga: its own formats, and no seasons
  const filters = manga ? FILTERS.filter(([key]) => key !== 'season').map(f => f[0] === 'format' ? [...f.slice(0, 4), Object.entries(MANGA_FORMAT)] : f) : FILTERS
  $app.innerHTML = `<div class="page"><input class="search-input" placeholder="${manga ? t('Search manga…') : t('Search anime…')}" autofocus aria-label="${manga ? t('Search manga') : t('Search anime')}" value="${esc(state.q)}">
    <div class="filters">${filters.map(([key, label, , , options]) => `<label><span>${t(label)}</span><select data-filter="${key}"><option value="">${key === 'sort' ? t('Best match') : t('Any')}</option>${options.map(([v, l]) => `<option value="${esc(v)}" ${state[key] === v ? 'selected' : ''}>${esc(key === 'year' ? l : t(l))}</option>`).join('')}</select></label>`).join('')}
      ${state.tag ? `<button class="chip tag-filter" data-clear-tag aria-label="${t('Remove tag filter {tag}', { tag: esc(state.tag) })}">${t('Tag: {tag}', { tag: esc(state.tag) })} ✕</button>` : ''}</div>
    <div class="grid"></div></div>`
  const input = $app.querySelector('input')
  const grid = $app.querySelector('.grid')
  let timer
  let runId = 0
  const run = async () => {
    const id = ++runId
    history.replaceState({ ...history.state, search: state }, '')
    const args = []
    const vars = []
    const variables = {}
    if (state.q) { args.push('search: $q'); vars.push('$q: String'); variables.q = state.q }
    for (const [key, , arg, type] of [...filters, ['tag', , 'tag', 'String']]) if (arg && state[key]) { args.push(`${arg}: $${key}`); vars.push(`$${key}: ${type}`); variables[key] = state[key] }
    const filtered = args.length > (state.q ? 1 : 0)
    // nothing typed or picked: trending, as before; with only filters, the most popular match first
    const list = !args.length && !state.sort ? await trending() : await page([`sort: ${state.sort || (state.q ? 'SEARCH_MATCH' : 'POPULARITY_DESC')}`, ...args].join(', '), vars.join(', '), variables, { perPage: 50, fields: LIST_FIELDS }).then(remember)
    if (id !== runId) return // a newer search finished first
    grid.innerHTML = list.map(card).join('') || `<p class="muted">${filtered ? t('Nothing found with these filters.') : t('Nothing found.')}</p>`
  }
  input.oninput = () => { state.q = input.value.trim(); clearTimeout(timer); timer = setTimeout(run, 350) }
  $app.onchange = e => { const k = e.target.dataset.filter; if (k) { state[k] = e.target.value; run() } }
  $app.onclick = e => { const b = e.target.closest('[data-clear-tag]'); if (b) { delete state.tag; b.remove(); run() } }
  run()
}

const ago = date => {
  const days = (new Date(date) - Date.now()) / 864e5
  if (!isFinite(days)) return ''
  const rtf = new Intl.RelativeTimeFormat(language(), { numeric: 'auto' })
  const a = Math.abs(days)
  return a >= 365 ? rtf.format(Math.round(days / 365), 'year') : a >= 30 ? rtf.format(Math.round(days / 30), 'month') : rtf.format(Math.round(days), 'day')
}

// Your 1-100 score of a show (feeds Recommended); shown once you've started it, and asked for once you finish it
function ratingInput (m) {
  const r = scores()[m.id] ?? ''
  const label = r ? t('Your rating') : isFinished(m) ? t('Finished! How was it?') : t('Rate it')
  return `<label class="my-score"><span class="muted">${label}</span><input type="number" min="1" max="100" step="1" inputmode="numeric" data-rate value="${r}" aria-label="${t('Your rating')}"><span class="muted">/100</span></label>`
}
// what's typed: a whole 1-100, or 0 (empty clears it)
const toScore = v => { const n = Math.round(Number(v)); return n > 0 ? Math.min(100, n) : 0 }

// Episode cards (thumbnail, runtime, rating, title, progress, summary, air date), used on the show page and in the
// player's episode list; `highlight` is the episode outlined as current.
function episodeCards (m, zip, highlight) {
  const p = progress()[m.id]
  const watched = p?.episode ?? 1
  const fill = n => n < watched ? 100 : n === watched && p ? p.time / (p.duration || 1) * 100 : 0
  const movie = m.format === 'MOVIE' && epCount(m) === 1 // one big card with the wide, sharper banner art
  return Array.from({ length: epCount(m) }, (_, k) => k + 1).map(n => {
    const e = zip.episodes?.[n] ?? {}
    const name = e.title?.en ?? e.title?.['x-jat'] ?? t('Episode {n}', { n })
    const len = e.runtime ?? e.length ?? m.duration
    return `<button class="epc ${n === highlight ? 'current' : ''} ${movie ? 'movie' : ''}" data-ep="${n}">
        <div class="thumb" style="background-image:url('${esc((movie && m.bannerImage) || e.image || m.coverImage.extraLarge)}')">
          ${len ? `<span class="len">${esc(len)}m</span>` : ''}${e.rating ? `<span class="rate">${esc(e.rating)}</span>` : ''}
        </div>
        <div class="body">
          <b>${n}. ${esc(name)}</b>${dlButton(m, n)}
          <div class="prog"><i style="width:${fill(n)}%"></i></div>
          <p>${esc(e.overview ?? e.summary ?? (movie ? (m.description ?? '').replace(/<[^>]+>/g, '') : ''))}</p>
          <small>${esc(ago(e.airDateUtc ?? e.airdate))}</small>
        </div>
      </button>`
  }).join('')
}

async function detail (id) {
  const [m, zip] = await Promise.all([media(id), aniZip(id)])
  const p = progress()[id]
  const current = p?.episode ?? 1
  const total = epCount(m)
  const status = STATUS[m.status] ? t(STATUS[m.status]) : (m.status ?? '')
  $app.innerHTML = `<div class="show-banner" style="background-image:url('${esc(m.bannerImage ?? m.coverImage.extraLarge)}')"></div>
  <div class="show">
    <div class="show-head">
      <img src="${esc(m.coverImage.extraLarge)}" alt="">
      <div>
        <div class="show-native">${esc(m.title.native)}</div>
        <h1>${esc(title(m))}</h1>
        <div class="tags">
          <span class="pill">${p ? `${Math.min(current, total)} / ${t('{n} episodes', { n: total })}` : t('{n} episodes', { n: total })}</span>
          <span class="pill">${esc(fmt(m.format))}</span>
          <span class="pill">${esc(status)}</span>
          ${m.season ? `<span class="pill">${esc(SEASON[m.season] ? t(SEASON[m.season]) : m.season)} ${m.seasonYear}</span>` : ''}
          ${m.averageScore ? `<span class="pill score">${m.averageScore}%</span>` : ''}
          ${p?.repeating ? `<span class="pill">${t('Rewatching')}</span>` : ''}
          ${p?.repeat ? `<span class="pill">${t('Rewatched {n}×', { n: p.repeat })}</span>` : ''}
        </div>
        <p class="show-desc">${esc(plain(m.description))}</p>
      </div>
    </div>
    <div class="show-actions">
      <button class="btn" data-ep="${current}">▶ ${p ? t('Continue · Ep {n}', { n: current }) : t('Watch')}</button>
      ${listButton(m, 'sq')}
      ${inContinueWatching(m) ? `<button class="sq" data-hide-continue title="${t('Remove from Continue Watching')}" aria-label="${t('Remove from Continue Watching')}"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>` : ''}
      ${!isFinished(m) && m.status !== 'NOT_YET_RELEASED' && !(p?.episode > airedCount(m)) ? `<button class="sq" data-watched-all title="${t('Already watched: mark every episode watched')}" aria-label="${t('Already watched')}"><svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg></button>` : ''}
      ${p?.hidden && !isFinished(m) ? `<button class="sq" data-unhide title="${t('Put back in Continue Watching')}" aria-label="${t('Put back in Continue Watching')}"><svg viewBox="0 0 24 24"><path d="M4 12a8 8 0 1 0 2.4-5.7M4 4v4h4"/></svg></button>` : ''}
      <button class="sq" data-download-season title="${t('Download episodes to watch offline')}" aria-label="${t('Download episodes')}">${DL_ICON}</button>
      ${p ? ratingInput(m) : ''}
    </div>
    <div class="chips">
      ${m.genres.map(g => `<button class="chip genre" data-genre="${esc(g)}" title="${t('Search {genre} anime', { genre: esc(t(g)) })}">${esc(t(g))}</button>`).join('')}
      ${m.tags.filter(tag => !tag.isMediaSpoiler).map(tag => `<button class="chip" data-tag="${esc(tag.name)}" title="${t('Search anime tagged {tag}', { tag: esc(tag.name) })}">${esc(tag.name)}</button>`).join('')}
    </div>
    <div class="tabbar"><button class="on" data-tab="eps">${t('Episodes')}</button><button data-tab="related">${t('Related')}</button><button data-tab="similar">${t('Similar')}</button></div>
    <div class="eps">${episodeCards(m, zip, current)}</div>
    <div class="grid" data-panel="related" hidden></div>
    <div class="grid" data-panel="similar" hidden></div>
  </div>`
  sharpen($app.querySelector('.show-banner'), m.id)
  markFillers($app.querySelector('.eps'), m.id)
  // the open tab is kept in this page's history entry, so coming back to the page reopens it
  const showTab = tab => {
    history.replaceState({ ...history.state, tab }, '')
    $app.querySelectorAll('[data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === tab))
    $app.querySelector('.eps').hidden = tab !== 'eps'
    $app.querySelectorAll('[data-panel]').forEach(g => { g.hidden = g.dataset.panel !== tab })
    const grid = $app.querySelector(`[data-panel="${tab}"]`)
    if (grid && !grid.dataset.loaded) {
      grid.dataset.loaded = 1
      grid.innerHTML = `<p class="muted">${t('Loading…')}</p>`
      ;({ similar, related })[tab](m.id).then(list => { grid.innerHTML = list.map(card).join('') || `<p class="muted">${tab === 'similar' ? t('No similar anime found.') : t('No related anime found.')}</p>` },
        err => { delete grid.dataset.loaded; grid.innerHTML = `<p class="err">${esc(err.message)}</p>` })
    }
  }
  if (history.state?.tab) showTab(history.state.tab)
  $app.onchange = e => {
    if (!e.target.matches('[data-rate]')) return
    const n = toScore(e.target.value)
    const { [m.id]: old, ...rest } = scores()
    if (n !== (old ?? 0)) save(K('scores'), n ? { ...rest, [m.id]: n } : rest)
    e.target.closest('.my-score').replaceWith(document.createRange().createContextualFragment(ratingInput(m)))
  }
  $app.onclick = e => {
    const tab = e.target.closest('[data-tab]')?.dataset.tab
    if (tab) return showTab(tab)
    const chip = e.target.closest('[data-genre], [data-tag]')
    if (chip) {
      // a new history entry with the filter preset, so Back returns to this show where it was scrolled
      history.replaceState({ ...history.state, scroll: $app.scrollTop }, '')
      history.pushState({ search: { q: '', ...chip.dataset } }, '', '#/search')
      return route()
    }
    if (e.target.closest('[data-hide-continue]')) {
      const p = progress()[m.id]
      // a rewatch given up: completed again (not dropped, not counted)
      if (p.repeating) save('progress', { ...progress(), [m.id]: { episode: Math.max(p.episode, epCount(m)), time: 1, duration: 1, finished: true, repeat: p.repeat, at: Date.now() } })
      else save('progress', { ...progress(), [m.id]: { ...p, hidden: true } })
      return route()
    }
    // seen elsewhere: counts as finished, so it leaves Continue Watching and Recommended and feeds Recommended instead;
    // an airing show is only caught up to what's out, and waits in Continue Watching for the next episode
    if (e.target.closest('[data-watched-all]')) {
      markWatched(m, airedCount(m))
      return route()
    }
    if (e.target.closest('[data-unhide]')) {
      const { hidden, ...entry } = progress()[m.id]
      save('progress', { ...progress(), [m.id]: entry })
      return route()
    }
    if (e.target.closest('[data-download-season]')) return sources(m, Math.min(current, epCount(m)), { download: 'season' })
    const dl = e.target.closest('[data-dl-ep]')
    if (dl) return sources(m, +dl.dataset.dlEp, { download: 'episode' })
    const b = e.target.closest('[data-ep]')
    if (b) sources(m, +b.dataset.ep)
  }
  // right-click an episode: mark it (and everything before it) watched, or it (and everything after it) unwatched
  $app.oncontextmenu = e => {
    const b = e.target.closest('.eps [data-ep]')
    if (!b) return
    e.preventDefault()
    const n = +b.dataset.ep
    contextMenu(e, [
      [t('Mark watched up to episode {n}', { n }), () => markWatched(m, n)],
      [t('Mark unwatched from episode {n}', { n }), () => markUnwatched(m, n)]
    ], route)
  }
}

// A manga's page: what AniList knows, and your progress set by hand (there's no reader yet)
async function mangaDetail (id) {
  const m = await media(id)
  const p = progress()[id]
  const read = chaptersRead(m)
  const total = epCount(m)
  const status = STATUS[m.status] ? t(STATUS[m.status]) : (m.status ?? '')
  const count = total < Infinity ? `${read} / ${total}` : String(read)
  $app.innerHTML = `<div class="show-banner" style="background-image:url('${esc(m.bannerImage ?? m.coverImage.extraLarge)}')"></div>
  <div class="show">
    <div class="show-head">
      <img src="${esc(m.coverImage.extraLarge)}" alt="">
      <div>
        <div class="show-native">${esc(m.title.native)}</div>
        <h1>${esc(title(m))}</h1>
        <div class="tags">
          <span class="pill">${t('Chapters read')}: ${count}</span>
          <span class="pill">${esc(fmt(m.format))}</span>
          <span class="pill">${esc(status)}</span>
          ${m.startDate?.year ? `<span class="pill">${m.startDate.year}</span>` : ''}
          ${m.averageScore ? `<span class="pill score">${m.averageScore}%</span>` : ''}
        </div>
        <p class="show-desc">${esc(plain(m.description))}</p>
      </div>
    </div>
    <div class="show-actions">
      ${read >= total ? '' : ext.hasManga() ? `<button class="btn" data-read-ch="${m.id}">${t('Read chapter {n}', { n: read + 1 })}</button>` : `<button class="btn" data-read="${m.id}">${t('Mark chapter {n} read', { n: read + 1 })}</button>`}
      ${listButton(m, 'sq')}
      <label class="my-score"><span class="muted">${t('Chapters read')}</span><input type="number" min="0" ${total < Infinity ? `max="${total}"` : ''} step="1" inputmode="numeric" data-chapters value="${read}" aria-label="${t('Chapters read')}"></label>
      ${p ? ratingInput(m) : ''}
    </div>
    <div class="chips">${m.genres.map(g => `<button class="chip genre" data-genre="${esc(g)}">${esc(t(g))}</button>`).join('')}</div>
    <div class="tabbar"><button class="on" data-tab="chapters">${t('Chapters')}</button><button data-tab="related">${t('Related')}</button><button data-tab="similar">${t('Similar')}</button></div>
    <div class="chapters" data-panel="chapters"></div>
    <div class="grid" data-panel="related" hidden></div>
    <div class="grid" data-panel="similar" hidden></div>
  </div>`
  sharpen($app.querySelector('.show-banner'), m.id)
  const showTab = tab => {
    history.replaceState({ ...history.state, tab }, '')
    $app.querySelectorAll('[data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === tab))
    $app.querySelectorAll('[data-panel]').forEach(g => { g.hidden = g.dataset.panel !== tab })
    const grid = $app.querySelector(`[data-panel="${tab}"]`)
    if (grid.dataset.loaded) return
    grid.dataset.loaded = 1
    grid.innerHTML = `<p class="muted">${t('Loading…')}</p>`
    if (tab === 'chapters') return chapterList(m, grid).then(c => { reading = c }, err => { delete grid.dataset.loaded; grid.innerHTML = `<p class="err">${esc(err.message)}</p>` })
    ;({ similar, related })[tab](m.id).then(list => { grid.innerHTML = list.map(card).join('') || `<p class="muted">${t('Nothing here yet.')}</p>` },
      err => { delete grid.dataset.loaded; grid.innerHTML = `<p class="err">${esc(err.message)}</p>` })
  }
  let reading = null // the chapter list's { series, rows, results }, once drawn
  showTab(['related', 'similar'].includes(history.state?.tab) ? history.state.tab : 'chapters')
  $app.onchange = e => {
    if (e.target.matches('[data-rate]')) {
      const n = toScore(e.target.value)
      const { [m.id]: old, ...rest } = scores()
      if (n !== (old ?? 0)) save(K('scores'), n ? { ...rest, [m.id]: n } : rest)
      return e.target.closest('.my-score').replaceWith(document.createRange().createContextualFragment(ratingInput(m)))
    }
    if (e.target.matches('[data-series]')) { // "Source": the right series, picked by hand, kept for next time
      const r = reading.results[e.target.value]
      if (!r) return
      save('mangaSources', { ...load('mangaSources', {}), [m.id]: { ext: r.ext, id: r.id } })
      const grid = $app.querySelector('[data-panel="chapters"]')
      delete grid.dataset.loaded
      return showTab('chapters')
    }
    if (e.target.matches('[data-prefer-original]')) {
      save('preferOriginal', e.target.checked)
      delete $app.querySelector('[data-panel="chapters"]').dataset.loaded
      return showTab('chapters')
    }
    if (!e.target.matches('[data-chapters]')) return
    const n = Math.max(0, Math.min(total, Math.round(Number(e.target.value)) || 0))
    if (n > read) markWatched(m, n)
    else if (n < read) markUnwatched(m, n + 1) // n + 1: the chapter you're on again; 0 takes it out of Continue Reading
    if (n !== read) route()
  }
  $app.onclick = e => {
    const tab = e.target.closest('[data-tab]')?.dataset.tab
    if (tab) return showTab(tab)
    const ch = e.target.closest('[data-chapter]')
    if (ch) return readChapter(m, reading.series, reading.rows, +ch.dataset.chapter)
    const chip = e.target.closest('[data-genre]')
    if (chip) {
      history.replaceState({ ...history.state, scroll: $app.scrollTop }, '')
      history.pushState({ search: { q: '', ...chip.dataset } }, '', '#/search')
      return route()
    }
  }
}

// ---- reading manga, from manga extensions ----
// chapters done: the one you're on isn't, unless it's the last one there is
const chaptersRead = m => { const p = progress()[m.id]; return p ? p.episode - (p.time >= p.duration * 0.9 ? 0 : 1) : 0 }
// the languages to read in: Settings' subtitle languages, as 2-letter codes
const readLangs = () => [...new Set(player.langPrefs('subLangs').map(k => LANGS[k]?.[1]).filter(Boolean))]
// a manga's matches in your manga extensions, asked once per app start: { results, errors }
const seriesSearch = m => once('series' + m.id, () => ext.mangaSearch({ titles: titlesOf(m), anilistId: m.id, malId: m.idMal ?? null }))
// the series to read it from: the one picked by hand, else the one that's clearly it; null when there's none
async function seriesFor (m) {
  const { results } = await seriesSearch(m)
  const picked = load('mangaSources', {})[m.id]
  return results.find(r => r.ext === picked?.ext && r.id === picked?.id) ?? pickSeries(m, results)
}
// rows picked from the series' whole list each time, so the "Prefer original groups" toggle needs no new download
const preferOriginal = () => load('preferOriginal', true)
const chapterListOf = series => once('chapters' + series.ext + series.id, () => ext.mangaChapters(series.ext, series.id, readLangs()))
const chaptersOf = async series => chapterRows(await chapterListOf(series), readLangs(), preferOriginal())

// The manga page's Chapters tab, drawn into el: the source picker, then a row per chapter; returns what was drawn
async function chapterList (m, el) {
  if (!ext.hasManga()) { el.innerHTML = `<p class="muted">${t('No manga extensions enabled. Add one in Extensions.')}</p>`; return null }
  const { results, errors } = await seriesSearch(m)
  const series = await seriesFor(m)
  const picker = results.length
    ? `<label class="ch-pick"><span class="muted">${t('Source')}</span><select data-series>${series ? '' : `<option value="">${t('Pick the right series')}</option>`}${results.map((r, i) => `<option value="${i}" ${r === series ? 'selected' : ''}>${esc(r.title)} · ${esc(r.extName)}</option>`).join('')}</select></label>`
    : ''
  if (!series) {
    el.innerHTML = `<div class="ch-src">${picker}</div>` + `<p class="muted">${results.length ? t('Pick the right series') : t('None of your manga extensions has this manga.')}</p>${errors.map(x => `<p class="err">${esc(x)}</p>`).join('')}`
    return { results }
  }
  const rows = await chaptersOf(series)
  const read = chaptersRead(m)
  const next = rows.findIndex(r => r.number != null && r.number > read)
  // only when some chapters are copies a mirror site re-uploaded
  const toggle = (await chapterListOf(series)).some(c => c.mirror)
    ? `<label class="ch-orig" title="${esc(t("When a group and a site that re-uploads it both have a chapter, read the group's own"))}"><input type="checkbox" data-prefer-original ${preferOriginal() ? 'checked' : ''}> ${t('Prefer original groups')}</label>`
    : ''
  el.innerHTML = `<div class="ch-src">${picker}${toggle}</div>` + (rows.map((r, i) => `<button class="ch-row ${r.number != null && r.number <= read ? 'read' : ''} ${i === next ? 'next' : ''}" data-chapter="${i}">
      <b>${r.number != null ? t('Chapter {n}', { n: r.number }) : esc(r.title || '—')}</b><span>${r.number != null ? esc(r.title) : ''}</span><span class="muted">${esc(r.group)}</span></button>`).join('') ||
    `<p class="muted">${t('Nothing here yet.')}</p>`)
  return { series, rows, results }
}

// Opens the reader on rows[i]. Reaching a chapter's end counts it read (never lowers your progress: 10.5 counts as 10).
function readChapter (m, series, rows, i) {
  let changed = false
  openReader({
    title: title(m),
    chapters: rows,
    index: i,
    loadPages: row => ext.mangaPages(series.ext, row.id),
    // Korean and Chinese comics are mostly webtoons, read as one long strip; Japanese manga reads right to left
    mode: load('readerMode', {})[m.id] ?? (['KR', 'CN', 'TW'].includes(m.countryOfOrigin) ? 'vertical' : 'rtl'),
    onMode: mode => save('readerMode', { ...load('readerMode', {}), [m.id]: mode }),
    onRead: row => {
      const n = Math.floor(row.number ?? 0)
      if (n <= chaptersRead(m)) return
      markWatched(m, n)
      logWatched(m, n, n >= epCount(m))
      changed = true
    },
    onClose: () => { if (changed) { history.replaceState({ ...history.state, scroll: $app.scrollTop }, ''); route() } }
  })
}
// "Read chapter n" (home, the manga page): the first chapter numbered n there is, or the one after it
async function readFrom (m, n) {
  try {
    const series = await seriesFor(m)
    if (!series) { notice(t('None of your manga extensions has this manga.')); location.hash = showHref(m); return }
    const rows = await chaptersOf(series)
    const i = rows.findIndex(r => r.number != null && r.number >= n)
    if (i < 0) return notice(t('Nothing here yet.'))
    readChapter(m, series, rows, i)
  } catch (e) { notice(e.message) }
}

// A small right-click menu of [label, action] items; `after` runs once an item was picked
function contextMenu (e, items, after) {
  document.querySelector('.app-cm')?.remove()
  const menu = document.createElement('div')
  menu.className = 'cm app-cm'
  menu.innerHTML = items.map(([label], i) => `<button data-i="${i}">${esc(label)}</button>`).join('')
  document.body.append(menu)
  menu.style.width = 'auto'
  menu.style.left = Math.min(e.clientX, innerWidth - menu.offsetWidth - 8) + 'px'
  menu.style.top = Math.min(e.clientY, innerHeight - menu.offsetHeight - 8) + 'px'
  const close = () => { menu.remove(); removeEventListener('pointerdown', outside, true); removeEventListener('keydown', onKey, true); $app.removeEventListener('scroll', close) }
  const outside = ev => { if (!menu.contains(ev.target)) close() }
  const onKey = ev => { if (ev.key === 'Escape') close() }
  addEventListener('pointerdown', outside, true)
  addEventListener('keydown', onKey, true)
  $app.addEventListener('scroll', close)
  menu.onclick = ev => {
    const i = ev.target.closest('[data-i]')?.dataset.i
    if (i == null) return
    close()
    items[i][1]()
    after?.()
  }
  menu.querySelector('button').focus()
}

async function extensionsPage () {
  await ext.ready.catch(() => {})
  const list = Object.values(ext.configs).filter(c => (c.type === 'manga') === manga)
  $app.innerHTML = `<div class="page">
    <h2>${t('Extensions')}</h2>
    <p class="muted">${t('Paste a Hayase extension manifest URL (https://…/index.json, gh:user/repo or npm:package).')}</p>
    <form class="add"><input placeholder="${t('Manifest URL')}" aria-label="${t('Manifest URL')}" required><button class="btn">${t('Add')}</button></form>
    <div class="err" id="ext-err"></div>
    ${list.length ? '' : `<p class="muted">${t('No extensions installed.')}</p>`}
    ${list.map(c => {
      const s = ext.settings[c.id]
      return `<div class="ext">
        <img src="${esc(c.icon)}" alt="">
        <div class="grow">
          <b>${esc(c.name)}</b> <span class="muted">v${esc(c.version)} · ${esc(c.type)} · ${esc(c.media ?? '')} · ${t('{level} accuracy', { level: esc(t(c.accuracy)) })}</span>${c.deprecated ? `<span class="badge">${t('Deprecated')}</span>` : ''}
          <div class="muted">${esc(c.description ?? '')}</div>
          ${c.type !== 'torrent' && c.type !== 'manga' ? `<div class="muted">${t('Only torrent extensions are used by Kotakbase.')}</div>` : ''}
          ${Object.entries(c.options ?? {}).map(([k, o]) => `<label>${esc(o.description ?? k)}
            ${o.type === 'boolean'
              ? `<input type="checkbox" data-opt="${esc(c.id)}" data-key="${esc(k)}" ${(s.options[k] ?? o.default) ? 'checked' : ''}>`
              : o.type === 'select'
                ? `<select data-opt="${esc(c.id)}" data-key="${esc(k)}">${(o.values ?? []).map(v => `<option ${(s.options[k] ?? o.default) === v ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select>`
                : `<input type="${o.type === 'number' ? 'number' : 'text'}" data-opt="${esc(c.id)}" data-key="${esc(k)}" value="${esc(s.options[k] ?? o.default ?? '')}">`}
          </label>`).join('')}
        </div>
        <label><input type="checkbox" data-enable="${esc(c.id)}" ${s.enabled ? 'checked' : ''}> ${t('Enabled')}</label>
        <button class="btn ghost" data-remove="${esc(c.id)}">${t('Delete')}</button>
      </div>`
    }).join('')}
  </div>`
  $app.querySelector('form').onsubmit = async e => {
    e.preventDefault()
    const err = document.getElementById('ext-err')
    err.textContent = t('Installing…')
    try { await ext.importRepo(e.target.querySelector('input').value) } catch (x) { return extensionsPage().then(() => { document.getElementById('ext-err').textContent = x.message }) }
    extensionsPage()
  }
  $app.onchange = e => {
    const el = e.target
    if (el.dataset.enable) ext.setEnabled(el.dataset.enable, el.checked)
    if (el.dataset.opt) ext.setOption(el.dataset.opt, el.dataset.key, el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value)
  }
  $app.onclick = e => { const id = e.target.closest('[data-remove]')?.dataset.remove; if (id) { ext.remove(id); extensionsPage() } }
}

// Ordered language preferences: the player uses the first one a release actually has.
function settingsPage () {
  // the subtitle list can also hold "Signs & Songs" (on-screen text and lyrics only), ranked like a language
  const names = { ...Object.fromEntries(Object.entries(LANGS).map(([k, [n]]) => [k, t(n)])), [SIGNS]: t('Signs & Songs') }
  const section = (key, heading, help) => {
    const list = player.langPrefs(key)
    const rest = [...(key === 'subLangs' ? [SIGNS] : []), ...Object.keys(LANGS)].filter(k => !list.includes(k))
    return `<h3>${heading}</h3><p class="muted">${help}</p>
      <ol class="prio">${list.map((k, i) => `<li><b>${i + 1}</b><span>${esc(names[k] ?? k)}</span>
        <button data-key="${key}" data-move="${i}" data-dir="-1" ${i === 0 ? 'disabled' : ''} aria-label="${t('Move up')}">↑</button>
        <button data-key="${key}" data-move="${i}" data-dir="1" ${i === list.length - 1 ? 'disabled' : ''} aria-label="${t('Move down')}">↓</button>
        <button data-key="${key}" data-del="${i}" aria-label="${t('Remove')}">✕</button></li>`).join('')}</ol>
      <label class="prio-add"><select data-add="${key}" aria-label="${heading}"><option value="">${t('+ Add language…')}</option>${rest.map(k => `<option value="${k}">${esc(names[k])}</option>`).join('')}</select></label>`
  }
  const saved = load('language', null)
  $app.innerHTML = `<div class="page settings"><h2>${t('Settings')}</h2>
    <h3>${t('Language')}</h3>
    <label class="prio-add"><select data-language aria-label="${t('Language')}"><option value="">${t('System ({language})', { language: LANGUAGES[pickLanguage(null, navigator.languages)] })}</option>${Object.entries(LANGUAGES).map(([code, name]) => `<option value="${code}" ${saved === code ? 'selected' : ''}>${name}</option>`).join('')}</select></label>
    ${section('audioLangs', t('Audio language'), t('For releases with more than one audio track (e.g. dual audio). If none of these are in the file, its default track plays.'))}
    ${section('subLangs', t('Subtitle language'), t('The first of these the file has is turned on; Signs & Songs translates only on-screen text and lyrics. If none are in the file, a Signs & Songs track is used if there is one, otherwise subtitles stay off. Leave the list empty to always turn them off.'))}
    <h3>${t('Sort sources by')}</h3>
    <p class="muted">${t('Which list puts a source on top in the source picker and Auto Select, when its name says what languages it has. The other list breaks ties.')}</p>
    ${[['audio', t('Audio language first')], ['subs', t('Subtitle language first')]].map(([v, l]) => `<label class="check"><input type="radio" name="langFirst" value="${v}" ${load('langFirst', 'audio') === v ? 'checked' : ''}> ${l}</label>`).join('')}
    <h3>${t('Player')}</h3>
    ${[['builtin', t('Built-in')], ['mpv', t('mpv: plays every audio and video format, including Dolby and DTS audio')]].map(([v, l]) => `<label class="check"><input type="radio" name="player" value="${v}" ${load('player', 'builtin') === v ? 'checked' : ''}> ${l}</label>`).join('')}
    <label class="check"><input type="checkbox" data-mpv-auto ${load('mpvAuto', true) ? 'checked' : ''}> ${t("With the built-in player, use mpv for releases whose audio it can't play (Dolby, DTS)")}</label>
    ${hasMpv ? '' : `<p class="err">${t('mpv is missing from this installation, so the built-in player is used.')}</p>`}
    <h3>${t('Notifications')}</h3>
    <label class="check"><input type="checkbox" data-notify ${load('notify', true) ? 'checked' : ''}> ${t('Tell me when a new episode of a show I follow is out (checked every 30 minutes while Kotakbase is open)')}</label>
    ${DISCORD ? `<h3>Discord</h3>
    <label class="check"><input type="checkbox" data-discord ${load('discord', true) ? 'checked' : ''}> ${t("Show what I'm watching on my Discord profile (needs the Discord desktop app)")}</label>` : ''}
    <h3>${t('Closing the window')}</h3>
    <label class="check"><input type="checkbox" data-tray ${load('closeToTray', true) ? 'checked' : ''}> ${t('Keep Kotakbase running in the tray when the window is closed (quit from its tray icon). Turn off to quit on close.')}</label>
    <h3>AniList</h3>
    <div data-anilist></div>
    <h3>${t('Updates')}</h3>
    <div data-updates></div>
    <h3>${t('Your data')}</h3>
    <p class="muted">${t('Back up your progress, list, history, ratings, extensions and settings to a file, or restore them from one.')}</p>
    <div class="actions"><button class="btn ghost" data-export>${t('Export backup')}</button><button class="btn ghost" data-import>${t('Import backup')}</button><input type="file" accept=".json,application/json" hidden data-import-file></div>
    <div class="err" id="data-err"></div>
    <h3>${t('Report a problem')}</h3>
    <p class="muted">${t('Copies your app version, system and recent errors, with your user name and sign-in tokens left out. Paste it into a bug report at github.com/runley/kotakbase/issues. Nothing is sent automatically.')}</p>
    <div class="actions"><button class="btn ghost" data-diagnostics>${t('Copy diagnostics')}</button></div>
  </div>`
  sync.settings($app.querySelector('[data-anilist]'))
  drawUpdate()
  const update = (key, fn) => { const list = player.langPrefs(key); fn(list); save(key, list); settingsPage() }
  $app.onclick = e => {
    if (e.target.closest('[data-export]')) return exportData()
    if (e.target.closest('[data-diagnostics]')) return copyDiagnostics()
    if (e.target.closest('[data-import]')) return $app.querySelector('[data-import-file]').click()
    const b = e.target.closest('button[data-key]')
    if (!b) return
    if (b.dataset.del) update(b.dataset.key, l => l.splice(+b.dataset.del, 1))
    if (b.dataset.move) update(b.dataset.key, l => { const i = +b.dataset.move; const j = i + +b.dataset.dir; [l[i], l[j]] = [l[j], l[i]] })
  }
  $app.onchange = e => {
    // the whole app is drawn in the chosen language at start, so switching reloads it
    if (e.target.matches('[data-language]')) return changeLanguage(e.target.value)
    if (e.target.matches('[data-notify]')) return save('notify', e.target.checked)
    if (e.target.name === 'langFirst') return save('langFirst', e.target.value)
    if (e.target.name === 'player') return save('player', e.target.value)
    if (e.target.matches('[data-mpv-auto]')) return save('mpvAuto', e.target.checked)
    if (e.target.matches('[data-discord]')) return save('discord', e.target.checked)
    if (e.target.matches('[data-tray]')) { save('closeToTray', e.target.checked); return window.native.closeToTray(e.target.checked) }
    if (e.target.matches('[data-import-file]')) return importData(e.target.files[0]).catch(err => { document.getElementById('data-err').textContent = err.message })
    const k = e.target.dataset.add
    if (k && e.target.value) update(k, l => l.push(e.target.value))
  }
}

// Backup: everything Kotakbase keeps, except the home-row caches (re-downloaded anyway) and AniList sync's own state
// (tied to the sign-in, which isn't in the backup)
const backupKeys = () => Object.keys(localStorage).filter(k => !k.startsWith('list:') && !k.startsWith('anilist') && !k.endsWith(REC_POOL) && k !== 'deviceId')
function exportData () {
  const data = Object.fromEntries(backupKeys().map(k => [k, localStorage.getItem(k)]))
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([JSON.stringify({ kotakbase: 1, exported: new Date().toISOString(), data }, null, 1)], { type: 'application/json' }))
  link.download = `kotakbase-backup-${new Date().toISOString().slice(0, 10)}.json`
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 60000)
}
// A backup file replaces what's here (after asking); anything that isn't a Kotakbase backup is refused untouched
async function importData (file) {
  if (!file) return
  const notBackup = new Error(t("That file isn't a Kotakbase backup."))
  let backup
  try { backup = JSON.parse(await file.text()) } catch { throw notBackup }
  const data = backup?.kotakbase === 1 && backup.data
  if (!data || typeof data !== 'object' || !Object.values(data).every(v => typeof v === 'string')) throw notBackup
  if (!await ask(t('Import backup?'), `<p>${t('Your progress, list, history, ratings, extensions and settings will be replaced with the backup from {date}.', { date: esc(new Date(backup.exported).toLocaleString(language())) })}</p>`, t('Replace'))) return
  backupKeys().forEach(k => localStorage.removeItem(k))
  stored.clear()
  for (const [k, v] of Object.entries(data)) localStorage.setItem(k, v)
  location.reload()
}

// ---- sources ----
const size = b => b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(0) + ' MB'

// ani.zip: per-episode titles/thumbnails/summaries plus AniDB/TVDB/etc ids that extensions use
const zipCache = new Map()
// AniList banners are only 1900×400, blurry when stretched over a big screen; TVDB's background art (via ani.zip)
// is usually 1920×1080. Swap it in once it has loaded; keep the AniList one when there is none.
// shortcut: TVDB art is per series, so a later season can get the first season's art; fine for a backdrop.
function sharpen (el, id) {
  aniZip(id).then(z => {
    const url = z.images?.find(i => i.coverType === 'Fanart')?.url
    if (!url || !el) return
    const img = new Image()
    img.onload = () => { el.style.backgroundImage = `url("${encodeURI(url)}")` }
    img.src = url
  })
}

const aniZip = id => {
  // episode titles/thumbnails for newly aired episodes: refetch after an hour
  const hit = zipCache.get(id)
  if (!hit || Date.now() - hit.at > 3600 * 1000) zipCache.set(id, { at: Date.now(), promise: fetch(`https://api.ani.zip/mappings?anilist_id=${id}`).then(r => r.json()).catch(() => ({})) })
  return zipCache.get(id).promise
}

// AniFillerPedia (CC BY-NC-SA): episodes marked filler or mixed (part filler), by AniList id; unresearched ones get nothing
const fillerCache = new Map()
const FILLER_API = 'https://anifillerpedia.wiki/api/v1'
const fillers = id => {
  const hit = fillerCache.get(id)
  if (!hit || Date.now() - hit.at > 3600 * 1000) {
    fillerCache.set(id, {
      at: Date.now(),
      promise: (async () => {
        const s = (await (await fetch(`${FILLER_API}/series?anilist_id=${id}`)).json()).items?.[0]
        if (!s) return {}
        const eps = await (await fetch(`${FILLER_API}/series/${s.id}/episodes`)).json()
        return Object.fromEntries(eps.filter(e => e.status === 'filler' || e.status === 'mixed').map(e => [e.episode_number, e.status]))
      })().catch(() => ({}))
    })
  }
  return fillerCache.get(id).promise
}
// outlines filler episode cards and tags them under their summary once the data comes; the list never waits for it
function markFillers (list, id) {
  fillers(id).then(f => {
    for (const [n, kind] of Object.entries(f)) {
      const card = list?.querySelector(`.epc[data-ep="${n}"]`)
      if (!card || card.classList.contains('filler')) continue
      card.classList.add('filler', kind)
      card.querySelector('small').insertAdjacentHTML('beforeend', `<span class="filler-tag" title="${t('From AniFillerPedia')}">${kind === 'mixed' ? t('Part filler') : t('Filler')}</span>`)
    }
  })
}

// whether a show continues another (a season 2, a part 2); unknown counts as yes, which changes nothing
const hasPrequel = id => once('prequel' + id, () =>
  anilist('query($id: Int) { Media(id: $id) { relations { edges { relationType node { type } } } } }', { id })
    .then(d => d.Media.relations.edges.some(e => e.relationType === 'PREQUEL' && e.node.type === 'ANIME'), () => true))

async function mappings (id, episode) {
  try {
    const res = await aniZip(id)
    let ep = withTvdbNumbers(res.episodes, episode)
    const mp = res.mappings ?? {}
    // A franchise's first season starts at episode 1. An offset there is the database counting an extra TVDB episode
    // (Food Wars: episode 1 mapped to S01E02), so its own number is used, and no TVDB episode id
    if (ep.seasonNumber === 1 && ep.absoluteEpisodeNumber !== episode && !await hasPrequel(id)) ep = { ...ep, absoluteEpisodeNumber: episode, episodeNumber: episode, tvdbId: undefined }
    return { anidbAid: mp.anidb_id, anidbEid: ep.anidbEid, tvdbId: mp.thetvdb_id, tvdbEId: ep.tvdbId, imdbId: mp.imdb_id, tmdbId: mp.themoviedb_id, malId: mp.mal_id, kitsuId: mp.kitsu_id, absoluteEpisodeNumber: ep.absoluteEpisodeNumber, tvdbSeason: ep.seasonNumber, tvdbSeasonEpisode: ep.episodeNumber }
  } catch { return {} }
}

// Same title list Hayase builds: all titles + synonyms, plus "S2" variants of "Season 2" / "2nd Season".
function titles (m) {
  const out = []
  for (const t of new Set([...Object.values(m.title), ...m.synonyms].filter(t => t?.length > 3))) {
    for (const v of t.includes('-') ? [t, t.replaceAll('-', '')] : [t]) {
      out.push(v)
      const s = v.match(/Season (\d)/i) ?? v.match(/(\d)(?:nd|rd|th) Season/i)
      if (s) out.push(v.replace(s[0], `S${s[1]}`))
    }
  }
  return out
}

const ICON = {
  check: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" class="fill"/><path d="m7.5 12.5 3 3 6-6.5" class="tick"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M14 3H6v18h12V7zM14 3v4h4"/></svg>',
  folder: '<svg viewBox="0 0 24 24"><path d="M3 6h7l2 2h9v11H3z" class="fill"/></svg>',
  best: '<svg viewBox="0 0 24 24"><path d="M12 3v12M7 10l5 5 5-5M5 20h14"/></svg>'
}
const RESOLUTIONS = [['2160', '2160p'], ['1080', '1080p'], ['720', '720p'], ['540', '540p'], ['480', '480p'], ['', 'Any']] // 'Any' is translated where it's shown
const MANUAL = /^(magnet:\?|[0-9a-f]{40}$|https?:\/\/\S+\.torrent(\?|$))/i
const seedClass = n => n >= 25 ? 'good' : n >= 5 ? 'ok' : 'bad'

// Results are sorted by the audio and subtitle priority lists in Settings (audio or subtitles first, also a setting),
// and Auto Select takes the top one that can stream. Results from dub-only extensions count as English audio.
const resultLanguages = r => audioLanguages([...(r.titles ?? [r.title])], [...r.extensions].some(id => ext.configs[id]?.media === 'dub'))
// a release that names no subtitle language is taken as English-subbed, the norm for the sources Kotakbase searches
const resultSubs = r => { const s = subLanguages([...(r.titles ?? [r.title])]); return s.size ? s : new Set(['eng']) }
const multiSubs = r => releaseTags([...(r.titles ?? [r.title])]).some(tag => tag.label === 'Multi Subs')
const byLanguage = results => rankByLanguage(results, { audio: player.langPrefs('audioLangs'), subs: player.langPrefs('subLangs'), first: load('langFirst', 'audio') }, resultLanguages, resultSubs, multiSubs)
const autoPick = results => pickAuto(results)

// mpv plays every audio format; the built-in player can't play Dolby (DDP, AC3, TrueHD) or DTS. Settings → Player.
let hasMpv = false
window.native.mpv.available().then(on => { hasMpv = on })
const autoMpv = () => hasMpv && load('mpvAuto', true)
const usesMpv = r => hasMpv && (load('player', 'builtin') === 'mpv' || (autoMpv() && unplayableAudio([...(r.titles ?? [r.title ?? ''])])))
// a release that would play without sound
const silent = r => !usesMpv(r) && unplayableAudio([...(r.titles ?? [r.title])])

// take the group from whichever extension's copy of the name it can be read from
const groupOf = r => [...(r.titles ?? [r.title ?? ''])].map(name => parseRelease(name).group).find(Boolean)
// The release group picked for a show, so its next episode offers that group first
function rememberSource (m, r) {
  const group = groupOf(r)
  if (group) save('sources', { ...load('sources', {}), [m.id]: { group } })
}

// Audio languages as short tags (JP, EN, CN, …), read from the release's names like Auto Select does
const SHORT = { jpn: 'JP', chi: 'CN', kor: 'KR', ukr: 'UA', kaz: 'KZ' } // country-style where it's the familiar form; else the 2-letter code
const short = k => SHORT[k] ?? LANGS[k]?.[1]?.toUpperCase() ?? k
// audio: filled tags; subtitles: outlined, only when the name states them ("Multi Subs" already has its own tag)
const langTags = (r, multiSubs) => [...resultLanguages(r)].map(k => `<i class="lang" title="${t('Audio: {language}', { language: esc(t(LANGS[k]?.[0] ?? k)) })}">${esc(short(k))}</i>`).join('') +
  (multiSubs ? '' : [...subLanguages([...(r.titles ?? [r.title])])].map(k => `<i class="sub" title="${t('Subtitles: {language}', { language: esc(t(LANGS[k]?.[0] ?? k)) })}">${esc(short(k))}</i>`).join(''))

function sourceCard (r, k, lastUsed) {
  const tags = releaseTags([...(r.titles ?? [r.title])])
  const group = groupOf(r)
  const batch = r.type === 'batch'
  const exts = [...r.extensions].map(id => ext.configs[id]).filter(Boolean)
  return `<button class="rel" data-k="${k}">
    <span class="rel-check ${esc(r.accuracy)}" title="${t('{level} accuracy', { level: esc(t(r.accuracy)) })}">${ICON.check}</span>
    <span class="rel-icon ${batch ? 'folder' : r.type === 'best' ? 'best' : ''}">${batch ? ICON.folder : r.type === 'best' ? ICON.best : ICON.file}</span>
    <span class="rel-main">
      <b>${esc(group || r.title)}${lastUsed ? `<span class="badge">${t('Last used')}</span>` : ''}</b>
      <span class="rel-name">${esc(r.title)}</span>
      <span class="rel-meta">${batch ? `<i class="rel-batch">${t('Batch')}</i> · ` : ''}<em class="${seedClass(r.seeders)}">${t('{n} seeders', { n: esc(r.seeders) })}</em> · ${size(r.size)}${r.date.getTime() ? ` · ${esc(ago(r.date))}` : ''}</span>
    </span>
    <span class="rel-side">
      <span class="rel-exts">${exts.map(c => `<img src="${esc(c.icon)}" alt="${esc(c.name)}" title="${esc(c.name)}">`).join('')}</span>
      <span class="rel-tags">${silent(r) ? `<i class="noaudio" title="${t('Its audio is Dolby (DDP, AC3, TrueHD) or DTS, which Kotakbase cannot play: the video would be silent')}">${t('No audio')}</i>` : ''}${tags.map(tag => `<i class="${tag.kind}">${esc(tag.label)}</i>`).join('')}${langTags(r, tags.some(tag => tag.label === 'Multi Subs'))}</span>
    </span>
  </button>`
}

// opts.download: 'season' or 'episode' picks a source to download instead of playing; opts.stream skips a download
function sources (m, startEpisode, opts = {}) {
  if (room && !room.isHost() && !opts.download) return notHost()
  const total = epCount(m)
  let episode = Math.min(Math.max(1, startEpisode), total)
  const have = !opts.download && !opts.stream && downloadedEpisode(m.id, episode)
  if (have) return play(m, episode, { link: have.magnet, title: have.name, local: have }, {}, have.index)
  let results = []
  let numbering = {} // other numbers for this episode when the season continues another: series-wide and TVDB season/episode
  let searchId = 0
  let lastGroup
  let searching = false // extensions are still answering
  let dead = 0 // sources hidden for having no seeders
  document.querySelector('.src-modal')?.remove() // only one source picker at a time
  const modal = document.createElement('div')
  modal.className = 'modal src-modal'
  modal.innerHTML = `<div class="src-box" role="dialog" aria-label="${t('Select a source')}">
    <div class="src-head" style="background-image:url('${esc(m.bannerImage ?? m.coverImage.extraLarge)}')">
      <h2>${opts.download ? t('Download: {title}', { title: esc(title(m)) }) : esc(title(m))}</h2>
      <button class="src-close" data-close aria-label="${t('Close')}">✕</button>
      ${opts.download === 'season' ? `<p class="src-hint">${t('Pick a batch (the folder icon) to download every episode out so far, or a single release for just this episode.')}</p>` : opts.download ? `<p class="src-hint">${t('Pick a source to download this episode.')}</p>` : ''}
      <label class="src-filter"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
        <input placeholder="${t('Filter by text, or paste a magnet link or torrent URL here to specify a torrent manually')}" aria-label="${t('Filter or paste a magnet link')}"></label>
      <div class="src-opts">
        <label>${t('Episode')} <input type="number" min="1" max="${total}" value="${episode}" class="src-ep"></label>
        <label>${t('Resolution')} <select class="src-res">${RESOLUTIONS.map(([v, l]) => `<option value="${v}" ${load('resolution', '1080') === v ? 'selected' : ''}>${v ? l : t(l)}</option>`).join('')}</select></label>
      </div>
      <button class="src-auto" disabled><span class="src-auto-label">${t('Searching…')}</span></button>
    </div>
    <div class="err"></div>
    <div class="src-list"></div>
  </div>`
  document.body.append(modal)
  const $ = sel => modal.querySelector(sel)
  const filter = $('.src-filter input')
  const autoBtn = $('.src-auto')
  const choose = r => { modal.remove(); opts.download ? startDownload(m, episode, r, opts.download) : play(m, episode, r, numbering) }
  // closed without picking: leave the fullscreen kept from the last episode, unless a player is still open
  const cancel = () => { modal.remove(); if (document.getElementById('player').hidden) player.exitFullscreen() }

  function render () {
    const q = filter.value.trim()
    if (MANUAL.test(q)) {
      $('.src-list').innerHTML = `<button class="rel" data-manual><span class="rel-check high">${ICON.check}</span><span class="rel-icon">${ICON.file}</span>
        <span class="rel-main"><b>${t('Play this torrent')}</b><span class="rel-name">${esc(q)}</span><span class="rel-meta">${t('Press Enter or click to stream it as episode {n}', { n: episode })}</span></span></button>`
      return
    }
    const words = q.toLowerCase().split(/\s+/).filter(Boolean)
    const shown = results.map((r, k) => [r, k]).filter(([r]) => words.every(w => r.title.toLowerCase().includes(w)))
    $('.src-list').innerHTML = shown.length ? shown.map(([r, k]) => sourceCard(r, k, lastGroup && groupOf(r) === lastGroup)).join('') : `<p class="muted src-empty">${results.length ? t('No sources match the filter.') : searching ? t('Searching extensions…') : dead ? t('No sources with seeders found ({n} with none hidden). Try another resolution or episode.', { n: dead }) : Object.keys(ext.configs).length ? t('No sources found.') : t('No extensions installed. Add one under <a href="#/extensions">Extensions</a> to find sources.')}</p>`
  }

  async function search () {
    const id = ++searchId
    results = []
    searching = true
    autoBtn.disabled = true
    $('.src-auto-label').textContent = t('Searching…')
    $('.src-list').innerHTML = `<p class="muted src-empty">${t('Searching extensions…')}</p>`
    $('.err').textContent = ''
    try {
      const ids = await mappings(m.id, episode)
      numbering = numberingOf(ids)
      const query = { anilistId: m.id, media: m, titles: titles(m), episode, episodeCount: total, resolution: $('.src-res').value, exclusions: [], ...ids }
      const single = total === 1
      // Extensions that search by title also return other seasons ("S04E01" for season 1) and spin-offs ("Tensura
      // Nikki - 01" for Slime), so drop releases whose names say they're another entry of the franchise. The franchise
      // is looked up alongside the search; until it's in, only the season check applies.
      let others = []
      const seasons = [entryNumbers(query.titles).season, ids.tvdbSeason]
      const last = load('sources', {})[m.id]?.group
      lastGroup = last
      let raw = []
      const show = () => {
        if (id !== searchId || !modal.isConnected) return
        const matching = raw.filter(r => forThisEntry([...(r.titles ?? [r.title])], { seasons, others }))
        // no seeders = can't stream, so hidden; only once the search is done, since some extensions (Seadex) send 0
        // and the real count comes from the trackers at the end
        const found = searching ? matching : matching.filter(r => r.seeders > 0)
        dead = matching.length - found.length
        // your languages first (Settings); among equals, the release group used last time for this show, then the
        // extensions' order (both sorts are stable)
        const ranked = byLanguage(last ? [...found.filter(r => groupOf(r) === last), ...found.filter(r => groupOf(r) !== last)] : found)
        // Dolby/DTS-only audio plays silently in the built-in player, so those go below everything playable (Auto Select skips them too)
        results = [...ranked.filter(r => !silent(r)), ...ranked.filter(silent)]
        render()
      }
      const franchise = related(m.id).catch(() => []).then(list => { others = otherEntryWords(query.titles, list.flatMap(e => [e.title.romaji, e.title.english].filter(Boolean))); show() })
      // sources show as each extension answers; seeder counts the trackers fill in, and Auto Select, come with the final list
      const res = await ext.search(query, { movie: m.format === 'MOVIE' && !single, batch: !single && m.format !== 'MOVIE' }, list => { raw = list; show() })
      await franchise
      if (id !== searchId || !modal.isConnected) return
      searching = false
      raw = res.results
      show()
      // brand-new shows often aren't mapped yet, and most extensions search by AniDB/TVDB ids, so say why instead of only showing their errors
      const unmapped = !results.length && !ids.anidbAid && !ids.tvdbId && !ids.tmdbId
      $('.err').textContent = (unmapped ? t("This show isn't linked to AniDB/TVDB yet (common for brand-new releases), so most extensions can't search for it. Try again in a few days, or paste a magnet link above. Details:") + ' ' : '') + res.errors.join(' · ')
      autoBtn.disabled = !results.length
      $('.src-auto-label').textContent = results.length ? t('Auto Select Torrent') : t('No sources')
    } catch (e) {
      if (id !== searchId) return
      searching = false
      $('.src-list').innerHTML = `<p class="err src-empty">${esc(e.message)}</p>`
      $('.src-auto-label').textContent = t('No sources')
    }
  }

  modal.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.stopPropagation(); cancel() }
    if (e.key === 'Enter' && e.target === filter && MANUAL.test(filter.value.trim())) choose({ link: filter.value.trim() })
  })
  modal.onclick = e => {
    if (e.target === modal || e.target.closest('[data-close]')) return cancel()
    // downloading a season: a batch first, if there is one
    if (e.target.closest('.src-auto') && results[0]) return choose(opts.download === 'season' && results.some(r => r.type === 'batch') ? autoPick(results.filter(r => r.type === 'batch')) : autoPick(results))
    if (e.target.closest('[data-manual]')) return choose({ link: filter.value.trim() })
    const k = e.target.closest('[data-k]')?.dataset.k
    if (k != null) choose(results[k])
  }
  filter.oninput = render
  let timer
  $('.src-ep').oninput = e => {
    const n = Number(e.target.value)
    if (!Number.isInteger(n) || n < 1 || n > total) return
    episode = n
    clearTimeout(timer)
    timer = setTimeout(search, 400)
  }
  $('.src-res').onchange = e => { save('resolution', e.target.value); search() }
  filter.focus()
  search()
}

// AniSkip: community-submitted opening/ending times by MyAnimeList id + episode, for files without chapters.
// The episode length makes it prefer times submitted for a file of the same length.
async function aniSkip (malId, episode, duration) {
  if (!malId) return []
  const res = await fetch(`https://api.aniskip.com/v2/skip-times/${malId}/${episode}?types=op&types=ed&episodeLength=${Math.round(duration)}`)
  const { results = [] } = await res.json()
  return results.map(r => ({ title: r.skipType === 'op' ? t('Opening') : t('Ending'), start: r.interval.startTime, end: r.interval.endTime, kind: r.skipType })).sort((a, b) => a.start - b.start)
}

// Episode list that slides in over the player (from its "Episode N / M" line); picking one opens its sources.
async function episodeDrawer (m, playing) {
  document.querySelector('.ep-drawer')?.remove()
  const drawer = document.createElement('div')
  drawer.className = 'ep-drawer'
  drawer.innerHTML = `<div class="ep-drawer-box" role="dialog" aria-label="${t('Episodes')}">
    <div class="ep-drawer-head"><b>${esc(title(m))}</b><button class="src-close" data-close aria-label="${t('Close')}">✕</button></div>
    <div class="ep-drawer-list"><p class="muted src-empty">${t('Loading episodes…')}</p></div>
  </div>`
  document.body.append(drawer)
  const onKey = e => { if (e.key === 'Escape') { e.stopImmediatePropagation(); close() } }
  const close = () => { drawer.remove(); document.removeEventListener('keydown', onKey, true) }
  document.addEventListener('keydown', onKey, true)
  drawer.onclick = e => {
    if (e.target === drawer || e.target.closest('[data-close]')) return close()
    const dl = e.target.closest('[data-dl-ep]')
    if (dl) { close(); return sources(m, Number(dl.dataset.dlEp), { download: 'episode' }) }
    const b = e.target.closest('[data-ep]')
    if (b) { close(); sources(m, Number(b.dataset.ep)) }
  }
  const list = drawer.querySelector('.ep-drawer-list')
  list.innerHTML = episodeCards(m, await aniZip(m.id), playing)
  markFillers(list, m.id)
  list.querySelector('.epc.current')?.scrollIntoView({ block: 'center' })
}

// ---- player ----
// OVAs/specials/movies inside series packs are numbered differently from AniList ("OAD 5", "S00E04"), so for these
// the user picks the file. Regular episodes keep being matched automatically.
const PICK_FILE_FORMATS = ['OVA', 'SPECIAL', 'MOVIE']

// Resolves to a file index, undefined when there's only one video (nothing to choose), or null if cancelled.
function chooseFile (m, link) {
  return new Promise(resolve => {
    const modal = document.createElement('div')
    modal.className = 'modal'
    modal.innerHTML = `<div class="src-box" role="dialog" aria-label="${t('Choose a file')}">
      <div class="src-head" style="background-image:url('${esc(m.bannerImage ?? m.coverImage.extraLarge)}')">
        <h2>${esc(title(m))}</h2>
        <button class="src-close" data-close aria-label="${t('Close')}">✕</button>
        <p class="muted src-hint">${t('This torrent has several videos. Pick the one to play.')}</p>
        <label class="src-filter"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
          <input placeholder="${t('Filter files, e.g. OVA, OAD, special')}" aria-label="${t('Filter files')}"></label>
      </div>
      <div class="src-list"><p class="muted src-empty">${t('Loading the file list…')}</p></div>
    </div>`
    document.body.append(modal)
    const $ = sel => modal.querySelector(sel)
    let files = []
    const done = value => { modal.remove(); resolve(value) }
    const cancel = () => { window.native.filesCancel(); done(null) }
    const render = () => {
      const words = $('.src-filter input').value.toLowerCase().split(/\s+/).filter(Boolean)
      const shown = files.filter(f => words.every(w => f.path.toLowerCase().includes(w)))
      $('.src-list').innerHTML = shown.length
        ? shown.map(f => {
          const folder = f.path.split(/[\\/]/).slice(0, -1).join(' / ')
          return `<button class="rel" data-i="${f.index}"><span></span><span class="rel-icon">${ICON.file}</span>
            <span class="rel-main"><b>${esc(f.name)}</b><span class="rel-name">${esc(folder)}</span><span class="rel-meta">${size(f.size)}</span></span></button>`
        }).join('')
        : `<p class="muted src-empty">${t('No files match the filter.')}</p>`
    }
    modal.onclick = e => {
      if (e.target === modal || e.target.closest('[data-close]')) return cancel()
      const i = e.target.closest('[data-i]')?.dataset.i
      if (i != null) done(Number(i))
    }
    modal.addEventListener('keydown', e => { if (e.key === 'Escape') cancel() })
    $('.src-filter input').oninput = render
    $('.src-filter input').focus()
    window.native.files(link).then(list => {
      if (!modal.isConnected) return window.native.filesCancel()
      if (list.length <= 1) return done(undefined)
      files = list.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }))
      render()
    }, e => { $('.src-list').innerHTML = `<p class="err src-empty">${t("Couldn't load the torrent: {error}", { error: esc(e.message) })}</p>` })
  })
}

// Watch history: one entry per episode watched past 90%, newest last; capped so it can't grow forever.
function logWatched (m, episode, last) {
  const history = load(K('history'), [])
  history.push({ id: m.id, episode, at: Date.now(), finished: last && m.status === 'FINISHED' })
  save(K('history'), history.slice(-2000))
}

// Numbers an episode goes by besides its own (for continued seasons), as the extensions and file matching use them
const numberingOf = ids => ({ abs: ids.absoluteEpisodeNumber, tvdbSeason: ids.tvdbSeason, tvdbSeasonEpisode: ids.tvdbSeasonEpisode })

// fromRoom: the Watch Together host picked this, so it plays here too
async function play (m, episode, result, numbering, fileIndex, fromRoom = false) {
  if (room && !room.isHost() && !fromRoom) return notHost()
  if (manga) setMode(false, false) // playing saves anime progress (a room's host can start this from any page)
  let logged = false // one history entry per playback
  let counted = false // a rewatch ending is counted once, though the last episode keeps saving past 90%
  rememberSource(m, result)
  if (fileIndex == null && PICK_FILE_FORMATS.includes(m.format)) {
    fileIndex = await chooseFile(m, result.link)
    if (fileIndex === null) return
  }
  // a .torrent URL isn't shared (others' apps would fetch it): its info hash is, which main gives public trackers
  room?.played({ mediaId: m.id, episode, link: /^https?:/i.test(result.link) && result.hash ? result.hash : result.link, title: result.title, fileIndex, numbering })
  const local = result.local ?? (fromRoom ? downloadedFile(result.link, fileIndex) : null)
  const follower = !!room && !room.isHost() // the host moves everyone to the next episode
  nowPlaying = { title: title(m), episode, total: epCount(m), cover: m.coverImage.extraLarge }
  const total = epCount(m)
  const prev = progress()[m.id]
  // Is the next episode in this same torrent (a season pack)? Then Next / the end of the episode plays it straight away,
  // and it starts downloading near the end of this one. Asked as playback starts (the main process answers once the
  // torrent is loaded), so the Next button knows any time.
  let next = null
  let prefetched = false
  const nextIds = episode < total ? mappings(m.id, episode + 1).then(numberingOf) : null
  const findNext = download => nextIds?.then(nb => window.native.nextFile(result.link, episode + 1, nb, download).then(index => { next = index == null ? null : { index, numbering: nb } })).catch(() => {})
  player.play({
    title: title(m),
    subtitle: t('Episode {n} / {total}', { n: episode, total }),
    link: result.link,
    episode,
    fileIndex,
    numbering,
    resume: prev?.episode === episode ? prev.time : 0,
    hasPrev: !follower && episode > 1,
    hasNext: !follower && episode < total,
    onProgress: (time, duration, credits) => {
      // watched: the ending credits have started, or 90% in (a release with its own extra credits can put the ending below that)
      const watched = time > duration * 0.9 || (credits != null && time >= credits)
      const last = episode >= total
      if (!prefetched && (watched || time > duration * 0.85)) { prefetched = true; findNext(true) }
      if (watched && !logged) { logged = true; logWatched(m, episode, last) }
      // the last episode watched is saved as played to the end, so everything reading the saved time agrees it's watched
      const entry = watched && !last ? { episode: episode + 1, time: 0, duration: 1 } : { episode, time: watched ? duration : time, duration }
      const prev = progress()[m.id]
      if (prev?.repeat) entry.repeat = prev.repeat
      // a rewatch: episode 1 of a show you'd finished, watched again, makes it Rewatching on AniList; its last episode
      // counts the rewatch and completes it again
      if (prev?.repeating || (watched && episode === 1 && !counted && (isFinished(m) || prev?.rewatch))) {
        if (watched && last && !counted) {
          counted = true
          Object.assign(entry, { finished: true, repeat: (prev?.repeat ?? 0) + 1 })
        } else entry.repeating = true
      // the final episode of a show that has finished airing: it leaves Continue Watching
      } else if (watched && last && m.status === 'FINISHED') entry.finished = true
      // replaying an episode of a show you'd finished: it stays in Continue Watching, and AniList keeps it completed
      else if (isFinished(m) || prev?.rewatch) entry.rewatch = true
      save('progress', { ...progress(), [m.id]: { ...entry, at: Date.now() } })
    },
    onPrev: () => sources(m, episode - 1),
    onNext: () => next ? play(m, episode + 1, result, next.numbering, next.index) : sources(m, episode + 1),
    nextInTorrent: () => !!next,
    onTitle: () => { location.hash = `#/anime/${m.id}` },
    onEpisodes: () => episodeDrawer(m, episode),
    onSources: () => sources(m, episode, { stream: true }),
    local,
    skipTimes: duration => aniSkip(m.idMal, episode, duration),
    player: usesMpv(result) ? 'mpv' : 'builtin',
    autoMpv: autoMpv()
  })
  findNext(false) // after player.play has sent its play request, which the main process answers this after
}

// ---- downloads (offline) ----
let downloadList = [] // from the main process: [{ id, mediaId, title, cover, magnet, status, error, speed, peers, files: [{ index, episode, name, length, have, done, missing }] }]
const DL_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m-5-5 5 5 5-5M5 20h14"/></svg>'

// a finished download of this episode, to play from disk
function downloadedEpisode (mediaId, episode) {
  for (const d of downloadList) {
    const f = d.mediaId === mediaId && d.files.find(x => x.episode === episode && x.done && !x.missing)
    if (f) return { id: d.id, index: f.index, magnet: d.magnet, name: f.name }
  }
  return null
}
// the same file of the same torrent, downloaded (a Watch Together host's pick you happen to have)
function downloadedFile (link, index) {
  const hash = String(link).match(/btih:([0-9a-f]{40})/i)?.[1]?.toLowerCase()
  const d = hash && downloadList.find(x => x.id === hash)
  const f = d?.files.find(x => x.index === index && x.done && !x.missing)
  return f ? { id: d.id, index: f.index } : null
}
// an episode's download state, for its card: '' (none), 'done', or a percentage
function episodeDownload (mediaId, episode) {
  for (const d of downloadList) {
    const f = d.mediaId === mediaId && d.files.find(x => x.episode === episode)
    if (f) return f.done && !f.missing ? 'done' : `${Math.floor(f.have / f.length * 100)}%`
  }
  return ''
}
const dlButton = (m, n) => {
  const s = episodeDownload(m.id, n)
  return `<span class="ep-dl ${s === 'done' ? 'done' : s ? 'busy' : ''}" data-dl-ep="${n}" data-media="${m.id}" role="button" title="${s === 'done' ? t('Downloaded') : s ? t('Downloading: {percent}', { percent: s }) : t('Download this episode')}">${s === 'done' ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>' : s ? `<small>${s}</small>` : DL_ICON}</span>`
}

const totals = list => {
  const files = list.flatMap(d => d.files)
  const active = list.filter(d => d.status === 'active' || d.status === 'waiting')
  const want = active.flatMap(d => d.files)
  return { done: files.filter(f => f.done && !f.missing).length, active: active.length, pct: want.length ? Math.floor(want.reduce((a, f) => a + Math.min(f.have, f.length), 0) / want.reduce((a, f) => a + f.length, 0) * 100) : 0 }
}
function onDownloads (list) {
  downloadList = list
  const sum = totals(list)
  const pill = document.getElementById('dl-pill')
  pill.textContent = sum.active ? `${sum.pct}%` : sum.done ? String(sum.done) : ''
  pill.parentElement.classList.toggle('busy', !!sum.active)
  pill.parentElement.title = sum.active ? t('Downloading: {percent}', { percent: `${sum.pct}%` }) : sum.done ? t('{n} episodes downloaded', { n: sum.done }) : t('Downloads')
  // episode cards on a show page: their download buttons follow along
  for (const el of document.querySelectorAll('[data-dl-ep]')) {
    const fresh = document.createRange().createContextualFragment(dlButton({ id: +el.dataset.media }, +el.dataset.dlEp)).firstChild
    if (fresh.outerHTML !== el.outerHTML) el.replaceWith(fresh)
  }
  if (location.hash === '#/downloads') downloadsPage(true)
}
window.native.downloads.list().then(onDownloads)
window.native.on('downloads', onDownloads)

async function startDownload (m, episode, r, mode) {
  // a season pack, from the show's Download button: every episode out so far; otherwise the one episode
  const season = mode === 'season' && r.type === 'batch'
  const eps = season ? Array.from({ length: airedCount(m) }, (_, k) => k + 1) : [episode]
  let fileIndex
  if (!season && PICK_FILE_FORMATS.includes(m.format)) {
    fileIndex = await chooseFile(m, r.link)
    if (fileIndex === null) return
  }
  const episodes = await Promise.all(eps.map(async e => ({ episode: e, numbering: numberingOf(await mappings(m.id, e)) })))
  try {
    const res = await window.native.downloads.add({ mediaId: m.id, title: title(m), cover: m.coverImage.extraLarge, link: r.link, episodes, fileIndex })
    rememberSource(m, r)
    notice(res.waiting ? t('That torrent is playing right now, so its download starts when you close the player.') : t('Downloading {episodes}. See them under Downloads.', { episodes: t('{n} episodes', { n: res.episodes }) }))
  } catch (e) {
    notice(t("Couldn't download: {error}", { error: t(e.message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '')) }))
  }
}

// a short message at the bottom of the window
async function copyDiagnostics () {
  try {
    const text = await window.native.diagnostics([`Language: ${language()}`, `Player: ${load('player', 'builtin')}${hasMpv ? '' : ' (no mpv)'}`])
    await navigator.clipboard.writeText(text)
    notice(t('Diagnostics copied. Paste them into your bug report.'))
  } catch (e) {
    notice(t("Couldn't copy diagnostics: {error}", { error: e.message }))
  }
}

function notice (text) {
  const el = document.createElement('div')
  el.className = 'notice'
  el.setAttribute('role', 'status')
  el.textContent = text
  document.body.append(el)
  setTimeout(() => el.remove(), 5000)
}

let downloadsShape = ''
function downloadsPage (update = false) {
  const list = downloadList
  // redrawn every second while downloading: just the numbers, unless entries came or went (so clicks aren't lost)
  const shape = JSON.stringify(list.map(d => [d.id, d.status, d.error, d.files.map(f => [f.index, f.done, f.missing])]))
  if (update && shape === downloadsShape && $app.querySelector('.downloads')) {
    for (const d of list) {
      const s = $app.querySelector(`[data-dl-stat="${d.id}"]`)
      if (s) s.textContent = statusText(d)
      for (const f of d.files) {
        const bar = $app.querySelector(`[data-dl-bar="${d.id}:${f.index}"]`)
        if (bar) bar.style.width = `${Math.min(100, f.have / f.length * 100)}%`
        const sz = $app.querySelector(`[data-dl-size="${d.id}:${f.index}"]`)
        if (sz) sz.textContent = fileText(f)
      }
    }
    return
  }
  downloadsShape = shape
  const shows = [...new Set(list.map(d => d.mediaId))]
  $app.innerHTML = `<div class="page downloads"><h2>${t('Downloads')}</h2>
    <p class="muted">${t('Episodes you download play from your computer, without internet.')} <span class="dl-dir"></span></p>
    <div class="actions"><button class="btn ghost" data-dl-open>${t('Open folder')}</button><button class="btn ghost" data-dl-dir>${t('Change folder')}</button></div>
    ${shows.length ? shows.map(id => {
      const items = list.filter(d => d.mediaId === id)
      return `<section class="box dl-show">
        <img src="${esc(items[0].cover)}" alt="">
        <div class="dl-body">
          <h3><a href="#/anime/${id}">${esc(items[0].title)}</a></h3>
          ${items.map(d => `<div class="dl-torrent">
            <div class="dl-head"><span class="muted" data-dl-stat="${d.id}">${esc(statusText(d))}</span>
              ${d.status === 'active' ? `<button class="btn ghost" data-dl-pause="${d.id}">${t('Pause')}</button>` : ['paused', 'error'].includes(d.status) ? `<button class="btn ghost" data-dl-resume="${d.id}">${t('Resume')}</button>` : ''}
              <button class="btn ghost" data-dl-del="${d.id}">${t('Delete')}</button></div>
            ${d.files.map(f => `<div class="dl-file">
              <button class="dl-play" data-dl-play="${d.id}:${f.index}" ${f.done && !f.missing ? '' : 'disabled'} aria-label="${t('Play episode {n}', { n: f.episode ?? '' })}"><svg viewBox="0 0 24 24"><path d="M7 4.5v15l12-7.5z"/></svg></button>
              <div class="dl-info"><b>${f.episode ? t('Episode {n}', { n: f.episode }) : esc(f.name)}</b><span class="muted" title="${esc(f.name)}">${esc(f.name)}</span>
                <div class="meter"><i data-dl-bar="${d.id}:${f.index}" style="width:${Math.min(100, f.have / f.length * 100)}%"></i></div></div>
              <span class="muted dl-size" data-dl-size="${d.id}:${f.index}">${esc(fileText(f))}</span>
              <button class="dl-x" data-dl-del="${d.id}:${f.index}" aria-label="${t('Delete this episode')}" title="${t('Delete this episode')}">✕</button>
            </div>`).join('')}
          </div>`).join('')}
        </div></section>`
    }).join('') : `<p class="muted">${t("Nothing downloaded yet. On a show's page, use the download button next to Watch for a whole season, or the one on an episode for just that episode.")}</p>`}
  </div>`
  window.native.downloads.dir().then(d => { const el = $app.querySelector('.dl-dir'); if (el) el.textContent = t('Saved in {folder}.', { folder: d }) })
  $app.onclick = async e => {
    const b = e.target.closest('button')
    if (!b) return
    const d = b.dataset
    if (d.dlOpen != null) return window.native.downloads.open()
    if (d.dlDir != null) return window.native.downloads.chooseDir().then(dir => { $app.querySelector('.dl-dir').textContent = t('New downloads go to {folder}.', { folder: dir }) })
    if (d.dlPause) return window.native.downloads.pause(d.dlPause)
    if (d.dlResume) return window.native.downloads.resume(d.dlResume)
    if (d.dlPlay) {
      const [id, index] = d.dlPlay.split(':')
      const item = downloadList.find(x => x.id === id)
      const f = item?.files.find(x => x.index === +index)
      if (!f) return
      const m = await media(item.mediaId).catch(() => null)
      if (!m) return notice(t("Couldn't load this show's details, which the player needs. Try again when you're online."))
      return play(m, f.episode ?? 1, { link: item.magnet, title: f.name, local: { id, index: +index } }, {}, +index)
    }
    if (d.dlDel) {
      const [id, index] = d.dlDel.split(':')
      const item = downloadList.find(x => x.id === id)
      const f = index != null && item?.files.find(x => x.index === +index)
      const body = f ? t('The video file for {what} will be deleted from your computer.', { what: esc(f.episode ? t('episode {n}', { n: f.episode }) : f.name) })
        : t('The video files of {title} ({episodes}) will be deleted from your computer.', { title: esc(item.title), episodes: t('{n} episodes', { n: item.files.length }) })
      if (await ask(t('Delete download?'), `<p>${body}</p>`, t('Delete'))) window.native.downloads.remove(id, index == null ? undefined : +index)
    }
  }
}
function statusText (d) {
  const left = d.files.filter(f => !f.done).length
  if (d.status === 'waiting') return t('Starts when you close the player')
  if (d.status === 'paused') return `${t('Paused')} · ${t('{n} to go', { n: left })}`
  if (d.status === 'error') return t('Stopped: {error}', { error: d.error })
  if (d.status === 'done') return d.files.some(f => f.missing) ? t('Some files were deleted outside Kotakbase') : t('Downloaded')
  return `${t('Downloading')} · ${(d.speed / 1e6).toFixed(1)} MB/s · ${t('{n} peers', { n: d.peers })} · ${t('{n} to go', { n: left })}`
}
const fileText = f => f.missing ? t('File missing') : f.done ? size(f.length) : t('{have} of {total}', { have: size(Math.min(f.have, f.length)), total: size(f.length) })

// ---- Watch Together ----
let room = null // the room you're in, if any
let roomError = ''
const roomName = () => load('roomName', '') || `${t('Guest')} ${Math.floor(100 + Math.random() * 900)}`
// this install's random id: told to rooms so a ban there holds when you join again
const deviceId = () => { if (!load('deviceId', '')) save('deviceId', crypto.randomUUID()); return load('deviceId') }

// Saved rooms: a code and PIN kept on this device, newest first, so you can go back in without an invite
const savedRooms = () => load('savedRooms', [])
const saveRoom = r => save('savedRooms', [r, ...savedRooms().filter(x => x.code !== r.code)])
const roomTitle = r => r.name || formatCode(r.code)

// saved: { code, pin, name } for a saved room
async function enterRoom (code, saved = null) {
  if (room) return
  const name = roomName()
  save('roomName', name)
  roomError = ''
  // joined with a code and PIN: kept once someone there tells us its name, so a mistyped PIN isn't kept
  if (saved?.name) saveRoom(saved)
  try {
    room = await openRoom({
      code: code ?? undefined,
      pin: saved?.pin,
      title: saved?.name || null,
      onTitle: n => saveRoom({ code, pin: saved.pin, name: n }),
      name,
      getPlayer: player.current,
      onChange: drawRoom,
      onLoad: followHost,
      // others' messages pop up over the video too
      onChat: msg => { if (!msg.mine && player.current()) player.roomMessage(msg.name, msg.text) },
      device: deviceId(),
      onRemoved: banned => {
        leaveRoom()
        roomError = banned ? t('The host banned you from this room.') : t('The host removed you from the room.')
        drawRoom()
      }
    })
    if (!code && !saved) room.claim()
  } catch (e) {
    roomError = t("Couldn't start Watch Together: {error}", { error: e.message })
  }
  drawRoom()
}

// the host started something: play it here (the host's player is the clock, so it starts wherever they are)
function followHost (l) {
  document.querySelector('.src-modal')?.remove()
  media(l.mediaId).then(m => play(m, l.episode, { link: l.link, title: l.title }, l.numbering ?? {}, l.fileIndex, true))
    .catch(e => { roomError = t("Couldn't open what the host is playing: {error}", { error: e.message }); drawRoom() })
}

function leaveRoom () {
  room?.leave()
  room = null
  drawRoom()
}

async function notHost () {
  if (await ask(t('The host picks what to watch'), `<p>${t("You're in a Watch Together room, so the host chooses the show, episode and source for everyone. Leave the room to watch something on your own.")}</p>`, t('Leave room'), t('Stay'))) leaveRoom()
}

// An invite link opened Kotakbase (or reached it while running): join that room, asking first if you're in another
async function joinInvite (text) {
  const code = text && parseCode(text)
  if (!code) return
  if (location.hash !== '#/together') location.hash = '#/together'
  if (room?.code === code) return
  if (room && !await ask(t('Join another room?'), `<p>${t("You're in room {current}. Leave it and join {next}?", { current: esc(formatCode(room.code)), next: esc(formatCode(code)) })}</p>`, t('Join'), t('Stay'))) return
  leaveRoom()
  enterRoom(code, savedRooms().find(r => r.code === code)) // a saved room's code: with its PIN
}
window.native.takeInvite().then(joinInvite)
window.native.on('invite', () => window.native.takeInvite().then(joinInvite))

// the top bar's tab and the player show who's in the room; the page redraws when anything changes
function drawRoom () {
  const tab = document.querySelector('[data-nav="together"]')
  if (tab) tab.dataset.count = room ? room.members().length + 1 : ''
  const hostName = room && (room.isHost() ? t("you're the host") : t('host: {name}', { name: room.members().find(p => p.id === room.host)?.name ?? '…' }))
  // over the video too: who's still loading (the room waits for them)
  const loading = room ? room.members().filter(p => p.known && p.buffering).map(p => p.name) : []
  player.room(room && `${t('{n} watching', { n: room.members().length + 1 })} · ${hostName}${loading.length ? ' · ' + t('Loading: {names}', { names: loading.join(', ') }) : ''}`, text => room?.say(text))
  if (location.hash === '#/together') togetherPage()
}

const roomNow = {} // mediaId -> show, for "Now watching"
// the show's poster and its AniList color, like the dot on its card
const nowCard = (m, l) => `<a class="now-card" href="#/anime/${l.mediaId}" style="--c:${esc(m?.coverImage.color ?? 'var(--accent)')}">
  ${m ? `<img src="${esc(m.coverImage.large)}" alt="">` : '<span class="now-cover"></span>'}
  <span><b>${esc(m ? title(m) : t('Loading…'))}</b><span class="now-ep">${t('Episode {n}', { n: l.episode })}</span></span></a>`
const clock = at => new Date(at).toLocaleTimeString(language(), { hour: 'numeric', minute: '2-digit' })
function togetherPage () {
  // redrawn whenever someone joins, leaves or writes: keep what's being typed, and the chat scrolled to the end
  const focused = document.activeElement?.matches?.('.together input') ? document.activeElement.dataset.field : null
  const typed = Object.fromEntries([...$app.querySelectorAll('.together input[data-field]')].map(i => [i.dataset.field, i.value]))
  const nameField = `<label class="field"><span>${t('Your name')}</span><input data-field="name" maxlength="40" value="${esc(room?.me.name ?? roomName())}"></label>`
  if (!room) {
    $app.innerHTML = `<div class="page together"><h2>${t('Watch Together')}</h2>
      <p class="muted lead">${t("Watch with friends on other devices. The host picks the show, episode and source, and everyone's player follows: pausing, playing and seeking happen for everyone.")}</p>
      ${nameField}
      <div class="together-boxes">
        <section class="box"><h3>${t('Start a room')}</h3><p class="muted">${t("You'll be the host. Share the invite link or the room code with your friends.")}</p><button class="btn" data-create>${t('Create room')}</button></section>
        <section class="box"><h3>${t('Join a room')}</h3><p class="muted">${t('Open the invite link someone shared, or enter their room code.')}</p>
          <form class="add" data-join><input data-field="code" placeholder="XXXX-XXXX-XXXX" aria-label="${t('Room code')}" maxlength="40" autocomplete="off" spellcheck="false"><input data-field="pin" class="pin" placeholder="${t('PIN')}" aria-label="${t('PIN, for saved rooms')}" inputmode="numeric" maxlength="8" autocomplete="off"><button class="btn">${t('Join')}</button></form>
          <p class="muted">${t('Joining a saved room? Add its PIN and it stays below.')}</p></section>
      </div>
      <h3 class="saved-head">${t('Saved rooms')}</h3>
      <div class="together-boxes">
        <section class="box"><h3>${t('New saved room')}</h3><p class="muted">${t('A room you and your friends can come back to. Anyone with its code and PIN can join, and whoever is in it first is the host.')}</p>
          <form class="add saved-new" data-saved><input data-field="room" placeholder="${t('Room name')}" aria-label="${t('Room name')}" maxlength="40" autocomplete="off"><input data-field="newpin" class="pin" placeholder="${t('PIN')}" aria-label="${t('PIN (4 to 8 digits)')}" inputmode="numeric" maxlength="8" autocomplete="off"><button class="btn">${t('Create room')}</button></form></section>
        ${savedRooms().map(r => `<section class="box saved-room"><h3>${esc(roomTitle(r))}</h3><p class="muted">${t('Room code')}: ${esc(formatCode(r.code))}</p>
          <div class="actions"><button class="btn" data-enter="${esc(r.code)}">${t('Join')}</button><button class="btn ghost" data-forget="${esc(r.code)}">${t('Delete')}</button></div></section>`).join('')}
      </div>
      <p class="err">${esc(roomError)}</p></div>`
  } else {
    const people = [room.me, ...room.members()]
    const status = p => p === room.me ? '' : !p.known ? t('Connecting…') : p.buffering ? t('Loading…') : ''
    const l = room.load
    if (l && !(l.mediaId in roomNow)) { roomNow[l.mediaId] = null; media(l.mediaId).then(m => { roomNow[l.mediaId] = m; drawRoom() }, () => {}) }
    const n = room.members().length
    const chat = room.chat()
    $app.innerHTML = `<div class="page together"><h2>${t('Watch Together')}</h2>
      <section class="box room-head">
        <div><span class="kicker">${room.pin ? esc(roomTitle(savedRooms().find(r => r.code === room.code) ?? { code: room.code })) + ' · ' + t('Room code') : t('Room code')}</span><b class="room-code">${esc(formatCode(room.code))}</b>${room.pin ? `<span class="muted room-pin">${t('PIN: {pin}', { pin: esc(room.pin) })}</span>` : ''}</div>
        <div class="actions">${room.pin ? '' : `<button class="btn" data-copy="link">${t('Copy invite link')}</button>`}<button class="btn ghost" data-copy="code">${t('Copy code')}</button><button class="btn ghost" data-leave>${t('Leave room')}</button></div>
      </section>
      ${room.pin ? `<p class="muted">${t('A saved room: share the code and the PIN. Whoever is in it first is the host.')}${n ? '' : ' ' + t('Expected others here? Check the code and PIN.')}</p>` : ''}
      <p class="muted">${n ? t('{n} people in the room', { n: n + 1 }) + '.' : room.net.trackers ? t('Waiting for others to join…') : t('Connecting…')}${room.isHost() ? ' ' + t("You're the host: pick a show and episode as usual, and everyone here watches it with you.") : ''}</p>
      <div class="room-grid">
        <div>
          <h3>${t('Now watching')}</h3>
          ${l ? nowCard(roomNow[l.mediaId], l) : `<p class="muted">${t('Nothing yet. The host picks a show and episode as usual.')}</p>`}
          ${l && !room.isHost() && !player.current() ? `<div class="actions"><button class="btn" data-rejoin>${t('Watch with the room')}</button></div>` : ''}
          <h3>${t('People')}</h3>
          <ul class="people">${people.map(p => `<li>
            <span class="avatar" aria-hidden="true">${esc((p.known === false ? '?' : p.name.trim()[0] || '?').toUpperCase())}</span>
            <span class="person"><b>${esc(p.known === false ? t('Someone') : p.name)}${p === room.me ? ` <span class="muted">${t('(you)')}</span>` : ''}</b>${status(p) ? `<span class="muted">${status(p)}</span>` : ''}</span>
            ${p.id === room.host ? `<span class="badge host">${t('Host')}</span>` : ''}
            ${room.isHost() && p !== room.me && p.known ? `<span class="person-actions"><button class="btn ghost" data-host="${esc(p.id)}">${t('Make host')}</button><button class="btn ghost" data-kick="${esc(p.id)}">${t('Kick')}</button>${p.device ? `<button class="btn ghost" data-ban="${esc(p.id)}">${t('Ban')}</button>` : ''}</span>` : ''}
          </li>`).join('')}</ul>
          ${nameField}
        </div>
        <section class="box room-chat" aria-label="${t('Chat')}">
          <h3>${t('Chat')}</h3>
          <div class="chat-log">${chat.map(c => `<p class="${c.mine ? 'mine' : ''}"><b>${esc(c.name)}</b> <time>${clock(c.at)}</time><span>${esc(c.text)}</span></p>`).join('') || `<p class="muted">${t('No messages yet. While watching, the people icon at the top of the player opens a box to write in.')}</p>`}</div>
          <form class="add" data-chat><input data-field="chat" maxlength="300" placeholder="${t('Say something…')}" aria-label="${t('Message the room')}" autocomplete="off"><button class="btn">${t('Send')}</button></form>
        </section>
      </div>
      <p class="err">${esc(roomError || room.problem)}</p></div>`
    const log = $app.querySelector('.chat-log')
    log.scrollTop = log.scrollHeight
  }
  for (const [k, v] of Object.entries(typed)) { const i = $app.querySelector(`[data-field="${k}"]`); if (i) i.value = v }
  if (focused) $app.querySelector(`[data-field="${focused}"]`)?.focus()
  $app.onclick = e => {
    if (e.target.closest('[data-create]')) return enterRoom(null)
    const enter = e.target.closest('[data-enter]')
    if (enter) { const r = savedRooms().find(x => x.code === enter.dataset.enter); return r && enterRoom(r.code, r) }
    const forget = e.target.closest('[data-forget]')
    if (forget) {
      const r = savedRooms().find(x => x.code === forget.dataset.forget)
      return r && ask(t('Delete this room?'), `<p>${t('{name} is removed from this device. Others who saved it keep it, and you can join again with its code and PIN.', { name: esc(roomTitle(r)) })}</p>`, t('Delete'), t('Cancel'))
        .then(yes => { if (yes) { save('savedRooms', savedRooms().filter(x => x.code !== r.code)); togetherPage() } })
    }
    if (e.target.closest('[data-leave]')) return leaveRoom()
    const copy = e.target.closest('[data-copy]')
    if (copy) {
      navigator.clipboard.writeText(copy.dataset.copy === 'link' ? inviteLink(room.code) : formatCode(room.code))
      const label = copy.textContent
      copy.textContent = t('Copied')
      return setTimeout(() => { copy.textContent = label }, 1500)
    }
    if (e.target.closest('[data-rejoin]')) return room.load && followHost(room.load)
    const h = e.target.closest('[data-host]')
    if (h) return room.makeHost(h.dataset.host)
    const kick = e.target.closest('[data-kick]')
    if (kick) return room.kick(kick.dataset.kick)
    const ban = e.target.closest('[data-ban]')
    const who = ban && room.members().find(p => p.id === ban.dataset.ban)
    if (who) {
      ask(t('Ban {name}?', { name: esc(who.name) }), `<p>${t("They're removed from the room and can't join it again while anyone here now is still in it.")}</p>`, t('Ban'), t('Cancel'))
        .then(yes => { if (yes) room?.kick(who.id, true) })
    }
  }
  $app.onchange = e => {
    if (e.target.dataset.field !== 'name') return
    const n = e.target.value.trim().slice(0, 40)
    if (!n) return
    save('roomName', n)
    room?.rename(n)
  }
  $app.onsubmit = e => {
    e.preventDefault()
    if (e.target.matches('[data-chat]')) {
      const input = e.target.querySelector('input')
      const text = input.value
      input.value = '' // before saying it: saying redraws the page, which keeps what's typed
      return room?.say(text)
    }
    if (e.target.matches('[data-saved]')) {
      const name = $app.querySelector('[data-field="room"]').value.trim().slice(0, 40)
      const pin = $app.querySelector('[data-field="newpin"]').value.trim()
      if (!name) { roomError = t('Give the room a name.'); return togetherPage() }
      if (!validPin(pin)) { roomError = t('The PIN is 4 to 8 digits.'); return togetherPage() }
      const code = newCode()
      return enterRoom(code, { code, pin, name })
    }
    const code = parseCode($app.querySelector('[data-field="code"]').value)
    if (!code) { roomError = t("That isn't a room code. It looks like XXXX-XXXX-XXXX."); return togetherPage() }
    const pin = $app.querySelector('[data-field="pin"]').value.trim()
    if (pin && !validPin(pin)) { roomError = t('The PIN is 4 to 8 digits.'); return togetherPage() }
    const known = savedRooms().find(r => r.code === code)
    enterRoom(code, pin ? { code, pin, name: known?.pin === pin ? known.name : null } : null)
  }
}

// Discord's "Watching …" for what plays, checked every 5 s (main.js passes Discord only what changed)
let nowPlaying = null
setInterval(() => {
  const p = player.current()
  window.native.discord(DISCORD && p && nowPlaying && load('discord', true) ? { ...nowPlaying, paused: p.video.paused, time: p.video.currentTime, duration: p.video.duration } : null)
}, 5000)

// ---- routing + shared clicks ----
// Leaving a page by a link: note how far down it was in its history entry, so Back returns to the same spot
document.addEventListener('click', e => {
  if (e.target.closest('a[href^="#/"]')) history.replaceState({ ...history.state, scroll: $app.scrollTop }, '')
}, true)
document.addEventListener('click', e => {
  const nope = e.target.closest('[data-nope]')
  if (nope) {
    e.preventDefault() // it sits on the card's link
    save(K('notInterested'), [...load(K('notInterested'), []), +nope.dataset.nope])
    return nope.closest('.card').remove()
  }
  const s = e.target.closest('[data-surprise]')
  if (s) return MORE[s.dataset.surprise][1]().then(list => { if (list.length) location.hash = showHref(list[Math.floor(Math.random() * list.length)]) })
  const rc = e.target.closest('[data-read-ch]')
  if (rc) { const id = +rc.dataset.readCh; return media(id).then(m => readFrom(m, chaptersRead(m) + 1)) } // full details: the reader needs every title
  const r = e.target.closest('[data-read]')
  if (r) {
    const m = cache.get(+r.dataset.read)
    const n = progress()[m.id]?.episode ?? 1
    markWatched(m, n)
    logWatched(m, n, n >= epCount(m))
    return route()
  }
  const w = e.target.closest('[data-watch]')
  if (w) { const id = +w.dataset.watch; return media(id).then(m => sources(m, Math.min(progress()[id]?.episode ?? 1, epCount(m)))) } // fresh details: episode count may have changed
  const l = e.target.closest('[data-list]')
  if (l) { toggleList(+l.dataset.list); l.setAttribute('aria-pressed', l.classList.toggle('on')) }
})

async function route () {
  const [, name, id] = location.hash.split('/')
  // a page of the other mode (Back across a switch, a notification, an invite) switches to it
  if (manga && ['anime', 'schedule', 'stats', 'together', 'downloads'].includes(name)) setMode(false, false)
  if (!manga && name === 'manga' && !setMode(true, false)) return history.replaceState(null, '', '#/'), route()
  document.querySelectorAll('[data-nav]').forEach(a => a.classList.toggle('active', a.dataset.nav === (name || 'home')))
  $app.onclick = null
  $app.onchange = null
  $app.oncontextmenu = null
  // the old page stays until the new one is drawn, so a slow one (a show AniList can't give us) shows a loading bar;
  // only past a moment, so quick pages don't flash it. Home draws at once and its rows say they're loading.
  const nav = ++navigation
  const busy = name ? setTimeout(() => document.body.classList.add('navigating'), 250) : null
  try {
    if (name === 'search') await search()
    else if (name === 'anime') await detail(Number(id))
    else if (name === 'manga') await mangaDetail(Number(id))
    else if (name === 'more') await morePage(id)
    else if (name === 'extensions') await extensionsPage()
    else if (name === 'settings') settingsPage()
    else if (name === 'history') await historyPage()
    else if (name === 'stats') await statsPage()
    else if (name === 'schedule') await schedulePage()
    else if (name === 'together') togetherPage()
    else if (name === 'downloads') downloadsPage()
    else await home()
    // only once the new page is drawn: resetting earlier jumped the old page to its top while the new one loaded
    const scroll = history.state?.scroll ?? 0
    $app.scrollTop = scroll
    if (scroll) setTimeout(() => { $app.scrollTop = scroll }) // again after a reopened tab's cards are drawn
  } catch (e) {
    $app.innerHTML = `<div class="page err">${esc(e.message)}</div>`
  } finally {
    clearTimeout(busy)
    if (nav === navigation) document.body.classList.remove('navigating') // a later click owns the bar now
  }
}
let navigation = 0
window.onhashchange = route

// The logo box switches anime ⇄ manga; not while an episode is open or in a Watch Together room (their progress is anime's)
function setMode (to, reroute = true) {
  if (to && (room || !document.getElementById('player').hidden)) {
    notice(t('Close the player and leave Watch Together to switch to manga.'))
    return false
  }
  manga = to
  save('mode', to ? 'manga' : 'anime')
  applyMode()
  if (reroute) location.hash && location.hash !== '#/' ? (location.hash = '#/') : route()
  return true
}
function applyMode () {
  document.body.classList.toggle('manga', manga)
  const box = document.getElementById('mode-switch')
  box.firstElementChild.textContent = manga ? 'm' : 'k'
  box.title = manga ? t('Switch to anime') : t('Switch to manga')
  box.setAttribute('aria-label', box.title)
  document.querySelector('.logo-word').firstChild.textContent = manga ? 'mangal' : 'kotak'
  document.querySelector('.top-search span').textContent = manga ? t('Search manga') : t('Search anime')
}
document.getElementById('mode-switch').onclick = () => setMode(!manga)

// Drag to scroll with the mouse: a row of cards sideways, and in Steam's Game Mode (a finger arrives as a mouse there)
// the page or a list up and down too. A flick coasts on after letting go; a drag doesn't count as a click on what it
// ends on.
const fingerIsMouse = !!window.native?.gameMode
document.documentElement.classList.toggle('finger', fingerIsMouse)
const scrollsY = el => {
  for (; el && el !== document.body; el = el.parentElement) if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)) return el
  return null
}
let drag = null
let coast = 0
document.addEventListener('pointerdown', e => {
  if (e.pointerType !== 'mouse' || e.button !== 0) return
  cancelAnimationFrame(coast)
  const cards = e.target.closest('.cards')
  const page = fingerIsMouse && scrollsY(e.target)
  drag = (cards || page) && { cards, page, x: e.clientX, y: e.clientY, el: null }
})
document.addEventListener('pointermove', e => {
  if (!drag) return
  if (!drag.el) {
    const dx = e.clientX - drag.x
    const dy = e.clientY - drag.y
    if (Math.max(Math.abs(dx), Math.abs(dy)) <= 5) return
    drag.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y'
    drag.el = drag.axis === 'x' ? drag.cards : drag.page
    if (!drag.el) { drag = null; return }
    drag.el.classList.add('dragging')
    drag.pos = drag.axis === 'x' ? drag.x : drag.y
    drag.at = e.timeStamp
    drag.v = 0
  } else if (!(e.buttons & 1)) return endDrag(e) // the release never arrived (it can get lost in Steam's Game Mode)
  const pos = drag.axis === 'x' ? e.clientX : e.clientY
  const step = drag.pos - pos
  if (drag.axis === 'x') drag.el.scrollLeft += step
  else drag.el.scrollTop += step
  drag.v = 0.8 * step / Math.max(1, e.timeStamp - drag.at) + 0.2 * drag.v // px per ms, smoothed
  drag.pos = pos
  drag.at = e.timeStamp
})
const endDrag = e => {
  if (!drag) return
  if (!drag.el) { drag = null; return }
  const { el, axis, at } = drag
  el.classList.remove('dragging')
  setTimeout(() => { drag = null }) // after the click that follows pointerup
  let v = e.type !== 'pointercancel' && e.timeStamp - at < 100 ? drag.v : 0 // a finger that stopped before letting go doesn't coast
  let t = performance.now()
  const glide = now => {
    const dt = now - t
    t = now
    v *= 0.95 ** (dt / 16)
    if (Math.abs(v) < 0.05) return
    if (axis === 'x') el.scrollLeft += v * dt
    else el.scrollTop += v * dt
    coast = requestAnimationFrame(glide)
  }
  coast = requestAnimationFrame(glide)
}
document.addEventListener('pointerup', endDrag)
document.addEventListener('pointercancel', endDrag)
document.addEventListener('click', e => { if (drag?.el) { e.preventDefault(); e.stopPropagation() } }, true)
// mouse back/forward buttons move through history; the full player is a history entry, so back docks it and forward restores it
document.addEventListener('mouseup', e => {
  if (e.button === 3) { e.preventDefault(); history.back() }
  if (e.button === 4) { e.preventDefault(); history.forward() }
})

// App updates (from GitHub releases): a section in Settings, and a notice in the corner once a new version is downloaded
let updateState = {}
let updateDismissed = false
function drawUpdate () {
  const u = updateState
  const el = document.querySelector('[data-updates]')
  if (el) {
    const text = { checking: t('Checking for updates…'), downloading: t('Downloading version {version}…', { version: u.version }), ready: t('Version {version} is downloaded.', { version: u.version }), latest: t('You have the latest version.'), error: t("Couldn't check for updates: {error}", { error: u.error }) }[u.status] ?? ''
    el.innerHTML = `<p class="muted">${t('You have version {version}.', { version: esc(u.current ?? '') })} ${esc(text)}</p>
      <div class="actions">${u.status === 'ready' ? `<button class="btn" data-update-install>${t('Restart to update')}</button>` : `<button class="btn ghost" data-update-check ${['checking', 'downloading'].includes(u.status) ? 'disabled' : ''}>${t('Check for updates')}</button>`}</div>`
  }
  let toast = document.querySelector('.update-toast')
  if (u.status !== 'ready' || updateDismissed) return toast?.remove()
  if (!toast) {
    toast = document.createElement('div')
    toast.className = 'update-toast'
    toast.setAttribute('role', 'status')
    document.body.append(toast)
  }
  toast.innerHTML = `<span>${t('Kotakbase {version} is ready', { version: esc(u.version) })}</span><button class="btn" data-update-install>${t('Restart')}</button><button class="update-x" data-update-dismiss aria-label="${t('Later')}" title="${t('Later (installs when you quit)')}">✕</button>`
}
document.addEventListener('click', e => {
  if (e.target.closest('[data-update-install]')) window.native.update.install()
  else if (e.target.closest('[data-update-check]')) window.native.update.check()
  else if (e.target.closest('[data-update-dismiss]')) { updateDismissed = true; drawUpdate() }
})
window.native.on('update', s => { updateState = { ...updateState, ...s }; drawUpdate() })
window.native.update.state().then(s => { updateState = { ...s, ...updateState, current: s.current }; drawUpdate() })

// First launch, after the extensions step: offer AniList sync, so a watch history kept there comes in straight away.
// Skippable; Settings has the same button for later. Not offered when this build can't sign in, or already has.
async function offerAniList () {
  if (!await sync.canOffer().catch(() => false)) return
  const modal = document.createElement('div')
  modal.className = 'modal'
  modal.innerHTML = `<div class="welcome" role="dialog" aria-labelledby="anilist-offer-title">
    <h2 id="anilist-offer-title">${t('Sync with AniList')}</h2>
    <p>${t('Sign in with your AniList account to bring in your watch history, and to keep your progress, Your List and ratings in sync both ways from now on.')}</p>
    <p class="muted">${t('You can also do this any time in Settings.')}</p>
    <div class="err"></div>
    <div class="welcome-actions"><button class="btn ghost" data-skip>${t('Skip for now')}</button><button class="btn" data-signin>${t('Sign in with AniList')}</button></div>
  </div>`
  document.body.append(modal)
  const close = () => { modal.remove(); document.removeEventListener('keydown', onKey) }
  const onKey = e => { if (e.key === 'Escape') close() }
  document.addEventListener('keydown', onKey)
  modal.onclick = async e => {
    if (e.target === modal || e.target.closest('[data-skip]')) return close()
    const b = e.target.closest('[data-signin]')
    if (!b) return
    b.disabled = true
    b.textContent = t('Waiting for AniList…')
    const r = await sync.signIn()
    if (r.ok) return close() // the first sync asks before changing anything
    b.disabled = false
    b.textContent = t('Sign in with AniList')
    modal.querySelector('.err').textContent = r.error
  }
  modal.querySelector('[data-signin]').focus()
}

// A yes/no question in the app's own popup instead of the native confirm() box; resolves true for OK.
// `body` is HTML, so callers escape anything that came from outside.
function ask (title, body, ok = t('OK'), cancel = t('Cancel')) {
  const modal = document.createElement('div')
  modal.className = 'modal'
  modal.innerHTML = `<div class="welcome" role="alertdialog" aria-modal="true" aria-labelledby="ask-title">
    <h2 id="ask-title">${esc(title)}</h2>${body}
    <div class="welcome-actions"><button class="btn ghost" data-answer="">${esc(cancel)}</button><button class="btn" data-answer="1">${esc(ok)}</button></div>
  </div>`
  document.body.append(modal)
  modal.querySelector('[data-answer="1"]').focus()
  return new Promise(resolve => {
    const done = yes => { modal.remove(); document.removeEventListener('keydown', onKey, true); resolve(yes) }
    const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); done(false) } }
    document.addEventListener('keydown', onKey, true)
    modal.onclick = e => {
      const b = e.target.closest('[data-answer]')
      if (b) done(!!b.dataset.answer)
      else if (e.target === modal) done(false)
    }
  })
}

// First launch, step one: languages and the few settings worth choosing before anything plays (all also in Settings).
// Each choice goes first in Settings' ordered lists, so the other languages there stay as fallbacks.
const SUBS_IN = { en: 'eng', ru: 'rus', de: 'ger', es: 'spa', 'zh-CN': 'chi', 'zh-TW': 'chi', ja: 'jpn', uk: 'ukr', kk: 'kaz' } // subtitles in the app's language
function setup () {
  const modal = document.createElement('div')
  modal.className = 'modal'
  const choice = { audio: player.langPrefs('audioLangs')[0] ?? 'jpn', subs: null, discord: load('discord', true), tray: load('closeToTray', true) }
  const subs = () => choice.subs ?? SUBS_IN[language()] ?? 'eng' // follows the app's language until picked
  const options = (list, selected) => list.map(([k, n]) => `<option value="${esc(k)}" ${k === selected ? 'selected' : ''}>${esc(n)}</option>`).join('')
  const draw = () => {
    const langs = Object.entries(LANGS).map(([k, [n]]) => [k, t(n)])
    modal.innerHTML = `<div class="welcome setup" role="dialog" aria-labelledby="setup-title">
      <h2 id="setup-title">${t('Welcome to Kotakbase')}</h2>
      <p class="muted">${t('A few choices before you start. You can change them any time in Settings.')}</p>
      <label class="field"><span>${t('Language')}</span><select data-set="language">${options([['', t('System ({language})', { language: LANGUAGES[pickLanguage(null, navigator.languages)] })], ...Object.entries(LANGUAGES)], load('language', ''))}</select></label>
      <label class="field"><span>${t('Audio language')}</span><select data-set="audio">${options(langs, choice.audio)}</select></label>
      <label class="field"><span>${t('Subtitle language')}</span><select data-set="subs">${options([['', t('Off')], [SIGNS, t('Signs & Songs')], ...langs], subs())}</select></label>
      ${DISCORD ? `<label class="check"><input type="checkbox" data-set="discord" ${choice.discord ? 'checked' : ''}> ${t("Show what I'm watching on my Discord profile (needs the Discord desktop app)")}</label>` : ''}
      <label class="check"><input type="checkbox" data-set="tray" ${choice.tray ? 'checked' : ''}> ${t('Keep Kotakbase running in the tray when the window is closed (quit from its tray icon). Turn off to quit on close.')}</label>
      <div class="welcome-actions"><button class="btn" data-next>${t('Continue')}</button></div>
    </div>`
    modal.querySelector('[data-next]').focus()
  }
  // closing it any way (Continue, Escape, a click outside) keeps what's chosen and goes on to extensions
  const close = () => {
    modal.remove()
    document.removeEventListener('keydown', onKey)
    const first = (key, k) => [k, ...player.langPrefs(key).filter(x => x !== k)]
    save('audioLangs', first('audioLangs', choice.audio))
    save('subLangs', subs() ? first('subLangs', subs()) : [])
    save('discord', choice.discord)
    save('closeToTray', choice.tray)
    window.native.closeToTray(choice.tray)
    welcome()
  }
  const onKey = e => { if (e.key === 'Escape') close() }
  document.addEventListener('keydown', onKey)
  modal.onclick = e => { if (e.target === modal || e.target.closest('[data-next]')) close() }
  modal.onchange = async e => {
    const { set } = e.target.dataset
    if (set === 'language') { await changeLanguage(e.target.value); return draw() } // the screen redraws in it
    if (set === 'discord' || set === 'tray') choice[set] = e.target.checked
    else choice[set] = e.target.value
  }
  document.body.append(modal)
  draw()
}

// First launch, step two: Kotakbase ships no sources, so offer to add some straight away
function welcome () {
  const modal = document.createElement('div')
  modal.className = 'modal'
  modal.innerHTML = `<div class="welcome" role="dialog" aria-labelledby="welcome-title">
    <h2 id="welcome-title">${t('Extensions')}</h2>
    <p>${t('Kotakbase finds episodes through extensions, and comes with none. Add at least one to start watching.')}</p>
    <p class="muted">${t('Paste a Hayase extension link (https://…/index.json, gh:user/repo or npm:package). You can add or remove extensions any time under Extensions in the top bar.')}</p>
    <form class="add"><input placeholder="${t('Extension link')}" aria-label="${t('Extension link')}" required><button class="btn">${t('Add')}</button></form>
    <div class="err"></div>
    <ul class="welcome-added"></ul>
    <div class="welcome-actions"><button class="btn ghost" data-skip>${t('Skip for now')}</button></div>
  </div>`
  document.body.append(modal)
  const err = modal.querySelector('.err')
  const input = modal.querySelector('input')
  let added = 0
  const close = () => {
    modal.remove()
    document.removeEventListener('keydown', onKey)
    offerAniList() // the second step of the first launch
    if (!added) return
    // show what was installed
    if (location.hash === '#/extensions') route()
    else location.hash = '#/extensions'
  }
  const onKey = e => { if (e.key === 'Escape') close() }
  document.addEventListener('keydown', onKey)
  modal.onclick = e => { if (e.target === modal || e.target.closest('[data-skip]')) close() }
  // stays open after each link, so several can be added; Done closes it
  modal.querySelector('form').onsubmit = async e => {
    e.preventDefault()
    const add = e.target.querySelector('button')
    const before = new Set(Object.keys(ext.configs))
    add.disabled = true
    err.textContent = t('Installing…')
    try { await ext.importRepo(input.value); err.textContent = '' } catch (x) { err.textContent = x.message }
    add.disabled = false
    // a link can install some sources and still report others as already there, so list whatever is new either way
    const fresh = Object.values(ext.configs).filter(c => !before.has(c.id))
    if (!fresh.length) return
    added += fresh.length
    modal.querySelector('.welcome-added').insertAdjacentHTML('beforeend', fresh.map(c => `<li>✓ ${esc(c.name)}</li>`).join(''))
    modal.querySelector('[data-skip]').textContent = t('Done')
    input.value = ''
    input.placeholder = t('Another extension link (optional)')
    input.focus()
  }
  input.focus()
}
// the top bar and player controls are in index.html: their English text and labels, kept so a language change can redo them
const statics = [...document.querySelectorAll('[data-t]')].map(el => [el, null, el.textContent.trim()])
  .concat(['aria-label', 'title', 'placeholder'].flatMap(attr => [...document.querySelectorAll(`[${attr}]`)].map(el => [el, attr, el.getAttribute(attr)])))
const translateStatics = () => { for (const [el, attr, en] of statics) attr ? el.setAttribute(attr, t(en)) : (el.textContent = t(en)) }
translateStatics()
applyMode()

// Switches language in place, without reloading the page, so a Watch Together room and the episode playing carry on
async function changeLanguage (code) {
  code ? save('language', code) : unstore('language')
  await setLanguage(pickLanguage(code || null, navigator.languages))
  document.documentElement.lang = language()
  window.native.setLanguage(language())
  translateStatics()
  applyMode()
  drawRoom()
  drawUpdate()
  route()
}
if (firstLaunch) setup()
mangaSync = createSync({ type: 'MANGA', load, save, show: id => cache.get(id), native: window.native.anilist, onImported: route, ask })
// signing in or out happens in the anime sync's places (Settings, Stats); the manga list follows the account
sync = createSync({ load, save, show: id => cache.get(id), native: window.native.anilist, onImported: route, ask, onAccount: first => mangaSync.start(first) })
sync.start()
setTimeout(() => mangaSync.start(true), 8000) // after the anime list's first pull, so two first-sync questions don't overlap
route()

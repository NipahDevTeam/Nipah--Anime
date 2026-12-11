import { buildExpandedTitleVariants, normalizeTitleForMatch, scoreTitleAgainstNeedles, tokenizeTitleForMatch } from './titleMatching.js'
import { wails } from './wails.js'

const SPANISH_MARKERS = [' el ', ' la ', ' los ', ' las ', ' del ', ' de ', ' un ', ' una ']
const CACHE_TTL_MS = 10 * 60 * 1000
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000
const MAX_RESOLVE_SEARCH_CANDIDATES = 4
const MAX_RESOLVE_HITS = 4
const RESOLVER_CACHE_VERSION = 'v10'
const GENERIC_SOURCE_TOKENS = new Set(['tv', 'series', 'anime', 'online'])
const VALUE_MISS = Symbol('cache-miss')
const STRICT_ENGLISH_SOURCE_IDS = new Set(['animekai-en', 'animepahe-en', 'animegg-en'])
const OPAQUE_SOURCE_ID_PATTERN = /^(?:[a-f0-9]{8,}|[a-z0-9]{16,})(?:-[a-z0-9]{4,}){2,}$/i

const onlineSearchCache = new Map()
const aniListSearchCache = new Map()
const episodeCache = new Map()
const resolvedMediaCache = new Map()
const enrichedHitCache = new Map()
const inFlightCache = new Map()

function supportsSeasonAwareSearchVariants(sourceID = '') {
  switch (String(sourceID || '').toLowerCase()) {
    case 'animeheaven-en':
      return true
    default:
      return isStrictEnglishAnimeSource(sourceID)
  }
}

function usesStrictSeasonScoring(sourceID = '') {
  switch (String(sourceID || '').toLowerCase()) {
    case 'animeheaven-en':
      return true
    default:
      return isStrictEnglishAnimeSource(sourceID)
  }
}

function readCache(map, key) {
  const entry = map.get(key)
  if (!entry) return VALUE_MISS
  if (entry.expiresAt <= Date.now()) {
    map.delete(key)
    return VALUE_MISS
  }
  return entry.value
}

function writeCache(map, key, value, ttl = CACHE_TTL_MS) {
  map.set(key, {
    value,
    expiresAt: Date.now() + ttl,
  })
  return value
}

function clearCacheEntry(map, key) {
  map.delete(key)
}

async function getOrLoad(map, key, loader, ttl = CACHE_TTL_MS, options = {}) {
  const cached = readCache(map, key)
  if (cached !== VALUE_MISS) return cached

  if (inFlightCache.has(key)) {
    return inFlightCache.get(key)
  }

  const pending = Promise.resolve()
    .then(loader)
    .then((value) => {
      inFlightCache.delete(key)
      if (typeof options.shouldCache === 'function' && !options.shouldCache(value)) {
        return value
      }
      return writeCache(map, key, value, ttl)
    })
    .catch((error) => {
      inFlightCache.delete(key)
      throw error
    })

  inFlightCache.set(key, pending)
  return pending
}

function uniqueExpandedCandidates(values) {
  const seen = new Set()
  const out = []
  for (const value of values) {
    for (const variant of buildExpandedTitleVariants(value)) {
      if (seen.has(variant)) continue
      seen.add(variant)
      out.push(variant)
    }
  }
  return out
}

function detectImplicitTrailingSeason(values, targetSeason) {
  const wantedSeason = Number(targetSeason) || 0
  if (wantedSeason <= 1 || wantedSeason >= 100) return null

  for (const value of values) {
    const text = String(value ?? '').trim()
    if (!text || extractSeasonNumber(text)) continue
    const match = text.match(/(?:^|[\s:~\-])(\d{1,2})$/)
    if (!match) continue
    const numericValue = Number(match[1])
    if (numericValue === wantedSeason) return numericValue
  }

  return null
}

function resolveCandidateSeason(targetSeason, values, strictSeason = false) {
  const explicitSeason = getSeasonHint(values)
  if (explicitSeason) return explicitSeason
  if (strictSeason) return detectImplicitTrailingSeason(values, targetSeason)
  return null
}

function buildMediaCacheKey(media, candidates, sourceID = '', lang = 'es') {
  const base = media?.id
    ? `media:${media.id}`
    : `media:${normalizeTitleForMatch(candidates[0] ?? '')}`
  return `${RESOLVER_CACHE_VERSION}:${base}:${sourceID}:${lang}`
}

function buildHitCacheKey(hit, lang = 'es') {
  return `${RESOLVER_CACHE_VERSION}:hit:${lang}:${hit?.source_id ?? 'unknown'}:${hit?.id ?? normalizeTitleForMatch(hit?.title ?? hit?.anime_title ?? '')}`
}

function buildSearchCacheKey(prefix, value, extra = '') {
  return `${prefix}:${normalizeTitleForMatch(value)}:${extra}`
}

function firstNonEmptyResolverString(values = []) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function firstPositiveResolverNumber(values = []) {
  for (const value of values) {
    const numericValue = Number(value) || 0
    if (numericValue > 0) return numericValue
  }
  return 0
}

function uniqueResolverStrings(values = []) {
  const seen = new Set()
  const out = []
  for (const value of values) {
    const text = String(value ?? '').trim()
    if (!text) continue
    const key = normalizeTitleForMatch(text)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(text)
  }
  return out
}

function buildResolverNonEnglishSignalSet(media = {}) {
  return new Set(
    uniqueResolverStrings([
      media?.title_romaji,
      media?.titleRomaji,
      media?.title?.romaji,
      media?.title_native,
      media?.titleNative,
      media?.title?.native,
      media?.canonical_title,
      media?.display_title,
      media?.anime_title,
    ])
      .map((value) => normalizeTitleForMatch(value))
      .filter(Boolean),
  )
}

function englishResolverSignalLooksFallback(value, media = {}) {
  const normalized = normalizeTitleForMatch(value)
  if (!normalized) return true
  return buildResolverNonEnglishSignalSet(media).has(normalized)
}

function mergeResolverMedia(base = {}, hydrated = {}) {
  const baseTitle = typeof base?.title === 'object' && base?.title !== null ? base.title : {}
  const hydratedTitle = typeof hydrated?.title === 'object' && hydrated?.title !== null ? hydrated.title : {}
  const baseEnglishTitle = firstNonEmptyResolverString([
    baseTitle.english,
    base?.title_english,
    base?.titleEnglish,
  ])
  const hydratedEnglishTitle = firstNonEmptyResolverString([
    hydratedTitle.english,
    hydrated?.title_english,
    hydrated?.titleEnglish,
  ])
  const preferHydratedEnglishTitle = Boolean(
    hydratedEnglishTitle
    && (!baseEnglishTitle || englishResolverSignalLooksFallback(baseEnglishTitle, base)),
  )
  const mergedTitle = {
    english: firstNonEmptyResolverString([
      preferHydratedEnglishTitle ? hydratedEnglishTitle : '',
      baseTitle.english,
      base?.title_english,
      base?.titleEnglish,
      hydratedTitle.english,
      hydrated?.title_english,
      hydrated?.titleEnglish,
    ]),
    romaji: firstNonEmptyResolverString([
      baseTitle.romaji,
      base?.title_romaji,
      base?.titleRomaji,
      hydratedTitle.romaji,
      hydrated?.title_romaji,
      hydrated?.titleRomaji,
    ]),
    native: firstNonEmptyResolverString([
      baseTitle.native,
      base?.title_native,
      base?.titleNative,
      hydratedTitle.native,
      hydrated?.title_native,
      hydrated?.titleNative,
    ]),
  }
  mergedTitle.userPreferred = firstNonEmptyResolverString([
    baseTitle.userPreferred,
    hydratedTitle.userPreferred,
    mergedTitle.english,
    mergedTitle.romaji,
    mergedTitle.native,
  ])

  return {
    ...hydrated,
    ...base,
    title: mergedTitle,
    title_english: firstNonEmptyResolverString([
      preferHydratedEnglishTitle ? mergedTitle.english : '',
      base?.title_english,
      base?.titleEnglish,
      mergedTitle.english,
      hydrated?.title_english,
      hydrated?.titleEnglish,
    ]),
    title_romaji: firstNonEmptyResolverString([
      base?.title_romaji,
      base?.titleRomaji,
      mergedTitle.romaji,
      hydrated?.title_romaji,
      hydrated?.titleRomaji,
    ]),
    title_native: firstNonEmptyResolverString([
      base?.title_native,
      base?.titleNative,
      mergedTitle.native,
      hydrated?.title_native,
      hydrated?.titleNative,
    ]),
    canonical_title: firstNonEmptyResolverString([
      base?.canonical_title,
      base?.display_title,
      base?.anime_title,
      hydrated?.canonical_title,
      hydrated?.display_title,
      hydrated?.anime_title,
      mergedTitle.english,
      mergedTitle.romaji,
      mergedTitle.native,
    ]),
    canonical_title_english: firstNonEmptyResolverString([
      preferHydratedEnglishTitle ? mergedTitle.english : '',
      base?.canonical_title_english,
      base?.title_english,
      hydrated?.canonical_title_english,
      hydrated?.title_english,
      mergedTitle.english,
    ]),
    mal_id: firstPositiveResolverNumber([base?.mal_id, base?.malID, base?.idMal, hydrated?.mal_id, hydrated?.malID, hydrated?.idMal]),
    idMal: firstPositiveResolverNumber([base?.idMal, base?.mal_id, base?.malID, hydrated?.idMal, hydrated?.mal_id, hydrated?.malID]),
    episodes: firstPositiveResolverNumber([base?.episodes, hydrated?.episodes]),
    seasonYear: firstPositiveResolverNumber([base?.seasonYear, base?.startDate?.year, hydrated?.seasonYear, hydrated?.startDate?.year]),
    synonyms: uniqueResolverStrings([
      ...(Array.isArray(base?.synonyms) ? base.synonyms : []),
      ...(Array.isArray(hydrated?.synonyms) ? hydrated.synonyms : []),
    ]),
  }
}

function needsStrictEnglishResolverHydration(media = {}, sourceID = '') {
  if (!supportsEnglishAliasHydration(sourceID)) return false

  const malID = firstPositiveResolverNumber([media?.mal_id, media?.malID, media?.idMal])
  if (malID <= 0) return false

  const englishSignals = uniqueResolverStrings([
    media?.title_english,
    media?.titleEnglish,
    media?.canonical_title_english,
    media?.title?.english,
  ])
  if (englishSignals.length === 0) return true

  return englishSignals.every((value) => {
    return englishResolverSignalLooksFallback(value, media)
  })
}

async function hydrateResolverMediaForSource(media = {}, api = null, sourceID = '') {
  if (!needsStrictEnglishResolverHydration(media, sourceID)) {
    return media
  }
  if (typeof api?.getAnimeByMalID !== 'function') {
    return media
  }

  const malID = firstPositiveResolverNumber([media?.mal_id, media?.malID, media?.idMal])
  if (malID <= 0) return media

  try {
    const hydrated = await api.getAnimeByMalID(malID)
    if (!hydrated || typeof hydrated !== 'object') return media
    return mergeResolverMedia(media, hydrated)
  } catch {
    return media
  }
}

function buildResolverTitleValues(media = {}) {
  const rawTitle = media?.title
  return [
    media?.title_english,
    media?.titleEnglish,
    media?.TitleEnglish,
    media?.canonical_title_english,
    rawTitle?.english,
    media?.title_romaji,
    media?.titleRomaji,
    media?.TitleRomaji,
    rawTitle?.romaji,
    media?.title_native,
    media?.titleNative,
    media?.TitleNative,
    rawTitle?.native,
    rawTitle?.userPreferred,
    media?.anime_title,
    media?.display_title,
    media?.canonical_title,
    media?.titleSpanish,
    media?.TitleSpanish,
    typeof rawTitle === 'string' ? rawTitle : '',
  ]
}

function buildResolverTitleNeedles(media = {}) {
  return [
    ...buildResolverTitleValues(media),
    ...(media?.synonyms ?? []),
  ]
}

function buildCandidates(media) {
  const values = [...buildResolverTitleValues(media)]

  if (media?.synonyms?.length) {
    const spanishSynonym = media.synonyms.find((synonym) => (
      SPANISH_MARKERS.some((marker) => synonym.toLowerCase().includes(marker))
    ))
    if (spanishSynonym) values.push(spanishSynonym)
    for (const synonym of media.synonyms) {
      if (synonym.length < 60 && !/[\u3000-\u9fff]/.test(synonym)) {
        values.push(synonym)
      }
    }
  }

  return uniqueExpandedCandidates(values)
}

function extractSeasonHintsFromMedia(media) {
  const values = buildResolverTitleNeedles(media)
  const season = getSeasonHint(values)
  const kind = detectVariantKind(values)
  return {
    season,
    kind,
    year: Number(media?.seasonYear ?? media?.startDate?.year ?? 0) || 0,
  }
}

function stripVariantSuffix(value) {
  const text = String(value ?? '').trim()
  if (!text) return ''

  return text
    .replace(/\b(?:\d{1,2}(?:st|nd|rd|th)\s*(?:season|part|cour)?|season\s*\d{1,2}|temporada\s*\d{1,2}|part\s*\d{1,2}|parte\s*\d{1,2}|cour\s*\d{1,2})\b/gi, ' ')
    .replace(/\b(?:ova|oad|ona|special|movie|film|dub)\b/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

function withSeasonVariants(value, season) {
  const out = []
  const trimmed = String(value ?? '').trim()
  if (!trimmed) return out
  out.push(trimmed)
  if (!season || season < 1) return out

  const ordinal = `${season}${({ 1: 'st', 2: 'nd', 3: 'rd' }[season % 10] && ![11, 12, 13].includes(season % 100)) ? ({ 1: 'st', 2: 'nd', 3: 'rd' }[season % 10]) : 'th'}`
  const base = stripVariantSuffix(trimmed)
  if (base && base !== trimmed) {
    out.push(`${base} Season ${season}`)
    out.push(`${base} ${ordinal} Season`)
  }
  return out
}

export function buildResolveSearchQueries(media, sourceID = '') {
  const baseCandidates = buildCandidates(media)
  if (!supportsSeasonAwareSearchVariants(sourceID)) {
    return baseCandidates
  }

  const { season, kind, year } = extractSeasonHintsFromMedia(media)
  const seen = new Set()
  const out = []
  const pushExact = (value) => {
    const variant = String(value ?? '').trim()
    const key = normalizeTitleForMatch(variant)
    if (!key || seen.has(key)) return
    seen.add(key)
    out.push(variant)
  }
  const push = (value) => {
    for (const variant of buildExpandedTitleVariants(value)) {
      const key = normalizeTitleForMatch(variant)
      if (!key || seen.has(key)) continue
      seen.add(key)
      out.push(variant)
    }
  }

  for (const candidate of baseCandidates) {
    pushExact(candidate)
  }

  for (const candidate of baseCandidates) {
    for (const variant of withSeasonVariants(candidate, season)) {
      push(variant)
    }
    const stripped = stripVariantSuffix(candidate)
    if (stripped && stripped !== candidate) {
      push(stripped)
      if (season && season > 1) {
        push(`${stripped} Season ${season}`)
      }
    }
  }

    if (kind) {
      for (const candidate of baseCandidates) {
        const stripped = stripVariantSuffix(candidate)
        if (stripped) push(`${stripped} ${kind.toUpperCase()}`)
      }
    }

  if (year > 0) {
    for (const candidate of baseCandidates) {
      const stripped = stripVariantSuffix(candidate) || candidate
      push(`${stripped} ${year}`)
      if (season && season > 0) {
        push(`${stripped} Season ${season} ${year}`)
      }
    }
  }

  return out
}

function resolveSearchCandidateLimit(sourceID = '') {
  switch (String(sourceID || '').toLowerCase()) {
    case 'animegg-en':
      return 6
    case 'animepahe-en':
      return 6
    default:
      return MAX_RESOLVE_SEARCH_CANDIDATES
  }
}

function resolveHitProbeLimit(sourceID = '') {
  switch (String(sourceID || '').toLowerCase()) {
    case 'animeheaven-en':
      return 2
    case 'animepahe-en':
      return 3
    default:
      return MAX_RESOLVE_HITS
  }
}

function resolveMinScore(sourceID = '') {
  switch (String(sourceID || '').toLowerCase()) {
    case 'animeheaven-en':
      return 46
    case 'animekai-en':
      return 68
    case 'animegg-en':
      return 62
    case 'animepahe-en':
      return 42
    default:
      return isStrictEnglishAnimeSource(sourceID) ? 50 : 35
  }
}

function requiresValidatedResolvedHit(sourceID = '') {
  switch (String(sourceID || '').toLowerCase()) {
    case 'animepahe-en':
      return true
    default:
      return false
  }
}

function shouldCacheFailedResolvedMedia(sourceID = '') {
  return !requiresValidatedResolvedHit(sourceID)
}

function resolveSearchProbeTimeoutMs(sourceID = '', api = null) {
  const override = Number(api?.searchProbeTimeoutMs || 0)
  if (override > 0) return override
  switch (String(sourceID || '').toLowerCase()) {
    case 'animepahe-en':
      return 3_500
    default:
      return 0
  }
}

function shouldCacheSearchResults(sourceID = '', value) {
  if (String(sourceID || '').toLowerCase() === 'animepahe-en') {
    return Array.isArray(value) && value.length > 0
  }
  return true
}

function shouldCacheEpisodeResults(sourceID = '', value) {
  if (String(sourceID || '').toLowerCase() === 'animepahe-en') {
    return Array.isArray(value) && value.length > 0
  }
  return true
}

function resolveEpisodeProbeTimeoutMs(sourceID = '', api = null) {
  const override = Number(api?.episodeProbeTimeoutMs || 0)
  if (override > 0) return override
  switch (String(sourceID || '').toLowerCase()) {
    case 'animeheaven-en':
      return 6_000
    case 'animepahe-en':
      return 8_000
    default:
      return 12_000
  }
}

function resolveEpisodeProbeRetryTimeoutMs(sourceID = '', api = null) {
  const override = Number(api?.episodeProbeRetryTimeoutMs || 0)
  return override > 0 ? override : Math.max(resolveEpisodeProbeTimeoutMs(sourceID, api), 12_000)
}

function shouldShortCircuitSearch(sourceID = '') {
  switch (String(sourceID || '').toLowerCase()) {
    case 'animeheaven-en':
    case 'animepahe-en':
      return true
    default:
      return false
  }
}

function hasStrongSearchCandidate(hits, media, sourceID = '', queryTitle = '') {
  const ranked = rankJKAnimeResults(hits, media, sourceID)
  if (!ranked.length) return false
  const top = ranked[0]
  if (top.score < Math.max(resolveMinScore(sourceID), 90)) return false
  if (String(sourceID || '').toLowerCase() === 'animepahe-en') {
    return bestHitQueryTitleScore(top.hit, queryTitle) >= 96
  }
  return true
}

function buildSourceIDCandidates(hit) {
  const raw = String(hit?.id ?? '').trim()
  if (!raw) return []
  if (isOpaqueSourceIdentifier(raw)) return []
  const cleaned = raw
    .replace(/^https?:\/\/[^/]+/i, '')
    .replace(/^\/(?:watch|series|anime|title)\//i, '')
    .replace(/^\//, '')
    .replace(/#.*$/, '')
    .replace(/\?.*$/, '')
    .replace(/::.*$/, '')
    .replace(/-episode-\d+(?:\.\d+)?\/?$/i, '')
    .replace(/\/+/g, ' ')
    .replace(/[_-]+/g, ' ')
    .replace(/\b[a-z0-9]{3,5}\b$/i, '')
    .trim()
  return cleaned ? [cleaned] : []
}

function isOpaqueSourceIdentifier(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return false
  if (OPAQUE_SOURCE_ID_PATTERN.test(raw)) return true

  const normalized = raw
    .replace(/^https?:\/\/[^/]+/i, '')
    .replace(/^\/(?:watch|series|anime|title)\//i, '')
    .replace(/^\//, '')
    .replace(/#.*$/, '')
    .replace(/\?.*$/, '')
    .replace(/::.*$/, '')
    .replace(/-episode-\d+(?:[^/?#]*)?\/?$/i, '')

  const tokens = normalized
    .split(/[\/_\-\s]+/)
    .map((token) => token.trim())
    .filter(Boolean)

  if (tokens.length >= 3 && tokens.every((token) => /^[a-f0-9]{4,}$/i.test(token))) {
    return true
  }

  return false
}

function buildHitCandidates(hit) {
  return uniqueExpandedCandidates([
    hit?.title,
    hit?.title_english,
    hit?.anime_title,
    ...buildSourceIDCandidates(hit),
  ])
}

function bestHitQueryTitleScore(hit, queryTitle) {
  if (!queryTitle) return 0
  let best = 0
  for (const candidate of buildHitCandidates(hit)) {
    best = Math.max(best, scoreTitleAgainstNeedles(candidate, [queryTitle]))
  }
  return best
}

function sourceSlugTokens(hit) {
  const raw = String(hit?.id ?? '').trim()
  if (!raw) return []
  if (isOpaqueSourceIdentifier(raw)) return []
  const cleaned = raw
    .replace(/^https?:\/\/[^/]+/i, '')
    .replace(/^\/(?:watch|series|anime|title)\//i, '')
    .replace(/^\//, '')
    .replace(/#.*$/, '')
    .replace(/\?.*$/, '')
    .replace(/::.*$/, '')
    .replace(/-episode-\d+(?:[^/?#]*)?\/?$/i, '')
  return tokenizeTitleForMatch(cleaned)
}

function sourceSlugAdjustment(hit, needles, strictSeason = false) {
  const slugTokens = sourceSlugTokens(hit)
  if (!slugTokens.length) return 0

  const needleTokens = new Set(
    needles.flatMap((value) => tokenizeTitleForMatch(value))
      .filter((token) => token.length >= 2),
  )
  if (!needleTokens.size) return 0

  const extras = slugTokens.filter((token) => !needleTokens.has(token))
  if (!extras.length) return 0

  const genericExtras = extras.filter((token) => GENERIC_SOURCE_TOKENS.has(token))
  const meaningfulExtras = extras.filter((token) => !GENERIC_SOURCE_TOKENS.has(token))

  let score = 0
  if (genericExtras.length > 0 && meaningfulExtras.length === 0) {
    if (genericExtras.includes('tv')) score += 10
    else score += 2
  }
  if (meaningfulExtras.length > 0) {
    score -= strictSeason
      ? Math.min(80, meaningfulExtras.length * 18)
      : Math.min(30, meaningfulExtras.length * 8)
  }
  return score
}

function detectAudioFlavor(values) {
  for (const value of values) {
    const text = normalizeTitleForMatch(value)
    if (!text) continue
    if (/\bdub(?:bed)?\b/.test(text)) return 'dub'
    if (/\bsub(?:bed|titles?)?\b/.test(text)) return 'sub'
  }
  return ''
}

function sharedSignificantTokenCount(needles, values) {
  const needleTokens = new Set(
    needles.flatMap((value) => tokenizeTitleForMatch(value))
      .filter((token) => token.length >= 3),
  )
  if (needleTokens.size === 0) return 0

  const valueTokens = new Set(
    values.flatMap((value) => tokenizeTitleForMatch(value))
      .filter((token) => token.length >= 3),
  )

  let shared = 0
  for (const token of needleTokens) {
    if (valueTokens.has(token)) shared += 1
  }
  return shared
}

function scoreSourceHit(hit, needles, options = {}) {
  const candidateTitles = buildHitCandidates(hit)
  let best = 0

  for (const candidate of candidateTitles) {
    best = Math.max(best, scoreTitleAgainstNeedles(candidate, needles))
  }

  const targetSeason = options.targetSeason ?? getSeasonHint(needles)
  const strictSeason = Boolean(options.strictSeason)
  const targetKind = options.targetKind ?? detectVariantKind(needles)
  const preferredAudio = normalizeTitleForMatch(options.preferredAudio || 'sub')
  const sharedSignificantTokens = sharedSignificantTokenCount(needles, candidateTitles)
  if (strictSeason && sharedSignificantTokens === 0) {
    return -1100
  }
  if (String(hit?.source_id || '').toLowerCase() === 'animekai-en' && strictSeason && sharedSignificantTokens < 2) {
    return -1150
  }
  const explicitTargetSeason = targetSeason && extractSeasonNumber(needles.join(' ')) === targetSeason
  const explicitCandidateSeason = candidateSeasonPresent(candidateTitles) || Boolean(detectImplicitTrailingSeason(candidateTitles, targetSeason))
  if (targetSeason) {
    const candidateSeason = resolveCandidateSeason(targetSeason, candidateTitles, strictSeason)
    if (strictSeason && explicitTargetSeason && targetSeason > 1 && !candidateSeason) {
      return -975
    }
    if (strictSeason && explicitTargetSeason && explicitCandidateSeason && candidateSeason && candidateSeason !== targetSeason) {
      return -1000
    }
    if (candidateSeason === targetSeason) {
      best += strictSeason ? 36 : 28
    } else if (targetSeason === 1 && !candidateSeason) {
      best += strictSeason ? 10 : 8
    } else if (!candidateSeason) {
      best -= strictSeason ? 18 : 10
    } else {
      best -= strictSeason ? 44 : 26
    }
  } else if (getSeasonHint(candidateTitles)) {
    best -= strictSeason ? 16 : 4
  }

  const candidateKind = detectVariantKind(candidateTitles)
  if (targetKind) {
    if (strictSeason && candidateKind && candidateKind !== targetKind) {
      return -950
    }
    if (candidateKind === targetKind) best += strictSeason ? 30 : 18
    else if (candidateKind) best -= strictSeason ? 28 : 14
  } else if (candidateKind) {
    best -= strictSeason ? 36 : 6
  }

  const targetYear = Number(options.targetYear) || 0
  const candidateYear = Number(hit?.year) || 0
  if (targetYear && candidateYear) {
    if (candidateYear === targetYear) best += 12
    else if (Math.abs(candidateYear - targetYear) === 1) best += 4
    else best -= strictSeason ? 18 : 10
  }

  const candidateAudio = detectAudioFlavor([...candidateTitles, hit?.id])
  if (candidateAudio) {
    if (preferredAudio === 'dub') {
      best += candidateAudio === 'dub' ? 12 : -8
    } else {
      if (candidateAudio === 'dub') {
        best -= strictSeason ? 72 : 18
      } else {
        best += 8
      }
    }
  }

  best += sourceSlugAdjustment(hit, needles, strictSeason)

  return best
}

export function scoreOnlineSourceHit(hit, needles, options = {}) {
  return scoreSourceHit(hit, needles, options)
}

export function isStrictEnglishAnimeSource(sourceID = '') {
  return STRICT_ENGLISH_SOURCE_IDS.has(String(sourceID || '').toLowerCase())
}

function supportsEnglishAliasHydration(sourceID = '') {
  switch (String(sourceID || '').toLowerCase()) {
    case 'animeheaven-en':
      return true
    default:
      return isStrictEnglishAnimeSource(sourceID)
  }
}

export function rankOnlineSourceHits(results, needles, options = {}) {
  return [...results].sort((a, b) => (
    scoreSourceHit(b, needles, options) - scoreSourceHit(a, needles, options)
  ))
}

function rankJKAnimeResults(results, media, sourceID = '') {
  const needles = buildResolverTitleNeedles(media)

  const strictSeason = usesStrictSeasonScoring(sourceID)

  return rankOnlineSourceHits(results, needles, {
    targetSeason: getSeasonHint(needles),
    targetKind: detectVariantKind(needles),
    targetYear: media?.seasonYear ?? media?.startDate?.year ?? 0,
    strictSeason,
  })
    .map((hit) => ({
      hit,
      score: scoreSourceHit(hit, needles, {
        targetSeason: getSeasonHint(needles),
        targetKind: detectVariantKind(needles),
        targetYear: media?.seasonYear ?? media?.startDate?.year ?? 0,
        strictSeason,
      }),
    }))
    .sort((a, b) => b.score - a.score)
}

function firstTruthyResult(promises) {
  return new Promise((resolve) => {
    if (!promises.length) {
      resolve(null)
      return
    }

    let pending = promises.length
    for (const promise of promises) {
      Promise.resolve(promise)
        .then((value) => {
          if (value) {
            resolve(value)
            return
          }
          pending -= 1
          if (pending <= 0) resolve(null)
        })
        .catch(() => {
          pending -= 1
          if (pending <= 0) resolve(null)
        })
    }
  })
}

function extractSeasonNumber(value) {
  const text = String(value ?? '')
  if (!text) return null

  const directMatch = text.match(/(?:season|temporada|parte|part|cour)\s*(\d{1,2})/i)
    || text.match(/(\d{1,2})(?:st|nd|rd|th)\s*(?:season|part|cour)/i)
  if (directMatch) return Number(directMatch[1])

  const romanMap = {
    ii: 2, iii: 3, iv: 4, v: 5, vi: 6,
  }
  const romanMatch = text.match(/\b(ii|iii|iv|v|vi)\b/i)
  if (romanMatch) return romanMap[romanMatch[1].toLowerCase()] ?? null

  return null
}

function detectVariantKind(values) {
  for (const value of values) {
    const text = String(value ?? '').toLowerCase()
    if (!text) continue
    if (/\b(?:ova|oad)\b/.test(text)) return 'ova'
    if (/\bona\b/.test(text)) return 'ona'
    if (/\b(?:movie|film|gekijouban)\b/.test(text)) return 'movie'
    if (/\b(?:special|sp)\b/.test(text)) return 'special'
  }
  return null
}

function candidateSeasonPresent(values) {
  return values.some((value) => extractSeasonNumber(value))
}

function detectAniListKind(entry) {
  const format = String(entry?.format ?? '').toUpperCase()
  switch (format) {
    case 'MOVIE':
      return 'movie'
    case 'OVA':
      return 'ova'
    case 'ONA':
      return 'ona'
    case 'SPECIAL':
      return 'special'
    default:
      return detectVariantKind([
        entry?.title?.english,
        entry?.title?.romaji,
        entry?.title?.native,
        ...(entry?.synonyms ?? []),
      ])
  }
}

function getSeasonHint(values) {
  for (const value of values) {
    const season = extractSeasonNumber(value)
    if (season) return season
  }
  return null
}

function scoreAniListEntry(entry, hit, options = {}) {
  const needles = [hit?.title, hit?.title_english, hit?.anime_title]
  const targetSeason = options.targetSeason ?? getSeasonHint([hit?.title, hit?.title_english, hit?.anime_title])
  const targetYear = Number(hit?.year) || null
  const strictSeason = Boolean(options.strictSeason)

  const candidateTitles = [
    entry?.title?.english,
    entry?.title?.romaji,
    entry?.title?.native,
    ...(entry?.synonyms ?? []),
  ]

  let best = 0
  for (const candidate of candidateTitles) {
    best = Math.max(best, scoreTitleAgainstNeedles(candidate, needles))
  }

  const candidateSeason = resolveCandidateSeason(targetSeason, candidateTitles, strictSeason)
  const targetKind = options.targetKind ?? detectVariantKind(needles)
  const candidateKind = detectAniListKind(entry)
  const explicitTargetSeason = targetSeason && extractSeasonNumber(needles.join(' ')) === targetSeason
  const explicitCandidateSeason = candidateSeasonPresent(candidateTitles) || Boolean(detectImplicitTrailingSeason(candidateTitles, targetSeason))
  if (targetSeason) {
    if (strictSeason && explicitTargetSeason && targetSeason > 1 && !candidateSeason) {
      return -975
    }
    if (strictSeason && explicitTargetSeason && explicitCandidateSeason && candidateSeason && candidateSeason !== targetSeason) {
      return -1000
    }
    if (candidateSeason === targetSeason) best += strictSeason ? 38 : 30
    else if (targetSeason === 1 && !candidateSeason) best += strictSeason ? 8 : 12
    else if (!candidateSeason) best -= strictSeason ? 18 : 8
    else best -= strictSeason ? 42 : 24
  } else if (candidateSeason) {
    best -= strictSeason ? 18 : 5
  }

  if (targetKind) {
    if (strictSeason && candidateKind && candidateKind !== targetKind) {
      return -950
    }
    if (candidateKind === targetKind) best += strictSeason ? 28 : 16
    else if (candidateKind) best -= strictSeason ? 26 : 12
  } else if (candidateKind) {
    best -= strictSeason ? 30 : 6
  }

  const candidateYear = Number(entry?.seasonYear) || Number(entry?.startDate?.year) || null
  if (targetYear && candidateYear) {
    if (candidateYear === targetYear) best += 12
    else if (Math.abs(candidateYear - targetYear) === 1) best += 4
    else best -= strictSeason ? 14 : 8
  }

  return best
}

function rankAniListResults(results, hit, options = {}) {
  return [...results].sort((a, b) => (
    scoreAniListEntry(b, hit, options) - scoreAniListEntry(a, hit, options)
  ))
}

function enrichHit(hit, media, episodes) {
  return {
    ...hit,
    anilist_id: media?.id ?? hit?.anilist_id ?? 0,
    mal_id: media?.idMal ?? hit?.mal_id ?? 0,
    prefetchedEpisodes: episodes,
    anilistDescription: media?.description,
    anilistBannerImage: media?.bannerImage ?? '',
    anilistCoverImage: media?.coverImage?.extraLarge || media?.coverImage?.large || '',
    anilistGenres: media?.genres ?? [],
    anilistScore: media?.averageScore ?? 0,
    anilistYear: media?.seasonYear ?? media?.startDate?.year ?? 0,
    anilistEpisodes: media?.episodes ?? 0,
    anilistStreamingEpisodes: media?.streamingEpisodes ?? [],
  }
}

function episodeCountMatchScore(targetEpisodes, actualEpisodes, sourceID = '') {
  const expected = Number(targetEpisodes) || 0
  const actual = Number(actualEpisodes) || 0
  const strictAnimeGG = String(sourceID || '').toLowerCase() === 'animegg-en'
  const softAnimePahe = String(sourceID || '').toLowerCase() === 'animepahe-en'

  if (actual <= 0) return -1000
  if (expected <= 0) return actual > 1 ? 8 : 0
  if (strictAnimeGG && expected > 8 && actual <= 1) return -1200
  if (softAnimePahe && expected > 8 && actual <= 1) return -1200

  const diff = Math.abs(expected - actual)
  const tolerance = Math.max(2, Math.floor(expected * 0.12))
  if (softAnimePahe) {
    if (diff === 0) return 18
    if (diff <= tolerance) return 10
    if (diff <= Math.max(6, Math.floor(expected * 0.25))) return 4
    if (actual < expected * 0.35 || actual > expected * 1.8) return -18
    return -8
  }
  if (diff === 0) return 42
  if (diff <= tolerance) return 24
  if (diff <= Math.max(6, Math.floor(expected * 0.25))) return 8
  if (actual < expected * 0.35 || actual > expected * 1.8) return strictAnimeGG ? -180 : -90
  return strictAnimeGG ? -40 : -20
}

function shouldStopResolvingAfterEpisodeProbe(media, episodeMatchScore, sourceID = '', resolvedScore = 0) {
  const expected = Number(media?.episodes) || 0
  if (episodeMatchScore >= 24) return true
  if (expected <= 0 && episodeMatchScore >= 8) return true
  if (String(sourceID || '').toLowerCase() === 'animepahe-en' && resolvedScore >= 90 && episodeMatchScore >= 10) {
    return true
  }
  return false
}

async function searchOnlineCached(title, api, sourceID = 'jkanime-es') {
  return getOrLoad(
    onlineSearchCache,
    buildSearchCacheKey('jkanime-search', title, sourceID),
    () => api.searchOnline(title, sourceID),
    SEARCH_CACHE_TTL_MS,
    {
      shouldCache: (value) => shouldCacheSearchResults(sourceID, value),
    },
  )
}

async function searchOnlineCachedWithTimeout(title, api, sourceID = 'jkanime-es') {
  const timeoutMs = resolveSearchProbeTimeoutMs(sourceID, api)
  if (!(timeoutMs > 0)) {
    return searchOnlineCached(title, api, sourceID)
  }

  let timeoutID = null
  const cacheKey = buildSearchCacheKey('jkanime-search', title, sourceID)

  try {
    return await Promise.race([
      getOrLoad(
        onlineSearchCache,
        cacheKey,
        () => api.searchOnline(title, sourceID, timeoutMs),
        SEARCH_CACHE_TTL_MS,
        {
          shouldCache: (value) => shouldCacheSearchResults(sourceID, value),
        },
      ),
      new Promise((_, reject) => {
        timeoutID = globalThis.setTimeout(() => {
          clearCacheEntry(inFlightCache, cacheKey)
          clearCacheEntry(onlineSearchCache, cacheKey)
          reject(new Error(`search probe timed out after ${timeoutMs}ms`))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timeoutID) {
      globalThis.clearTimeout(timeoutID)
    }
  }
}

async function searchAniListCached(title, lang, api) {
  return getOrLoad(
    aniListSearchCache,
    buildSearchCacheKey('anilist-search', title, lang),
    () => api.searchAniList(title, lang),
    SEARCH_CACHE_TTL_MS,
  )
}

async function getEpisodesCached(sourceID, animeID, api) {
  return getOrLoad(
    episodeCache,
    `episodes:${sourceID}:${animeID}`,
    () => api.getOnlineEpisodes(sourceID, animeID),
    SEARCH_CACHE_TTL_MS,
    {
      shouldCache: (value) => shouldCacheEpisodeResults(sourceID, value),
    },
  )
}

async function getEpisodesCachedWithTimeout(sourceID, animeID, api) {
  return getEpisodesCachedWithTimeoutForBudget(sourceID, animeID, api, resolveEpisodeProbeTimeoutMs(sourceID, api))
}

async function getEpisodesCachedWithTimeoutForBudget(sourceID, animeID, api, timeoutMs) {
  let timeoutID = null
  const cacheKey = `episodes:${sourceID}:${animeID}`

  try {
    return await Promise.race([
      getEpisodesCached(sourceID, animeID, api),
      new Promise((_, reject) => {
        timeoutID = globalThis.setTimeout(() => {
          clearCacheEntry(inFlightCache, cacheKey)
          clearCacheEntry(episodeCache, cacheKey)
          reject(new Error(`episode probe timed out after ${timeoutMs}ms`))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timeoutID) {
      globalThis.clearTimeout(timeoutID)
    }
  }
}

function isTimeoutError(error) {
  return /\b(?:timed out|timeout)\b/i.test(String(error?.message ?? error ?? ''))
}

export function isAnimePaheAccessBlocked(error) {
  return String(error?.message ?? error ?? '').includes('AnimePahe blocked access from this connection')
}

function bestHitNeedleScore(hit, needles = []) {
  let best = 0
  for (const candidate of buildHitCandidates(hit)) {
    best = Math.max(best, scoreTitleAgainstNeedles(candidate, needles))
  }
  return best
}

function shouldAbortAnimePaheSearchAfterTimeout(searchSourceID, timeoutCount, aggregatedHits = []) {
  return String(searchSourceID || '').toLowerCase() === 'animepahe-en'
    && aggregatedHits.length === 0
    && timeoutCount >= 2
}

function isHighConfidenceAnimePaheHit(hit, media, sourceID = '', score = 0) {
  if (String(sourceID || '').toLowerCase() !== 'animepahe-en') return false
  if (score < Math.max(resolveMinScore(sourceID), 90)) return false

  const needles = buildResolverTitleNeedles(media)
  if (bestHitNeedleScore(hit, needles) < 96) return false

  const targetKind = detectVariantKind(needles)
  const candidateTitles = buildHitCandidates(hit)
  const candidateKind = detectVariantKind(candidateTitles)
  if (targetKind) {
    if (candidateKind !== targetKind) return false
  } else if (candidateKind) {
    return false
  }

  const targetSeason = getSeasonHint(needles)
  const candidateSeason = resolveCandidateSeason(targetSeason, candidateTitles, true)
  if (targetSeason) {
    if (!candidateSeason || candidateSeason !== targetSeason) return false
  } else if (candidateSeason) {
    return false
  }

  return true
}

export async function resolveAniListToJKAnime(media, api = wails, sourceFilter = null, lang = 'es') {
  const searchSourceID = sourceFilter || 'jkanime-es'
  const resolverMedia = await hydrateResolverMediaForSource(media, api, searchSourceID)
  const candidates = buildResolveSearchQueries(resolverMedia, searchSourceID)
  const cacheKey = buildMediaCacheKey(resolverMedia, candidates, searchSourceID, lang)
  const cached = readCache(resolvedMediaCache, cacheKey)
  if (cached !== VALUE_MISS) return cached

  let lastErrorMessage = ''
  let searchedTitle = candidates[0] ?? ''

  const seenHits = new Set()
  const aggregatedHits = []

  const candidateTitles = candidates.slice(0, resolveSearchCandidateLimit(searchSourceID))
  const searchResults = []
  const allowShortCircuit = shouldShortCircuitSearch(searchSourceID)

  if (allowShortCircuit) {
    let timeoutCount = 0
    for (const title of candidateTitles) {
      try {
        const hits = (await searchOnlineCachedWithTimeout(title, api, searchSourceID) ?? [])
          .filter((result) => (sourceFilter ? result.source_id === sourceFilter : true))
        timeoutCount = 0

        searchResults.push({ title, hits })

        for (const hit of hits) {
          const key = `${hit?.source_id ?? searchSourceID}:${hit?.id ?? hit?.title ?? ''}`
          if (seenHits.has(key)) continue
          seenHits.add(key)
          aggregatedHits.push(hit)
        }

        if (hits.length && hasStrongSearchCandidate(aggregatedHits, resolverMedia, searchSourceID, title)) {
          break
        }
      } catch (error) {
        const message = String(error?.message ?? error ?? '').trim()
        if (message) lastErrorMessage = message
        if (isAnimePaheAccessBlocked(error)) {
          return { hit: null, searchedTitle, error: message }
        }
        searchResults.push({ title, hits: [] })
        if (isTimeoutError(error)) {
          timeoutCount += 1
          if (shouldAbortAnimePaheSearchAfterTimeout(searchSourceID, timeoutCount, aggregatedHits)) {
            break
          }
        }
      }
    }
  } else {
    const loadedResults = await Promise.all(
      candidateTitles.map(async (title) => {
        try {
          return {
            title,
            hits: (await searchOnlineCached(title, api, searchSourceID) ?? [])
              .filter((result) => (sourceFilter ? result.source_id === sourceFilter : true)),
          }
        } catch (error) {
          const message = String(error?.message ?? error ?? '').trim()
          if (message) lastErrorMessage = message
          return { title, hits: [] }
        }
      }),
    )

    searchResults.push(...loadedResults)
  }

  for (const { title, hits } of searchResults) {
    if (!hits.length) continue
    if (!searchedTitle) searchedTitle = title

    for (const hit of hits) {
      const key = `${hit?.source_id ?? searchSourceID}:${hit?.id ?? hit?.title ?? ''}`
      if (seenHits.has(key)) continue
      seenHits.add(key)
      aggregatedHits.push(hit)
    }
  }

  const minResolveScore = resolveMinScore(searchSourceID)
  const rankedHits = rankJKAnimeResults(aggregatedHits, resolverMedia, searchSourceID)
    .filter((entry) => entry.score >= minResolveScore)
    .slice(0, resolveHitProbeLimit(searchSourceID))

  const resolvedHits = []
  for (const { hit, score } of rankedHits) {
    const shouldRetryStrongHit = isHighConfidenceAnimePaheHit(hit, resolverMedia, searchSourceID, score)
    const probeTimeouts = [
      resolveEpisodeProbeTimeoutMs(searchSourceID, api),
      shouldRetryStrongHit ? resolveEpisodeProbeRetryTimeoutMs(searchSourceID, api) : 0,
    ].filter((value) => value > 0)
    let episodes = null
    let finalProbeError = null

    for (const timeoutMs of probeTimeouts) {
      try {
        episodes = await getEpisodesCachedWithTimeoutForBudget(hit.source_id, hit.id, api, timeoutMs)
        finalProbeError = null
        break
      } catch (error) {
        finalProbeError = error
        const message = String(error?.message ?? error ?? '').trim()
        if (message) lastErrorMessage = message
        if (isAnimePaheAccessBlocked(error)) {
          return { hit: null, searchedTitle, error: message }
        }
        if (!isTimeoutError(error)) break
      }
    }

    if (finalProbeError) {
      if (shouldRetryStrongHit && isTimeoutError(finalProbeError)) {
        break
      }
      continue
    }

    try {
      if (!episodes?.length) continue

      const episodeMatch = episodeCountMatchScore(media?.episodes, episodes.length, searchSourceID)
      const resolvedScore = score + episodeMatch
      resolvedHits.push({
        hit: enrichHit(hit, resolverMedia, episodes),
        searchedTitle,
        score: resolvedScore,
      })

      if (shouldStopResolvingAfterEpisodeProbe(resolverMedia, episodeMatch, searchSourceID, resolvedScore)) {
        break
      }
    } catch (error) {
      const message = String(error?.message ?? error ?? '').trim()
      if (message) lastErrorMessage = message
      // Try the next ranked source hit.
    }
  }

  const bestResolved = resolvedHits
    .filter(Boolean)
    .sort((a, b) => (b.score || 0) - (a.score || 0))[0]

  if (bestResolved) {
    return writeCache(resolvedMediaCache, cacheKey, {
      hit: bestResolved.hit,
      searchedTitle: bestResolved.searchedTitle,
    })
  }

  if (rankedHits.length > 0) {
    const failedResolution = {
      hit: requiresValidatedResolvedHit(searchSourceID) ? null : rankedHits[0].hit,
      searchedTitle,
      error: lastErrorMessage,
    }
    if (!shouldCacheFailedResolvedMedia(searchSourceID)) {
      return failedResolution
    }
    return writeCache(
      resolvedMediaCache,
      cacheKey,
      failedResolution,
      SEARCH_CACHE_TTL_MS,
    )
  }

  const emptyResolution = {
    hit: null,
    searchedTitle,
    error: lastErrorMessage,
  }
  if (!shouldCacheFailedResolvedMedia(searchSourceID)) {
    return emptyResolution
  }
  return writeCache(
    resolvedMediaCache,
    cacheKey,
    emptyResolution,
    SEARCH_CACHE_TTL_MS,
  )
}

export async function enrichJKAnimeHit(hit, api = wails, lang = 'es') {
  const cacheKey = buildHitCacheKey(hit, lang)
  const cached = readCache(enrichedHitCache, cacheKey)
  if (cached !== VALUE_MISS) {
    if (hit?.prefetchedEpisodes?.length && !cached?.prefetchedEpisodes?.length) {
      return writeCache(enrichedHitCache, cacheKey, { ...cached, prefetchedEpisodes: hit.prefetchedEpisodes })
    }
    return cached
  }

  const candidates = buildHitCandidates(hit)
  let prefetchedEpisodes = hit?.prefetchedEpisodes ?? []

  if (!prefetchedEpisodes?.length) {
    try {
      prefetchedEpisodes = await getEpisodesCached(hit.source_id, hit.id, api)
    } catch {
      prefetchedEpisodes = []
    }
  }

  for (const title of candidates) {
    try {
      const res = await searchAniListCached(title, lang, api)
      const media = res?.data?.Page?.media ?? []
      if (!media.length) continue

      const rankingOptions = {
        strictSeason: usesStrictSeasonScoring(hit?.source_id),
        targetKind: detectVariantKind([hit?.title, hit?.title_english, hit?.anime_title]),
      }
      const ranked = rankAniListResults(media, hit, rankingOptions)
      const best = ranked[0]
      if (!best) continue
      const bestScore = scoreAniListEntry(best, hit, rankingOptions)
      if (String(hit?.source_id || '').toLowerCase() === 'animegg-en' && prefetchedEpisodes?.length) {
        const targetEpisodes = Number(best?.episodes ?? 0)
        if (targetEpisodes > 0) {
          const delta = Math.abs(targetEpisodes - prefetchedEpisodes.length)
          if (prefetchedEpisodes.length > 8 && delta > Math.max(12, Math.floor(prefetchedEpisodes.length * 0.35))) {
            continue
          }
          if (prefetchedEpisodes.length <= 4 && targetEpisodes >= 10) {
            continue
          }
        }
      }
      if (isStrictEnglishAnimeSource(hit?.source_id) && bestScore < 76) {
        continue
      }

      return writeCache(enrichedHitCache, cacheKey, enrichHit(hit, best, prefetchedEpisodes))
    } catch {
      // Try next AniList candidate.
    }
  }

  return writeCache(enrichedHitCache, cacheKey, {
    ...hit,
    ...(prefetchedEpisodes?.length ? { prefetchedEpisodes } : {}),
  }, SEARCH_CACHE_TTL_MS)
}

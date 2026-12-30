export interface Env {
  DB: D1Database
  IMAGES: R2Bucket
  AI: Ai
  ASSETS: Fetcher
  SESSION_SECRET: string
  EBAY_CLIENT_ID?: string
  EBAY_CLIENT_SECRET?: string
  /** Shared with eBay when registering the account deletion endpoint (32-80 chars). */
  EBAY_VERIFICATION_TOKEN?: string
  /** CardSight AI key (X-API-Key) for card identification and sales-based values. */
  CARDSIGHT_API_KEY?: string
}

type UserRow = {
  id: string
  email: string
  password_hash: string
  password_salt: string
  name: string
  share_collection: number
  share_wishlist: number
  avatar_image: string | null
}

type CardRow = {
  id: string
  user_id: string
  list: CardList
  is_graded: number
  grader: Grader | null
  cert_number: string | null
  grade: number | null
  grade_label: string | null
  sport: string | null
  year: string | null
  brand: string | null
  card_number: string | null
  player: string
  variety: string | null
  population: number | null
  population_higher: number | null
  notes: string | null
  front_image: string | null
  back_image: string | null
  created_at: string
  updated_at: string
}

type CardList = 'collection' | 'wishlist'

const GRADERS = ['PSA', 'BGS', 'SGC', 'TAG'] as const
type Grader = (typeof GRADERS)[number]

// Accepts the short names and the full company names the AI sometimes reads off a label.
const normalizeGrader = (value: unknown): Grader | null => {
  if (typeof value !== 'string') return null
  const name = value.trim().toUpperCase()
  if (GRADERS.includes(name as Grader)) return name as Grader
  if (/BECKETT/.test(name)) return 'BGS'
  if (/SPORTSCARD GUARANTY/.test(name)) return 'SGC'
  if (/TECHNICAL AUTHENTICATION/.test(name)) return 'TAG'
  if (/PROFESSIONAL SPORTS AUTHENTICATOR/.test(name)) return 'PSA'
  return null
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}

const SESSION_COOKIE = 'session'
const REMEMBER_ME_MAX_AGE = 60 * 60 * 24 * 365 // 1 year
const DEFAULT_MAX_AGE = 60 * 60 * 24 // 1 day
const PBKDF2_ITERATIONS = 100_000
const MIN_PASSWORD_LENGTH = 8
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
// Workers send no User-Agent by default, which some bot filters reject.
const OUTBOUND_HEADERS = { 'User-Agent': 'Slabbbed/1.0 (+https://app.slabbbed.com)' }
const EBAY_API_BASE = 'https://api.ebay.com'
// "Sports Trading Card Singles", so searches skip boxes, packs and lots.
const EBAY_CARD_CATEGORY = '261328'
// eBay serves listing photos from one host; the image proxy fetches nothing else.
const EBAY_IMAGE_HOST = 'i.ebayimg.com'

const jsonResponse = (data: unknown, status = 200, headers: HeadersInit = {}): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

const userToProfile = (user: UserRow) => ({
  id: user.id,
  email: user.email,
  name: user.name,
  shareCollection: user.share_collection === 1,
  shareWishlist: user.share_wishlist === 1,
  avatarImage: user.avatar_image,
})

const rowToCard = (row: CardRow) => ({
  id: row.id,
  list: row.list,
  isGraded: row.is_graded === 1,
  grader: row.grader,
  certNumber: row.cert_number,
  grade: row.grade,
  gradeLabel: row.grade_label,
  sport: row.sport,
  year: row.year,
  brand: row.brand,
  cardNumber: row.card_number,
  player: row.player,
  variety: row.variety,
  population: row.population,
  populationHigher: row.population_higher,
  notes: row.notes,
  frontImage: row.front_image,
  backImage: row.back_image,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

// --- Auth helpers ---

const toBase64Url = (bytes: Uint8Array): string => {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const fromBase64Url = (value: string): Uint8Array => {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=')
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')

const hashPassword = async (password: string, saltHex: string): Promise<string> => {
  const salt = new Uint8Array(saltHex.match(/.{2}/g)!.map((b) => parseInt(b, 16)))
  const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, [
    'deriveBits',
  ])
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    keyMaterial,
    256
  )
  return toHex(new Uint8Array(bits))
}

const hmacKey = (secret: string, usage: 'sign' | 'verify') =>
  crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage])

const createSessionToken = async (userId: string, maxAgeSeconds: number, secret: string): Promise<string> => {
  const payload = JSON.stringify({ uid: userId, exp: Date.now() + maxAgeSeconds * 1000 })
  const payloadB64 = toBase64Url(new TextEncoder().encode(payload))
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), new TextEncoder().encode(payloadB64))
  return `${payloadB64}.${toBase64Url(new Uint8Array(signature))}`
}

const verifySessionToken = async (token: string, secret: string): Promise<string | null> => {
  const [payloadB64, signature] = token.split('.')
  if (!payloadB64 || !signature) return null
  try {
    const valid = await crypto.subtle.verify(
      'HMAC',
      await hmacKey(secret, 'verify'),
      fromBase64Url(signature),
      new TextEncoder().encode(payloadB64)
    )
    if (!valid) return null
    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64))) as { uid: string; exp: number }
    if (payload.exp < Date.now()) return null
    return payload.uid
  } catch {
    return null
  }
}

const parseCookies = (header: string | null): Record<string, string> => {
  const cookies: Record<string, string> = {}
  if (!header) return cookies
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key) cookies[key] = rest.join('=')
  }
  return cookies
}

const buildSessionCookie = (token: string, maxAgeSeconds: number, secure: boolean): string => {
  const parts = [`${SESSION_COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`]
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

const buildLogoutCookie = (secure: boolean): string => buildSessionCookie('', 0, secure)

const requireUserId = async (request: Request, env: Env): Promise<string> => {
  const token = parseCookies(request.headers.get('Cookie'))[SESSION_COOKIE]
  const userId = token ? await verifySessionToken(token, env.SESSION_SECRET) : null
  if (!userId) throw new HttpError(401, 'Not authenticated')
  return userId
}

const startSession = async (user: UserRow, rememberMe: boolean, env: Env, secure: boolean): Promise<Response> => {
  const maxAge = rememberMe ? REMEMBER_ME_MAX_AGE : DEFAULT_MAX_AGE
  const token = await createSessionToken(user.id, maxAge, env.SESSION_SECRET)
  return jsonResponse({ profile: userToProfile(user) }, 200, {
    'Set-Cookie': buildSessionCookie(token, maxAge, secure),
  })
}

// --- Input helpers ---

const readJson = async <T>(request: Request): Promise<T> => {
  try {
    return await request.json<T>()
  } catch {
    throw new HttpError(400, 'Invalid request body')
  }
}

const text = (value: unknown, max = 200): string | null =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null

const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)

// --- Photo search (eBay Browse API) ---

type PhotoResult = { id: string; title: string; thumbnailUrl: string; imageUrl: string; listingUrl: string | null }

// Application tokens last about two hours; reuse one per isolate until shortly before it expires.
let ebayToken: { value: string; expiresAt: number } | null = null

const getEbayToken = async (env: Env): Promise<string> => {
  if (ebayToken && ebayToken.expiresAt > Date.now()) return ebayToken.value
  if (!env.EBAY_CLIENT_ID || !env.EBAY_CLIENT_SECRET) throw new HttpError(503, 'Photo search is not configured')

  const res = await fetch(`${EBAY_API_BASE}/identity/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      ...OUTBOUND_HEADERS,
      Authorization: `Basic ${btoa(`${env.EBAY_CLIENT_ID}:${env.EBAY_CLIENT_SECRET}`)}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials&scope=https%3A%2F%2Fapi.ebay.com%2Foauth%2Fapi_scope',
  })
  if (!res.ok) {
    console.error('eBay token request failed', res.status, await res.text())
    throw new HttpError(502, 'Photo search is unavailable right now')
  }
  const { access_token, expires_in } = (await res.json()) as { access_token: string; expires_in: number }
  ebayToken = { value: access_token, expiresAt: Date.now() + (expires_in - 300) * 1000 }
  return access_token
}

type EbayItemSummary = {
  itemId?: string
  title?: string
  itemWebUrl?: string
  image?: { imageUrl?: string }
}

// Search results carry small thumbnails (s-l225); the same path serves up to 1600px.
const largeEbayImage = (imageUrl: string) => imageUrl.replace(/\/s-l\d+\./, '/s-l1600.')

// --- eBay listing from a pasted link (wishlist) ---

// Item numbers in listing links: ebay.com/itm/123456789012 or /itm/some-title/123456789012.
const ITEM_ID_IN_URL = /\/itm\/(?:[^/?#]+\/)?(\d{9,15})(?:[/?#]|$)/
// Share links redirect to the listing; only eBay's own hosts are followed.
const EBAY_LINK_HOSTS = /(^|\.)(ebay\.(com|us|to|ca|co\.uk|com\.au|de|fr|it|es))$/

const ebayItemId = async (input: string): Promise<string | null> => {
  const text = input.trim()
  if (/^\d{9,15}$/.test(text)) return text
  let url: URL
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`)
  } catch {
    return null
  }
  if (!EBAY_LINK_HOSTS.test(url.hostname)) return null
  const direct = url.pathname.match(ITEM_ID_IN_URL)?.[1] ?? url.searchParams.get('item')
  if (direct && /^\d{9,15}$/.test(direct)) return direct
  // A short share link (e.g. ebay.us/abc123): follow its redirects, staying on eBay.
  for (let hop = 0; hop < 3; hop++) {
    const res = await fetch(url, { method: 'GET', redirect: 'manual', headers: OUTBOUND_HEADERS })
    const location = res.headers.get('Location')
    if (!location) return null
    url = new URL(location, url)
    if (!EBAY_LINK_HOSTS.test(url.hostname)) return null
    const id = url.pathname.match(ITEM_ID_IN_URL)?.[1]
    if (id) return id
  }
  return null
}

type EbayItem = {
  title?: string
  image?: { imageUrl?: string }
  localizedAspects?: { name?: string; value?: string }[]
}

const fetchEbayItem = async (env: Env, itemId: string): Promise<EbayItem> => {
  const params = new URLSearchParams({ legacy_item_id: itemId })
  const res = await fetch(`${EBAY_API_BASE}/buy/browse/v1/item/get_item_by_legacy_id?${params}`, {
    headers: { ...OUTBOUND_HEADERS, Authorization: `Bearer ${await getEbayToken(env)}`, 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US' },
  })
  if (res.status === 404 || res.status === 400) throw new HttpError(404, "That listing couldn't be found. It may have ended.")
  if (res.status === 429) throw new HttpError(429, 'eBay lookup limit reached. Try again later.')
  if (!res.ok) {
    console.error('eBay item lookup failed', res.status, await res.text())
    throw new HttpError(502, 'eBay lookup is unavailable right now')
  }
  return (await res.json()) as EbayItem
}

// Seller-entered item specifics, used to fill in whatever the title leaves out.
const aspectsToCard = (aspects: EbayItem['localizedAspects'] = []) => {
  const get = (...names: string[]) => {
    const found = aspects.find((aspect) => aspect.name && names.some((name) => aspect.name!.toLowerCase() === name.toLowerCase()))
    const value = found?.value?.trim()
    return value && !/^(n\/?a|none|unknown|does not apply)$/i.test(value) ? value : null
  }
  const manufacturer = get('Manufacturer')
  const set = get('Set')
  // "Set" usually already names the maker ("Topps Chrome Update"); add it only when it doesn't.
  const brand = set && manufacturer && !set.toLowerCase().includes(manufacturer.toLowerCase()) ? `${manufacturer} ${set}` : (set ?? manufacturer)
  return {
    player: get('Player/Athlete', 'Player', 'Athlete'),
    year: get('Season', 'Year Manufactured', 'Year'),
    brand,
    cardNumber: get('Card Number')?.replace(/^#\s*/, '') ?? null,
    variety: get('Parallel/Variety', 'Parallel', 'Variety', 'Insert Set'),
    sport: get('Sport'),
  }
}

const searchEbayPhotos = async (env: Env, query: string): Promise<PhotoResult[]> => {
  const params = new URLSearchParams({ q: query, category_ids: EBAY_CARD_CATEGORY, limit: '24' })
  const res = await fetch(`${EBAY_API_BASE}/buy/browse/v1/item_summary/search?${params}`, {
    headers: {
      ...OUTBOUND_HEADERS,
      Authorization: `Bearer ${await getEbayToken(env)}`,
      'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
    },
  })
  if (res.status === 429) throw new HttpError(429, 'Photo search limit reached. Try again later.')
  if (!res.ok) {
    console.error('eBay search failed', res.status, await res.text())
    throw new HttpError(502, 'Photo search is unavailable right now')
  }

  const { itemSummaries = [] } = (await res.json()) as { itemSummaries?: EbayItemSummary[] }
  return itemSummaries.flatMap((item) => {
    const imageUrl = item.image?.imageUrl
    if (!item.itemId || !imageUrl || new URL(imageUrl).hostname !== EBAY_IMAGE_HOST) return []
    return [
      {
        id: item.itemId,
        title: item.title ?? '',
        thumbnailUrl: imageUrl,
        imageUrl: largeEbayImage(imageUrl),
        listingUrl: item.itemWebUrl ?? null,
      },
    ]
  })
}

// --- Images ---

const newImageKey = (userId: string) => `${userId}/${crypto.randomUUID()}`

// Photos are optimized to WebP in the browser before upload, so a card may only reference keys
// the user already uploaded through /api/images.
const resolveImage = (ref: unknown, userId: string): string | null => {
  if (typeof ref !== 'string' || !ref) return null
  if (!new RegExp(`^${userId}/[\\w-]+$`).test(ref)) throw new HttpError(400, 'Invalid image reference')
  return ref
}

// Checks the file signature, since the Content-Type header is whatever the client claims.
const sniffImageType = (data: ArrayBuffer): 'image/webp' | 'image/jpeg' | null => {
  const bytes = new Uint8Array(data, 0, Math.min(12, data.byteLength))
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.slice(start, end))
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  return null
}

// A card photo's small copy for list tiles lives beside it under this suffix.
const THUMB_SUFFIX = '-thumb'

const deleteImages = async (keys: (string | null)[], env: Env) => {
  const toDelete = keys.filter((key): key is string => !!key).flatMap((key) => [key, `${key}${THUMB_SUFFIX}`])
  if (toDelete.length > 0) await env.IMAGES.delete(toDelete)
}

// --- AI card identification ---

// Free-plan Workers AI vision models, tried in order. Llama 4 Scout was fastest (~3s) and
// returned valid JSON every time in testing; Gemma 4 was as accurate but slower and occasionally
// returned unparseable output, so it's the fallback. (GLM 5.3 Flash needs Workers Paid.)
const IDENTIFY_MODELS = ['@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/google/gemma-4-26b-a4b-it'] as const
type IdentifyModel = (typeof IDENTIFY_MODELS)[number]
const MAX_IDENTIFY_IMAGES = 2
const MAX_IDENTIFY_IMAGE_CHARS = 4 * 1024 * 1024 // base64 data URL length

const IDENTIFY_PROMPT = `You identify sports trading cards from photos. The photos show the front and/or back of one card, either raw or sealed in a grading slab.

Read printed text exactly as it appears. When a grading label is visible (a PSA, BGS/Beckett, SGC or TAG slab's label), it is the most reliable source for year, set, card number, player, grade and cert number, so prefer it over the card itself. Otherwise use the card front and back (the back usually has the card number, set name and copyright year).

"brand" is the full product/set name including the manufacturer, exactly as on the label or card back: e.g. "Panini Donruss Optic", "Topps Chrome", "Upper Deck Young Guns". Never shorten it to just the manufacturer ("Panini", "Topps"). Don't add the sport to it: Any Phoenix set is just "Panini Phoenix", never "Panini Phoenix Football" or "Panini Phoenix Baseball"; the sport goes only in "sport". Only keep an extra word if the card itself prints it as part of the set name. Leave out the card's own year, which goes in "year": a 2018 card is year "2018" and brand "Panini Donruss Optic", not "2018 Panini Donruss Optic". Keep a year that is part of the set's name and differs from the card's year, e.g. a 2016 card from "Donruss Panini 1987 Classic" keeps "1987".

Use null for anything that isn't visible or that you can't determine confidently. Never guess a cert number or card number. "variety" is the parallel/insert/subset name if any (e.g. "Rated Rookie", "Silver Prizm", "Refractor"), else null. "sport" is a single word like Baseball, Basketball, Football, Hockey or Soccer.`

// Strict schema so the response maps straight onto the card form.
const IDENTIFY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['player', 'year', 'brand', 'cardNumber', 'variety', 'sport', 'isGraded', 'grader', 'grade', 'gradeLabel', 'certNumber'],
  properties: {
    player: { type: ['string', 'null'], description: 'Player or subject name as printed' },
    year: { type: ['string', 'null'], description: 'Card year, e.g. "2018" or "2018-19"' },
    brand: { type: ['string', 'null'], description: 'Full manufacturer + set name, e.g. "Panini Donruss Optic" (never just "Panini")' },
    cardNumber: { type: ['string', 'null'], description: 'Card number without "#"' },
    variety: { type: ['string', 'null'] },
    sport: { type: ['string', 'null'] },
    isGraded: { type: 'boolean', description: 'True if the card is in a grading slab' },
    grader: { type: ['string', 'null'], description: 'Grading company: "PSA", "BGS" (Beckett), "SGC" or "TAG"' },
    grade: { type: ['number', 'null'], description: 'Numeric grade, e.g. 9 or 8.5' },
    gradeLabel: { type: ['string', 'null'], description: 'Grade wording on the label, e.g. "MINT 9"' },
    certNumber: { type: ['string', 'null'], description: 'Cert number from the label, digits only' },
  },
} as const

type IdentifiedCard = {
  player: string | null
  year: string | null
  brand: string | null
  cardNumber: string | null
  variety: string | null
  sport: string | null
  isGraded: boolean
  grader: Grader | null
  grade: number | null
  gradeLabel: string | null
  certNumber: string | null
}

// Label wording is hyphenated ("NM-MT 8", "EX-MT 6", "VG-EX 4"), however it was typed or read:
// "NM - MT", "NM MT" and "NM-MT +" all become "NM-MT" / "NM-MT+". "GEM MT 10" keeps its space.
const formatGradeLabel = (label: string | null): string | null =>
  label &&
  label
    .replace(/\b(NM|EX|VG)\s*-?\s*(MT|EX)\b/gi, '$1-$2')
    .replace(/\s+\+/g, '+')
    .replace(/\s{2,}/g, ' ')
    .trim()

// Models sometimes drop the number ("MINT" for "MINT 9") or echo the grader ("PSA").
const gradeLabelWithNumber = (label: string | null, grade: unknown): string | null => {
  if (!label || /^(psa|bgs|sgc|tag|cgc)$/i.test(label)) return typeof grade === 'number' ? null : label
  return typeof grade === 'number' && !/\d/.test(label) ? `${label} ${grade}` : label
}

// A year or season as printed on cards and labels: "2016", "2018-19", "2018/2019".
const YEAR_TOKEN = /\b(\d{4})(?:[-/](?:\d{4}|\d{2}))?\b/g

// Drops the card's own year from the set name ("2016 Donruss" -> "Donruss") but keeps any other
// year that is part of the name, e.g. the 1987 in a 2016 card's "Donruss Panini 1987 Classic".
const brandWithoutYear = (brand: string | null, year: string | null): string | null => {
  const cardYear = year?.match(/\d{4}/)?.[0]
  if (!brand || !cardYear) return brand
  const trimmed = brand
    .replace(YEAR_TOKEN, (token, first: string) => (first === cardYear ? '' : token))
    .replace(/\s{2,}/g, ' ')
    .trim()
  return trimmed || null
}

// Any Phoenix set is just "Panini Phoenix"; models tend to tack the sport on ("Panini Phoenix Football",
// "Football Panini Phoenix"). The sport belongs in its own field.
const SPORT_WORD = /\s*\b(baseball|basketball|football|hockey|soccer)\b/gi
const cleanBrand = (brand: string | null, year: string | null): string | null => {
  const stripped = brand && /\bphoenix\b/i.test(brand) ? brand.replace(SPORT_WORD, '').replace(/\s{2,}/g, ' ').trim() : brand
  return brandWithoutYear(stripped || null, year)
}

const ALL_CAPS = /^[^a-z]*[A-Z][^a-z]*$/
const titleCase = (value: string) => value.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (m) => m.toUpperCase())

// Models are inconsistent about formatting, so tidy the answer before it reaches the form.
const cleanIdentified = (card: IdentifiedCard): IdentifiedCard => {
  const str = (value: unknown, max = 200) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null)
  const player = str(card.player)
  const year = str(card.year, 20)
  const certNumber = str(card.certNumber)?.replace(/\D/g, '') || null
  return {
    // Labels are printed in capitals; keep suffixes like "II" upper-case.
    player: player && ALL_CAPS.test(player) ? titleCase(player).replace(/\b(Ii|Iii|Iv)\b/g, (s) => s.toUpperCase()) : player,
    year,
    brand: cleanBrand(str(card.brand), year),
    cardNumber: str(card.cardNumber, 30)?.replace(/^#\s*/, '') ?? null,
    variety: str(card.variety),
    sport: str(card.sport, 50),
    isGraded: card.isGraded === true,
    grader: normalizeGrader(card.grader),
    grade: typeof card.grade === 'number' && Number.isFinite(card.grade) ? card.grade : null,
    gradeLabel: formatGradeLabel(gradeLabelWithNumber(str(card.gradeLabel, 50), card.grade)),
    certNumber: certNumber && certNumber.length >= 5 ? certNumber : null,
  }
}

const PARSE_TITLE_PROMPT = `You read eBay listing titles for sports trading cards and pull out the card's details.

Titles are written by sellers: abbreviated, in any order, with extra words like "RC", "HOF", "MINT", "INVEST", "L@@K" or condition notes. Keep only facts about the card itself. "player" is the player or subject in normal capitalization (e.g. "Ken Griffey Jr."). "year" is the card's year or season exactly as written (e.g. "2018" or "1986-87"). "brand" is the manufacturer and set (e.g. "Topps Chrome", "Panini Prizm"), without the year and without the sport; a sport word ("Basketball", "Football") goes in "sport". "cardNumber" is the card number without "#". "variety" is a parallel, insert or subset (e.g. "Refractor", "Rated Rookie", "Silver Prizm"), else null; "RC" alone is not a variety. A grading company and grade in the title (e.g. "PSA 9") go in grader and grade, with isGraded true.

Use null for anything the title doesn't say. Never guess a card number or year.`

const runParseTitle = async (env: Env, title: string) => {
  const run = env.AI.run as (model: string, inputs: Record<string, unknown>) => Promise<unknown>
  const output = await run.call(env.AI, IDENTIFY_MODELS[0], {
    messages: [
      { role: 'system', content: PARSE_TITLE_PROMPT },
      { role: 'user', content: `Listing title: ${title}` },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'card', schema: IDENTIFY_SCHEMA, strict: true },
    },
    max_completion_tokens: 1024,
  })
  const card = parseIdentifyOutput(output)
  // The model sometimes skips a year that's plainly in the title; take the first one written.
  const year = card.year ?? title.match(/\b(?:19|20)\d{2}(?:-\d{2})?\b/)?.[0] ?? null
  // A sport word left in the set name (e.g. "Fleer Basketball") moves to the sport.
  const sportWord = card.brand?.match(/\b(baseball|basketball|football|hockey|soccer)\b/i)?.[0]
  const brand = sportWord ? card.brand!.replace(sportWord, '').replace(/\s{2,}/g, ' ').trim() || null : card.brand
  const sport = card.sport ?? (sportWord ? sportWord[0].toUpperCase() + sportWord.slice(1).toLowerCase() : null)
  // "Rookie" / "RC" describe the card, but aren't a parallel or insert.
  const variety = card.variety && /^(rookie( card)?|rc)$/i.test(card.variety) ? null : card.variety
  return { ...card, year, brand: cleanBrand(brand, year), sport, variety }
}

const runIdentify = async (env: Env, model: IdentifyModel, images: string[]) => {
  // Models differ in their typed inputs; both of these accept OpenAI-style chat messages.
  const run = env.AI.run as (model: string, inputs: Record<string, unknown>) => Promise<unknown>
  const output = await run.call(env.AI, model, {
    messages: [
      { role: 'system', content: IDENTIFY_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Identify this card.' },
          ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
        ],
      },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'card', schema: IDENTIFY_SCHEMA, strict: true },
    },
    max_completion_tokens: 4096,
  })
  return { card: parseIdentifyOutput(output), usage: (output as { usage?: unknown }).usage ?? null }
}

const parseIdentifyOutput = (output: unknown): IdentifiedCard => {
  // Chat-completions models return choices[].message.content; older ones return { response }.
  const out = output as { choices?: { message?: { content?: unknown } }[]; response?: unknown }
  const content = out.choices?.[0]?.message?.content ?? out.response
  if (content && typeof content === 'object') return cleanIdentified(content as IdentifiedCard)
  if (typeof content !== 'string') throw new HttpError(502, 'The AI returned no answer')
  const json = content.replace(/^```(?:json)?\s*|\s*```$/g, '').trim()
  try {
    return cleanIdentified(JSON.parse(json) as IdentifiedCard)
  } catch {
    throw new HttpError(502, 'The AI returned an unreadable answer')
  }
}

// --- Cards ---

type CardFields = Omit<CardRow, 'id' | 'user_id' | 'created_at' | 'updated_at'> & { psa_json: string | null }

const parseCardInput = (body: Record<string, unknown>): CardFields => {
  const list = body.list === 'wishlist' ? 'wishlist' : 'collection'
  const player = text(body.player)
  if (!player) throw new HttpError(400, 'Player / subject is required')
  const certNumber = text(body.certNumber, 20)
  if (certNumber && !/^\d+$/.test(certNumber)) throw new HttpError(400, 'Cert number must be digits only')

  return {
    list,
    is_graded: body.isGraded === false ? 0 : 1,
    grader: body.isGraded === false ? null : normalizeGrader(body.grader),
    cert_number: certNumber,
    grade: num(body.grade),
    grade_label: formatGradeLabel(text(body.gradeLabel, 50)),
    sport: text(body.sport, 50),
    year: text(body.year, 20),
    brand: text(body.brand),
    card_number: text(body.cardNumber, 30),
    player,
    variety: text(body.variety),
    population: num(body.population),
    population_higher: num(body.populationHigher),
    notes: text(body.notes, 2000),
    front_image: null,
    back_image: null,
    psa_json: body.psaData ? JSON.stringify(body.psaData).slice(0, 20_000) : null,
  }
}

const readCardInput = async (request: Request, userId: string, env: Env, excludeId: string | null) => {
  const body = await readJson<Record<string, unknown>>(request)
  const fields = parseCardInput(body)
  await assertCertNotDuplicate(fields, userId, env, excludeId)
  fields.front_image = resolveImage(body.frontImage, userId)
  fields.back_image = resolveImage(body.backImage, userId)
  return fields
}

const getOwnCard = async (id: string, userId: string, env: Env): Promise<CardRow> => {
  const card = await env.DB.prepare('SELECT * FROM cards WHERE id = ? AND user_id = ?').bind(id, userId).first<CardRow>()
  if (!card) throw new HttpError(404, 'Card not found')
  return card
}

const assertCertNotDuplicate = async (fields: CardFields, userId: string, env: Env, excludeId: string | null) => {
  if (!fields.cert_number) return
  const existing = await env.DB.prepare(
    // Cert numbers are only unique within one grading company.
    'SELECT id FROM cards WHERE user_id = ? AND list = ? AND cert_number = ? AND grader IS ? AND id IS NOT ?'
  )
    .bind(userId, fields.list, fields.cert_number, fields.grader, excludeId)
    .first()
  if (existing) throw new HttpError(409, `Cert #${fields.cert_number} is already in your ${fields.list}`)
}

// --- Card value (CardSight AI) ---
// CardSight's terms allow querying live but not building a copy of their data, so nothing here
// is stored: each value check asks again.

const CARDSIGHT_API_BASE = 'https://api.cardsight.ai'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// How far back sales are fetched, and how many of the most recent sales the estimate uses.
const VALUE_PERIOD = '1y'
const ESTIMATE_SALES = 10
const SALES_SHOWN = 15

type CardsightCard = {
  id?: string
  year?: string
  manufacturer?: string
  releaseName?: string
  setName?: string
  name?: string
  number?: string
  numberedTo?: number
  attributes?: string[]
  parallelSuggestions?: { id: string; name: string; numberedTo?: number; confidence?: 'High' | 'Medium' | 'Low' }[]
  suggestions?: CardsightCard[]
}

type CardsightDetection = {
  confidence: 'High' | 'Medium' | 'Low'
  card: CardsightCard
  grading?: {
    company: { name: string }
    grade?: { value?: string; condition?: string }
    certNumber?: string
    /** The label's card lines (year and set, player, parallel), as read. */
    labelText?: string[]
  }
  zIndex?: number
}

type ValueParallel = { id: string; name: string; numberedTo: number | null; confidence: 'High' | 'Medium' | 'Low' | null }

type CardsightSale = {
  title?: string | null
  price: number
  date?: string | null
  source: string
  listing_type?: 'auction' | 'fixed' | null
  url?: string | null
}

type CardsightPricing = {
  card: { card_id: string; name: string; number?: string | null; set: { name: string; year: string; release: string }; parallel?: { name: string } | null }
  raw: { records: CardsightSale[] }
  graded: { company_name: string; grades: { grade_value: string; records: CardsightSale[] }[] }[]
  messages?: { type: string; message: string }[]
}

const cardsight = async <T>(env: Env, path: string, init: RequestInit = {}): Promise<T> => {
  if (!env.CARDSIGHT_API_KEY) throw new HttpError(503, "Card values aren't set up yet (missing CARDSIGHT_API_KEY)")
  const res = await fetch(`${CARDSIGHT_API_BASE}${path}`, {
    ...init,
    headers: { ...OUTBOUND_HEADERS, 'X-API-Key': env.CARDSIGHT_API_KEY, ...init.headers },
  })
  if (res.ok) return res.json<T>()
  const body = await res.text()
  console.error(`CardSight ${path} failed: ${res.status} ${body.slice(0, 500)}`)
  if (res.status === 429) throw new HttpError(429, 'Too many value checks right now. Try again in a minute.')
  if (res.status === 401 || res.status === 403) throw new HttpError(502, 'The CardSight API key was rejected')
  if (res.status === 404) throw new HttpError(404, "CardSight doesn't have that card")
  throw new HttpError(502, "Couldn't reach CardSight. Try again shortly.")
}

const gradingSummary = (grading: CardsightDetection['grading']) =>
  grading
    ? {
        company: grading.company.name,
        grade: grading.grade?.value ?? null,
        condition: grading.grade?.condition ?? null,
        certNumber: grading.certNumber ?? null,
      }
    : null

const cardsightCardSummary = (card: CardsightCard) => ({
  id: card.id!,
  name: card.name ?? null,
  number: card.number ?? null,
  year: card.year ?? null,
  manufacturer: card.manufacturer ?? null,
  releaseName: card.releaseName ?? null,
  setName: card.setName ?? null,
  numberedTo: card.numberedTo ?? null,
  attributes: card.attributes ?? [],
})

// Lowercase words without accents or punctuation, padded so a phrase only matches whole words.
const labelWords = (value: string) =>
  ` ${value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `

/** Every parallel of a card, from CardSight's catalog. */
const catalogParallels = async (env: Env, cardId: string): Promise<ValueParallel[]> => {
  const card = await cardsight<{ parallels?: { id: string; name: string; numberedTo?: number }[] }>(
    env,
    `/v1/catalog/cards/${cardId}`
  )
  return (card.parallels ?? []).map((p) => ({ id: p.id, name: p.name, numberedTo: p.numberedTo ?? null, confidence: null }))
}

type CatalogSearchResult = {
  type: string
  id: string
  name?: string
  year?: string
  setName?: string
  releaseName?: string
  manufacturerName?: string
  cardNumber?: string
  /** Set when the result is one parallel of the card (the id is still the card's). */
  parallelName?: string
  numberedTo?: number
}

/** Cards in CardSight's catalog matching free text (e.g. "1982 topps walter payton 303"), best first. */
const searchCatalog = async (env: Env, text: string, take = 10): Promise<(CardsightCard & { parallelName?: string })[]> => {
  // A serial number like "046/100" becomes "/100", CardSight's filter for parallels numbered to
  // 100; left as is, it matches nothing.
  const q = text
    .replace(/#/g, ' ')
    .replace(/\b\d+\s*\/\s*(\d+)\b/g, ' /$1')
    .replace(/\s+/g, ' ')
    .trim()
  const query = new URLSearchParams({ q, type: 'card', take: String(take) })
  const { results } = await cardsight<{ results?: CatalogSearchResult[] }>(env, `/v1/catalog/search?${query}`)
  return (results ?? [])
    .filter((r) => r.type === 'card' && r.id)
    .map((r) => ({
      id: r.id,
      name: r.name,
      year: r.year,
      setName: r.setName,
      releaseName: r.releaseName,
      manufacturer: r.manufacturerName,
      number: r.cardNumber,
      numberedTo: r.numberedTo,
      parallelName: r.parallelName,
    }))
}

const median = (values: number[]): number | null => {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

// One row of the value table (raw, or one grader + grade): an estimate from recent sold prices.
// Buy It Now records are asking prices, not sales, so only their lowest is reported.
const summarizeSales = (records: CardsightSale[]) => {
  const byNewest = [...records].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''))
  const sold = byNewest.filter((record) => record.listing_type === 'auction')
  const asks = byNewest.filter((record) => record.listing_type === 'fixed').map((record) => record.price)
  const recent = sold.slice(0, ESTIMATE_SALES)
  return {
    estimate: median(recent.map((sale) => sale.price)),
    estimateFrom: recent.length,
    soldCount: sold.length,
    lowestAsk: asks.length ? Math.min(...asks) : null,
    sales: sold.slice(0, SALES_SHOWN).map((sale) => ({
      title: sale.title ?? null,
      price: sale.price,
      date: sale.date ?? null,
      source: sale.source,
      url: sale.url && /^https:\/\//.test(sale.url) ? sale.url : null,
    })),
  }
}

// --- Routes ---

type Handler = (ctx: {
  request: Request
  env: Env
  url: URL
  params: string[]
  secure: boolean
  /** For work that may finish after the response is sent (e.g. filling the edge cache). */
  waitUntil: (promise: Promise<unknown>) => void
}) => Promise<Response>

const routes: [method: string, pattern: RegExp, handler: Handler][] = [
  // eBay's Marketplace Account Deletion endpoint, required for production API access. eBay calls it
  // when any eBay user deletes their account. Slabbbed never stores eBay user data (photo search only
  // reads listings), so there is nothing to delete: notifications are just acknowledged.
  [
    'GET',
    /^\/api\/ebay\/account-deletion$/,
    async ({ env, url }) => {
      // Ownership check when the endpoint is saved in the eBay developer portal: answer with
      // SHA-256(challengeCode + verificationToken + endpoint URL), hex-encoded.
      const challengeCode = url.searchParams.get('challenge_code')
      if (!challengeCode) throw new HttpError(400, 'Missing challenge_code')
      if (!env.EBAY_VERIFICATION_TOKEN) throw new HttpError(503, 'Account deletion endpoint is not configured')
      // Must equal the URL entered in the portal, which eBay requires to be HTTPS.
      const endpoint = `https://${url.host}${url.pathname}`
      const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(challengeCode + env.EBAY_VERIFICATION_TOKEN + endpoint)
      )
      const challengeResponse = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
      return jsonResponse({ challengeResponse })
    },
  ],
  [
    'POST',
    /^\/api\/ebay\/account-deletion$/,
    async ({ request }) => {
      // eBay resends anything not acknowledged promptly, so reply 204 straight away.
      const { notification } = (await request.json().catch(() => ({}))) as { notification?: { notificationId?: string } }
      console.log('eBay account deletion notification acknowledged', notification?.notificationId ?? '(no id)')
      return new Response(null, { status: 204 })
    },
  ],
  [
    'POST',
    /^\/api\/register$/,
    async ({ request, env, secure }) => {
      const body = await readJson<{ name: string; email: string; password: string; rememberMe: boolean }>(request)
      const name = text(body.name, 80)
      const email = text(body.email, 200)?.toLowerCase()
      const password = typeof body.password === 'string' ? body.password : ''

      if (!name || !email || !password) throw new HttpError(400, 'Name, email and password are required')
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Enter a valid email address')
      if (password.length < MIN_PASSWORD_LENGTH) {
        throw new HttpError(400, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`)
      }

      const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first()
      if (existing) throw new HttpError(409, 'An account with that email already exists')

      const salt = toHex(crypto.getRandomValues(new Uint8Array(16)))
      const user: UserRow = {
        id: crypto.randomUUID(),
        email,
        password_hash: await hashPassword(password, salt),
        password_salt: salt,
        name,
        share_collection: 0,
        share_wishlist: 0,
        avatar_image: null,
      }
      await env.DB.prepare(
        `INSERT INTO users (id, email, password_hash, password_salt, name, created_at) VALUES (?, ?, ?, ?, ?, ?)`
      )
        .bind(user.id, user.email, user.password_hash, user.password_salt, user.name, new Date().toISOString())
        .run()

      return startSession(user, body.rememberMe, env, secure)
    },
  ],
  [
    'POST',
    /^\/api\/login$/,
    async ({ request, env, secure }) => {
      const body = await readJson<{ email: string; password: string; rememberMe: boolean }>(request)
      const email = text(body.email, 200)?.toLowerCase()
      const password = typeof body.password === 'string' ? body.password : ''
      if (!email || !password) throw new HttpError(400, 'Email and password are required')

      const user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<UserRow>()
      if (!user || (await hashPassword(password, user.password_salt)) !== user.password_hash) {
        throw new HttpError(401, 'Invalid email or password')
      }
      return startSession(user, body.rememberMe, env, secure)
    },
  ],
  [
    'POST',
    /^\/api\/logout$/,
    async ({ secure }) => jsonResponse({ ok: true }, 200, { 'Set-Cookie': buildLogoutCookie(secure) }),
  ],
  [
    'GET',
    /^\/api\/me$/,
    async ({ request, env }) => {
      const userId = await requireUserId(request, env)
      const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first<UserRow>()
      if (!user) throw new HttpError(401, 'Not authenticated')
      return jsonResponse({ profile: userToProfile(user) })
    },
  ],
  [
    'PUT',
    /^\/api\/profile$/,
    async ({ request, env }) => {
      const userId = await requireUserId(request, env)
      const body = await readJson<{
        name: string
        shareCollection: boolean
        shareWishlist: boolean
        avatarImage: string | null
      }>(request)
      const name = text(body.name, 80)
      if (!name) throw new HttpError(400, 'Name is required')
      const avatarImage = resolveImage(body.avatarImage, userId)

      const previous = await env.DB.prepare('SELECT avatar_image FROM users WHERE id = ?')
        .bind(userId)
        .first<Pick<UserRow, 'avatar_image'>>()
      await env.DB.prepare(
        'UPDATE users SET name = ?, share_collection = ?, share_wishlist = ?, avatar_image = ? WHERE id = ?'
      )
        .bind(name, body.shareCollection ? 1 : 0, body.shareWishlist ? 1 : 0, avatarImage, userId)
        .run()
      // A replaced or removed avatar isn't referenced anywhere else.
      if (previous?.avatar_image && previous.avatar_image !== avatarImage) {
        await deleteImages([previous.avatar_image], env)
      }
      const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first<UserRow>()
      return jsonResponse({ profile: userToProfile(user!) })
    },
  ],
  [
    'GET',
    /^\/api\/cards$/,
    async ({ request, env }) => {
      const userId = await requireUserId(request, env)
      const { results } = await env.DB.prepare('SELECT * FROM cards WHERE user_id = ? ORDER BY created_at DESC')
        .bind(userId)
        .all<CardRow>()
      return jsonResponse({ cards: results.map(rowToCard) })
    },
  ],
  [
    'POST',
    /^\/api\/cards$/,
    async ({ request, env }) => {
      const userId = await requireUserId(request, env)
      const fields = await readCardInput(request, userId, env, null)

      const id = crypto.randomUUID()
      const now = new Date().toISOString()
      const columns = Object.keys(fields)
      await env.DB.prepare(
        `INSERT INTO cards (id, user_id, ${columns.join(', ')}, created_at, updated_at)
         VALUES (?, ?, ${columns.map(() => '?').join(', ')}, ?, ?)`
      )
        .bind(id, userId, ...Object.values(fields), now, now)
        .run()

      return jsonResponse({ card: rowToCard(await getOwnCard(id, userId, env)) }, 201)
    },
  ],
  [
    'PUT',
    /^\/api\/cards\/([\w-]+)$/,
    async ({ request, env, params: [id] }) => {
      const userId = await requireUserId(request, env)
      const existing = await getOwnCard(id, userId, env)
      const fields = await readCardInput(request, userId, env, id)

      // Edits from the app don't resend PSA data, so keep what the original lookup stored.
      const { psa_json, ...rest } = fields
      const updates: Record<string, unknown> = psa_json ? fields : rest
      const columns = Object.keys(updates)
      await env.DB.prepare(
        `UPDATE cards SET ${columns.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ? AND user_id = ?`
      )
        .bind(...Object.values(updates), new Date().toISOString(), id, userId)
        .run()

      await deleteImages(
        [
          existing.front_image !== fields.front_image ? existing.front_image : null,
          existing.back_image !== fields.back_image ? existing.back_image : null,
        ],
        env
      )
      return jsonResponse({ card: rowToCard(await getOwnCard(id, userId, env)) })
    },
  ],
  [
    'DELETE',
    /^\/api\/cards\/([\w-]+)$/,
    async ({ request, env, params: [id] }) => {
      const userId = await requireUserId(request, env)
      const existing = await getOwnCard(id, userId, env)
      await env.DB.prepare('DELETE FROM cards WHERE id = ? AND user_id = ?').bind(id, userId).run()
      await deleteImages([existing.front_image, existing.back_image], env)
      return jsonResponse({ ok: true })
    },
  ],
  [
    'POST',
    /^\/api\/images$/,
    async ({ request, env }) => {
      const userId = await requireUserId(request, env)
      const data = await request.arrayBuffer()
      if (data.byteLength > MAX_IMAGE_BYTES) throw new HttpError(400, 'Image is too large')
      // WebP is what the app produces; JPEG only comes from browsers that can't encode WebP.
      const contentType = sniffImageType(data)
      if (!contentType) throw new HttpError(400, 'Upload must be a WebP or JPEG image')

      const key = newImageKey(userId)
      await env.IMAGES.put(key, data, { httpMetadata: { contentType } })
      return jsonResponse({ key }, 201)
    },
  ],
  [
    'POST',
    /^\/api\/images\/([\w-]+\/[\w-]+)\/thumb$/,
    async ({ request, env, params: [key] }) => {
      // Stores the small copy of a photo this user uploaded, for list tiles.
      const userId = await requireUserId(request, env)
      if (!key.startsWith(`${userId}/`) || key.endsWith(THUMB_SUFFIX)) throw new HttpError(400, 'Invalid image reference')
      if (!(await env.IMAGES.head(key))) throw new HttpError(404, 'Image not found')
      const data = await request.arrayBuffer()
      if (data.byteLength > MAX_IMAGE_BYTES) throw new HttpError(400, 'Image is too large')
      const contentType = sniffImageType(data)
      if (!contentType) throw new HttpError(400, 'Upload must be a WebP or JPEG image')
      await env.IMAGES.put(`${key}${THUMB_SUFFIX}`, data, { httpMetadata: { contentType } })
      return new Response(null, { status: 204 })
    },
  ],
  [
    'GET',
    /^\/api\/images\/([\w-]+\/[\w-]+)$/,
    async ({ request, env, params: [key], waitUntil }) => {
      const userId = await requireUserId(request, env)
      const ownerId = key.split('/')[0]
      if (ownerId !== userId) {
        const owner = await env.DB.prepare(
          'SELECT id FROM users WHERE id = ? AND (share_collection = 1 OR share_wishlist = 1)'
        )
          .bind(ownerId)
          .first()
        if (!owner) throw new HttpError(404, 'Image not found')
      }

      // Photos never change once stored, so after the access check above they're served from
      // Cloudflare's edge cache when possible, skipping the R2 read. The browser copy is private.
      const edgeKey = new Request(`https://image-cache.slabbbed.internal/${key}`)
      let stored = await caches.default.match(edgeKey)
      let fallback = false
      if (!stored) {
        let object = await env.IMAGES.get(key)
        // A photo without a thumbnail yet serves the full image under the thumbnail's URL, cached
        // briefly so the real thumbnail is picked up once it exists.
        fallback = !object && key.endsWith(THUMB_SUFFIX)
        if (fallback) object = await env.IMAGES.get(key.slice(0, -THUMB_SUFFIX.length))
        if (!object) throw new HttpError(404, 'Image not found')
        stored = new Response(object.body, {
          headers: {
            'Content-Type': object.httpMetadata?.contentType ?? 'image/jpeg',
            ETag: object.httpEtag,
            'Cache-Control': 'public, max-age=31536000, immutable',
          },
        })
        if (!fallback) waitUntil(caches.default.put(edgeKey, stored.clone()))
      }

      const etag = stored.headers.get('ETag')
      const headers = {
        'Content-Type': stored.headers.get('Content-Type') ?? 'image/jpeg',
        ...(etag ? { ETag: etag } : {}),
        // Keys are never reused, so the bytes behind one never change.
        'Cache-Control': fallback ? 'private, max-age=300' : 'private, max-age=31536000, immutable',
      }
      // A browser rechecking its copy (a hard refresh, Safari's reload) gets a tiny "unchanged" reply.
      if (etag && request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers })
      return new Response(stored.body, { headers })
    },
  ],
  [
    'GET',
    /^\/api\/photo-search$/,
    async ({ request, env, url }) => {
      await requireUserId(request, env)
      const query = url.searchParams.get('q')?.trim().slice(0, 200) ?? ''
      if (query.length < 3) throw new HttpError(400, 'Add more card details to search for a photo')
      return jsonResponse({ results: await searchEbayPhotos(env, query) })
    },
  ],
  [
    'GET',
    /^\/api\/remote-image$/,
    async ({ request, env, url }) => {
      // Lets the browser load listing photos same-origin so it can re-encode them as WebP.
      await requireUserId(request, env)
      let target: URL
      try {
        target = new URL(url.searchParams.get('url') ?? '')
      } catch {
        throw new HttpError(400, 'Invalid image URL')
      }
      if (target.protocol !== 'https:' || target.hostname !== EBAY_IMAGE_HOST) throw new HttpError(400, 'Invalid image URL')

      const res = await fetch(target, { headers: OUTBOUND_HEADERS })
      const contentType = res.headers.get('Content-Type') ?? ''
      if (!res.ok || !contentType.startsWith('image/')) throw new HttpError(502, "Couldn't download that photo")
      return new Response(res.body, { headers: { 'Content-Type': contentType, 'Cache-Control': 'private, max-age=3600' } })
    },
  ],
  [
    'POST',
    /^\/api\/ebay-listing$/,
    async ({ request, env }) => {
      // Card details and photo for a pasted eBay link (wishlist): the title read by the AI, with
      // gaps filled from the seller's item specifics.
      await requireUserId(request, env)
      const { url } = await readJson<{ url?: unknown }>(request)
      const itemId = typeof url === 'string' ? await ebayItemId(url.slice(0, 500)) : null
      if (!itemId) throw new HttpError(400, "That doesn't look like an eBay listing link")
      const item = await fetchEbayItem(env, itemId)
      const title = item.title?.trim() ?? ''
      const fromTitle = title ? await runParseTitle(env, title).catch(() => null) : null
      const fromAspects = aspectsToCard(item.localizedAspects)
      const pick = <K extends keyof typeof fromAspects>(key: K) => fromTitle?.[key] ?? fromAspects[key] ?? null
      const year = pick('year')
      const imageUrl = item.image?.imageUrl
      return jsonResponse({
        title,
        card: {
          player: pick('player'),
          year,
          brand: cleanBrand(pick('brand'), year),
          cardNumber: pick('cardNumber'),
          variety: pick('variety'),
          sport: pick('sport'),
        },
        imageUrl: imageUrl && new URL(imageUrl).hostname === EBAY_IMAGE_HOST ? largeEbayImage(imageUrl) : null,
      })
    },
  ],
  [
    'POST',
    /^\/api\/parse-listing$/,
    async ({ request, env }) => {
      // Turns an eBay listing title (from the wishlist card search) into card details.
      await requireUserId(request, env)
      const { title } = await readJson<{ title?: unknown }>(request)
      const text = typeof title === 'string' ? title.trim().slice(0, 300) : ''
      if (!text) throw new HttpError(400, 'Missing listing title')
      try {
        return jsonResponse({ card: await runParseTitle(env, text) })
      } catch (error) {
        console.error('parse-listing failed', error)
        if (error instanceof HttpError) throw error
        throw new HttpError(502, "Couldn't read that listing. Enter the details below.")
      }
    },
  ],
  [
    'POST',
    /^\/api\/identify$/,
    async ({ request, env }) => {
      await requireUserId(request, env)
      const { images, model: requestedModel } = await readJson<{ images?: unknown; model?: unknown }>(request)
      // A specific model can be requested (for comparing them); otherwise try each in order.
      const requested = IDENTIFY_MODELS.find((m) => m === requestedModel)
      const models = requested ? [requested] : IDENTIFY_MODELS
      const valid =
        Array.isArray(images) &&
        images.length > 0 &&
        images.length <= MAX_IDENTIFY_IMAGES &&
        images.every((img) => typeof img === 'string' && /^data:image\/(webp|jpeg|png);base64,/.test(img) && img.length <= MAX_IDENTIFY_IMAGE_CHARS)
      if (!valid) throw new HttpError(400, `Send 1-${MAX_IDENTIFY_IMAGES} photos`)

      const started = Date.now()
      let lastError: unknown
      for (const model of models) {
        try {
          const { card, usage } = await runIdentify(env, model, images as string[])
          return jsonResponse({ card, model, ms: Date.now() - started, usage })
        } catch (error) {
          console.error(`identify with ${model} failed`, error)
          lastError = error
        }
      }
      if (lastError instanceof HttpError) throw lastError
      throw new HttpError(502, "Couldn't identify the card. Try a clearer photo or enter it manually.")
    },
  ],
  [
    // A card photo (WebP or JPEG body) matched to CardSight's catalog, for looking up its value.
    'POST',
    /^\/api\/value\/identify$/,
    async ({ request, env }) => {
      await requireUserId(request, env)
      const data = await request.arrayBuffer()
      if (data.byteLength > MAX_IMAGE_BYTES) throw new HttpError(400, 'Image is too large')
      const contentType = sniffImageType(data)
      if (!contentType) throw new HttpError(400, 'Upload must be a WebP or JPEG image')

      const result = await cardsight<{
        detections?: CardsightDetection[]
        detectedCount?: number
        messages?: { message: string }[]
      }>(env, '/v1/identify/card', {
        method: 'POST',
        body: data,
        headers: { 'Content-Type': contentType },
      })
      // The card nearest the camera, when more than one is in the photo. A detection counts when its
      // top match or one of its alternatives is an exact card (a set-level match has no card id).
      const hasCard = (d: CardsightDetection) => !!d.card.id || !!d.card.suggestions?.some((s) => s.id)
      const detections = [...(result.detections ?? [])].sort((a, b) => (b.zIndex ?? 0) - (a.zIndex ?? 0))
      const detection = detections.find(hasCard)
      // The slab label is read even when the card itself isn't matched.
      const grading = (detection ?? detections.find((d) => d.grading?.labelText?.length))?.grading
      const label = grading?.labelText?.length ? labelWords(grading.labelText.join(' ')) : null
      const onLabel = (c: CardsightCard) => !!label && !!c.name && label.includes(labelWords(c.name))
      const labelNumber = grading?.labelText?.join(' ').match(/#\s*([\w-]+)/)?.[1]?.toLowerCase()

      let candidates: CardsightCard[]
      let confidence: CardsightDetection['confidence']
      let matchedLabel: boolean
      if (detection) {
        // A slab's label names the card, which beats matching the photo: when the label names one
        // of the possible cards and not the top match, that card is the one in the photo.
        candidates = [detection.card, ...(detection.card.suggestions ?? [])].filter(
          (c, index, all) => c.id && all.findIndex((other) => other.id === c.id) === index
        )
        const named = candidates.find(onLabel)
        if (named) candidates = [named, ...candidates.filter((c) => c !== named)]
        confidence = detection.confidence
        matchedLabel = !!named
      } else {
        // The photo matched no card, but a slab label can still be looked up in the catalog. Only
        // cards whose player is on the label count, and the label's card number decides between them.
        const found = grading?.labelText
          ? await searchCatalog(env, grading.labelText.join(' ')).catch((error) => {
              console.error('CardSight catalog search failed', error)
              return []
            })
          : []
        candidates = found.filter(onLabel)
        const numbered = labelNumber ? candidates.find((c) => c.number?.toLowerCase() === labelNumber) : undefined
        if (numbered) candidates = [numbered, ...candidates.filter((c) => c !== numbered)]
        confidence = numbered ? 'High' : 'Medium'
        matchedLabel = !!numbered
      }

      if (candidates.length === 0) {
        console.log(
          'CardSight found no exact card',
          JSON.stringify({
            detectedCount: result.detectedCount,
            messages: result.messages?.map((m) => m.message),
            detections: detections.map((d) => ({
              confidence: d.confidence,
              card: { year: d.card.year, releaseName: d.card.releaseName, setName: d.card.setName, keys: Object.keys(d.card) },
              grading: d.grading && { company: d.grading.company.name, labelText: d.grading.labelText },
            })),
          })
        )
        // CardSight may still know the set, which helps to say. The app then offers a catalog
        // search, started from the slab label's text when there is one (the app reads a raw card
        // itself, so this answer isn't held up by it).
        const set = detections.find((d) => d.card.releaseName)?.card
        const setName = set ? [set.year, set.releaseName].filter(Boolean).join(' ') : null
        return jsonResponse(
          {
            error: setName
              ? `CardSight recognized ${setName} but not the exact card. Search for it below.`
              : "Couldn't recognize that card. Search for it below.",
            query: grading?.labelText?.length ? grading.labelText.join(' ').replace(/#/g, '').replace(/\s+/g, ' ').trim() : setName,
            grading: gradingSummary(grading),
          },
          404
        )
      }

      const card = candidates[0]
      const isTopMatch = !!detection && card.id === detection.card.id

      // Parallels the photo suggests (the top match's only) first, then the rest from the catalog.
      const suggested: ValueParallel[] = isTopMatch
        ? (card.parallelSuggestions ?? []).map((p) => ({ id: p.id, name: p.name, numberedTo: p.numberedTo ?? null, confidence: p.confidence ?? null }))
        : []
      const catalog = await catalogParallels(env, card.id!).catch((error) => {
        console.error('CardSight catalog parallels failed', error)
        return []
      })
      const parallels = [...suggested, ...catalog.filter((p) => !suggested.some((s) => s.id === p.id))]
      // Start on the parallel the label names (the longest name it contains, so "Orange Wave
      // Refractor" beats "Refractor"), else a parallel the photo strongly suggests, else the base card.
      // The set's own name is left out first, so a set like "Prizm" doesn't pass for a "Prizm" parallel.
      const labelVariety = label && card.releaseName ? label.replace(labelWords(card.releaseName), ' ') : label
      const labelParallel = labelVariety
        ? parallels
            .filter((p) => labelVariety.includes(labelWords(p.name)))
            .sort((a, b) => b.name.length - a.name.length)[0]
        : undefined
      const parallel = labelParallel?.id ?? (suggested[0]?.confidence === 'High' ? suggested[0].id : null)

      return jsonResponse({
        confidence,
        matchedLabel,
        card: cardsightCardSummary(card),
        parallels,
        parallel,
        alternatives: candidates.filter((c) => c.id !== card.id).slice(0, 5).map(cardsightCardSummary),
        grading: gradingSummary(grading),
      })
    },
  ],
  [
    // Cards in CardSight's catalog for a typed search, for when a photo can't be matched.
    'GET',
    /^\/api\/value\/search$/,
    async ({ request, env, url }) => {
      await requireUserId(request, env)
      const q = text(url.searchParams.get('q'), 200)
      if (!q || q.length < 2) return jsonResponse({ cards: [] })
      const cards = await searchCatalog(env, q, 20)
      return jsonResponse({ cards: cards.map((card) => ({ ...cardsightCardSummary(card), parallelName: card.parallelName ?? null })) })
    },
  ],
  [
    // Every parallel of a CardSight card, for picking one after choosing a different match.
    'GET',
    /^\/api\/value\/([0-9a-f-]{36})\/parallels$/,
    async ({ request, env, params: [cardId] }) => {
      await requireUserId(request, env)
      if (!UUID_PATTERN.test(cardId)) throw new HttpError(400, 'Invalid card')
      return jsonResponse({ parallels: await catalogParallels(env, cardId) })
    },
  ],
  [
    // Recent sales and an estimated value for a CardSight card: raw, and per grader and grade.
    // ?parallel=<uuid> prices one parallel; without it, only the base card.
    'GET',
    /^\/api\/value\/([0-9a-f-]{36})$/,
    async ({ request, env, url, params: [cardId] }) => {
      await requireUserId(request, env)
      if (!UUID_PATTERN.test(cardId)) throw new HttpError(400, 'Invalid card')
      const parallel = url.searchParams.get('parallel')
      if (parallel && !UUID_PATTERN.test(parallel)) throw new HttpError(400, 'Invalid parallel')

      const query = new URLSearchParams({ period: VALUE_PERIOD, listing_type: 'both', parallel_id: parallel ?? 'null' })
      const pricing = await cardsight<CardsightPricing>(env, `/v1/pricing/${cardId}?${query}`)

      const graded = pricing.graded.flatMap((company) =>
        company.grades.map((grade) => ({
          grader: company.company_name,
          grade: grade.grade_value,
          ...summarizeSales(grade.records),
        }))
      )
      // Grader A-Z, then best grade first; non-numeric grades (e.g. "AU", authentic) last.
      const gradeRank = (grade: string) => (Number.isFinite(parseFloat(grade)) ? parseFloat(grade) : -1)
      graded.sort((a, b) => a.grader.localeCompare(b.grader) || gradeRank(b.grade) - gradeRank(a.grade))
      // CardSight caps a response at 500 listings, so a popular card's data starts later than the
      // period asked for: report the oldest listing returned as where the data starts.
      const dates = [pricing.raw.records, ...pricing.graded.flatMap((c) => c.grades.map((g) => g.records))]
        .flat()
        .map((record) => record.date)
        .filter((date): date is string => !!date)
        .sort()
      for (const message of pricing.messages ?? []) console.log(`CardSight pricing ${cardId}: ${message.message}`)

      return jsonResponse({
        card: {
          name: pricing.card.name,
          number: pricing.card.number ?? null,
          setName: pricing.card.set.name,
          year: pricing.card.set.year,
          releaseName: pricing.card.set.release,
          parallel: pricing.card.parallel?.name ?? null,
        },
        since: dates[0] ?? null,
        raw: summarizeSales(pricing.raw.records),
        graded: graded.filter((group) => group.soldCount > 0 || group.lowestAsk !== null),
      })
    },
  ],
  [
    'GET',
    /^\/api\/users\/search$/,
    async ({ request, env, url }) => {
      const userId = await requireUserId(request, env)
      const query = url.searchParams.get('q')?.trim().toLowerCase() ?? ''
      if (query.length < 2) return jsonResponse({ users: [] })

      // Names match partially; emails only match exactly so addresses can't be fished for.
      const { results } = await env.DB.prepare(
        `SELECT * FROM users
         WHERE id != ? AND (share_collection = 1 OR share_wishlist = 1)
           AND (LOWER(name) LIKE ? ESCAPE '\\' OR email = ?)
         ORDER BY name LIMIT 20`
      )
        .bind(userId, `%${query.replace(/[\\%_]/g, '\\$&')}%`, query)
        .all<UserRow>()

      return jsonResponse({
        users: results.map((user) => ({
          id: user.id,
          name: user.name,
          sharesCollection: user.share_collection === 1,
          sharesWishlist: user.share_wishlist === 1,
        })),
      })
    },
  ],
  [
    'GET',
    /^\/api\/users\/([\w-]+)\/shared$/,
    async ({ request, env, params: [ownerId] }) => {
      await requireUserId(request, env)
      const owner = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(ownerId).first<UserRow>()
      const lists = [
        owner?.share_collection === 1 && 'collection',
        owner?.share_wishlist === 1 && 'wishlist',
      ].filter((list): list is CardList => !!list)
      if (!owner || lists.length === 0) throw new HttpError(404, 'Nothing shared by this user')

      const { results } = await env.DB.prepare(
        `SELECT * FROM cards WHERE user_id = ? AND list IN (${lists.map(() => '?').join(', ')}) ORDER BY created_at DESC`
      )
        .bind(ownerId, ...lists)
        .all<CardRow>()

      return jsonResponse({
        user: {
          id: owner.id,
          name: owner.name,
          sharesCollection: owner.share_collection === 1,
          sharesWishlist: owner.share_wishlist === 1,
        },
        cards: results.map(rowToCard),
      })
    },
  ],
]

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request)

    const secure = url.protocol === 'https:'
    try {
      for (const [method, pattern, handler] of routes) {
        const match = url.pathname.match(pattern)
        if (match && request.method === method) {
          return await handler({ request, env, url, params: match.slice(1), secure, waitUntil: (promise) => ctx.waitUntil(promise) })
        }
      }
      return jsonResponse({ error: 'Not found' }, 404)
    } catch (error) {
      if (error instanceof HttpError) return jsonResponse({ error: error.message }, error.status)
      console.error(error)
      return jsonResponse({ error: 'Something went wrong' }, 500)
    }
  },
}

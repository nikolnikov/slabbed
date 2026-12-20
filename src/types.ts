export type CardList = 'collection' | 'wishlist'
export type Tab = CardList | 'add' | 'value' | 'friends' | 'settings'
export type AuthStatus = 'loading' | 'login' | 'register' | 'app'

export type Profile = {
  id: string
  email: string
  name: string
  shareCollection: boolean
  shareWishlist: boolean
  /** R2 key of the profile picture, or null to show the name's initial. */
  avatarImage: string | null
}

export type Grader = 'PSA' | 'BGS' | 'SGC' | 'TAG'

export type CardFields = {
  list: CardList
  isGraded: boolean
  /** Grading company; null for raw cards or when it isn't known. */
  grader: Grader | null
  certNumber: string | null
  grade: number | null
  gradeLabel: string | null
  sport: string | null
  year: string | null
  brand: string | null
  cardNumber: string | null
  player: string
  variety: string | null
  population: number | null
  populationHigher: number | null
  notes: string | null
}

export type Card = CardFields & {
  id: string
  /** R2 key, served from /api/images/:key */
  frontImage: string | null
  backImage: string | null
  createdAt: string
  updatedAt: string
}

/** What gets sent when saving: images are R2 keys or https URLs of found photos to import. */
export type CardInput = CardFields & {
  frontImage: string | null
  backImage: string | null
}

/** A listing photo from /api/photo-search. */
export type PhotoResult = {
  id: string
  title: string
  thumbnailUrl: string
  /** Full-size version, imported into R2 when the card is saved. */
  imageUrl: string
  listingUrl: string | null
}

/** Card details found in an eBay listing (title and item specifics); any may be missing. */
export type ListingDetails = Pick<IdentifiedCard, 'player' | 'year' | 'brand' | 'cardNumber' | 'variety' | 'sport'>

/** What /api/identify reads off card photos; every field may be missing. */
export type IdentifiedCard = {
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

export type SharedUser = {
  id: string
  name: string
  sharesCollection: boolean
  sharesWishlist: boolean
}

/** A photo in the card form: either already stored/remote, or a new capture awaiting upload. */
export type PhotoValue = { kind: 'stored'; ref: string; src: string } | { kind: 'new'; blob: Blob; src: string } | null

export type GradedFilter = 'all' | 'graded' | 'ungraded'
export type SortKey = 'recent' | 'grade' | 'year' | 'player'

export type GradeChoice = number | 'raw'

export type CardFilters = {
  search: string
  /** Grades to show; 'raw' matches ungraded cards. Empty shows every grade. */
  grades: GradeChoice[]
  /** Grading company, or '' for any. */
  grader: Grader | ''
  graded: GradedFilter
  sort: SortKey
}

/** A card in CardSight's catalog, as matched from a photo by /api/value/identify. */
export type ValueCard = {
  id: string
  name: string | null
  number: string | null
  year: string | null
  manufacturer: string | null
  releaseName: string | null
  setName: string | null
  numberedTo: number | null
  attributes: string[]
  /** For a search result that is one parallel of the card, that parallel's name. */
  parallelName?: string | null
}

export type ValueParallel = { id: string; name: string; numberedTo: number | null; confidence: 'High' | 'Medium' | 'Low' | null }

export type ValueMatch = {
  confidence: 'High' | 'Medium' | 'Low'
  /** True when the card is the one a slab label names. */
  matchedLabel: boolean
  card: ValueCard
  /** The card's parallels: ones the photo suggests first (with a confidence), then the rest. */
  parallels: ValueParallel[]
  /** The parallel to start on (named on the label, or strongly suggested), or null for the base card. */
  parallel: string | null
  /** Other cards the photo might show. */
  alternatives: ValueCard[]
  /** What was read off the slab label, when the card is graded. */
  grading: { company: string; grade: string | null; condition: string | null; certNumber: string | null } | null
}

export type ValueSale = { title: string | null; price: number; date: string | null; source: string; url: string | null }

/** Value of the card raw, or at one grade: the median of its most recent sales. */
export type ValueGroup = {
  estimate: number | null
  /** How many recent sales the estimate is the median of. */
  estimateFrom: number
  soldCount: number
  lowestAsk: number | null
  sales: ValueSale[]
}

export type CardValue = {
  card: { name: string; number: string | null; setName: string; year: string; releaseName: string; parallel: string | null }
  /** Date of the oldest listing the sales cover (up to a year back), or null when there are none. */
  since: string | null
  raw: ValueGroup
  graded: (ValueGroup & { grader: string; grade: string })[]
}

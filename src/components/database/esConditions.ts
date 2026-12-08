import type { estypes } from '@elastic/elasticsearch'
import { addressCasingVariants } from '../../utils/evmAddress.js'
import type { Condition, Scalar, SortSpec } from './BaseDatabase.js'
import { DDO_FIELDS } from './assetQuery.js'

type Query = estypes.QueryDslQueryContainer

// The DDO mappings (@oceanprotocol/ddo-js) do not name these fields, so Elasticsearch maps
// them itself: a text field, with a `.keyword` field that holds the exact value.
const DYNAMIC_TEXT = new Set([
  'indexedMetadata.nft.owner',
  'indexedMetadata.stats.prices.type',
  'indexedMetadata.stats.symbol',
  'credentialSubject.dataspace'
])

// Exact values are case sensitive here, and the stored case of an address is not known:
// an address matches in each of its case forms.
const ADDRESS_PATHS = new Set([
  'nftAddress',
  'credentialSubject.nftAddress',
  'services.datatokenAddress',
  'credentialSubject.services.datatokenAddress',
  'indexedMetadata.nft.owner',
  'datatokenAddress',
  'consumer',
  'payer'
])

// A runtime field gives at most 100 values for each document, and one more fails the whole
// search. A DDO can have more tags and prices, so a script reads the first 100 values.
function eachOfFirst100(field: string, body: string): string {
  return `
    if (doc.containsKey('${field}')) {
      def values = doc['${field}'];
      for (int i = 0; i < values.size() && i < 100; i++) { def value = values[i]; ${body} }
    }`
}

// A tag matches in any letter case, and a DDO counts one time for each tag. The tags are
// keyword fields that keep the letter case, so a DDO search reads them in lower case through
// a runtime field: `<path>Lower`.
const TAG_PATHS = new Set(DDO_FIELDS.tags)
const lowerTags = (path: string) => `${path}Lower`

// The DDO keeps its price as text, with the exact value in `.keyword`. This runtime field of
// the same name reads it as a number, so a DDO search sorts and compares prices as numbers.
// A price that is not a number is skipped.
const PRICE = DDO_FIELDS.price[0]
export const DDO_RUNTIME_FIELDS: estypes.MappingRuntimeFields = {
  [PRICE]: {
    type: 'double',
    script: {
      source: eachOfFirst100(
        `${PRICE}.keyword`,
        'try { emit(Double.parseDouble(value)); } catch (NumberFormatException e) {}'
      )
    }
  },
  ...Object.fromEntries(
    DDO_FIELDS.tags.map((path) => [
      lowerTags(path),
      {
        type: 'keyword',
        script: { source: eachOfFirst100(path, 'emit(value.toLowerCase());') }
      }
    ])
  )
}

// a match in these text fields counts more in the score
const TEXT_BOOSTS: Record<string, number> = {
  'metadata.name': 10,
  'credentialSubject.metadata.name': 10,
  'indexedMetadata.stats.symbol': 5
}

// The DDO and access list mappings make these objects `nested`: a query on a field below
// one of them runs in a `nested` query, or it never matches. The v5 trusted algorithms are
// not nested.
const NESTED_SCOPES = [
  'services',
  'services.compute.publisherTrustedAlgorithms',
  'credentialSubject.services',
  'users'
]

const MATCH_ALL: Query = { match_all: {} }
const MATCH_NONE: Query = { match_none: {} }

// the field that holds the exact value of a path
export function exact(path: string): string {
  if (TAG_PATHS.has(path)) return lowerTags(path)
  return DYNAMIC_TEXT.has(path) ? `${path}.keyword` : path
}

// The query on a path, inside the nested scopes of the path, innermost first. The DDO
// indices of one search have different mappings, so a scope that an index does not have
// is ignored there.
function inScopes(path: string, query: Query): Query {
  return NESTED_SCOPES.filter((scope) => path.startsWith(`${scope}.`))
    .sort((a, b) => b.length - a.length)
    .reduce<Query>(
      (inner, scope) => ({
        nested: { path: scope, query: inner, ignore_unmapped: true }
      }),
      query
    )
}

function exactValues(path: string, values: Scalar[]): Scalar[] {
  if (TAG_PATHS.has(path)) return values.map((value) => String(value).toLowerCase())
  if (!ADDRESS_PATHS.has(path)) return values
  return [...new Set(values.flatMap((value) => addressCasingVariants(String(value))))]
}

// one path of the field must hold
function onAnyPath(paths: string[], make: (path: string) => Query): Query {
  return paths.length === 1
    ? make(paths[0])
    : { bool: { should: paths.map(make), minimum_should_match: 1 } }
}

// one fixed clause for each kind of condition
export function esCondition(c: Condition): Query {
  if ('either' in c) {
    if (c.either.length === 0) return MATCH_NONE
    return { bool: { should: c.either.map(esCondition), minimum_should_match: 1 } }
  }
  const terms = (values: Scalar[]) => (path: string) =>
    inScopes(path, { terms: { [exact(path)]: exactValues(path, values) } })
  if ('anyOf' in c) {
    return c.anyOf.length === 0 ? MATCH_NONE : onAnyPath(c.paths, terms(c.anyOf))
  }
  if ('noneOf' in c) {
    if (c.noneOf.length === 0) return MATCH_ALL
    return { bool: { must_not: c.paths.map(terms(c.noneOf)) } }
  }
  if ('range' in c) {
    return onAnyPath(c.paths, (path) => inScopes(path, { range: { [path]: c.range } }))
  }
  if ('exists' in c) {
    return onAnyPath(c.paths, (path) => inScopes(path, { exists: { field: path } }))
  }
  // each word, as a word or the start of a word, in one of the fields; scored in `must`. A
  // text search on a keyword field finds nothing, so a word matches the start of a tag.
  const fields = c.paths
    .filter((path) => !TAG_PATHS.has(path))
    .map((path) => (TEXT_BOOSTS[path] ? `${path}^${TEXT_BOOSTS[path]}` : path))
  const tags = c.paths.filter((path) => TAG_PATHS.has(path))
  const inAField = (word: string): Query => ({
    bool: {
      should: [
        { multi_match: { query: word, fields, type: 'phrase_prefix', lenient: true } },
        ...tags.map((path) => ({ prefix: { [exact(path)]: word.toLowerCase() } }))
      ],
      minimum_should_match: 1
    }
  })
  return { bool: { must: c.words.map(inAField) } }
}

const hasWords = (c: Condition): boolean =>
  'words' in c || ('either' in c && c.either.some(hasWords))

// In a filter Elasticsearch gives no score; with `scored`, the text search goes in `must`.
export function esQuery(conditions: Condition[], scored = false): Query {
  if (conditions.length === 0) return MATCH_ALL
  if (!scored) return { bool: { filter: conditions.map(esCondition) } }
  const must = conditions.filter(hasWords).map(esCondition)
  const filter = conditions.filter((c) => !hasWords(c)).map(esCondition)
  return { bool: { must, filter } }
}

// `tieBreaker` is a keyword field with one value for each document, for a stable page
export function esSort(
  sort: SortSpec[],
  tieBreaker?: string
): estypes.SortCombinations[] {
  const keys = sort.flatMap(({ paths, order, relevance }): estypes.SortCombinations[] => {
    const path = paths[0]
    const byPath = {
      [exact(path)]: {
        order,
        missing: '_last' as const,
        unmapped_type: DYNAMIC_TEXT.has(path) ? 'keyword' : 'long'
      }
    }
    // the text score first; equal scores (no text: all) in the order of the path
    return relevance ? [{ _score: { order: 'desc' } }, byPath] : [byPath]
  })
  return tieBreaker ? [...keys, { [tieBreaker]: { order: 'asc' } }] : keys
}

export function totalOf(total: number | estypes.SearchTotalHits | undefined): number {
  return typeof total === 'number' ? total : (total?.value ?? 0)
}

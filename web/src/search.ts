import type { Plant } from './types'

/**
 * 발전소 검색 — 사람들이 실제로 치는 이름("고리원자력발전소", "한빛원전", "태안화력", "한경풍력")과
 * 데이터 이름("고리", "한빛", "태안", "한경1풍력")의 차이를 메운다.
 *
 * 1차(엄격): 공백으로 나눈 단어가 모두 검색 키에 들어 있으면 일치.
 *   검색 키 = 이름·호기번호 뺀 이름·주소·회사·연료 + "이름+연료 별칭"(고리원자력, 고리원전, 태안화력…)
 * 2차(완화): 1차 결과가 0건일 때만 단어 끝의 '발전소·발전본부·본부·발전' 등을 떼고 다시 찾는다
 *   ("남부발전"처럼 그 자체로 맞는 단어를 잘라 결과가 엉뚱하게 넓어지는 것을 막기 위해 순서를 둠).
 */

const FUEL_ALIASES: Record<string, string[]> = {
  원자력: ['원전'],
  석탄: ['화력', '석탄화력'],
  LNG: ['화력', '복합', '복합화력', '가스'],
  유류: ['화력', '내연'],
  수력: ['댐'],
}

const SUFFIX = /(발전소|발전본부|발전단지|본부|단지|발전)$/

const norm = (s: string) => s.replace(/\s+/g, '').toLowerCase()

const keyCache = new WeakMap<Plant, string>()

export function searchKey(p: Plant): string {
  const hit = keyCache.get(p)
  if (hit) return hit
  const name = norm(p.name)
  const bare = name.replace(/#?\d+(호기)?/g, '').replace(/\*/g, '')
  const fuels = [p.fuelCat, ...(FUEL_ALIASES[p.fuelCat] ?? [])].map(norm)
  const parts = [name, bare, norm(p.address), norm(p.addressDetail ?? ''), norm(p.company), norm(p.companyGroup), ...fuels]
  for (const n of new Set([name, bare])) for (const f of fuels) parts.push(n + f)
  const key = parts.join('|')
  keyCache.set(p, key)
  return key
}

/** 검색어로 걸러낸 목록. 빈 검색어면 그대로 돌려준다. */
export function filterBySearch(plants: Plant[], q: string): Plant[] {
  const toks = q.split(/\s+/).map(norm).filter(Boolean)
  if (!toks.length) return plants
  const strict = plants.filter(p => toks.every(t => searchKey(p).includes(t)))
  if (strict.length) return strict
  const loose = toks.map(t => t.replace(/원전/g, '원자력').replace(SUFFIX, '') || t)
  return plants.filter(p => loose.every(t => searchKey(p).includes(t)))
}

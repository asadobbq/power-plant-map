import { useEffect, useMemo, useRef, useState } from 'react'
import type { PlantData, Plant, NewsData, OverseasData, OverseasItem, JobsData, HrData } from './types'
import { FUEL_COLORS, FUEL_ICONS, FUEL_ORDER, COMPANY_GROUPS, fmtMw, statusGroup, fuelLabel } from './types'
import type { MapPort, MarkerItem, LineItem, MapBounds, MapFallbackReason } from './map/adapter'
import { createMap, createFallbackMap } from './map/adapter'
import BottomPanel from './components/BottomPanel'
import DetailPanel from './components/DetailPanel'
import MapControls from './components/MapControls'
import OverseasMap from './components/OverseasMap'
import InfoModal from './components/InfoModal'
import AiChat from './components/AiChat'
import { track } from './analytics'
import { filterBySearch } from './search'

export type PanelTab = 'list' | 'benefit' | 'news' | 'overseas' | 'jobs'

const SNAPS = [8, 46, 82] // 패널 높이(vh) 스냅: 최소·중간·최대

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 같은 좌표에 겹친 발전소를 방사형으로 살짝 벌려 지도에서 구분 (예: 용인복합 3사) */
function offsetOverlapping(plants: Plant[]): { p: Plant; lat: number; lng: number }[] {
  const byCoord = new Map<string, Plant[]>()
  for (const p of plants) {
    const key = `${p.lat!.toFixed(4)},${p.lng!.toFixed(4)}`
    if (!byCoord.has(key)) byCoord.set(key, [])
    byCoord.get(key)!.push(p)
  }
  const out: { p: Plant; lat: number; lng: number }[] = []
  for (const group of byCoord.values()) {
    if (group.length === 1) {
      out.push({ p: group[0], lat: group[0].lat!, lng: group[0].lng! })
      continue
    }
    const n = group.length
    const R = 0.0125 // 약 1.4km
    const latRad = (group[0].lat! * Math.PI) / 180
    group.forEach((p, i) => {
      const ang = (2 * Math.PI * i) / n - Math.PI / 2
      out.push({
        p,
        lat: p.lat! + R * Math.sin(ang),
        lng: p.lng! + (R * Math.cos(ang)) / Math.max(0.2, Math.cos(latRad)),
      })
    })
  }
  return out
}

/** 개별 발전소 핀 (아이콘 + 용량 + 호버 미리보기 카드) */
function pinHtml(p: Plant): string {
  const color = FUEL_COLORS[p.fuelCat] ?? FUEL_COLORS['기타']
  const icon = FUEL_ICONS[p.fuelCat] ?? '⚡'
  const grp = statusGroup(p)
  const planned = grp === '예정'
  const retire = p.firstRetireYear
    ? `<span class="pin-badge">~'${String(p.firstRetireYear).slice(2)} 폐지</span>`
    : ''
  const plannedTag = planned ? `<span class="pin-badge planned">${esc(p.status)}</span>` : ''
  const retiredTag = grp === '폐지' ? `<span class="pin-badge retired">폐지</span>` : ''
  const est = p.mwEstimated ? '<small>(추정)</small>' : ''
  const card = `
    <div class="pin-card">
      <div class="pc-name">${esc(p.name)} <span class="pc-fuel" style="color:${color}">${icon} ${esc(fuelLabel(p.fuelCat))}</span></div>
      <div class="pc-row"><b>${fmtMw(p.totalMw)}</b>${est} · ${esc(p.status)}${p.company ? ' · ' + esc(p.company) : ''}</div>
      <div class="pc-row dim">${esc(p.address || '위치 미정')}</div>
      ${p.gen ? `<div class="pc-row">${esc(String(p.gen.year))}년 발전량 ${Math.round(p.gen.gwh).toLocaleString()}GWh · 이용률 ${p.gen.cf}%</div>` : ''}
      ${p.firstRetireYear ? `<div class="pc-row warn">⏳ ${p.firstRetireYear}년부터 호기 폐지 시작</div>` : ''}
      ${p.planned ? `<div class="pc-row info">🏗 ${esc(p.planned.when)} 준공 예정</div>` : ''}
      <div class="pc-hint">클릭하면 호기별 상세</div>
    </div>`
  const cls = planned ? 'pin pin-planned' : grp === '폐지' ? 'pin pin-retired' : 'pin'
  return `<div class="${cls}" style="--c:${color}">
    <span class="pin-ico">${icon}</span><span class="pin-cap">${fmtMw(p.totalMw)}</span>
    ${retire}${plannedTag}${retiredTag}${card}
  </div>`
}

interface Cluster {
  id: string
  label: string
  lat: number
  lng: number
  count: number
  mw: number
  zoomTo: number
  top: Plant[]
}

/** 권역 클러스터 배지 (네이버부동산식 묶음 마커) */
function clusterHtml(c: Cluster): string {
  const list = c.top
    .map(p => `<div class="pc-row">${FUEL_ICONS[p.fuelCat]} ${esc(p.name)} <b>${fmtMw(p.totalMw)}</b></div>`)
    .join('')
  const more = c.count > c.top.length ? `<div class="pc-row dim">외 ${c.count - c.top.length}곳…</div>` : ''
  return `<div class="clu">
    <b>${esc(c.label)}</b><span>${c.count}기 · ${fmtMw(c.mw)}</span>
    <div class="pin-card"><div class="pc-name">${esc(c.label)} 발전설비</div>${list}${more}
    <div class="pc-hint">클릭하면 확대</div></div>
  </div>`
}

export default function App() {
  const [data, setData] = useState<PlantData | null>(null)
  const [news, setNews] = useState<NewsData | null>(null)
  const [overseas, setOverseas] = useState<OverseasData | null>(null)
  const [jobs, setJobs] = useState<JobsData | null>(null)
  const [hr, setHr] = useState<HrData | null>(null)
  // 정적 SEO 페이지(/jobs/*)에서 딥링크 진입: /?tab=jobs&co=남동발전
  const [tab, setTab] = useState<PanelTab>(() => {
    const t = new URLSearchParams(window.location.search).get('tab')
    return t === 'jobs' || t === 'overseas' || t === 'news' || t === 'benefit' ? t : 'list'
  })
  const [osCompany, setOsCompany] = useState('전체')
  const [jobsCompany, setJobsCompany] = useState(
    () => new URLSearchParams(window.location.search).get('co') || '전체',
  )
  const [osSelected, setOsSelected] = useState<OverseasItem | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [showInfo, setShowInfo] = useState(false)
  const [fuels, setFuels] = useState<Set<string>>(new Set(FUEL_ORDER))
  const [companies, setCompanies] = useState<Set<string>>(new Set(COMPANY_GROUPS))
  const [statuses, setStatuses] = useState<Set<string>>(new Set(['운영중', '예정', '폐지']))
  const [showSmall, setShowSmall] = useState(false)
  const [search, setSearch] = useState('')
  const [mapKind, setMapKind] = useState<'naver' | 'leaflet' | null>(null)
  // 대체 지도(OSM)로 표시 중인 이유 — 'nokey'(로컬 개발)일 때만 개발용 안내 배너를 띄운다
  const [mapFallback, setMapFallback] = useState<MapFallbackReason | null>(null)
  const [zoom, setZoom] = useState(7)
  const [bounds, setBounds] = useState<MapBounds | null>(null)
  const [panelVh, setPanelVh] = useState(46)
  const [depopCount, setDepopCount] = useState<number | null>(null)
  const mapRef = useRef<MapPort | null>(null)
  const mapElRef = useRef<HTMLDivElement>(null)

  // 정적 발전소 페이지(/plant/*)의 "지도에서 보기" 딥링크: /?plant={id}
  const deepLinked = useRef(false)
  useEffect(() => {
    if (deepLinked.current || !data) return
    deepLinked.current = true
    const pid = new URLSearchParams(window.location.search).get('plant')
    if (!pid) return
    const p = data.plants.find(x => x.id === pid)
    if (!p) return
    setSelectedId(p.id)
    track('deeplink_plant', { plant_name: p.name })
    // 지도 초기화가 끝난 뒤 이동하도록 약간 지연
    if (p.lat && p.lng) setTimeout(() => mapRef.current?.panTo(p.lat!, p.lng!, 11), 800)
  }, [data])

  // ---------- 상태 → URL 동기화 ----------
  // 그동안 발전소를 고르든 탭을 바꾸든 주소창은 늘 kopower.net/ 이어서, 브라우저·카카오톡의
  // '현재 페이지 공유'로는 홈 URL밖에 나가지 않았다. 유입의 70~90%가 direct(링크 공유)인
  // 서비스에서 공유할 URL이 하나뿐이라는 뜻이었다. 읽는 쪽(?plant·?tab·?co)은 이미
  // 구현돼 있었으므로 쓰는 쪽만 붙여 왕복을 완성한다.
  // pushState가 아니라 replaceState를 쓰는 이유: 발전소를 누를 때마다 히스토리가 쌓이면
  // 뒤로가기가 선택 이력으로 오염돼 사용자가 사이트를 빠져나가지 못한다.
  useEffect(() => {
    const id = setTimeout(() => {
      const cur = new URLSearchParams(window.location.search)
      const q = new URLSearchParams()
      if (selectedId) q.set('plant', selectedId)
      if (tab !== 'list') q.set('tab', tab)
      if (tab === 'jobs' && jobsCompany !== '전체') q.set('co', jobsCompany)
      // emd는 BenefitPanel이 소유한 상태라 여기서 만들 수는 없지만, /zone/ 페이지에서 딥링크로
      // 들어온 값을 지우면 그 사용자가 다시 공유할 수 없게 되므로 혜택 탭에 있는 동안 보존한다.
      const emd = cur.get('emd')
      if (emd && tab === 'benefit') q.set('emd', emd)
      const next = q.toString() ? `/?${q}` : '/'
      if (next !== window.location.pathname + window.location.search) {
        try {
          history.replaceState(null, '', next)
        } catch { /* 일부 브라우저의 replaceState 호출 빈도 제한 — 무시해도 기능에 영향 없음 */ }
      }
    }, 120) // 디바운스: 연속 선택 시 replaceState 과다 호출 방지
    return () => clearTimeout(id)
  }, [selectedId, tab, jobsCompany])

  useEffect(() => {
    fetch('data/plants.json')
      .then(r => r.json())
      .then(setData)
      .catch(e => console.error('데이터 로드 실패', e))
    fetch('data/news.json')
      .then(r => r.json())
      .then(setNews)
      .catch(() => setNews(null))
    fetch('data/overseas.json')
      .then(r => r.json())
      .then(setOverseas)
      .catch(() => setOverseas(null))
    // 채용공고: 서울 리전 API(실시간·6h 캐시) 우선, 실패 시 정적 스냅샷 폴백
    fetch('/api/jobs')
      .then(r => (r.ok ? r.json() : Promise.reject(new Error('api'))))
      .then(setJobs)
      .catch(() =>
        fetch('data/jobs.json')
          .then(r => (r.ok ? r.json() : null))
          .then(setJobs)
          .catch(() => setJobs(null)),
      )
    fetch('data/hr.json')
      .then(r => (r.ok ? r.json() : null))
      .then(setHr)
      .catch(() => setHr(null))
    // 사회 현안 카드용: 발전소 소재 시군구 중 인구감소지역 수
    fetch('data/benefit_local.json')
      .then(r => (r.ok ? r.json() : null))
      .then(d => d && setDepopCount(d.regions.filter((r: { depopulation: boolean }) => r.depopulation).length))
      .catch(() => {})
  }, [])

  useEffect(() => {
    let disposed = false
    let fellBack = false
    if (!mapElRef.current) return

    const attach = (port: MapPort) => {
      port.onZoomChange(setZoom)
      mapRef.current = port
      setMapKind(port.kind)
      setZoom(port.getZoom())
    }

    // 네이버 지도를 쓸 수 없으면(스크립트 로드 실패·키 인증 실패) 같은 자리에 OSM 지도로 교체한다.
    // 마커·연결선 갱신 effect가 mapKind에 묶여 있어 교체 즉시 다시 그려진다.
    // 계기: 2026.11.24 네이버 AI·NAVER API 지도 종료 — 키 문제 하나로 서비스 전체가
    // 빈 지도가 되는 단일 장애점을 없앤다.
    const fallback = async (reason: MapFallbackReason) => {
      if (disposed || fellBack) return
      fellBack = true
      try { mapRef.current?.destroy() } catch { /* noop */ }
      mapRef.current = null
      const el = mapElRef.current
      if (!el) return
      el.innerHTML = '' // 네이버 SDK가 남긴 DOM(인증 실패 안내 이미지 등) 제거
      try {
        const port = await createFallbackMap()
        if (disposed) return
        await port.mount(el)
        attach(port)
        setMapFallback(reason)
        track('map_fallback', { reason })
      } catch (e) {
        console.error('대체 지도 초기화 실패', e)
      }
    }

    createMap()
      .then(async port => {
        if (disposed) return
        if (port.kind === 'leaflet') {
          await port.mount(mapElRef.current!)
          attach(port)
          setMapFallback('nokey')
          return
        }
        port.onAuthFailure?.(() => void fallback('auth'))
        try {
          await port.mount(mapElRef.current!)
        } catch (e) {
          console.error('네이버 지도 초기화 실패 — 대체 지도로 전환', e)
          void fallback(port.authFailed ? 'auth' : 'load')
          return
        }
        if (disposed || fellBack) return
        attach(port)
      })
      .catch(e => {
        console.error('지도 생성 실패 — 대체 지도로 전환', e)
        void fallback('load')
      })
    return () => {
      disposed = true
      mapRef.current?.destroy()
      mapRef.current = null
    }
  }, [])

  const visible = useMemo(() => {
    if (!data) return []
    // 이름으로 찾을 때는 10MW 미만도 보여준다(예: '한경풍력' → 4.5MW 한경1풍력이 숨겨져 '없다'로 보이던 문제)
    const searching = search.trim().length > 0
    const base = data.plants.filter(p => {
      if (!fuels.has(p.fuelCat)) return false
      if (!companies.has(p.companyGroup)) return false
      if (!statuses.has(statusGroup(p))) return false
      if (!searching && !showSmall && p.totalMw < 10 && statusGroup(p) === '운영중') return false
      return true
    })
    return filterBySearch(base, search)
  }, [data, fuels, companies, statuses, showSmall, search])

  const selected = useMemo(
    () => (data && selectedId ? data.plants.find(p => p.id === selectedId) ?? null : null),
    [data, selectedId],
  )

  // 발전소 상세 조회 계측 — 목록 선택·지도 마커·딥링크·대체설비 점프 모두 여기서 1회 발행
  useEffect(() => {
    if (!selected) return
    track('plant_detail_view', {
      plant_id: selected.id,
      status: selected.status,
      plant_name: selected.name,
      fuel: selected.fuelCat,
      company: selected.companyGroup,
      sido: selected.sido,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id])

  // 운영 중 대체 지도로 교체된 직후 — 이미 선택된 발전소가 있으면(딥링크 진입 등) 그 위치로 다시 이동.
  // 딥링크 이동은 진입 0.8초 뒤 한 번만 실행되므로, 그 뒤에 교체되면 지도가 전국 화면에 머문다.
  useEffect(() => {
    if (mapFallback !== 'auth' && mapFallback !== 'load') return
    if (selected?.lat && selected?.lng) mapRef.current?.panTo(selected.lat, selected.lng, 11)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapFallback])

  // 지도 이동/줌을 폴링으로 추적 (네이버 bounds 이벤트가 불안정)
  useEffect(() => {
    if (!mapKind) return
    const iv = setInterval(() => {
      const b = mapRef.current?.getBounds()
      if (!b) return
      setBounds(prev =>
        prev &&
        prev.swLat === b.swLat &&
        prev.neLat === b.neLat &&
        prev.swLng === b.swLng &&
        prev.neLng === b.neLng
          ? prev
          : b,
      )
    }, 400)
    return () => clearInterval(iv)
  }, [mapKind])

  const searchActive = search.trim().length > 0

  // 목록: 검색 중이면 전국, 아니면 현재 지도 화면(bounds) 안의 발전소만
  const listPlants = useMemo(() => {
    if (searchActive || !bounds) return visible
    return visible.filter(
      p =>
        p.lat != null &&
        p.lng != null &&
        p.lat >= bounds.swLat &&
        p.lat <= bounds.neLat &&
        p.lng >= bounds.swLng &&
        p.lng <= bounds.neLng,
    )
  }, [visible, bounds, searchActive])

  // 패널 높이 변경 시 지도 리사이즈
  useEffect(() => {
    const t = setTimeout(() => mapRef.current?.resize(), 60)
    return () => clearTimeout(t)
  }, [panelVh])

  function onHandlePointerDown(e: React.PointerEvent) {
    e.preventDefault()
    const startY = e.clientY
    const startVh = panelVh
    const H = window.innerHeight
    let moved = false
    const move = (ev: PointerEvent) => {
      const dy = ev.clientY - startY
      if (Math.abs(dy) > 3) moved = true
      let vh = startVh - (dy / H) * 100
      vh = Math.max(6, Math.min(90, vh))
      setPanelVh(vh)
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      if (moved) {
        // 가장 가까운 스냅 지점으로
        setPanelVh(cur => SNAPS.reduce((a, b) => (Math.abs(b - cur) < Math.abs(a - cur) ? b : a)))
      }
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const expandPanel = () => setPanelVh(v => (v < 20 ? 46 : v))

  // 줌 레벨별 마커: <8 시도 묶음, 8~9 시군구 묶음, ≥10 개별 (네이버부동산 방식)
  const level: 'sido' | 'sigungu' | 'plant' = zoom < 8 ? 'sido' : zoom < 10 ? 'sigungu' : 'plant'

  const clusters = useMemo<Cluster[]>(() => {
    if (level === 'plant') return []
    const groups = new Map<string, Plant[]>()
    for (const p of visible) {
      if (p.lat == null || p.lng == null) continue
      const sido = p.sido || p.address.split(' ')[0] || '기타'
      const key = level === 'sido' ? sido : `${sido} ${p.sigungu || p.address.split(' ')[1] || ''}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key)!.push(p)
    }
    return [...groups.entries()].map(([key, ps]) => {
      const mw = ps.reduce((s, p) => s + p.totalMw, 0) || 1
      return {
        id: 'c|' + key,
        label: key,
        lat: ps.reduce((s, p) => s + p.lat! * p.totalMw, 0) / mw || ps[0].lat!,
        lng: ps.reduce((s, p) => s + p.lng! * p.totalMw, 0) / mw || ps[0].lng!,
        count: ps.length,
        mw,
        zoomTo: level === 'sido' ? 9 : 11,
        top: [...ps].sort((a, b) => b.totalMw - a.totalMw).slice(0, 5),
      }
    })
  }, [visible, level])

  // 마커 갱신
  useEffect(() => {
    const port = mapRef.current
    if (!port || !mapKind) return
    let items: MarkerItem[]
    if (level === 'plant') {
      items = offsetOverlapping(visible.filter(p => p.lat != null && p.lng != null)).map(
        ({ p, lat, lng }) => ({
          id: p.id,
          lat,
          lng,
          html: pinHtml(p),
          zIndex: Math.round(p.totalMw),
          title: '',
        }),
      )
    } else {
      items = clusters.map(c => ({
        id: c.id,
        lat: c.lat,
        lng: c.lng,
        html: clusterHtml(c),
        zIndex: Math.round(c.mw),
        title: '',
      }))
    }
    // 지도 SDK 장애(키 인증 실패 등) 시 마커 갱신 예외가 앱 전체를 중단시키지 않도록 격리
    try {
      port.setMarkers(items, handleMarkerClick)
    } catch (e) {
      console.error('마커 갱신 실패(지도 SDK)', e)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, clusters, level, mapKind])

  // 선택된 발전소의 폐지→대체 연결선
  useEffect(() => {
    const port = mapRef.current
    if (!port || !data || !mapKind) return
    if (!selected) {
      try {
        port.setLines([])
      } catch (e) {
        console.error('연결선 초기화 실패(지도 SDK)', e)
      }
      return
    }
    const idx = new Map(data.plants.map(p => [p.id, p]))
    const lines: LineItem[] = data.links
      .filter(l => l.from === selected.id || l.to === selected.id)
      .map(l => {
        const a = idx.get(l.from)!
        const b = idx.get(l.to)!
        return {
          id: `${l.from}-${l.to}-${l.fromUnit}`,
          from: [a.lat!, a.lng!] as [number, number],
          to: [b.lat!, b.lng!] as [number, number],
          color: '#ef4444',
          label: `${esc(l.fromUnit)} → ${esc(l.toName)} (${esc(l.planned || '시기 미정')})`,
        }
      })
    try {
      port.setLines(lines)
    } catch (e) {
      console.error('연결선 갱신 실패(지도 SDK)', e)
    }
  }, [selected, data, mapKind])

  function handleMarkerClick(id: string) {
    if (id.startsWith('c|')) {
      const c = clustersRef.current.find(x => x.id === id)
      if (c) mapRef.current?.panTo(c.lat, c.lng, c.zoomTo)
      return
    }
    setSelectedId(id)
  }
  const clustersRef = useRef<Cluster[]>([])
  clustersRef.current = clusters

  const handleSelect = (id: string) => {
    setSelectedId(id)
    setPanelVh(v => (v > 55 ? 46 : v)) // 패널이 지도를 다 가리면 중간으로
    const p = data?.plants.find(x => x.id === id)
    if (p?.lat && p?.lng) mapRef.current?.panTo(p.lat, p.lng, 11)
  }

  const handleTab = (t: PanelTab) => {
    setTab(t)
    track('tab_view', { tab: t })
  }

  const plantsById = useMemo(() => new Map((data?.plants ?? []).map(p => [p.id, p])), [data])

  // 사회 현안 카드(에너지 전환 × 지역 소멸) — 전부 데이터에서 계산
  const issueStats = useMemo(() => {
    if (!data) return null
    const coalRetireUnits = data.plants
      .filter(p => p.fuelCat === '석탄')
      .reduce((s, p) => s + p.units.filter(u => u.retire).length, 0)
    return { coalRetireUnits, replaceLinks: data.links.length, depopRegions: depopCount }
  }, [data, depopCount])

  const isOverseas = tab === 'overseas'
  const osItems = overseas?.items ?? []
  const osFiltered = useMemo(
    () => (osCompany === '전체' ? osItems : osItems.filter(i => i.companyGroup === osCompany)),
    [osItems, osCompany],
  )
  const mapH = `calc(100% - ${panelVh}vh)`

  return (
    <div className="app app-vertical">
      {/* 국내: 네이버 지도 (해외 탭에서는 숨김) */}
      <div className="map-wrap" style={{ height: mapH, display: isOverseas ? 'none' : undefined }}>
        <div ref={mapElRef} className="map" />
        <MapControls
          fuels={fuels}
          setFuels={setFuels}
          companies={companies}
          setCompanies={setCompanies}
          statuses={statuses}
          setStatuses={setStatuses}
          showSmall={showSmall}
          setShowSmall={setShowSmall}
          count={visible.length}
          total={data?.plants.length ?? 0}
        />
        {mapFallback === 'nokey' && (
          <div className="map-banner">
            개발용 지도(OSM)로 표시 중 — <b>네이버 지도 키(VITE_NCP_KEY_ID)</b> 설정 시 자동 전환됩니다
          </div>
        )}
        {(mapFallback === 'auth' || mapFallback === 'load') && (
          <div className="map-banner map-banner-fallback" role="status">
            네이버 지도 연결이 원활하지 않아 대체 지도로 표시 중입니다 · 모든 기능은 정상 이용 가능
          </div>
        )}
        <AiChat onJump={handleSelect} />
        {selected && (
          <DetailPanel
            plant={selected}
            links={data?.links.filter(l => l.from === selected.id || l.to === selected.id) ?? []}
            news={(news?.items ?? []).filter(n => n.tags.includes(selected.name))}
            plantsById={plantsById}
            generatedAt={data?.generatedAt ?? ''}
            onClose={() => setSelectedId(null)}
            onJump={handleSelect}
            onCompanyJobs={
              hr?.companies.some(c => c.name === selected.companyGroup)
                ? () => {
                    setJobsCompany(selected.companyGroup)
                    handleTab('jobs')
                    setSelectedId(null)
                    setPanelVh(v => (v < 46 ? 46 : v))
                    track('company_jobs_view', { company: selected.companyGroup })
                  }
                : undefined
            }
          />
        )}
      </div>

      {/* 해외: OSM 세계지도 (해외 탭에서만 표시) */}
      {overseas && (
        <div className="map-wrap" style={{ height: mapH, display: isOverseas ? undefined : 'none' }}>
          <OverseasMap items={osFiltered} selected={osSelected} visible={isOverseas} />
          <div className="os-mapbadge">🌍 발전5사 해외사업 · 목록에서 선택하면 이동</div>
        </div>
      )}

      <div className="bpanel-wrap" style={{ height: `${panelVh}vh` }}>
        <BottomPanel
          tab={tab}
          setTab={handleTab}
          plants={listPlants}
          searchActive={searchActive}
          search={search}
          setSearch={setSearch}
          onSelect={handleSelect}
          selectedId={selectedId}
          news={news?.items ?? []}
          plantsById={plantsById}
          onJump={handleSelect}
          generatedAt={data?.generatedAt ?? ''}
          sources={data?.sources ?? []}
          overseas={osFiltered}
          overseasNote={overseas?.note ?? ''}
          jobs={jobs}
          hr={hr}
          jobsCompany={jobsCompany}
          setJobsCompany={setJobsCompany}
          osCompany={osCompany}
          setOsCompany={setOsCompany}
          onOverseasSelect={it => {
            setOsSelected(it)
            setPanelVh(v => (v > 40 ? 32 : v))
            track('overseas_select', { name: it.name, country: it.country, company: it.companyGroup })
          }}
          issueStats={issueStats}
          onHandlePointerDown={onHandlePointerDown}
          onExpand={expandPanel}
          onInfo={() => {
            setShowInfo(true)
            track('info_open')
          }}
        />
      </div>

      {showInfo && <InfoModal generatedAt={data?.generatedAt ?? ''} onClose={() => setShowInfo(false)} />}
    </div>
  )
}

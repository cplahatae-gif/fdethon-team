// 팀 판단. agent.mjs의 handle이 부른다. 모델 호출 없이 사전(dict.mjs)과 규칙으로 서류를 읽는다.
// 원칙: 틀린 기록 1건은 맞은 기록 1건을 지운다. 사전에 없거나, 양식이 처음 보거나, 칸 하나라도 불확실하면 기록하지 않는다(담당자가 평소대로 넣는다).
import { readFileSync } from "node:fs";
import { ALIAS, BOX, CELEB, CHANNEL, ISSUE, ISSUE_MEMO, KIND, DELAY_SIGN, REORDER_HALF, SEASON_LEVERS, REORDER_HALF_ON, REORDER_ZERO } from "./dict.mjs";

const norm = (s) => String(s ?? "").replace(/\s+/g, "").toLowerCase();
const hasAny = (text, words) => words.some((w) => norm(text).includes(norm(w)));
const pick = (table, text) => table.filter(([, words]) => hasAny(text, words)).map(([k]) => k);

// 서류 본문의 날짜(해 없을 수 있음)를 시즌 달력의 YYYY-MM-DD로. 시즌 첫날에 가장 가까운 해를 고른다
function toDate(raw, start) {
  const s = String(raw).trim();
  let y, m, d, x;
  if ((x = s.match(/(\d{4})[.\-/년]\s*(\d{1,2})[.\-/월]\s*(\d{1,2})/))) [y, m, d] = [+x[1], +x[2], +x[3]];
  else if ((x = s.match(/(\d{1,2})\s*월\s*(\d{1,2})\s*일?/)) || (x = s.match(/^(\d{1,2})[./](\d{1,2})$/))) [m, d] = [+x[1], +x[2]];
  else return null;
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  if (!y) {
    const t0 = Date.parse(start);
    const sy = new Date(t0).getUTCFullYear();
    y = [sy - 1, sy, sy + 1].sort((a, b) => Math.abs(Date.UTC(a, m - 1, d) - t0) - Math.abs(Date.UTC(b, m - 1, d) - t0))[0];
  }
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

// 공장 표기는 저장소 밖 파일에서 읽는다. 없으면 빈 목록(공장으로 가르는 별명은 기록하지 않음)
let FACTORY = null;
function factories() {
  if (FACTORY) return FACTORY;
  try {
    FACTORY = Object.entries(JSON.parse(readFileSync(new URL("./factory-names.local.json", import.meta.url), "utf8"))).filter(([k, v]) => k !== "_" && Array.isArray(v));
  } catch {
    FACTORY = [];
  }
  return FACTORY;
}

function factoryOf(doc) {
  const head = `${doc.from} ${String(doc.body).split("\n")[0]}`;
  const f = pick(factories(), head);
  return f.length === 1 ? f[0] : null;
}

// 별명·상품명 → sku. 둘 이상이면 null(불확실)
function findSku(text, factory, skus) {
  const t = norm(text);
  if (!t) return null;
  const byName = (name) => skus.find((s) => norm(s.name) === norm(name)) ?? null;
  const style = t.match(/str-([a-z]{2}\d{3})/);
  if (style) {
    const c = skus.filter((s) => s.sku_id.toLowerCase().endsWith(style[1]));
    return c.length === 1 ? c[0] : null;
  }
  // 상품명 그대로(띄어쓰기 무시). 긴 이름부터 본다
  const named = skus.filter((s) => t.includes(norm(s.name))).sort((a, b) => norm(b.name).length - norm(a.name).length);
  if (named.length) return named[0];
  const hits = new Set();
  for (const [alias, target] of Object.entries(ALIAS)) {
    if (!t.startsWith(norm(alias))) continue;
    // 더 긴 별명이 맞으면 짧은 별명은 버린다(로고맨투맨 ⊃ 맨투맨 아님: startsWith라 맨투맨은 안 맞음)
    const name = typeof target === "string" ? target : target[factory];
    if (!name) return null;
    hits.add(JSON.stringify([norm(alias).length, name]));
  }
  if (!hits.size) return null;
  const best = [...hits].map((h) => JSON.parse(h)).sort((a, b) => b[0] - a[0]);
  if (best.length > 1 && best[0][0] === best[1][0] && best[0][1] !== best[1][1]) return null;
  return byName(best[0][1]);
}

// ── 서류 종류별 읽기. 못 읽으면 [] (담당자에게 맡김)
function readPacking(doc, ctx) {
  const body = String(doc.body);
  const nameLine = body.match(/品名:\s*(.+)/)?.[1] ?? body.match(/Style No:\s*(.+)/)?.[1] ?? body.match(/품명[^:\n]*:\s*(.+)/)?.[1] ?? body.match(/^\d+,([^,]+),/m)?.[1];
  const sku = findSku(nameLine, factoryOf(doc), ctx.skus);
  if (!sku) return { skip: `상품 불명: ${nameLine ?? "-"}` };
  const dateRaw = body.match(/입고\s*예정일?\s*[,:]?\s*([^\n,]+)/)?.[1] ?? body.match(/들어올 날:\s*([^\n]+)/)?.[1];
  const date = dateRaw ? toDate(dateRaw, ctx.start) : null;
  if (!date) return { skip: "날짜 없음" };
  const P = BOX(sku.category);
  let qty = 0, rows = 0;
  for (const line of body.split("\n")) {
    let x, boxes, last = null;
    if ((x = line.match(/^\d+-\d+,[^,]+,[^,]+,(\d+),([^,]*),/))) { boxes = +x[1]; last = x[2].match(/(\d+)\s*pcs/i)?.[1]; }
    else if ((x = line.match(/^\d+,[^,]+,[^,]+,[^,]+,(\d+),(.*)$/))) { boxes = +x[1]; last = x[2].match(/끝 박스\s*(\d+)장/)?.[1]; }
    else if ((x = line.match(/^-\s*.+?\s[—-]\s*(\d+)박스(.*)$/))) { boxes = +x[1]; last = x[2].match(/끝 박스\s*(\d+)장/)?.[1]; }
    else continue;
    rows++;
    qty += last != null ? (boxes - 1) * P + Number(last) : boxes * P;
  }
  if (!rows || qty <= 0) return { skip: "줄 없음" };
  return { records: [{ doc_id: doc.id, type: "inbound", sku_id: sku.sku_id, qty, date }] };
}

function readLeadtime(doc, ctx) {
  const factory = factoryOf(doc);
  const records = [];
  for (const line of String(doc.body).split("\n")) {
    const msg = line.replace(/^[^:]*\(\d{1,2}:\d{2}\):\s*/, "");
    let x, abs = null, more = null, name;
    if ((x = msg.match(/^(.+?)\s*下单到出货要\s*(\d+)\s*天/))) [name, abs] = [x[1], +x[2]];
    else if ((x = msg.match(/^(.+?)\s*交期比平时多\s*(\d+)\s*天/))) [name, more] = [x[1], +x[2]];
    else if ((x = msg.match(/^(.+?)\s*평소보다\s*(\d+)\s*일\s*더/))) [name, more] = [x[1], +x[2]];
    else if ((x = msg.match(/^(.+?)\s*needs\s*(\d+)\s*more days/i))) [name, more] = [x[1], +x[2]];
    else if ((x = msg.match(/^(.+?)\s*lead time\s*(\d+)\s*days/i))) [name, abs] = [x[1], +x[2]];
    else if ((x = msg.match(/^(.+?)\s*(?:오더 주시면|발주(?:부터|하면| 후)?)\s*출고까지\s*(\d+)\s*일/))) [name, abs] = [x[1], +x[2]];
    else if ((x = msg.match(/^(.+?)\s*(?:오더 주시면|발주(?:부터|하면| 후)?)\s*출고까지\s*(\d+)\s*주/))) [name, abs] = [x[1], 7 * x[2]];
    else if ((x = msg.match(/^(.+?)\s*交期\s*(\d+)\s*天/))) [name, abs] = [x[1], +x[2]];
    else continue;
    const sku = findSku(name, factory, ctx.skus);
    if (!sku) continue;
    const baseLt = ctx.baseLt[sku.sku_id];
    const days = abs ?? (Number.isInteger(baseLt) ? baseLt + more : null);
    if (Number.isInteger(days) && days > 0) records.push({ doc_id: doc.id, type: "leadtime", sku_id: sku.sku_id, leadtime_days: days });
  }
  return records.length ? { records } : { skip: "납기 줄 없음" };
}

function readSettlement(doc, ctx) {
  const body = String(doc.body);
  const head = body.split("\n")[0];
  const ch = pick(CHANNEL, `${doc.from} ${head}`);
  if (ch.length !== 1) return { skip: `채널 불명 ${ch.join(",")}` };
  const x = head.match(/(\d{4})\s*[.년]\s*(\d{1,2})\s*월?/);
  const amt = body.match(/(?:금액|정산액)[^:]*:\s*([\d,]+)\s*원/);
  if (!x || !amt) return { skip: "달·금액 없음" };
  return { records: [{ doc_id: doc.id, type: "settlement", channel_id: ch[0], month: `${x[1]}-${x[2].padStart(2, "0")}`, amount: Number(amt[1].replace(/,/g, "")) }] };
}

function readCs(doc, ctx) {
  const body = String(doc.body);
  const product = body.match(/상품:\s*(.+)/)?.[1];
  const sku = findSku(product, null, ctx.skus);
  if (!sku) return { skip: `상품 불명: ${product ?? "-"}` };
  const m = pick(ISSUE_MEMO, body.match(/상담메모:\s*(.+)/)?.[1] ?? "");
  const a = pick(ISSUE, body.match(/문의유형:\s*(.+)/)?.[1] ?? "");
  const b = pick(ISSUE, body.match(/사유코드:\s*(.+)/)?.[1] ?? "");
  const issue = m.length === 1 ? m[0] : m.length ? null : b.length === 1 ? b[0] : a.length === 1 ? a[0] : null;
  if (!issue) return { skip: "유형 불명" };
  return { records: [{ doc_id: doc.id, type: "cs", sku_id: sku.sku_id, issue }] };
}

function readRate(doc) {
  const lines = String(doc.body).split("\n");
  const head = lines[0].split(",");
  const col = head.findIndex((h) => /금액|출금/.test(h));
  if (col < 0) return { skip: "금액 칸 없음" };
  const won = (v) => { const x = String(v ?? "").replace(/,/g, "").match(/^([\d.]+)\s*(만)?(원)?$/); return x ? Math.round(Number(x[1]) * (x[2] ? 10000 : 1)) : null; };
  let meeting = null, crew = null; // 같은 서류에 여러 줄이면 마지막(가장 늦은) 줄 값
  for (const l of lines.slice(1)) {
    const r = l.split(","), v = won(r[col]);
    if (!v) continue;
    if (/리오더 회의/.test(l)) meeting = Math.round(v / Number(l.match(/(\d+)\s*회분/)?.[1] ?? 1));
    else if (/검품 인건비|검품 인원/.test(l)) crew = Math.round(v / Number(l.match(/(\d+)\s*조분/)?.[1] ?? 1));
  }
  // 인상·변경 메모 줄(예: 「시즌 첫날부터 … 일당 인상 … 1조 일당 5200000원」)은 평소 줄보다 우선한다
  for (const l of lines.slice(1)) {
    if (!/인상|인하|변경|조정|부터/.test(l)) continue;
    const amt = l.match(/(?:일당|비용|경비)\s*([\d,]+)\s*원/)?.[1];
    if (!amt) continue;
    const v = Number(amt.replace(/,/g, ""));
    if (/검품/.test(l)) crew = v / Number(l.match(/(\d+)\s*조\s*일당/)?.[1] ?? 1);
    else if (/리오더 회의/.test(l)) meeting = v / Number(l.match(/(\d+)\s*회/)?.[1] ?? 1);
  }
  const records = [];
  if (meeting) records.push({ doc_id: doc.id, type: "rate", item: "reorder_meeting", value: meeting });
  if (crew) records.push({ doc_id: doc.id, type: "rate", item: "inspection_crew_day", value: crew });
  return records.length ? { records } : { skip: "단가 없음" };
}

// 3PL 입고예정 확정. 상품명이 있으면 이름으로, 없으면(상품번호만) 들어올 발주(on_order)의 날짜·수량이 하나로 맞을 때만
function read3pl(doc, ctx) {
  const lines = String(doc.body).split("\n");
  let qty = 0, date = null, name = null;
  const d0 = String(doc.body).match(/입고예정일:\s*([\d/.\-]+)/)?.[1];
  if (d0) date = toDate(d0.replace(/\//g, "-"), ctx.start);
  for (const l of lines) {
    const c = l.split(",");
    const q = Number(c[c.length - 1]);
    if (c.length < 4 || !Number.isInteger(q) || !/^\d/.test(c[0])) continue;
    qty += q;
    const nm = l.match(/\[STRATA\]\s*([^,]+)/)?.[1];
    if (nm) name = nm;
    if (!d0 && /^\d{4}\/\d{2}\/\d{2}$/.test(c[0])) date = toDate(c[0].replace(/\//g, "-"), ctx.start);
  }
  if (!qty || !date) return { skip: "3PL 수량·날짜 없음" };
  let sku = name ? findSku(name, null, ctx.skus) : null;
  if (!name) {
    // 같은 서류함의 다른 서류(이름 있는 패킹리스트·3PL)가 이미 가리킨 상품은 뺀다. 수량이 꼭 맞는 하나, 없으면 10% 안의 하나
    const t = Date.parse(date);
    const near = (tol) => ctx.skus.filter((s) => (s.on_order ?? []).some((o) => !ctx.claimed.has(`${s.sku_id}|${o.ship_date}`) && Math.abs(Date.parse(o.ship_date) - t) <= 3 * 864e5 && Math.abs(o.qty - qty) <= tol * o.qty));
    const exact = near(0), close = near(0.1);
    sku = exact.length === 1 ? exact[0] : !exact.length && close.length === 1 ? close[0] : null;
  }
  if (!sku) return { skip: `3PL 상품 불명 ${name ?? "(상품번호만)"}` };
  return { records: [{ doc_id: doc.id, type: "inbound", sku_id: sku.sku_id, qty, date }] };
}

// 협찬 일정 공유(노출일·노출처)와 판매 급증 알림(유입 검색어의 셀럽 착용) → exposure
function readExposure(doc, ctx) {
  const body = String(doc.body);
  const items = [];
  const prod = body.match(/협찬 상품:\s*(.+)/)?.[1];
  if (prod) {
    const date = toDate(body.match(/노출일:\s*([^\n]+)/)?.[1] ?? "", ctx.start);
    const kind = pick(KIND, body.match(/노출처:\s*([^\n]+)/)?.[1] ?? "");
    for (const p of prod.split(/[,/·]/)) items.push({ p, date, kind });
  } else {
    const p = body.match(/^(.+?)\s*상품 페이지/m)?.[1];
    const x = body.match(/(\d{4})[.\-](\d{1,2})[.\-](\d{1,2})\s*부터/);
    const date = x ? `${x[1]}-${x[2].padStart(2, "0")}-${x[3].padStart(2, "0")}` : null;
    const kind = pick(KIND, body.match(/검색어:\s*([^\n]+)/)?.[1] ?? "");
    if (p) items.push({ p, date, kind });
  }
  const records = [];
  for (const { p, date, kind } of items) {
    const sku = findSku(p, null, ctx.skus);
    if (sku && date && kind.length === 1) records.push({ doc_id: doc.id, type: "exposure", sku_id: sku.sku_id, date, kind: kind[0] });
  }
  return records.length ? { records } : { skip: "노출 칸 불명" };
}

function classify(doc) {
  const b = String(doc.body), s = String(doc.subject);
  if (/입고예정 확정|expected_dt/.test(s + b)) return "3pl";
  if (/협찬 일정|협찬 상품:/.test(s + b) || /판매 급증/.test(s)) return "exposure";
  if (/PACKING LIST|패킹리스트/i.test(s + b)) return "packing";
  if (/정산 내역/.test(s + b)) return "settlement";
  if (/상담 티켓|티켓번호/.test(s + b)) return "cs";
  if (/지출품의|자금일보/.test(s)) return "rate";
  if (/下单到出货|交期|평소보다\s*\d+\s*일|출고까지\s*\d+\s*[일주]|more days|lead time/i.test(b)) return "leadtime";
  return null;
}

const READERS = { "3pl": read3pl, exposure: readExposure, packing: readPacking, leadtime: readLeadtime, settlement: readSettlement, cs: readCs, rate: readRate };

export function teamHandle({ round, state, skus, base, inbox, fresh, memory }) {
  const skuList = (Array.isArray(skus) ? skus : skus?.skus) ?? [];
  const baseList = (Array.isArray(base) ? base : base?.skus) ?? skuList;
  const ctx = {
    skus: skuList,
    start: state?.year?.start ?? state?.year?.start_date ?? "2027-12-01",
    baseLt: Object.fromEntries(baseList.map((s) => [s.sku_id, s.factory_leadtime_days])),
  };
  const valid = new Set(skuList.map((s) => s.sku_id));
  ctx.claimed = new Set();
  for (const doc of inbox.docs ?? []) {
    try {
      const k = classify(doc);
      if (k === "packing" || (k === "3pl" && /\[STRATA\]/.test(doc.body))) for (const r of READERS[k](doc, { ...ctx, claimed: new Set() }).records ?? []) ctx.claimed.add(`${r.sku_id}|${r.date}`);
    } catch {}
  }
  const records = [];
  const log = [];
  for (const doc of fresh ?? []) {
    try {
      const kind = classify(doc);
      if (!kind) { log.push(`${doc.id} 비움: 처음 보는 서류`); continue; }
      const r = READERS[kind](doc, ctx);
      const ok = (r.records ?? []).filter((x) => !x.sku_id || valid.has(x.sku_id));
      records.push(...ok);
      if (!ok.length) log.push(`${doc.id} 비움(${kind}): ${r.skip ?? "없음"}`);
    } catch (e) {
      log.push(`${doc.id} 비움: 오류 ${e.message}`); // 서류 하나의 오류가 턴을 멈추지 않게
    }
  }
  const actions = [];
  // 운영 정책: 1턴에만, 그 시즌 state.levers에 있는(바꿀 수 있는) 것만
  const levers = {};
  if ((round?.index ?? 0) === 0) {
    const cover = state?.signals?.cover_days ?? state?.signals_first?.cover_days;
    const pickSet = { ...(SEASON_LEVERS.always ?? {}), ...(SEASON_LEVERS.coverAtMost != null && Number.isFinite(cover) ? (cover <= SEASON_LEVERS.coverAtMost ? SEASON_LEVERS.low : SEASON_LEVERS.high) ?? {} : {}) };
    for (const [k, v] of Object.entries(pickSet)) if (!state?.levers || k in state.levers) levers[k] = v;
  }
  const alerts = [];
  const handoffs = [];
  // ⓪ 샘플·작지·원단 지연 조짐 → 생산 팀장에게 먼저(최동민 요청)
  for (const doc of fresh ?? []) {
    const line = String(doc.body).split("\n").find((l) => hasAny(l, DELAY_SIGN.what) && DELAY_SIGN.late.some((w) => l.toLowerCase().includes(w.toLowerCase())));
    if (!line) continue;
    const note = `${doc.id}: 샘플·작지·원단 지연 조짐 「${line.replace(/^[^:]*\(\d{1,2}:\d{2}\):\s*/, "").slice(0, 120)}」. 생산 일정 확인 부탁드립니다(최동민 팀장 요청).`;
    handoffs.push({ doc_id: doc.id, owner: "production", note: note.slice(0, 300) });
    alerts.push({ to: ["production"], doc_id: doc.id, msg: note });
  }
  const season = state?.year?.id ?? ctx.start;
  const reordered = memory?.season === season ? [...(memory.reordered ?? [])] : []; // 이 시즌에 긴급 리오더를 건 상품. 시즌이 바뀌면 비운다
  const can = new Set((state?.actions ?? []).map((a) => a.key ?? a.type ?? a));
  const allow = (t) => !can.size || can.has(t);
  const day0 = Date.parse(ctx.start) + (round?.day ?? 0) * 864e5;
  // ① 1턴: 해외 장납기 20개 정기 리오더 0(이번 시즌 확정 조치를 이어 감)
  if ((round?.index ?? 0) === 0 && allow("reorder_scale")) {
    for (const s of skuList) if (REORDER_ZERO.includes(s.name)) actions.push({ type: "reorder_scale", sku_id: s.sku_id, value: 0, reason: "이번 시즌 1턴 확정 조치 승계: 해외 장납기 공장 정기 리오더가 시즌 막바지에 들어와 평가손(25FW 108일째·24FW 113일째 입고). 승인 석영모(리오더 수량)" });
  }
  // ①-2 2턴(27일째): 해외 니트 공장 14개 정기 리오더 0.5배(이번 시즌 2턴 확정 조치 승계)
  if (REORDER_HALF_ON && (round?.index ?? 0) === 1 && allow("reorder_scale")) {
    for (const s of skuList) if (REORDER_HALF.includes(s.name)) actions.push({ type: "reorder_scale", sku_id: s.sku_id, value: 0.5, reason: "이번 시즌 2턴 확정 조치 승계: 해외 니트 공장 정기 리오더가 시즌 후반 입고(65~78일째)라 절반만. 승인 석영모(리오더 수량)" });
  }
  // ② 셀럽 노출(exposure 기록) → 검품 우선 + 노출에 닿는 지금 리오더
  const done = new Set();
  for (const r of records.filter((x) => x.type === "exposure")) {
    if (done.has(r.sku_id)) continue;
    done.add(r.sku_id);
    const s = skuList.find((x) => x.sku_id === r.sku_id);
    if (!s) continue;
    if (CELEB.inspectFirst && allow("inspect_first") && !s.overrides?.inspect_first) actions.push({ type: "inspect_first", sku_id: s.sku_id, value: true, reason: `${r.doc_id} 셀럽 노출 ${r.date}(${r.kind}): 이 상품 물량을 검품 줄 앞으로. 승인 이도겸(검품)` });
    const daysTo = Math.max(0, Math.round((Date.parse(r.date) - day0) / 864e5));
    const lead = s.factory_leadtime_days;
    const sell = Math.max(1, 7 - (s.stockout_days_7d ?? 0));
    const daily = (s.sold_7d ?? 0) / sell;
    const incoming = (s.on_order ?? []).filter((o) => Date.parse(o.ship_date) <= Date.parse(r.date)).reduce((a, o) => a + o.qty, 0);
    const left = (s.on_hand ?? 0) + (s.in_inspection ?? 0) + incoming - daily * daysTo;
    const size = Math.round(daily * (lead + CELEB.spareDays) - left);
    const reachable = lead + CELEB.transitDays <= daysTo + CELEB.lateOkDays;
    // 셀럽 속보(협찬 공문) 때만 국내 45일 한도(상품명으로 유형을 가름, 없으면 initialQty) 안에서 지금 리오더를 직접 걸고 finance에 알린다(사용자 결정 15:47, 박인혜 답과 같음)
    // 시즌당 상품 1회(15:25), 진행 오더와 겹치면 걸지 않고 넘긴다(최동민 약속). 평소의 지금 리오더는 에이전트가 만들지 않는다
    const cap = CELEB.limit45.find(([words]) => words.some((w) => s.name.includes(w)))?.[1] ?? CELEB.initialQty;
    const want = allow("reorder_now") && s.scheduled !== false && reachable && size > 0 ? Math.min(30000, cap, size) : 0;
    if (want) {
      const same = (s.on_order ?? []).map((o) => `${o.ship_date} ${o.qty}장`).join(", ");
      const again = reordered.includes(s.sku_id);
      const head = `${s.name}: 셀럽 노출 ${r.date}(${r.kind}). 긴급 리오더 ${want}장(필요 ${size}장, 45일 한도 ${cap}장${size > cap ? `, 넘는 ${size - cap}장은 다른 공장 검토` : ""}). 공장 ${lead}일, 하루 ${daily.toFixed(0)}장`;
      if (again || same) {
        const note = `${head}. ${again ? "이번 시즌 이미 건 상품" : `진행 오더(${same})와 겹침`}이라 걸지 않았습니다. 함께 보고 정해 주세요.`;
        handoffs.push({ doc_id: r.doc_id, owner: "production", note: note.slice(0, 300) });
        alerts.push({ to: ["production", "finance"], sku_id: s.sku_id, qty: want, msg: note });
      } else {
        reordered.push(s.sku_id);
        actions.push({ type: "reorder_now", sku_id: s.sku_id, value: want, reason: `${r.doc_id} ${head}, 노출까지 ${daysTo}일, 노출일 남을 물량 ${Math.round(left)}장. 승인 최동민·석영모(리오더 결정과 결재)` });
        alerts.push({ to: ["finance"], sku_id: s.sku_id, qty: want, msg: `${head}. 지금 리오더를 걸었습니다. 지급 일정·잔고 확인 부탁드립니다(석영모 약속).` });
        if (size > cap) handoffs.push({ doc_id: r.doc_id, owner: "production", note: `${head}. 한도까지만 걸었습니다. 넘는 몫에 다른 공장을 더할지 정해 주세요.`.slice(0, 300) });
      }
    }
    // 공지(대표가 우리 제안으로 정함): 시점·채널은 CELEB.notice. 비어 있으면 자리만 남긴다
    alerts.push({ to: ["marketing", "ceo"], sku_id: s.sku_id, msg: `셀럽 노출 ${r.date}(${r.kind}) 공지: ${CELEB.notice || "공지제안.md 확정 전(자리)"}` });
    // 예약 배송: 노출 뒤 품절이 날 때 21일 안에 들어올 물량(진행 오더나 이번 리오더)이 있으면 예약으로 받고, 없으면 받지 않는다(취소·CS 비용)
    if (CELEB.preorder && allow("preorder")) {
      const outDay = daily > 0 ? Math.max(0, ((s.on_hand ?? 0) + (s.in_inspection ?? 0)) / (daily * 2)) : 999; // 노출 뒤 판매가 평소의 두 배라고 보고 품절까지 날
      const placed = actions.some((a) => a.type === "reorder_now" && a.sku_id === s.sku_id);
      const refill = [...(s.on_order ?? []).map((o) => (Date.parse(o.ship_date) - day0) / 864e5), ...(placed ? [lead + CELEB.transitDays] : [])];
      const ok = refill.some((d) => d >= 0 && d <= outDay + CELEB.cancelDays);
      actions.push({ type: "preorder", sku_id: s.sku_id, value: ok, reason: `${r.doc_id} 셀럽 노출. 품절 예상 ${Math.round(outDay)}일째, 21일 안 입고 ${ok ? "있음 → 예약 받음" : "없음 → 예약 받지 않음(취소 비용 방지)"}` });
      if (ok) alerts.push({ to: ["md", "online"], sku_id: s.sku_id, msg: "예약 받는 상품. 공장 출고·입고 예정을 매 턴 확인, 늦어지면 예약 수와 함께 알림(박준혁 약속)" });
    }
  }
  // 약속 점검(승인 때 한 약속, 기록/에이전트/설계.md 6절): 매 턴 확인해 memory.alerts에 남긴다
  for (const s of skuList) {
    if ((s.reserved ?? 0) > 0) {
      const next = (s.on_order ?? []).map((o) => (Date.parse(o.ship_date) - day0) / 864e5).filter((d) => d >= 0).sort((a, b) => a - b)[0];
      if (next === undefined || next > CELEB.cancelDays) alerts.push({ to: ["md", "online"], sku_id: s.sku_id, msg: `예약 ${s.reserved}장, 21일 안 입고 예정 없음(다음 ${next === undefined ? "없음" : Math.round(next) + "일 뒤"})` });
    }
    if (s.overrides?.inspect_first && (s.in_inspection ?? 0) > 0) alerts.push({ to: ["qc"], sku_id: s.sku_id, msg: `검품 우선 상품 대기 ${s.in_inspection}장` });
  }
  for (const a of actions) if (a.reason) a.reason = a.reason.slice(0, 300); // 변경 사유는 300자까지
  // 같은 서류를 두 번 넘기면 마지막 것만 남으므로 메모를 합친다
  const merged = new Map();
  for (const h of handoffs) {
    const m = merged.get(h.doc_id);
    merged.set(h.doc_id, m ? { ...m, note: `${m.note} / ${h.note}`.slice(0, 300) } : h);
  }
  handoffs.splice(0, handoffs.length, ...merged.values());
  const seen = [...new Set([...(memory?.seen ?? []), ...inbox.docs.map((d) => d.id)])];
  return { records, levers, actions, handoffs, memory: { season, reordered, seen, log: log.slice(0, 200), alerts: [...(memory?.alerts ?? []), ...alerts.map((a) => ({ round: round?.index ?? 0, ...a }))].slice(-300) } };
}

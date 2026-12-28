export const siliconId = '55a86ff6-1c8c-4bd0-a878-1ff0233a3386'
export const feedPath = '/telemetry/raksmart-billing.json'
const pollMs = 10 * 60_000
const staleMs = 30 * 60_000
const dayMs = 24 * 60 * 60_000
const siteOffset = 8 * 3600_000
const siteTime = ms => new Date(ms + siteOffset).toISOString().slice(5,16).replace('T',' ')

// The provider supplies a calendar date, not an instant in the viewer's timezone.
function resetAt(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return NaN
  const utc = Date.parse(day + 'T00:00:00Z')
  return Number.isFinite(utc) && new Date(utc).toISOString().slice(0, 10) === day
    ? Date.parse(day + 'T00:00:00+08:00') : NaN
}

export function readStatus(raw, now = Date.now()) {
  if (!['waiting','fresh','stale','snapshot','expired'].includes(raw?.state)) throw Error('Invalid billing state')
  if (raw.sample === null) return {state:raw.state === 'expired' ? 'expired' : 'waiting', sample:null}
  const {used,limit,unit,resetDate,observedAtMs} = raw.sample || {}
  if (!(Number.isFinite(used) && used >= 0 && Number.isFinite(limit) && limit > 0 &&
    Number.isFinite(used / limit * 100) && unit === 'G' && Number.isFinite(resetAt(resetDate)) &&
    Number.isSafeInteger(observedAtMs) && observedAtMs > 0 && observedAtMs <= now &&
    observedAtMs < resetAt(resetDate) && resetAt(resetDate) - observedAtMs <= 32 * dayMs))
    throw Error('Invalid billing sample')
  const record = {state: raw.state, sample: {used,limit,unit,resetDate,observedAtMs}}
  if (raw.state === 'snapshot' && raw.baseline?.observedAtMs === observedAtMs) {
    const {rx,tx,reportedAtMs,bootAtMs} = raw.baseline
    if (Number.isSafeInteger(rx) && rx >= 0 && Number.isSafeInteger(tx) && tx >= 0 &&
        Number.isSafeInteger(reportedAtMs) &&
        reportedAtMs <= now && Math.abs(reportedAtMs-observedAtMs) <= 5*60_000 &&
        Number.isSafeInteger(bootAtMs) && bootAtMs > 0 && bootAtMs <= Math.min(reportedAtMs,observedAtMs))
      record.anchor = {rx,tx,reportedAtMs,bootAtMs}
  }
  return record
}

export function currentStatus(record, now = Date.now()) {
  const {state,sample} = record
  if (!sample || state === 'waiting' || state === 'error') return state
  if (state === 'expired' || now >= resetAt(sample.resetDate)) return 'expired'
  if (state === 'snapshot') return 'snapshot'
  if (state === 'stale' || now - sample.observedAtMs >= staleMs) return 'stale'
  return 'fresh'
}

// Only traffic *after* the paired reading matters. The node's "ul" switch
// describes its old quota display, not how the provider bills this plan.
// The approximation is 1 G per GiB of new RX + TX, not a speed projection.
export function estimatedUsage(record, server, traffic, now = Date.now(), latest = {}) {
  const {sample,anchor} = record
  if (!anchor || currentStatus(record,now) !== 'snapshot' || !server ||
      server.billing_cycle !== 'month' || Number(server.reset_day) !== Number(sample.resetDate.slice(-2)) ||
      Number(server.traffic_limit) !== sample.limit || server.traffic_calc_type !== 'ul' ||
      traffic?.period !== 'cycle' || !Number.isSafeInteger(traffic.tx) || !Number.isSafeInteger(traffic.rx)) return null
  const boot = Number(server.boot_time), reported = Number(server.last_updated)
  if (!Number.isSafeInteger(boot) || boot <= 0 || boot > reported ||
      !Number.isSafeInteger(reported) || reported > now + 60_000 || reported >= resetAt(sample.resetDate)) return null
  // Detail fetches its own row; Back can restore a slightly older list row.
  // Reuse the newer report only for the same baseline, and only while fresh.
  const same = latest.observed === sample.observedAtMs && latest.rx0 === anchor.rx && latest.tx0 === anchor.tx
  let {rx,tx} = traffic, at = reported
  if (same && at <= latest.at) {
    rx = latest.rx
    tx = latest.tx
    at = latest.at
  } else {
    if (rx < anchor.rx || tx < anchor.tx || (same && (rx < latest.rx || tx < latest.tx))) return null
    // After a reboot use monthly totals only when both directions demonstrably
    // carried the prior bytes. Growing raw counters alone never prove continuity.
    if (Math.abs(boot-anchor.bootAtMs) > 5000) {
      const carried = (monthly,raw,base) => /^\d+$/.test(String(raw)) &&
        Number.isSafeInteger(Number(raw)) && monthly - Number(raw) >= base
      if (boot <= anchor.reportedAtMs || !carried(rx,server.net_rx,anchor.rx) ||
          !carried(tx,server.net_tx,anchor.tx)) return null
    }
  }
  if (at < anchor.reportedAtMs || now-at >= 5*60_000 || at > now + 60_000) return null
  const delta = ((rx-anchor.rx) + (tx-anchor.tx)) / 1024**3
  Object.assign(latest,{observed:sample.observedAtMs,rx0:anchor.rx,tx0:anchor.tx,rx,tx,at,delta})
  return Number((sample.used + delta).toFixed(2))
}

// A reboot alone is not proof of data loss: cf-probe normally retains the
// running totals. Only flag an in-cycle boot when neither direction shows
// carry-over beyond the interface counters. Never change either counter.
export function possibleGap(server, traffic) {
  if (traffic.period !== 'cycle' || server?.billing_cycle !== 'month') return false
  const day = Number(server.reset_day), boot = Number(server.boot_time), reported = Number(server.last_updated)
  if (!Number.isInteger(day) || day < 1 || day > 31 ||
      !Number.isSafeInteger(boot) || boot <= 0 || !Number.isSafeInteger(reported) || boot > reported) return false
  const date = new Date(reported + siteOffset)
  const month = date.getUTCMonth() - (date.getUTCDate() < day ? 1 : 0)
  // cf-probe moves a nonexistent reset day to the first of the next month.
  // The site zone is a comparison convention, not the provider's billing clock.
  const year = date.getUTCFullYear()
  const start = Math.min(Date.UTC(year,month,day),Date.UTC(year,month+1,1)) - siteOffset
  const withinRaw = (total,raw) => Number.isSafeInteger(total) && total >= 0 &&
    (typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw))) &&
    Number.isSafeInteger(Number(raw)) && total <= Number(raw)
  return boot > start && withinRaw(traffic.rx,server.net_rx) && withinRaw(traffic.tx,server.net_tx)
}

// One feed per SPA, retained during card/detail navigation. No cookies, writes,
// localStorage or poll per card. Local age/reset deadlines work between GETs.
function createFeed(ref) {
  let record = {state:'waiting',sample:null}, lastObserved = null
  const view = ref({...record, lastObserved})
  let users = 0, timer, busy = false, nextFetch = 0
  // The feed and HTTP Date have the same clock. Local time may be minutes off.
  let clock = Date.now

  async function refresh() {
    busy = true
    try {
      const r = await fetch(feedPath, {credentials:'omit', redirect:'error', cache:'no-store',
        headers:{Accept:'application/json'}, signal:AbortSignal.timeout(10_000)})
      const headerTime = Date.parse(r.headers.get('Date')), received = performance.now()
      if (Number.isFinite(headerTime)) clock = () => headerTime + (performance.now() - received)
      if (r.status === 404) {
        record = {state:'waiting', sample:null}
        return
      }
      if (r.status === 401 || r.status === 403) {
        record = {state:'error',sample:null}
        lastObserved = null
        return
      }
      if (!r.ok) throw Error('Billing unavailable')
      // HTTP Date has whole-second precision; don't reject a sample from that second.
      record = readStatus(await r.json(), clock() + 999)
      if (record.sample) lastObserved = record.sample.observedAtMs
    } catch {
      // Keep the original check time and expiry on a transient outage.
      const state = currentStatus(record,clock())
      if (state !== 'snapshot') record = ['fresh','stale'].includes(state)
        ? {state:'stale',sample:record.sample} : {state:'error',sample:null}
    } finally {
      busy = false
      tick()
    }
  }
  function tick() {
    clearTimeout(timer)
    if (!users) return
    const now = clock(), state = currentStatus(record, now)
    const older = state === 'snapshot' && now - record.sample.observedAtMs >= dayMs
    view.value = {state,sample:record.sample,anchor:record.anchor,lastObserved,older}
    if (!busy && performance.now() >= nextFetch) {
      nextFetch = performance.now() + pollMs
      void refresh()
    }
    let delay = busy ? Infinity : nextFetch - performance.now()
    if (state === 'fresh') delay = Math.min(delay, record.sample.observedAtMs + staleMs - now)
    if (state === 'snapshot' && record.anchor) delay = Math.min(delay,30_000)
    if (state === 'snapshot' && !older) delay = Math.min(delay,record.sample.observedAtMs + dayMs - now)
    if (['fresh','stale','snapshot'].includes(state)) delay = Math.min(delay, resetAt(record.sample.resetDate) - now)
    if (Number.isFinite(delay)) timer = setTimeout(tick, Math.max(1, Math.ceil(delay)))
  }
  const resume = () => { if (!document.hidden) tick() }
  return {view, now:()=>clock(), reload(){nextFetch=0;tick()}, mount() {
    if (++users === 1) { document.addEventListener('visibilitychange',resume); tick() }
  }, unmount() {
    if (--users === 0) { document.removeEventListener('visibilitychange',resume); clearTimeout(timer) }
  }}
}

// Keep the panel's G exactly as reported; only the interface byte counters use IEC units.
export function quotaSummary({used, limit}) {
  const percent = used / limit * 100
  const label = percent > 0 && percent < .01 ? '<0.01%' : Number(percent.toFixed(2)) + '%'
  const difference = Math.abs(limit - used)
  const balance = difference > 0 && difference.toFixed(2) === '0.00' ? '<0.01' : difference.toFixed(2)
  return {percent, label, balance, over:used > limit}
}

export function makeBillingPanel({ref, mounted, unmounting, h, formatBytes, onRefresh}) {
  const feed = createFeed(ref)
  const latest = {}
  onRefresh?.(feed.reload)
  return {name:'RaksmartBillingTraffic', props:['traffic','server','lang'], setup(props) {
    mounted(feed.mount)
    unmounting(feed.unmount)
    const t = (zh,en) => props.lang === 'zh' ? zh : en
    const probe = (dir, label, value) => h('div',{class:'rak-counter rak-'+dir},[
      h('span',null,[h('i',{'aria-hidden':'true'},dir === 'rx' ? '↓' : '↑'),label]),
      h('b',null,formatBytes(value).replace(/ ([KMGTPE])B$/, ' $1iB')),
    ])
    return () => {
      const {state,sample,lastObserved,older} = feed.view.value
      const estimate = estimatedUsage(feed.view.value,props.server,props.traffic,feed.now(),latest)
      const estimating = estimate !== null
      const used = estimate ?? sample?.used
      const quota = sample && ['fresh','stale','snapshot'].includes(state) ? quotaSummary({used,limit:sample.limit}) : null
      const title = t('RAKsmart 套餐用量','RAKsmart plan usage')
      const labels = {
        fresh:t('自动同步 · 面板读数','Auto-synced · provider'), stale:t('旧读数 · 非实时','Stale reading'),
        snapshot:older ? t('旧快照 · 请重新核对','Old snapshot · recheck') : t('面板快照 · 非实时','Snapshot · not live'),
        waiting:t('套餐用量尚未同步','Awaiting provider data'),
        error:t('更新失败 · 用量未知','Update failed · usage unknown'),
        expired:t('已到重置日 · 等待新账期','Reset date reached · awaiting new data'),
      }
      const time = lastObserved ? siteTime(lastObserved) : null
      const stamp = estimating
        ? (older ? t('旧快照 · 非实时 ','Old snapshot · not live ') : t('面板快照 · 非实时 ','Snapshot · not live ')) + sample.used.toFixed(2) + ' G · '
        : quota ? t('核对时间 ','Checked ') : t('上次核对 ','Last checked ')
      const traffic = props.traffic
      const gap = possibleGap(props.server,traffic)
      return h('section',{class:'node-traffic billing-live','data-state':state,'data-old':older || state === 'stale','aria-label':title},[
        h('div',{class:'rak-ledger'},[
          h('div',{class:'rak-plan'},[
            h('div',{class:'rak-title'},[
              h('h4',null,title),
              quota ? h('span',{class:'rak-kind'},estimating ? t('动态估算 · 收发增量','Estimated · RX + TX delta') : labels[state]) : null,
            ]),
            h('strong',{class:'rak-amount'},quota ? [(estimating ? used.toFixed(2) : used)+' G',h('small',null,' / '+sample.limit+' G')] : '—'),
            quota ? h('span',{class:'rak-rate',role:'meter','aria-label':title,
              'aria-valuemin':0,'aria-valuemax':100,'aria-valuenow':Math.min(100,quota.percent),
              'aria-valuetext':quota.label},quota.label) : null,
            quota ? h('div',{class:'rak-bar','aria-hidden':'true'},[
              h('i',{style:{width:Math.min(100,quota.percent)+'%'}}),
            ]) : null,
            quota ? h('span',{class:'rak-balance'},[
              estimating ? t('预计','Estimated ') : state === 'fresh' ? '' : t('核对时','At check: '),
              quota.over ? t('超出 ','Over by ') : t('剩余 ','Left '), h('b',null,quota.balance+' G'),
            ]) : h('span',{class:'rak-unavailable'},labels[state]),
            quota ? h('span',{class:'rak-reset'},t('重置日 ','Resets ')+sample.resetDate) : null,
            time ? h('time',{class:'rak-stamp',datetime:new Date(lastObserved).toISOString()},
              stamp + time+' UTC+8') : null,
          ]),
          h('div',{class:'rak-probe'},[
            h('span',{class:'rak-source'},traffic.period === 'counter'
              ? t('网卡累计 · 仅供参考','Interface totals · not billed usage')
              : t('探针收发 · 非计费用量','Probe traffic · not billed usage')),
            probe('rx',t('接收','Received'),estimating ? latest.rx : traffic.rx),
            probe('tx',t('发送','Sent'),estimating ? latest.tx : traffic.tx),
            estimating ? h('span',{class:'rak-gap'},t(
              '核对后新增 '+latest.delta.toFixed(2)+' GiB · 截至 '+siteTime(latest.at).slice(-5),
              '+'+latest.delta.toFixed(2)+' GiB since check · as of '+siteTime(latest.at).slice(-5))+' UTC+8')
            : state === 'snapshot' && feed.view.value.anchor ? h('span',{class:'rak-gap'},t(
              '探针数据不连续或过期，估算已暂停','Estimate paused: missing or stale counters'))
            : gap ? h('span',{class:'rak-gap'},t(
              siteTime(Number(props.server.boot_time))+' 启动，可能漏计此前流量',
              'Booted '+siteTime(Number(props.server.boot_time))+' UTC+8. Earlier traffic may be missing.')) : null,
          ]),
        ]),
      ])
    }
  }}
}

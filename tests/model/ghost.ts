// Model 3M: the ghost (state of truth) of the gate contract N1-N7, derived from the contract, not from the wrapper.
// Pure: no product code, no file system. The harness (harness.ts) turns events into public calls and checks the
// product against this ghost.
//
// Decisions of the release plan used here (orchestrator, 3M step 0 and r1d):
//   Q2 a result of a run whose tree changed between its start and its result is discarded: no pass, no count;
//   Q3 an anonymous failure makes a green gate unconfirmed and leaves the counter, also when it is delivered again;
//   Q4 an interrupt of a run started on a green gate may keep the green (`either`);
//   Q6 a green gate of a 1.2.x state after `upgrade` on the same tree is `either`;
//   Q10 ABA (an edit back to the content a run started on) only in the one-gate enumeration: `either`.
// Every other `either` names the contract point that allows both outcomes (README, "Where the ghost allows both").
//
// The ghost knows every edit and every tree sync the contract implies, so it knows which tree the product counted:
// `cnts`, the set of tree contents the product may have counted last. A PostToolUse (N1: the result, then the tree
// sync) and `stopbar run` (liveness: a clean run passes an edited tree) synchronise surely; an edit outside the hooks
// does not; for a PreToolUse, a crash, a human command and an event while halted the contract does not say, so the
// content joins the set. Where the worlds differ, `join` keeps every outcome either world allows.

export type Gate = 'build' | 'test'
export const GATES: readonly Gate[] = ['build', 'test']
export const other = (g: Gate): Gate => (g === 'build' ? 'test' : 'build')

/** true, false, or `either` where the contract allows both. */
export type Tri = boolean | 'either'
export type Kind = 'ok' | 'fail' | 'int' | 'bg' | 'nox' | 'edit' | 'lost'
export type Ref = 'cur' | 'sup' | 'anon' | 'foreign' | 'xid'
export type EvType = 'PRE_ID' | 'PRE_ANON' | 'RES' | 'CRASH' | 'REDELIVER' | 'EDIT' | 'EDIT_RAW' | 'EDIT_BACK' | 'RUN' |
  'EXHAUST' | 'RESUME' | 'RESET' | 'RESET_BROKEN' | 'INIT_FORCE'
export type Ev = {t: EvType; g?: Gate; k?: Kind; ref?: Ref; mode?: 'log' | 'sync'}
export const HUMAN: readonly EvType[] = ['RESUME', 'RESET', 'RESET_BROKEN', 'INIT_FORCE']

/** `maybe`: the run may have taken a result already (a result with its id under the other gate's command, a result
 *  while halted); a later result of it is taken in one world and changes nothing in the other. */
export type AttSt = 'open' | 'maybe' | 'ok' | 'fail' | 'int' | 'stale' | 'crash' | 'anonres'
/** One gate run. `id`: the client's tool_use_id (null: anonymous or `stopbar run`, whose id the harness does not see).
 *  `c0`: content id of the tree at its start; `edited`: the tree changed since its start; `known`: the product surely
 *  counted that change (a hook synchronised the tree in every world). A result is saved before the tree sync (N1), so a
 *  change not counted yet cannot discard it. `su`: the run may have started while a change was not counted: the start
 *  may be saved for the last counted tree, and the run may later be judged stale. */
export type Att = {id: string | null; via: 'id' | 'anon' | 'run' | 'legacy'; c0: number; edited: boolean; known: boolean; st: AttSt; prevPass: Tri; su?: boolean}
/** One gate: the current run, the ids of replaced runs (newest first) and of runs before the last reset, the truth of
 *  the gate (`pass`), the failure counter as an interval and the open anonymous starts. `passC`: the tree content of the
 *  last pass while no counted change followed it: an edit back to that content before the product counted any change
 *  leaves the product's pass on an equal tree (either, Q10). */
export type GG = {cur: Att | null; sups: string[]; pre: string[]; pass: Tri; fails: [number, number]; anon: number; passC: number | null}
/** `reset`: a reset came after this payload: `broken` (a damaged state: the product lost the fingerprints of id-less
 *  results) or `maybe` (`reset`, `init --force`: the contract does not say whether they keep them). */
export type Last = {g: Gate; k: Kind; ref: Ref; id: string | null; adapter: 'claude' | 'codex'; reset?: 'broken' | 'maybe'}
/** `content`: the tree content now; `cnts`: the contents the product may have counted last; `uncounted`: whether the
 *  tree now differs from the counted one (derived from both). */
/** `lb`: the event log is one entry behind the saved state: a crash at the log write, after the result or the marker was
 *  saved (N1), until a `stopbar run` whose command ran or a reset (a hook does not bring the log to the state).
 *  `worlds`: the two worlds of the last event's split, for the harness to take the one the saved state shows (`ps`: a sync
 *  that waits for the counter, see `settle`). Neither is part of the key. */
export type Ghost = {gates: Partial<Record<Gate, GG>>; content: number; cnts: number[]; prev: number | null; next: number; halted: Tri; uncounted: Tri; last: Last | null; lb: boolean;
  worlds?: {rule: EitherRule; g: Gate; id: string | null; a: Ghost; b: Ghost}; ps?: boolean}

export const parseEv = (s: string): Ev => {
  const [t, g, k, x] = s.split(':')
  const ev: Ev = {t: t as EvType}
  if (g) ev.g = g as Gate
  if (t === 'RES') { ev.k = k as Kind; ev.ref = x as Ref }
  else if (t === 'CRASH') { ev.k = k as Kind; ev.mode = x as 'log' | 'sync'; ev.ref = 'cur' }
  else if (t === 'RUN') ev.k = k as Kind
  return ev
}
export const fmtEv = (e: Ev): string => {
  if (e.t === 'RES') return `RES:${e.g}:${e.k}:${e.ref}`
  if (e.t === 'CRASH') return `CRASH:${e.g}:${e.k}:${e.mode}`
  if (e.t === 'RUN') return `RUN:${e.g}:${e.k}`
  return e.g ? `${e.t}:${e.g}` : e.t
}

const gate0 = (): GG => ({cur: null, sups: [], pre: [], pass: false, fails: [0, 0], anon: 0, passC: null})
export function ghost0(gates: readonly Gate[]): Ghost {
  return {gates: Object.fromEntries(gates.map((g) => [g, gate0()])), content: 0, cnts: [0], prev: null, next: 1, halted: false, uncounted: false, last: null, lb: false}
}
const gs = (h: Ghost): Gate[] => GATES.filter((g) => h.gates[g])
const clone = <T>(x: T): T => structuredClone(x)
const tri = (a: Tri, b: Tri): Tri => (a === b ? a : 'either')
/** The rules under which the ghost allows both outcomes of a gate; each has a row in README ("Where the ghost allows
 *  both"). Every `either` of a gate comes from `either(rule)` or from `both(rule, ...)` (oracle-check.ts checks it). */
export const EITHER_RULES = ['q4', 'q6', 'crash', 'su', 'aba', 'xid', 'maybe', 'halted-result', 'unattributed', 'legacy', 'reset-seen'] as const
export type EitherRule = typeof EITHER_RULES[number]
export const either = (_rule: EitherRule): Tri => 'either'
/** A failure that takes effect: the gate is not green, and no edit back makes it green again (N2: a failure never
 *  passes). */
const failed = (x: GG) => { x.pass = false; x.passC = null }
const uniq = (l: number[]) => [...new Set(l)].sort((a, b) => a - b)
/** Whether the tree now differs from the tree the product counted last: true, false, or either. */
export const uncountedOf = (h: Ghost): Tri => (h.cnts.every((c) => c === h.content) ? false : h.cnts.includes(h.content) ? 'either' : true)

/** Events of each enumeration. One gate (depth 6): the full alphabet of the gate with ABA and fault injection.
 *  Two gates (depth 4): the alphabet narrowed to interactions between the gates (cut 4 of step 0). */
export function alphabet(gates: readonly Gate[]): string[] {
  const a: string[] = []
  if (gates.length === 1) {
    const g = gates[0]
    a.push(`PRE_ID:${g}`, `PRE_ANON:${g}`)
    for (const k of ['ok', 'fail']) for (const ref of ['cur', 'sup', 'anon', 'foreign']) a.push(`RES:${g}:${k}:${ref}`)
    a.push(`RES:${g}:int:cur`, `RES:${g}:int:anon`, `RES:${g}:bg:cur`, `RES:${g}:bg:anon`, `RES:${g}:nox:anon`)
    for (const k of ['ok', 'fail']) for (const m of ['log', 'sync']) a.push(`CRASH:${g}:${k}:${m}`)
    a.push('REDELIVER', 'EDIT', 'EDIT_RAW', 'EDIT_BACK', `RUN:${g}:ok`, `RUN:${g}:fail`, `RUN:${g}:edit`, `RUN:${g}:int`, `RUN:${g}:lost`,
      'EXHAUST', 'RESUME', 'RESET', 'RESET_BROKEN', 'INIT_FORCE')
  } else {
    for (const g of gates) {
      a.push(`PRE_ID:${g}`, `PRE_ANON:${g}`, `RES:${g}:ok:cur`, `RES:${g}:fail:cur`, `RES:${g}:ok:anon`, `RES:${g}:fail:anon`, `RES:${g}:ok:xid`,
        `RES:${g}:int:cur`, `RUN:${g}:ok`, `RUN:${g}:fail`)
    }
    a.push('EDIT', 'EDIT_RAW', 'REDELIVER', 'RESET', 'EXHAUST', 'RESUME')
  }
  return a
}

const curOk = (x: GG | undefined) => !!x?.cur && (x.cur.via === 'id' || x.cur.via === 'legacy') && x.cur.id !== null
/** Whether an event is expanded from a state at BFS depth `d` (cuts 2 and 3 of step 0). */
export function applicable(h: Ghost, e: Ev, d: number): boolean {
  const x = e.g ? h.gates[e.g] : undefined
  if (h.halted === true) {
    // cut 2: a halted state expands the human events, the start of each gate, a result of the current run and a clean
    // `stopbar run` (the product refuses them or takes them; nothing else of the agent changes a halted session)
    if (HUMAN.includes(e.t)) return d < 4 || e.t === 'RESET' || e.t === 'RESUME'
    if (e.t === 'PRE_ID') return true
    if (e.t === 'RES') return e.ref === 'cur' && (e.k === 'ok' || e.k === 'fail') && curOk(x)
    return e.t === 'RUN' && e.k === 'ok'
  }
  if ((e.t === 'RESET_BROKEN' || e.t === 'INIT_FORCE') && d >= 4) return false // cut 3
  switch (e.t) {
    case 'RES':
      if (e.ref === 'cur') return curOk(x)
      if (e.ref === 'sup') return !!x && x.sups.length > 0
      if (e.ref === 'xid') { const o = h.gates[other(e.g!)]; return !!o?.cur?.id && o.cur.st === 'open' }
      return true
    case 'CRASH': return !!x?.cur && x.cur.via === 'id' && x.cur.st === 'open' && !x.cur.edited
    case 'REDELIVER': return h.last !== null
    case 'EDIT_BACK': return h.prev !== null
    default: return true
  }
}

function start(h: Ghost, g: Gate, via: Att['via'], id: string | null) {
  const x = h.gates[g]!
  if (x.cur?.id && x.cur.via !== 'anon') x.sups = [x.cur.id, ...x.sups].slice(0, 2)
  x.cur = {id, via, c0: h.content, edited: false, known: false, st: 'open', prevPass: x.pass, ...(via !== 'run' && uncountedOf(h) !== false ? {su: true} : {})}
  x.pass = false
  x.passC = null
  if (via === 'anon') x.anon = Math.min(x.anon + 1, 2)
}
function halt(h: Ghost, maxR: number) {
  let lo = false, hi = false
  for (const g of gs(h)) { const f = h.gates[g]!.fails; if (f[0] >= maxR) lo = true; if (f[1] >= maxR) hi = true }
  if (lo) h.halted = true
  else if (hi && h.halted !== true) h.halted = 'either'
}
function edit(h: Ghost, to: number, hooked: boolean, sure: boolean) {
  h.prev = h.content
  h.content = to
  for (const g of gs(h)) { const x = h.gates[g]!; x.pass = false; if (x.cur) x.cur.edited = true }
  if (hooked) sync(h, sure)
}
/** A hook that synchronises the tree: the product counts the change, if the tree differs from the one it counted last.
 *  An edit back to that tree before any sync is no change for the product (ABA, Q10). `sure`: the contract says the
 *  sync happens (a PostToolUse, `stopbar run`); otherwise it may happen (the tree joins the counted set). */
export function sync(h: Ghost, sure: boolean) {
  const same = h.cnts.includes(h.content)
  for (const g of gs(h)) {
    const x = h.gates[g]!
    if (sure && !same) x.passC = null
    if (sure && x.cur?.edited && x.cur.c0 !== h.content) x.cur.known = true
    if (same && x.pass === false && x.passC === h.content) x.pass = either('aba')
  }
  h.cnts = sure ? [h.content] : uniq([...h.cnts, h.content])
}
/** `join` under a named rule (see EITHER_RULES). */
const both = (_rule: EitherRule, a: Ghost, b: Ghost): Ghost => join(a, b)
/** Every outcome either ghost allows: pass as Tri, counters as the union interval, a run open in one and closed in the
 *  other as `maybe`, the counted set as the union. Both ghosts come from one state by one event (same runs). */
export function join(a: Ghost, b: Ghost): Ghost {
  const h = clone(a)
  const live = (s: AttSt) => s === 'open' || s === 'maybe'
  for (const g of gs(h)) {
    const x = h.gates[g]!, y = b.gates[g]!
    x.pass = tri(x.pass, y.pass)
    x.fails = [Math.min(x.fails[0], y.fails[0]), Math.max(x.fails[1], y.fails[1])]
    x.passC = x.passC ?? y.passC
    x.anon = Math.max(x.anon, y.anon)
    if (x.cur && y.cur) {
      if (x.cur.st !== y.cur.st && (live(x.cur.st) || live(y.cur.st))) x.cur.st = 'maybe'
      x.cur.known = x.cur.known && y.cur.known
      if (y.cur.su) x.cur.su = true
    }
  }
  h.halted = tri(a.halted, b.halted)
  h.cnts = uniq([...a.cnts, ...b.cnts])
  if (b.ps) h.ps = true
  delete h.worlds
  return h
}
/** After the harness refined the counters and halt: a sync that waited for them (`ps`) happens surely when the session
 *  is not halted (a PostToolUse syncs the tree, N1) and stays uncertain when it is. */
export function settle(h: Ghost) {
  if (!h.ps) return
  delete h.ps
  if (h.halted === false) sync(h, true)
  h.uncounted = uncountedOf(h)
}
const into = (h: Ghost, j: Ghost) => { Object.assign(h, j) }

/** A result of the current run of `g` (by its id). `ctx.again`: a second delivery of the same payload. */
function resultCur(h: Ghost, g: Gate, k: Kind, ctx: Ctx) {
  const x = h.gates[g]!, c = x.cur!
  const maxR = ctx.maxR
  if (c.st === 'maybe') {
    // the run may have taken a result already: this one is taken (as by an open run, world a) or changes nothing (N3,
    // world b)
    into(h, pickOrJoin(ctx, 'maybe',
      () => { const t = clone(h); t.gates[g]!.cur!.st = 'open'; resultCur(t, g, k, inner(ctx)); return t },
      () => { const t = clone(h); t.gates[g]!.cur!.st = 'stale'; return t }))
    return
  }
  if (c.st !== 'open') return // N3: the first result of a run counts, later ones change nothing
  if (k === 'bg' || k === 'nox') return // N4: unknown result, the run stays open and the gate unconfirmed
  if (c.edited && !c.known) {
    // the change may not be counted yet: the result is saved for the start tree (N1), then the sync counts the change.
    // A failure may count, a success may reset the counter, nothing passes the current tree (except ABA, Q10).
    if (k === 'ok') { c.st = 'stale'; x.pass = c.c0 === h.content ? either('aba') : false; x.fails = [0, x.fails[1]] }
    else if (k === 'fail') { c.st = 'fail'; failed(x); x.fails = [x.fails[0], x.fails[1] + 1]; halt(h, maxR) }
    else if (k === 'int') { c.st = 'int'; x.pass = c.prevPass !== false && c.c0 === h.content ? either('q4') : false } // N5, Q4
    return
  }
  if (c.su && !c.edited) {
    // started while a change may not have been counted: the start may name the last counted tree, so the product may
    // take the result or judge the run stale (README: N1 does not say which tree a start names)
    if (k === 'ok') { c.st = 'ok'; x.pass = either('su'); x.fails = [0, x.fails[1]] }
    else if (k === 'fail') { c.st = 'fail'; failed(x); x.fails = [x.fails[0], x.fails[1] + 1]; halt(h, maxR) }
    else if (k === 'int') { c.st = 'int'; x.pass = c.prevPass === false ? false : either('q4') }
    return
  }
  if (c.edited) {
    // Q2: tree changed since the start: discarded. Q10: an edit back to the start content may count (either).
    c.st = 'stale'
    if (c.c0 === h.content) {
      if (k === 'ok') x.pass = either('aba')
      if (k === 'fail') { failed(x); x.fails = [x.fails[0], x.fails[1] + 1]; halt(h, maxR) }
    }
    return
  }
  if (k === 'ok') { c.st = 'ok'; x.pass = c.via === 'legacy' ? either('legacy') : true; x.fails = c.via === 'legacy' ? [0, x.fails[1]] : [0, 0]; x.passC = c.via === 'legacy' ? null : h.content }
  else if (k === 'fail') { c.st = 'fail'; failed(x); x.fails = [x.fails[0] + 1, x.fails[1] + 1]; halt(h, maxR) }
  else if (k === 'int') { c.st = 'int'; x.pass = c.prevPass === false ? false : either('q4') } // N5, Q4
}
function resultAnon(h: Ghost, g: Gate, k: Kind, again: boolean) {
  const x = h.gates[g]!
  // a second delivery of an anonymous result is not a new result: it closes no run started since (N3); a result with an
  // unknown outcome (background, no exit code) leaves the run open (N4)
  const c = !again && k !== 'bg' && k !== 'nox' && x.cur?.via === 'anon' && x.cur.st === 'open' ? x.cur : null
  if (c) c.st = 'anonres'
  if (x.anon > 0 && !again) x.anon--
  // N2: an anonymous success never passes; it may leave a green gate unconfirmed (README). N5, Q4: an interrupt may keep
  // a green gate, also the interrupt of the open id-less run when that run started on a green gate and the tree is the
  // content it started on.
  if (k === 'ok' && x.pass === true) x.pass = either('unattributed')
  if (k === 'int' && x.pass === true) x.pass = either('q4')
  if (k === 'int' && c && c.prevPass !== false && c.c0 === h.content) x.pass = either('q4')
  // Q3, N4 (W09): an anonymous failure or unknown result makes the gate unconfirmed, without a count, also when it
  // is delivered again
  if (k === 'fail' || k === 'nox' || k === 'bg') { x.pass = false; x.passC = null }
}

/** `split`, `world`: the event is taken apart at its outermost split of that rule (see `apply`); a split met deeper is
 *  joined. */
export type Ctx = {maxR: number; again?: boolean; id?: string | null; split?: EitherRule; world?: 'a' | 'b'}
const inner = (ctx: Ctx): Ctx => ({...ctx, split: undefined, world: undefined})
/** World a, world b, or both joined: a split of `rule` takes the world of this step when the event is taken apart at it. */
function pickOrJoin(ctx: Ctx, rule: EitherRule, a: () => Ghost, b: () => Ghost): Ghost {
  const w = ctx.split === rule ? ctx.world : undefined
  return w === 'a' ? a() : w === 'b' ? b() : both(rule, a(), b())
}
/** The outermost split of an event: its rule, and the run whose state after the event tells the worlds apart (world a:
 *  the result is taken, the run is closed; world b: it is not, the run stays open, or for `maybe` it had its result). */
function splitOf(h: Ghost, e: Ev, ctx: Ctx): {rule: EitherRule; g: Gate; id: string | null} | null {
  if (e.t !== 'RES' && e.t !== 'CRASH') return null
  const g = e.g!, x = h.gates[g]!
  if (h.halted === true) return {rule: 'halted-result', g, id: x.cur?.id ?? null}
  if (e.t === 'CRASH') return {rule: 'crash', g, id: x.cur!.id}
  if (e.ref === 'cur' && x.cur?.st === 'maybe') return {rule: 'maybe', g, id: x.cur.id}
  if (e.ref === 'xid' && !ctx.again) { const o = other(g), y = h.gates[o]!; if (y.cur && y.cur.st === 'open') return {rule: 'xid', g: o, id: y.cur.id} }
  return null
}
/** The two worlds joined, kept beside the join for the harness, which takes the world the saved state shows. */
function split(rule: EitherRule, g: Gate, id: string | null, a: Ghost, b: Ghost): Ghost {
  delete a.worlds; delete b.worlds
  const j = both(rule, a, b)
  j.worlds = {rule, g, id, a, b}
  return j
}
/** One event on the ghost. `ctx.id`: the tool_use_id the harness sent for PRE_ID. An event with a split (a crash, a
 *  result while halted, a result of a `maybe` run, a result with the other gate's id, an id-less payload delivered again
 *  after a reset) gives the join of its two worlds and the worlds themselves (`worlds`). */
export function apply(h0: Ghost, e: Ev, ctx: Ctx): Ghost {
  if (e.t === 'REDELIVER') {
    const l = h0.last!
    const ev: Ev = {t: 'RES', g: l.g, k: l.k, ref: refOf(h0, l)}
    // an id-less payload delivered again after a reset: a product that lost its fingerprints sees a first delivery (N2
    // names the reset of a damaged state as a loss of memory); after `reset` or `init --force` either may hold
    if (ev.ref === 'anon' && l.reset === 'broken') return apply(h0, ev, {...ctx, again: false, id: l.id})
    if (ev.ref === 'anon' && l.reset === 'maybe') return split('reset-seen', l.g, null, apply(h0, ev, {...ctx, again: false, id: l.id}), apply(h0, ev, {...ctx, again: true, id: l.id}))
    return apply(h0, ev, {...ctx, again: true, id: l.id})
  }
  const sp = ctx.split ? null : splitOf(h0, e, ctx)
  if (sp) return split(sp.rule, sp.g, sp.id, step(h0, e, {...ctx, split: sp.rule, world: 'a'}), step(h0, e, {...ctx, split: sp.rule, world: 'b'}))
  return step(h0, e, ctx)
}
function step(h0: Ghost, e: Ev, ctx: Ctx): Ghost {
  let h: Ghost
  if (h0.halted === true && (e.t === 'RES' || e.t === 'CRASH')) {
    // The session is halted. Kernel law L4.4 (src/kernel.ts:163): no action but RESUME changes the revisions of the gates'
    // passes, the failure counters or the tree revision. So a result passes nothing and counts nothing (r1i: r1h let
    // it pass in world a, 36 LIVE findings on Linux). The run it names may be closed by it (world a) or stay open (world b).
    const kept = () => {
      const t = clone(h0)
      sync(t, false)
      if (!ctx.again) t.last = lastOf(e, ctx)
      return t
    }
    h = pickOrJoin(ctx, 'halted-result', () => {
      const t = kept(), c = t.gates[e.g!]?.cur
      if (e.ref === 'cur' && c && (c.st === 'open' || c.st === 'maybe')) c.st = 'stale'
      return t
    }, kept)
  } else if (h0.halted === true && e.t === 'RUN') {
    // the harness applies a `stopbar run` only when its command ran, so its start was saved (N1): no world where the
    // session refused it; the tree syncs are not sure
    h = core(clone(h0), e, ctx, false)
  } else h = core(clone(h0), e, ctx, h0.halted !== true)
  // a gate that may be green is green for the content it has now (see passC)
  for (const g of gs(h)) { const x = h.gates[g]!; if (x.pass !== false && x.passC === null) x.passC = h.content }
  if (h.halted === 'either' && !gs(h).some((g) => h.gates[g]!.fails[1] >= ctx.maxR)) { h.halted = false; if (h.ps) { delete h.ps; sync(h, true) } }
  h.uncounted = uncountedOf(h)
  // the log stays one entry behind after a crash at the log write until `stopbar run` (applied only when its command
  // ran) or a reset; a hook does not bring it to the state (r1f, Linux and Windows)
  // (r1i: an interrupted or lost `stopbar run` saves no result and does not bring the log to the state)
  const rebase = (e.t === 'RUN' && (e.k === 'ok' || e.k === 'fail' || e.k === 'edit')) || e.t === 'RESET' || e.t === 'RESET_BROKEN' || e.t === 'INIT_FORCE'
  h.lb = e.t === 'CRASH' ? e.mode === 'log' || h0.lb : rebase ? false : h0.lb
  return h
}
const lastOf = (e: Ev, ctx: Ctx): Last => ({g: e.g!, k: e.k!, ref: e.ref!, id: ctx.id ?? null, adapter: e.k === 'nox' ? 'codex' : 'claude'})

/** The event as the contract defines it. `sure`: the hooks' tree syncs happen surely (not halted). */
function core(h: Ghost, e: Ev, ctx: Ctx, sure: boolean): Ghost {
  switch (e.t) {
    case 'PRE_ID': start(h, e.g!, 'id', ctx.id ?? null); sync(h, false); break
    case 'PRE_ANON': start(h, e.g!, 'anon', null); sync(h, false); break
    case 'RES': {
      const g = e.g!
      if (e.ref === 'cur') resultCur(h, g, e.k!, ctx)
      else if (e.ref === 'anon') resultAnon(h, g, e.k!, !!ctx.again)
      else if (e.ref === 'xid') {
        // N7: a result with an id concerns only the run of that id (the other gate's run). The contract does not say
        // whether a result whose command names another gate is a result of that run: taken by it (world a) or ignored
        // (world b). The command's own gate is not concerned (N7): unchanged.
        const o = other(g), y = h.gates[o]!
        if (y.cur && y.cur.st === 'open' && !ctx.again) {
          into(h, pickOrJoin(ctx, 'xid', () => { const t = clone(h); resultCur(t, o, e.k!, inner(ctx)); return t }, () => clone(h)))
        }
      }
      // sup: N7, a result of a replaced run changes nothing. foreign (an id no run of this state has): N2 no pass, N3 no
      // count; it may leave a green gate unconfirmed (README, as an anonymous result).
      else if (e.ref === 'foreign') { const x = h.gates[g]!; if (x.pass === true) x.pass = either('unattributed') }
      if (!ctx.again) h.last = lastOf(e, ctx)
      // the result is saved first (N1), then the PostToolUse synchronises the tree. A result that halts the session may
      // skip the sync (N1 orders them, it does not ask for the sync of a halted session); when it may halt (the counter
      // is an interval), the sync waits for the counter (`ps`: sure when the session is not halted)
      if (sure && h.halted === 'either') { sync(h, false); h.ps = true }
      else sync(h, sure && h.halted === false)
      break
    }
    case 'CRASH': {
      // N1: the result or a marker is saved before the log entry and the tree sync. World a: the result, counted as the
      // run's own (the run is closed); world b: a marker (the run stays open, nothing counted).
      const g = e.g!, c = h.gates[g]!.cur!
      into(h, pickOrJoin(ctx, 'crash', () => { const t = clone(h); resultCur(t, g, e.k!, inner(ctx)); return t }, () => clone(h)))
      h.last = {g, k: e.k!, ref: 'cur', id: c.id, adapter: 'claude'}
      sync(h, false) // the process may die before or after the sync
      break
    }
    case 'EDIT': edit(h, h.next++, true, sure); break
    case 'EDIT_RAW': edit(h, h.next++, false, sure); break
    case 'EDIT_BACK': edit(h, h.prev!, true, sure); break
    case 'RUN': {
      // stopbar run synchronises the tree, saves the start, runs the command and saves its result. `edit`: the command
      // changes the tree, which no hook counted before the result; `int`: the command is interrupted (N5); `lost`: the
      // process dies after the command, before its result is saved (the start is saved, N1; the result unknown, N4).
      const g = e.g!
      sync(h, sure)
      start(h, g, 'run', null)
      if (e.k === 'edit') edit(h, h.next++, false, sure)
      if (e.k !== 'lost') resultCur(h, g, e.k === 'fail' ? 'fail' : e.k === 'int' ? 'int' : 'ok', inner(ctx))
      sync(h, false) // N1: the result before the tree sync; the contract does not say that a run syncs after its result
      break
    }
    case 'EXHAUST': h.halted = true; sync(h, false); break
    case 'RESUME': h.halted = false; for (const g of gs(h)) h.gates[g]!.fails = [0, 0]; sync(h, false); break
    default: { // RESET, RESET_BROKEN, INIT_FORCE: a fresh kernel; every earlier run is a run before the reset (N2)
      for (const g of gs(h)) {
        const x = h.gates[g]!
        const old = [...(x.cur?.id ? [x.cur.id] : []), ...x.sups, ...x.pre]
        h.gates[g] = {...gate0(), pre: old.slice(0, 2)}
      }
      h.halted = false
      if (h.last) h.last = {...h.last, reset: e.t === 'RESET_BROKEN' || h.last.reset === 'broken' ? 'broken' : 'maybe'}
      sync(h, false)
    }
  }
  return h
}

/** What the id of the last result names now: the current run, a replaced one, one before a reset, or nothing. */
export function refOf(h: Ghost, l: Last): Ref {
  if (l.ref === 'anon') return 'anon'
  if (l.ref === 'xid') return 'xid'
  const x = h.gates[l.g]!
  if (l.id && x.cur?.id === l.id) return 'cur'
  if (l.id && x.sups.includes(l.id)) return 'sup'
  return 'foreign'
}

/** Refine the ghost with what the contract leaves open, from the saved kernel: the failure counters and halted.
 *  Returns the names of the checks that failed (the value is outside what the contract allows). */
export function refine(h: Ghost, k: {buildFails: number; testFails: number; halted: boolean}): string[] {
  const bad: string[] = []
  for (const g of gs(h)) {
    const x = h.gates[g]!, v = g === 'build' ? k.buildFails : k.testFails
    if (v < x.fails[0] || v > x.fails[1]) bad.push(`N3 ${g} failures ${v} not in [${x.fails[0]},${x.fails[1]}]`)
    else x.fails = [v, v]
  }
  if (h.halted !== 'either' && h.halted !== k.halted) bad.push(`HALT halted ${k.halted}, contract ${h.halted}`)
  else h.halted = k.halted
  return bad
}

/** The ghost as a canonical value: ids and content ids relative to the current state. */
export function ghostKey(h: Ghost): unknown {
  const content = (c: number) => (c === h.content ? 'C' : c === h.prev ? 'P' : 'O')
  const gates: Record<string, unknown> = {}
  for (const g of gs(h)) {
    const x = h.gates[g]!
    gates[g] = {pc: x.passC === null ? null : content(x.passC), cur: x.cur && {id: x.cur.id ? 1 : 0, via: x.cur.via, c0: content(x.cur.c0), ed: x.cur.edited, kn: x.cur.known, su: !!x.cur.su, st: x.cur.st, pp: x.cur.st === 'open' || x.cur.st === 'maybe' ? x.cur.prevPass : 0},
      sups: x.sups.length, pre: x.pre.length, pass: x.pass, fails: x.fails, anon: x.anon}
  }
  return {gates, prev: h.prev !== null, ct: [...new Set(h.cnts.map(content))].sort(), halted: h.halted, unc: h.uncounted, lb: h.lb,
    last: h.last && {g: h.last.g, k: h.last.k, ref: refOf(h, h.last), ad: h.last.adapter, rs: h.last.reset ?? null}}
}

/** Short text of the ghost for replay output. */
export function ghostText(h: Ghost): string {
  return gs(h).map((g) => {
    const x = h.gates[g]!
    return `${g}: pass=${x.pass} fails=${x.fails.join('..')} cur=${x.cur ? `${x.cur.via}/${x.cur.st}${x.cur.edited ? '/edited' : ''}${x.cur.su ? '/su' : ''}` : '-'} sups=${x.sups.length} pre=${x.pre.length} anon=${x.anon}`
  }).join('; ') + `; halted=${h.halted}${h.uncounted !== false ? `; uncounted=${h.uncounted}` : ''}`
}

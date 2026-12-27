/**
 * Zero-dependency deterministic Property-Based Testing (PBT) engine with shrinking
 * and stateful command-sequence shrinking (delta-debugging).
 *
 * Replay any failure deterministically with: PBT_SEED=<seed> node --test ...
 */

export function createRng(seed) {
  let state = (seed >>> 0) || 1
  return {
    next() {
      state = (state + 0x6d2b79f5) >>> 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 0x100000000
    },
    int(min, max) {
      return min + Math.floor(this.next() * (max - min + 1))
    },
    bool(p = 0.5) {
      return this.next() < p
    },
    pick(items) {
      return items[this.int(0, items.length - 1)]
    },
  }
}

function* shrinkInt(n, target = 0) {
  if (n === target) return
  yield target
  let step = Math.trunc((n - target) / 2)
  while (step !== 0) {
    yield n - step
    step = Math.trunc(step / 2)
  }
}

function* shrinkString(s) {
  if (!s.length) return
  yield ''
  if (s.length > 1) {
    yield s.slice(0, Math.floor(s.length / 2))
    yield s.slice(Math.floor(s.length / 2))
    yield s.slice(1)
    yield s.slice(0, -1)
  }
}

function* shrinkArray(arr, shrinkItem) {
  if (!arr.length) return
  yield []
  // Delta-debugging halves & single-element removals
  if (arr.length > 1) {
    const mid = Math.floor(arr.length / 2)
    yield arr.slice(0, mid)
    yield arr.slice(mid)
  }
  for (let i = 0; i < arr.length; i++) {
    yield [...arr.slice(0, i), ...arr.slice(i + 1)]
  }
  if (shrinkItem) {
    for (let i = 0; i < arr.length; i++) {
      for (const smaller of shrinkItem(arr[i])) {
        const copy = arr.slice()
        copy[i] = smaller
        yield copy
      }
    }
  }
}

export const gen = {
  constant: (value) => ({ sample: () => value, shrink: function* () {} }),
  bool: () => ({ sample: (rng) => rng.bool(), shrink: function* (v) { if (v) yield false } }),
  nat: (max = 50) => ({ sample: (rng) => rng.int(0, max), shrink: (n) => shrinkInt(n, 0) }),
  int: (min = -50, max = 50) => ({
    sample: (rng) => rng.int(min, max),
    shrink: (n) => shrinkInt(n, min <= 0 && max >= 0 ? 0 : min),
  }),
  bigInt: (min = 0n, max = 10_000n) => ({
    sample(rng) {
      const span = max - min + 1n
      const hi = BigInt(Math.floor(rng.next() * 0x100000000))
      const lo = BigInt(Math.floor(rng.next() * 0x100000000))
      return min + (((hi << 32n) | lo) % span)
    },
    shrink: function* (v) { if (v !== min) yield min },
  }),
  pick: (items) => ({
    sample: (rng) => rng.pick(items),
    shrink: function* (v) {
      const idx = items.indexOf(v)
      if (idx > 0) yield items[0]
    },
  }),
  oneOf: (...gens) => {
    // A union member's shrinker can require fields absent from other members.
    const objects = new WeakMap()
    const primitives = new Map()
    const origins = value => value !== null && typeof value === 'object' ? objects : primitives
    return {
      sample(rng) {
        const member = rng.pick(gens)
        const value = member.sample(rng)
        origins(value).set(value, member)
        return value
      },
      *shrink(value) {
        const member = origins(value).get(value)
        if (!member) return
        for (const smaller of member.shrink(value)) {
          origins(smaller).set(smaller, member)
          yield smaller
        }
      },
    }
  },
  string: (alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789_-/. ', maxLen = 24, minLen = 0) => ({
    sample(rng) {
      const len = rng.int(minLen, maxLen)
      let out = ''
      for (let i = 0; i < len; i++) out += alphabet[rng.int(0, alphabet.length - 1)]
      return out
    },
    shrink: (s) => (function* () {
      for (const cand of shrinkString(s)) if (cand.length >= minLen) yield cand
    })(),
  }),
  hex: (len) => ({
    sample(rng) {
      const chars = '0123456789abcdef'
      let out = ''
      for (let i = 0; i < len; i++) out += chars[rng.int(0, 15)]
      return out
    },
    shrink: function* () {},
  }),
  array: (itemGen, maxLen = 12, minLen = 0) => ({
    sample(rng) {
      const len = rng.int(minLen, maxLen)
      const out = []
      for (let i = 0; i < len; i++) out.push(itemGen.sample(rng))
      return out
    },
    shrink: (arr) => (function* () {
      for (const cand of shrinkArray(arr, itemGen.shrink)) if (cand.length >= minLen) yield cand
    })(),
  }),
  subset: (items) => ({
    sample: (rng) => items.filter(() => rng.bool()),
    shrink: (arr) => shrinkArray(arr),
  }),
  permutation: (items) => ({
    sample(rng) {
      const copy = items.slice()
      for (let i = copy.length - 1; i > 0; i--) {
        const j = rng.int(0, i)
        ;[copy[i], copy[j]] = [copy[j], copy[i]]
      }
      return copy
    },
    shrink: function* () {},
  }),
  record: (shape) => {
    const entries = Object.entries(shape)
    return {
      sample(rng) {
        const obj = {}
        for (const [k, g] of entries) obj[k] = g.sample(rng)
        return obj
      },
      shrink: function* (obj) {
        for (const [k, g] of entries) {
          for (const smaller of g.shrink(obj[k])) {
            yield { ...obj, [k]: smaller }
          }
        }
      },
    }
  },
  map: (baseGen, fn) => ({
    sample: (rng) => fn(baseGen.sample(rng)),
    shrink: function* () {},
  }),
}

function defaultSeed() {
  const env = process.env.PBT_SEED
  return env !== undefined && Number.isFinite(Number(env)) ? Number(env) : 0x51a5c0de
}

function formatValue(value) {
  try {
    return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v), 2)
  } catch {
    return String(value)
  }
}

/** Run a synchronous or async property across `runs` deterministic samples, shrinking on failure. */
export async function forAll(generator, predicate, { runs = 100, seed = defaultSeed(), maxShrinks = 200 } = {}) {
  const rng = createRng(seed)
  for (let i = 0; i < runs; i++) {
    const value = generator.sample(rng)
    let failure
    try {
      const res = await predicate(value, i)
      if (res === false) failure = new Error('Property returned false')
    } catch (error) {
      failure = error
    }
    if (failure) {
      let best = value
      let bestError = failure
      let steps = 0
      let improved = true
      while (improved && steps < maxShrinks) {
        improved = false
        for (const candidate of generator.shrink(best)) {
          if (++steps > maxShrinks) break
          try {
            const res = await predicate(candidate, i)
            if (res === false) { best = candidate; bestError = new Error('Property returned false'); improved = true; break }
          } catch (error) {
            best = candidate
            bestError = error
            improved = true
            break
          }
        }
      }
      const message = `Property failed on run #${i} (seed=${seed}, shrinks=${steps}):\n` +
        `Counterexample: ${formatValue(best)}\n` +
        `Error: ${bestError instanceof Error ? bestError.message : String(bestError)}`
      throw new Error(message, { cause: bestError })
    }
  }
}

/** Run stateful command sequences against a system under test + reference model, with trace shrinking. */
export async function forAllCommands(commandGen, runTrace, { runs = 50, maxCommands = 25, seed = defaultSeed() } = {}) {
  return forAll(gen.array(commandGen, maxCommands, 1), runTrace, { runs, seed, maxShrinks: 150 })
}

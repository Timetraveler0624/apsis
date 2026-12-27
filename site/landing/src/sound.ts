import { $, t, localized } from './ui'

// Opt-in, non-musical ambience. Two uncorrelated noise beds and several
// acoustic scales of impacts. Nothing is fetched or recorded.
interface Weather {
  context: AudioContext
  gain: GainNode
  droplets: AudioBuffer[]
}
let weather: Weather | undefined
let enabled = false
let pending = 0
let lastImpact = 0

/** Small resonant transients embedded in the noise floor give the rain
 * depth without introducing a repeating rhythm. */
function dropChannel(
  samples: Float32Array,
  rate: number,
  start: number,
  length: number,
  volume: number,
  hz: number,
) {
  const end = Math.min(samples.length, start + Math.floor(length * rate))
  let lp = 0,
    lp2 = 0
  const k = 1 - Math.exp((-Math.PI * 2 * hz) / rate)
  for (let i = start; i < end; i++) {
    const phase = (i - start) / rate
    lp += k * (Math.random() * 2 - 1 - lp)
    lp2 += k * 0.36 * (lp - lp2)
    const env = Math.min(1, phase * 970) * Math.exp((-phase * 6) / length)
    samples[i] += volume * env * (lp - lp2 + 0.042 * Math.sin(6.283 * hz * phase * (1 - 2.4 * phase)))
  }
}
function cloud(ctx: AudioContext, out: GainNode, length: number, near: boolean) {
  const sr = ctx.sampleRate
  const noise = ctx.createBuffer(2, Math.round(length * sr), sr)
  const a = noise.getChannelData(0),
    b = noise.getChannelData(1)
  if (near) {
    for (let i = 0; i < 1180; i++) {
      const x = Math.random()
      const pos = Math.floor(Math.random() * a.length)
      const volume = 0.052 + Math.random() ** 4 * 0.23
      const freq = 760 + Math.random() ** 2 * 4320
      const duration = 0.016 + 0.062 * Math.random()
      dropChannel(a, sr, pos, duration, volume * Math.sqrt(x), freq)
      dropChannel(b, sr, pos, duration, volume * Math.sqrt(1 - x), freq)
    }
  } else {
    // Broadband rainfall, filtered through the glass and room.
    for (let ch = 0; ch < 2; ch++) {
      const buffer = noise.getChannelData(ch)
      let low = 0,
        mid = 0,
        air = 0
      for (let i = 0; i < buffer.length; i++) {
        const white = Math.random() * 2 - 1
        low += 0.016 * (white - low)
        mid += 0.142 * (white - mid)
        air += 0.47 * (white - air)
        buffer[i] = low * 0.44 + mid * 0.081 + air * 0.051
      }
    }
  }
  const source = ctx.createBufferSource()
  source.buffer = noise
  source.loop = true
  const wind = ctx.createGain()
  wind.gain.value = near ? 0.84 : 0.93
  const drift = ctx.createOscillator()
  const depth = ctx.createGain()
  drift.frequency.value = near ? 0.086 : 0.048
  depth.gain.value = near ? 0.24 : 0.092
  drift.connect(depth).connect(wind.gain)
  drift.start()
  source.connect(wind).connect(out)
  source.start()
}
function synth(ctx: AudioContext): Weather {
  const out = ctx.createGain()
  out.gain.value = 0
  const high = ctx.createBiquadFilter()
  high.type = 'highpass'
  high.frequency.value = 74
  high.Q.value = 0.55
  out.connect(high).connect(ctx.destination)
  cloud(ctx, out, 4.82, false)
  cloud(ctx, out, 7.16, true)
  const droplets = Array.from({ length: 9 }, (_, i) => {
    const rate = ctx.sampleRate
    const d = ctx.createBuffer(1, Math.round(rate * 0.18), rate)
    dropChannel(d.getChannelData(0), rate, 0, 0.075 + 0.005 * i, 0.51, 880 + i * 274)
    dropChannel(d.getChannelData(0), rate, Math.round(rate * 0.009), 0.14, 0.29, 438 + i * 196)
    return d
  })
  return { context: ctx, gain: out, droplets }
}

export function tap(x: number, r: number) {
  if (!enabled || !weather || document.hidden) return
  const { context: ctx, gain, droplets } = weather
  if (ctx.currentTime - lastImpact < 0.071 || ctx.state !== 'running') return
  lastImpact = ctx.currentTime
  const src = ctx.createBufferSource()
  src.buffer = droplets[Math.floor(Math.random() * droplets.length)]
  src.playbackRate.value = 0.88 + Math.random() * 0.24
  const volume = ctx.createGain()
  volume.gain.value = r * (0.44 + 0.5 * Math.random())
  if (ctx.createStereoPanner) {
    const pan = ctx.createStereoPanner()
    pan.pan.value = (x - 0.5) * 1.46
    src.connect(volume).connect(pan).connect(gain)
  } else src.connect(volume).connect(gain)
  src.start()
}

function fade() {
  window.clearTimeout(pending)
  if (!weather) return
  const { context, gain } = weather
  const audible = enabled && !document.hidden
  gain.gain.cancelScheduledValues(context.currentTime)
  gain.gain.setTargetAtTime(audible ? 0.58 : 0, context.currentTime, audible ? 0.29 : 0.069)
  if (!audible)
    pending = window.setTimeout(() => {
      void context.suspend().catch(() => {})
    }, 450)
}

export function rainSound() {
  const button = $<HTMLButtonElement>('#sound')
  const Audio =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Audio) {
    button.hidden = true
    return
  }
  function label() {
    button.setAttribute('aria-pressed', String(enabled))
    button.title = enabled ? t('关闭雨声', 'Mute rain') : t('打开雨声', 'Listen to the rain')
    document.body.classList.toggle('listening', enabled)
  }
  localized(label)
  $('#silence').addEventListener('click', () => {
    if (enabled) button.click()
  })
  button.addEventListener('click', async () => {
    try {
      enabled = !enabled
      label()
      if (enabled) {
        if (!weather) {
          const audio = new Audio({ latencyHint: 'playback' })
          const start = audio.resume()
          weather = synth(audio)
          await start
        } else await weather.context.resume()
      }
      fade()
    } catch {
      enabled = false
      label()
      button.title = t('此浏览器无法播放雨声', 'Audio is unavailable in this browser')
    }
  })
  document.addEventListener('visibilitychange', async () => {
    if (enabled && weather && !document.hidden) {
      try {
        await weather.context.resume()
      } catch {
        enabled = false
        label()
      }
    }
    fade()
  })
  window.addEventListener('pagehide', () => {
    if (weather) void weather.context.suspend().catch(() => {})
  })
}

// Original alert sounds synthesized with Web Audio (docs/adr/0006):
// nothing is copied or sampled from Yahoo! Messenger or any other app.
import { getAudioContext } from "../nudge/effects"

interface Note {
  /** Pitch in Hz. */
  freq: number
  /** Start, in seconds after the sound begins. */
  at: number
  /** Length in seconds. */
  dur: number
}

/**
 * Ensures the shared AudioContext is running before reading `ctx.currentTime`
 * and scheduling oscillators, so startup sounds are never clipped while waking.
 */
function withRunningAudio(schedule: (ctx: AudioContext) => void): void {
  try {
    const ctx = getAudioContext()
    if (!ctx) return
    if (ctx.state === "running") {
      schedule(ctx)
      return
    }
    void ctx
      .resume()
      .then(() => {
        if (ctx.state === "running") schedule(ctx)
      })
      .catch(() => undefined)
  } catch {
    // Sound is a nicety; never let it break the app.
  }
}

function playNotes(notes: readonly Note[], type: OscillatorType, peak: number): void {
  withRunningAudio((ctx) => {
    const t0 = ctx.currentTime + 0.015
    for (const n of notes) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = type
      osc.frequency.setValueAtTime(n.freq, t0 + n.at)
      // Quick attack, smooth release, so there are no clicks.
      gain.gain.setValueAtTime(0.0001, t0 + n.at)
      gain.gain.linearRampToValueAtTime(peak, t0 + n.at + 0.015)
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + n.at + n.dur)
      osc.connect(gain).connect(ctx.destination)
      osc.start(t0 + n.at)
      osc.stop(t0 + n.at + n.dur + 0.02)
    }
  })
}

/** A message arrived: two quick rising notes (Req 16.1, 16.2). */
export function playMessageSound(): void {
  playNotes(
    [
      { freq: 880, at: 0, dur: 0.09 },
      { freq: 1175, at: 0.1, dur: 0.14 },
    ],
    "triangle",
    0.18,
  )
}

/** A friend came online: a soft three-note chime (Req 16.4). */
export function playOnlineSound(): void {
  playNotes(
    [
      { freq: 523.25, at: 0, dur: 0.12 },
      { freq: 659.25, at: 0.11, dur: 0.12 },
      { freq: 783.99, at: 0.22, dur: 0.22 },
    ],
    "sine",
    0.16,
  )
}

/**
 * Signed in: an original 2000s messenger yodel-chime fanfare (~0.95 s, ADR 0006).
 *
 * Combines a three-syllable vocal-formant yodel leap (warm "ah" chest note ->
 * upward falsetto "oo" yodel flip -> vibrato fifth/octave settle) with a bright
 * D-major bell arpeggio underneath.
 */
export function playSignInSound(): void {
  withRunningAudio((ctx) => {
    const t0 = ctx.currentTime + 0.02

    // 1. Vocal-formant yodel lead: D4 ("Baa-") -> A4->D5 yodel flip ("-hoo-") -> A4/D5 ("-oo!")
    const lead = ctx.createOscillator()
    lead.type = "sawtooth"
    // Syllable 1: warm D4 chest note
    lead.frequency.setValueAtTime(293.66, t0)
    lead.frequency.linearRampToValueAtTime(300.0, t0 + 0.2)
    // Syllable 2: classic falsetto yodel leap up to D5
    lead.frequency.setValueAtTime(440.0, t0 + 0.22)
    lead.frequency.exponentialRampToValueAtTime(587.33, t0 + 0.28)
    lead.frequency.setValueAtTime(587.33, t0 + 0.44)
    // Syllable 3: cheerful resolve on A4 -> B4 -> A4 with gentle vibrato
    lead.frequency.exponentialRampToValueAtTime(440.0, t0 + 0.49)

    // Subtle vibrato on the held resolve
    const vib = ctx.createOscillator()
    const vibDepth = ctx.createGain()
    vib.type = "sine"
    vib.frequency.setValueAtTime(5.8, t0 + 0.48)
    vibDepth.gain.setValueAtTime(0, t0)
    vibDepth.gain.setValueAtTime(0, t0 + 0.48)
    vibDepth.gain.linearRampToValueAtTime(6.5, t0 + 0.58)
    vibDepth.gain.linearRampToValueAtTime(0, t0 + 0.92)
    vib.connect(vibDepth).connect(lead.frequency)

    // Two parallel bandpass vowel formants morphing "ah" (730/1150 Hz) -> "oo" (360/880 Hz)
    const f1 = ctx.createBiquadFilter()
    f1.type = "bandpass"
    f1.Q.setValueAtTime(4.5, t0)
    f1.frequency.setValueAtTime(730, t0)
    f1.frequency.exponentialRampToValueAtTime(360, t0 + 0.28)
    f1.frequency.setValueAtTime(360, t0 + 0.45)
    f1.frequency.exponentialRampToValueAtTime(520, t0 + 0.55)

    const f2 = ctx.createBiquadFilter()
    f2.type = "bandpass"
    f2.Q.setValueAtTime(5.5, t0)
    f2.frequency.setValueAtTime(1150, t0)
    f2.frequency.exponentialRampToValueAtTime(880, t0 + 0.28)
    f2.frequency.setValueAtTime(880, t0 + 0.45)
    f2.frequency.exponentialRampToValueAtTime(1050, t0 + 0.55)

    // 3-syllable amplitude contour so each yodel syllable articulates distinctly
    const vocalEnv = ctx.createGain()
    vocalEnv.gain.setValueAtTime(0.0001, t0)
    vocalEnv.gain.linearRampToValueAtTime(0.2, t0 + 0.025)
    vocalEnv.gain.setValueAtTime(0.18, t0 + 0.18)
    vocalEnv.gain.linearRampToValueAtTime(0.04, t0 + 0.215) // syllable dip
    vocalEnv.gain.linearRampToValueAtTime(0.24, t0 + 0.26) // falsetto peak!
    vocalEnv.gain.setValueAtTime(0.21, t0 + 0.41)
    vocalEnv.gain.linearRampToValueAtTime(0.05, t0 + 0.445) // syllable dip
    vocalEnv.gain.linearRampToValueAtTime(0.19, t0 + 0.49)
    vocalEnv.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.94)

    lead.connect(f1).connect(vocalEnv)
    lead.connect(f2).connect(vocalEnv)
    vocalEnv.connect(ctx.destination)

    lead.start(t0)
    vib.start(t0)
    lead.stop(t0 + 0.96)
    vib.stop(t0 + 0.96)

    // 2. Sparkling bell arpeggio (D5 -> F#5 -> A5 -> D6) for classic 2000s desktop warmth
    const chimes: readonly Note[] = [
      { freq: 587.33, at: 0.0, dur: 0.28 },
      { freq: 739.99, at: 0.11, dur: 0.28 },
      { freq: 880.0, at: 0.23, dur: 0.34 },
      { freq: 1174.66, at: 0.46, dur: 0.48 },
    ]
    for (const c of chimes) {
      const bell = ctx.createOscillator()
      const bellGain = ctx.createGain()
      bell.type = "triangle"
      bell.frequency.setValueAtTime(c.freq, t0 + c.at)
      bellGain.gain.setValueAtTime(0.0001, t0 + c.at)
      bellGain.gain.linearRampToValueAtTime(0.09, t0 + c.at + 0.012)
      bellGain.gain.exponentialRampToValueAtTime(0.0001, t0 + c.at + c.dur)
      bell.connect(bellGain).connect(ctx.destination)
      bell.start(t0 + c.at)
      bell.stop(t0 + c.at + c.dur + 0.02)
    }
  })
}

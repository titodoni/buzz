"use client"

import { useEffect, useState, type ReactNode } from "react"

import { WindowFrame } from "@/components/WindowFrame"
import { FormatBar } from "@/components/chat/FormatBar"
import { loadSignInOptions, saveSignInOptions } from "@/components/auth/remember"
import { DEFAULT_SIGN_IN_OPTIONS, type SignInOptions } from "@/lib/auth/options"
import { useChatView } from "@/lib/chat/useChatView"
import { formatToStyle } from "@/lib/chat/format"
import { unignoreUser, useIgnoreList } from "@/lib/friends/ignore"
import { useBuddyView } from "@/lib/friends/useBuddyView"
import { usePrefs } from "@/lib/prefs/usePrefs"
import { playMessageSound, playOnlineSound, playSignInSound } from "@/lib/alerts/sounds"
import { playNudgeSound } from "@/lib/nudge/effects"
import { APP_VERSION } from "@/lib/app/version"
import { FEEDBACK_KINDS, FEEDBACK_MAX, sendFeedback, type FeedbackKind } from "@/lib/feedback/feedback"
import { getAutostartEnabled, isAutostartSupported, setAutostartEnabled } from "@/lib/tauri/autostart"
import { checkForUpdate, type UpdateCheck } from "@/lib/updates/updates"

const CATEGORIES = ["General", "Alerts and Sounds", "Messages", "Buzz!", "Ignore List", "Updates", "Feedback"] as const
type Category = (typeof CATEGORIES)[number]

function Check(props: {
  label: string
  checked: boolean
  disabled?: boolean
  onChange: (on: boolean) => void
  onPreview?: () => void
}) {
  return (
    <div className="flex items-center justify-between gap-2 py-1">
      <label className="flex items-center gap-2" style={props.disabled ? { opacity: 0.6 } : undefined}>
        <input
          type="checkbox"
          checked={props.checked}
          disabled={props.disabled}
          onChange={(e) => props.onChange(e.target.checked)}
        />
        {props.label}
      </label>
      {props.onPreview ? (
        <button
          type="button"
          className="ym-button shrink-0 text-xs"
          style={{ padding: "1px 8px" }}
          aria-label={`Preview ${props.label}`}
          onClick={props.onPreview}
        >
          Preview
        </button>
      ) : null}
    </div>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col">
      <h2 className="m-0 mb-1 text-sm font-bold">{title}</h2>
      {children}
    </section>
  )
}

function UpdatesPanel() {
  const [state, setState] = useState<UpdateCheck | "checking" | "idle">("idle")
  const [progress, setProgress] = useState<number | null>(null)
  const [installing, setInstalling] = useState(false)
  const check = async () => {
    setState("checking")
    setState(await checkForUpdate())
  }
  const install = async (u: Extract<UpdateCheck, { kind: "available" }>) => {
    setInstalling(true)
    setProgress(0)
    try {
      await u.install(setProgress)
    } catch {
      setInstalling(false)
      setState({ kind: "error", message: "The update didn't install. Please try again." })
    }
  }
  return (
    <Section title="Updates">
      <p className="m-0 mb-2 text-xs">Buzz {APP_VERSION}</p>
      <div>
        <button type="button" className="ym-button" disabled={state === "checking" || installing} onClick={check}>
          {state === "checking" ? "Checking..." : "Check for Updates"}
        </button>
      </div>
      {typeof state === "object" && state.kind === "current" ? (
        <p role="status" className="m-0 mt-2 text-xs">You&apos;re up to date.</p>
      ) : null}
      {typeof state === "object" && state.kind === "unavailable" ? (
        <p role="status" className="m-0 mt-2 text-xs">Updates work in the Buzz desktop app.</p>
      ) : null}
      {typeof state === "object" && state.kind === "error" ? (
        <p role="alert" className="m-0 mt-2 text-xs">{state.message}</p>
      ) : null}
      {typeof state === "object" && state.kind === "available" ? (
        <div className="mt-2 text-xs">
          <p role="status" className="m-0 font-bold">Buzz {state.version} is ready.</p>
          <p className="m-0 mt-1 mb-1 font-bold">What&apos;s new</p>
          <p className="m-0 mb-2 whitespace-pre-wrap">{state.notes}</p>
          <button type="button" className="ym-button" disabled={installing} onClick={() => install(state)}>
            {installing
              ? typeof progress === "number"
                ? `Downloading ${progress}%`
                : "Downloading..."
              : "Update and Restart"}
          </button>
        </div>
      ) : null}
    </Section>
  )
}

function FeedbackPanel() {
  const [kind, setKind] = useState<FeedbackKind>("idea")
  const [text, setText] = useState("")
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const submit = async () => {
    setBusy(true)
    const res = await sendFeedback(kind, text)
    setBusy(false)
    if (res.ok) {
      setText("")
      setNote("Thanks! Your feedback was sent.")
    } else setNote(res.message)
  }
  return (
    <Section title="Feedback">
      <p className="m-0 mb-1 text-xs">Tell us what to fix or add. We read every message.</p>
      <select
        aria-label="Kind of feedback"
        className="mb-1"
        value={kind}
        onChange={(e) => setKind(e.target.value as FeedbackKind)}
      >
        {FEEDBACK_KINDS.map((k) => (
          <option key={k.value} value={k.value}>{k.label}</option>
        ))}
      </select>
      <textarea
        aria-label="Your feedback"
        rows={6}
        maxLength={FEEDBACK_MAX}
        value={text}
        onChange={(e) => setText(e.target.value)}
        className="w-full rounded border p-1"
      />
      <p className="m-0 mt-1 text-xs">
        Sent with your Buzz version and system name ({APP_VERSION}). Not your messages or friends.
      </p>
      <div className="mt-1">
        <button type="button" className="ym-button" disabled={busy || text.trim().length === 0} onClick={submit}>
          {busy ? "Sending..." : "Send Feedback"}
        </button>
      </div>
      {note ? <p role="status" className="m-0 mt-2 text-xs">{note}</p> : null}
    </Section>
  )
}

/**
 * The Preferences window (Req 19). Every switch saves on this device at once
 * and reaches the other open windows through the `storage` event; the Ignore
 * List belongs to the account (Req 19.8).
 */
export function PreferencesWindow({ me }: { me: string }) {
  const [category, setCategory] = useState<Category>("General")
  const { prefs, update } = usePrefs()
  const { view: buddyView, setShowOffline } = useBuddyView()
  const { view: chatView, update: updateChatView } = useChatView()
  const { ignored, reload: reloadIgnore } = useIgnoreList(me)
  const [note, setNote] = useState<string | null>(null)
  const [signIn, setSignIn] = useState<SignInOptions>(DEFAULT_SIGN_IN_OPTIONS)
  const [autostartSupported, setAutostartSupported] = useState(false)
  const [autostartOn, setAutostartOn] = useState(false)
  const [autostartBusy, setAutostartBusy] = useState(false)
  useEffect(() => {
    // Read after mount: localStorage and Tauri internals don't exist during the static prerender.
    let active = true
    queueMicrotask(() => {
      if (!active) return
      setSignIn(loadSignInOptions())
      const supported = isAutostartSupported()
      setAutostartSupported(supported)
      if (supported) {
        void getAutostartEnabled().then((enabled) => {
          if (active) setAutostartOn(enabled)
        })
      }
    })
    return () => {
      active = false
    }
  }, [])
  const toggleAutostart = async (on: boolean) => {
    setAutostartBusy(true)
    setNote(null)
    const ok = await setAutostartEnabled(on)
    setAutostartBusy(false)
    if (ok) {
      setAutostartOn(on)
    } else {
      setNote("Couldn't change your login startup setting. Please try again.")
    }
  }
  const changeSignIn = (change: Partial<SignInOptions>) => {
    const next = { ...signIn, ...change }
    setSignIn(next)
    saveSignInOptions(next)
  }
  const soundsOff = !prefs.alerts.allSounds

  return (
    <WindowFrame title="Buzz Preferences">
      <div className="flex h-full min-h-0 gap-2 p-2 text-sm">
        <nav aria-label="Categories" className="flex shrink-0 flex-col gap-1" style={{ width: 128 }}>
          {CATEGORIES.map((c) => (
            <button
              key={c}
              type="button"
              className="ym-row px-2 py-1 text-left"
              aria-current={c === category ? "page" : undefined}
              style={c === category ? { fontWeight: 700, background: "var(--ym-select, #dcd0f0)" } : undefined}
              onClick={() => {
                setCategory(c)
                setNote(null)
              }}
            >
              {c}
            </button>
          ))}
        </nav>
        <div className="min-w-0 flex-1 overflow-auto">
          {category === "General" ? (
            <Section title="General">
              {autostartSupported ? (
                <Check
                  label="Start Buzz when I log in to my computer"
                  checked={autostartOn}
                  disabled={autostartBusy}
                  onChange={(on) => void toggleAutostart(on)}
                />
              ) : null}
              <Check
                label="Sign in automatically"
                checked={signIn.autoSignIn}
                onChange={(on) => changeSignIn({ autoSignIn: on })}
              />
              <Check
                label="Sign in as invisible to everyone"
                checked={signIn.signInInvisible}
                onChange={(on) => changeSignIn({ signInInvisible: on })}
              />
              <Check label="Show Offline Contacts" checked={buddyView.showOffline} onChange={setShowOffline} />
            </Section>
          ) : null}
          {category === "Alerts and Sounds" ? (
            <Section title="Alerts and Sounds">
              <Check label="Play sounds" checked={prefs.alerts.allSounds} onChange={(on) => update({ alerts: { allSounds: on } })} />
              <div className="pl-4">
                <Check
                  label="Sound when signing in"
                  checked={prefs.alerts.signInSound}
                  disabled={soundsOff}
                  onChange={(on) => update({ alerts: { signInSound: on } })}
                  onPreview={playSignInSound}
                />
                <Check
                  label="Sound when a message arrives"
                  checked={prefs.alerts.messageSound}
                  disabled={soundsOff}
                  onChange={(on) => update({ alerts: { messageSound: on } })}
                  onPreview={playMessageSound}
                />
                <Check
                  label="Sound when a friend comes online"
                  checked={prefs.alerts.onlineSound}
                  disabled={soundsOff}
                  onChange={(on) => update({ alerts: { onlineSound: on } })}
                  onPreview={playOnlineSound}
                />
              </div>
              <Check
                label="Show a notice when a friend comes online"
                checked={prefs.alerts.onlineToast}
                onChange={(on) => update({ alerts: { onlineToast: on } })}
              />
              <p className="m-0 mt-1 text-xs" style={{ color: "var(--text-muted)" }}>
                While you are Busy, sounds and online notices stay quiet so you can focus.
              </p>
            </Section>
          ) : null}
          {category === "Messages" ? (
            <Section title="Messages">
              <p className="m-0 mb-1 text-xs">Your messages are sent in this font:</p>
              <FormatBar format={chatView.myFormat} onChange={(f) => updateChatView({ myFormat: f })} />
              <p className="m-0 my-2 rounded border px-2 py-1" style={formatToStyle(chatView.myFormat)}>
                Hey, are you there? :)
              </p>
              <Check
                label="Show Timestamps"
                checked={chatView.showTimestamps}
                onChange={(on) => updateChatView({ showTimestamps: on })}
              />
              <Check
                label="Show my friends' fonts"
                checked={chatView.showFriendsFonts}
                onChange={(on) => updateChatView({ showFriendsFonts: on })}
              />
            </Section>
          ) : null}
          {category === "Buzz!" ? (
            <Section title="Buzz!">
              <Check label="Allow Buzz!" checked={prefs.buzz.allow} onChange={(on) => update({ buzz: { allow: on } })} />
              <div className="pl-4">
                <Check
                  label="Play the Buzz! sound"
                  checked={prefs.buzz.sound}
                  disabled={!prefs.buzz.allow || soundsOff}
                  onChange={(on) => update({ buzz: { sound: on } })}
                  onPreview={playNudgeSound}
                />
                <Check
                  label="Shake the window for a Buzz!"
                  checked={prefs.buzz.shake}
                  disabled={!prefs.buzz.allow}
                  onChange={(on) => update({ buzz: { shake: on } })}
                />
              </div>
              {!prefs.buzz.allow ? (
                <p className="m-0 mt-1 text-xs">Friends can still Buzz you, but you won&apos;t see or hear it.</p>
              ) : null}
            </Section>
          ) : null}
          {category === "Ignore List" ? (
            <Section title="Ignore List">
              <p className="m-0 text-xs">People here can&apos;t message you, Buzz you, or send you friend requests.</p>
              {ignored.length === 0 ? <p className="m-0 mt-1 text-xs">You&apos;re not ignoring anyone.</p> : null}
              <ul className="m-0 mt-1 list-none p-0">
                {ignored.map((p) => (
                  <li key={p.id} className="ym-row flex items-center gap-1 px-1 py-1">
                    <span className="min-w-0 flex-1 truncate">{p.displayName}</span>
                    <button
                      type="button"
                      className="ym-button"
                      onClick={async () => {
                        const res = await unignoreUser(me, p.id)
                        setNote(res.ok ? `You're no longer ignoring ${p.displayName}.` : res.message)
                        reloadIgnore()
                      }}
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}
          {category === "Updates" ? <UpdatesPanel /> : null}
          {category === "Feedback" ? <FeedbackPanel /> : null}
          {note ? (
            <p role="status" className="m-0 mt-2 text-xs">
              {note}
            </p>
          ) : null}
        </div>
      </div>
    </WindowFrame>
  )
}

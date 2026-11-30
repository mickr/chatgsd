import { useId, useState, type FormEvent, type InputHTMLAttributes } from "react";
import { useAgent } from "../../context/AgentContext";
import { EngineRoomIcon, SpinnerIcon } from "../icons";

const DEFAULT_SERVER = "https://engineroom.sh";
const CODE_LENGTH = 6;
const SECONDS_PER_MINUTE = 60;

type Mode = "sign_in" | "create";
/** Where the form is: a mode's fields, or waiting on the emailed code. */
type Stage =
  | { kind: Mode }
  | { kind: "verify"; email: string; expiresInSeconds: number; serverUrl: string | null };

const INPUT_CLASS =
  "block w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs text-text placeholder:text-text-muted/60 focus:outline-none focus:border-accent disabled:opacity-60";

function Field({ label, ...input }: { label: string } & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-xs font-medium">{label}</label>
      <input id={id} className={INPUT_CLASS} {...input} />
    </div>
  );
}

function Submit({ busy, busyLabel, label, disabled = false }: { busy: boolean; busyLabel: string; label: string; disabled?: boolean }) {
  return (
    <button type="submit" className="agent-panel-chatgpt" disabled={busy || disabled}>
      {busy ? <SpinnerIcon className="w-4 h-4 animate-spin" /> : <EngineRoomIcon className="w-4 h-4" />}
      {busy ? busyLabel : label}
    </button>
  );
}

/** Engine Room sign-in, and account creation confirmed by an emailed code. */
export function EngineRoomSignIn() {
  const agent = useAgent();
  const busy = agent.engineRoomBusy;
  const [stage, setStage] = useState<Stage>({ kind: "sign_in" });
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [customServer, setCustomServer] = useState(false);
  const [serverUrl, setServerUrl] = useState(agent.engineRoomStatus?.serverUrl ?? DEFAULT_SERVER);
  const [code, setCode] = useState("");
  const server = customServer ? serverUrl.trim() || null : null;

  const signIn = async (event: FormEvent) => {
    event.preventDefault();
    if (await agent.signInEngineRoom(email.trim(), password, server)) setPassword("");
  };
  const startSignUp = async (event: FormEvent) => {
    event.preventDefault();
    const challenge = await agent.startEngineRoomSignUp(name.trim(), email.trim(), password, inviteCode.trim() || null, server);
    if (!challenge) return;
    setPassword("");
    setCode("");
    setStage({ kind: "verify", email: challenge.email, expiresInSeconds: challenge.expiresInSeconds, serverUrl: server });
  };
  const verify = async (event: FormEvent) => {
    event.preventDefault();
    if (stage.kind !== "verify") return;
    if (await agent.verifyEngineRoomSignUp(stage.email, code, stage.serverUrl)) setCode("");
  };

  const error = agent.engineRoomError && (
    <p role="alert" className="text-xs text-red-500">{agent.engineRoomError}</p>
  );

  if (stage.kind === "verify") {
    const minutes = Math.max(1, Math.round(stage.expiresInSeconds / SECONDS_PER_MINUTE));
    return (
      <form onSubmit={verify} className="space-y-2.5" aria-label="Verify your Engine Room account">
        <p className="text-xs text-text-muted leading-relaxed">
          We sent a {CODE_LENGTH}-digit code to <span className="text-text">{stage.email}</span>. It works for{" "}
          {minutes} {minutes === 1 ? "minute" : "minutes"}.
        </p>
        <Field
          label="Verification code"
          value={code}
          disabled={busy}
          required
          autoFocus
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={CODE_LENGTH}
          placeholder="123456"
          className={`${INPUT_CLASS} font-mono tracking-[0.3em]`}
          onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, CODE_LENGTH))}
        />
        {error}
        <Submit busy={busy} busyLabel="Verifying…" label="Verify and sign in" disabled={code.length !== CODE_LENGTH} />
        <button
          type="button"
          className="text-xs text-text-muted hover:text-text"
          disabled={busy}
          onClick={() => setStage({ kind: "create" })}
        >
          Back
        </button>
      </form>
    );
  }

  const creating = stage.kind === "create";
  return (
    <form onSubmit={creating ? startSignUp : signIn} className="space-y-2.5">
      <div className="grid grid-cols-2 gap-0.5 rounded-md bg-bg-muted p-0.5" role="group" aria-label="Engine Room account">
        {([["sign_in", "Sign in"], ["create", "Create account"]] as const).map(([mode, label]) => (
          <button
            key={mode}
            type="button"
            aria-pressed={stage.kind === mode}
            disabled={busy}
            onClick={() => setStage({ kind: mode })}
            className={`h-6 rounded-[5px] text-xs font-medium transition-colors ${
              stage.kind === mode ? "bg-bg text-text shadow-sm" : "text-text-muted hover:text-text"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      {creating && (
        <Field label="Name" value={name} disabled={busy} required autoComplete="name"
          onChange={(event) => setName(event.target.value)} />
      )}
      <Field label="Email" type="email" value={email} disabled={busy} required autoComplete="email"
        spellCheck={false} onChange={(event) => setEmail(event.target.value)} />
      <Field label="Password" type="password" value={password} disabled={busy} required
        autoComplete={creating ? "new-password" : "current-password"} onChange={(event) => setPassword(event.target.value)} />
      {creating && (
        <Field label="Invite code (optional)" value={inviteCode} disabled={busy} autoComplete="off"
          spellCheck={false} onChange={(event) => setInviteCode(event.target.value)} />
      )}
      <button
        type="button"
        aria-expanded={customServer}
        className="text-xs text-text-muted hover:text-text"
        onClick={() => setCustomServer((open) => !open)}
      >
        {customServer ? "Use the default server" : "Custom server"}
      </button>
      {customServer && (
        <Field label="Server" type="url" value={serverUrl} disabled={busy} autoComplete="url" spellCheck={false}
          placeholder={DEFAULT_SERVER} onChange={(event) => setServerUrl(event.target.value)} />
      )}
      {error}
      {creating ? (
        <Submit busy={busy} busyLabel="Sending code…" label="Send verification code" />
      ) : (
        <Submit busy={busy} busyLabel="Signing in…" label="Sign in to Engine Room" />
      )}
    </form>
  );
}

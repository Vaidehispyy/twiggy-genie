"use client";

import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { AllergenPicker } from "@/components/AllergenPicker";
import { BrandMark } from "@/components/BrandMark";
import { BudgetField, budgetValidationError } from "@/components/BudgetField";
import {
  ApiError,
  DIET_LABELS,
  DIET_OPTIONS,
  SUPPORTED_CITIES,
  apiRequest,
  type Diet,
  type HealthResponse,
  type ServiceAvailability,
  type UserProfile,
} from "@/lib/api";

interface AuthViewProps {
  health: HealthResponse | null;
  healthState: ServiceAvailability;
  checkingHealth: boolean;
  onRetryHealth: () => void;
  onAuthenticated: (token: string, user: UserProfile) => void;
}

type AuthMode = "login" | "signup";
function unavailableMessage(mode: AuthMode) {
  return `${mode === "signup" ? "Account creation" : "Sign-in"} is temporarily unavailable. Try again.`;
}

type FieldErrors = Partial<Record<"email" | "password" | "budget", string>>;

const IS_LOCAL_DEV = process.env.NODE_ENV !== "production";

function getAvailabilityNotice(
  mode: AuthMode,
  healthState: ServiceAvailability,
  health: HealthResponse | null,
): string | null {
  if (healthState === "ready") return null;

  if (healthState === "checking") {
    return "Checking service availability...";
  }

  if (!IS_LOCAL_DEV) {
    return unavailableMessage(mode);
  }

  if (healthState === "unreachable") {
    return `${unavailableMessage(mode)} Local dev: backend is unreachable on port 4000. Run \`npm run dev:server\` and retry.`;
  }

  switch (health?.database.reason) {
    case "not_configured":
      return "Local dev: DATABASE_URL is not set in repo-root .env. Copy .env.example to .env, add DATABASE_URL, run `npm run db:migrate`, and restart `npm run dev`.";
    case "migrations_pending":
      return "Local dev: database is connected, but auth tables are missing. Run `npm run db:migrate` and retry.";
    case "unreachable":
      return "Local dev: PostgreSQL could not be reached. Start your database or verify DATABASE_URL in repo-root .env, then retry.";
    default:
      return unavailableMessage(mode);
  }
}

export function AuthView({
  health,
  healthState,
  checkingHealth,
  onRetryHealth,
  onAuthenticated,
}: AuthViewProps) {
  const [mode, setMode] = useState<AuthMode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [city, setCity] = useState<(typeof SUPPORTED_CITIES)[number]>("Bengaluru");
  const [diet, setDiet] = useState<Diet>("veg");
  const [allergens, setAllergens] = useState<string[]>([]);
  const [budget, setBudget] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const inFlightRef = useRef(false);
  const loginTabRef = useRef<HTMLButtonElement | null>(null);
  const signupTabRef = useRef<HTMLButtonElement | null>(null);
  const emailRef = useRef<HTMLInputElement | null>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);
  const budgetRef = useRef<HTMLInputElement | null>(null);
  const errorSummaryRef = useRef<HTMLDivElement | null>(null);

  const authReady = healthState === "ready";
  const availabilityNotice = getAvailabilityNotice(mode, healthState, health);
  const chatUnavailable = healthState === "ready" && health?.chat?.status === "unavailable";

  const availabilityAnnouncement =
    healthState === "checking"
      ? "Checking service availability."
      : !authReady
        ? "Sign-in and account creation are temporarily unavailable."
        : chatUnavailable
          ? "Account services are ready. AI chat is currently unavailable."
          : "Service is ready.";

  function selectMode(nextMode: AuthMode, focusTab = false) {
    if (mode === nextMode || submitting) return;
    setMode(nextMode);
    setShowPassword(false);
    setError(null);
    setFieldErrors({});
    if (focusTab) {
      (nextMode === "login" ? loginTabRef.current : signupTabRef.current)?.focus();
    }
  }

  function handleTabKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    const order: AuthMode[] = ["login", "signup"];
    const idx = order.indexOf(mode);
    let next: AuthMode | null = null;

    if (e.key === "ArrowRight") next = order[(idx + 1) % order.length];
    else if (e.key === "ArrowLeft") next = order[(idx - 1 + order.length) % order.length];
    else if (e.key === "Home") next = order[0];
    else if (e.key === "End") next = order[order.length - 1];

    if (next) {
      e.preventDefault();
      selectMode(next, true);
    }
  }

  function toggleAllergen(item: string) {
    setAllergens((prev) =>
      prev.includes(item) ? prev.filter((a) => a !== item) : [...prev, item],
    );
  }

  function validateForm(): FieldErrors {
    const next: FieldErrors = {};
    const trimmedEmail = email.trim();
    if (!trimmedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      next.email = "Enter a valid email address.";
    }
    if (mode === "signup") {
      if (password.length < 8) {
        next.password = password ? "Password is too short." : "Enter a password.";
      } else if (password.length > 128) {
        next.password = "Use 128 characters or fewer.";
      }
      const budgetError = budgetValidationError(budgetRef.current);
      if (budgetError) next.budget = budgetError;
    } else if (password.length === 0) {
      next.password = "Enter your password.";
    }
    return next;
  }

  function focusFirstInvalid(errors: FieldErrors) {
    if (errors.email) emailRef.current?.focus();
    else if (errors.password) passwordRef.current?.focus();
    else if (errors.budget) budgetRef.current?.focus();
    else errorSummaryRef.current?.focus();
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting || inFlightRef.current) return;

    const validation = validateForm();
    if (Object.keys(validation).length > 0) {
      setFieldErrors(validation);
      setError(null);
      requestAnimationFrame(() => focusFirstInvalid(validation));
      return;
    }

    if (!authReady) {
      setError(availabilityNotice ?? "Account service is temporarily unavailable.");
      requestAnimationFrame(() => errorSummaryRef.current?.focus());
      return;
    }

    inFlightRef.current = true;
    setFieldErrors({});
    setError(null);
    setSubmitting(true);

    try {
      if (mode === "login") {
        const res = await apiRequest<{ token: string; user: UserProfile }>("/api/auth/login", {
          method: "POST",
          body: JSON.stringify({ email, password }),
        });
        onAuthenticated(res.token, res.user);
      } else {
        const parsedBudget = budget.trim() ? Number(budget) : null;
        const res = await apiRequest<{ token: string; user: UserProfile }>("/api/auth/signup", {
          method: "POST",
          body: JSON.stringify({
            email,
            password,
            name: name.trim() || null,
            address: address.trim() || null,
            city,
            diet,
            allergens,
            budget: parsedBudget,
          }),
        });
        onAuthenticated(res.token, res.user);
      }
    } catch (err) {
      setError(err instanceof ApiError && err.status < 500 ? err.message : unavailableMessage(mode));
      requestAnimationFrame(() => errorSummaryRef.current?.focus());
    } finally {
      inFlightRef.current = false;
      setSubmitting(false);
    }
  }

  const dbPill =
    healthState === "checking"
      ? { label: "DB: Checking...", tone: "warn" }
      : healthState === "ready"
        ? { label: "DB: Ready", tone: "ok" }
        : healthState === "unreachable"
          ? { label: "DB: Unknown", tone: "warn" }
          : {
              label:
                health?.database.reason === "migrations_pending"
                  ? "DB: Setup pending"
                  : health?.database.reason === "not_configured"
                    ? "DB: Not configured"
                    : "DB: Unavailable",
              tone: "warn",
            };

  const apiPill =
    healthState === "checking"
      ? { label: "API: Checking...", tone: "warn" }
      : healthState === "unreachable"
        ? { label: "API: Unreachable", tone: "err" }
        : { label: "API: Online", tone: "ok" };

  const panelId = mode === "login" ? "auth-panel-login" : "auth-panel-signup";
  const activeTabId = mode === "login" ? "auth-tab-login" : "auth-tab-signup";
  const emailDescribedBy = fieldErrors.email ? "auth-email-error" : undefined;
  const passwordDescribedBy = [
    mode === "signup" ? "signup-password-hint" : null,
    fieldErrors.password ? "auth-password-error" : null,
  ]
    .filter(Boolean)
    .join(" ") || undefined;

  return (
    <main className="auth-shell">
      <div className={`auth-card ${mode === "signup" ? "is-signup" : "is-login"}`}>
        <div className="auth-head">
          <BrandMark />
          <div>
            <h1>Twiggy Genie</h1>
            <p className="auth-subtitle">
              Tell Genie what you like to eat. We’ll use your preferences when you order.
            </p>
          </div>
        </div>

        <div className="sr-only" role="status">{availabilityAnnouncement}</div>

        {!authReady && <div className="auth-status-strip">
          <span className={`pill ${apiPill.tone}`}>{apiPill.label}</span>
          <span className={`pill ${dbPill.tone}`}>{dbPill.label}</span>
          {health?.chat ? (
            <span className={`pill ${health.chat.status === "ready" ? "ok" : "warn"}`}>
              Chat: {health.chat.status === "ready" ? "Ready" : "Unavailable"}
            </span>
          ) : null}
        </div>}

        <div className="tabs" role="tablist" aria-label="Account access">
          <button
            ref={loginTabRef}
            id="auth-tab-login"
            type="button"
            role="tab"
            aria-disabled={submitting}
            tabIndex={mode === "login" ? 0 : -1}
            aria-selected={mode === "login"}
            aria-controls="auth-panel-login"
            className={mode === "login" ? "tab active" : "tab"}
            onClick={() => selectMode("login")}
            onKeyDown={handleTabKeyDown}
          >
            Log in
          </button>
          <button
            ref={signupTabRef}
            id="auth-tab-signup"
            type="button"
            role="tab"
            aria-disabled={submitting}
            tabIndex={mode === "signup" ? 0 : -1}
            aria-selected={mode === "signup"}
            aria-controls="auth-panel-signup"
            className={mode === "signup" ? "tab active" : "tab"}
            onClick={() => selectMode("signup")}
            onKeyDown={handleTabKeyDown}
          >
            Sign up
          </button>
        </div>

        <div
          key={mode === "login" ? "signup" : "login"}
          id={mode === "login" ? "auth-panel-signup" : "auth-panel-login"}
          role="tabpanel"
          aria-labelledby={mode === "login" ? "auth-tab-signup" : "auth-tab-login"}
          hidden
        />
        <div key={mode} id={panelId} role="tabpanel" aria-labelledby={activeTabId}>
          <form onSubmit={handleSubmit} className="auth-form" noValidate>
            {mode === "signup" ? (
              <p className="field-hint">
                Email, password, city and diet are required. City and diet are preselected.
              </p>
            ) : null}

            <div className={mode === "signup" ? "auth-row" : "auth-stack"}>
              <div>
                <label htmlFor="auth-email">Email</label>
                <input
                  ref={emailRef}
                  id="auth-email"
                  type="email"
                  required
                  autoComplete="email"
                  aria-invalid={Boolean(fieldErrors.email)}
                  aria-describedby={emailDescribedBy}
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (fieldErrors.email) setFieldErrors((p) => ({ ...p, email: undefined }));
                  }}
                  placeholder="asha@example.com"
                />
                {fieldErrors.email ? (
                  <span id="auth-email-error" className="field-error">
                    {fieldErrors.email}
                  </span>
                ) : null}
              </div>

              <div>
                <label htmlFor="auth-password">Password</label>
                <span className="password-field">
                  <input
                    ref={passwordRef}
                    id="auth-password"
                    type={showPassword ? "text" : "password"}
                    required
                    autoComplete={mode === "signup" ? "new-password" : "current-password"}
                    minLength={mode === "signup" ? 8 : 1}
                    maxLength={mode === "signup" ? 128 : undefined}
                    aria-invalid={Boolean(fieldErrors.password)}
                    aria-describedby={passwordDescribedBy}
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (fieldErrors.password) setFieldErrors((p) => ({ ...p, password: undefined }));
                    }}
                    placeholder={mode === "signup" ? "Create a password" : "Your password"}
                  />
                  <button
                    type="button"
                    className="password-toggle"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? "Hide password" : "Show password"}
                    aria-controls="auth-password"
                  >
                    {showPassword ? "Hide" : "Show"}
                  </button>
                </span>
                {mode === "signup" ? (
                  <span id="signup-password-hint" className="field-hint">
                    Use at least 8 characters.
                  </span>
                ) : null}
                {fieldErrors.password ? (
                  <span id="auth-password-error" className="field-error">
                    {fieldErrors.password}
                  </span>
                ) : null}
              </div>
            </div>

            {mode === "signup" ? (
              <>
                <div className="auth-row">
                  <div>
                    <label htmlFor="auth-name">
                      Name <span className="auth-opt">(optional)</span>
                    </label>
                    <input
                      id="auth-name"
                      type="text"
                      autoComplete="name"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="Asha"
                    />
                  </div>
                  <BudgetField
                    id="auth-budget"
                    inputRef={budgetRef}
                    value={budget}
                    error={fieldErrors.budget}
                    onChange={(value) => {
                      setBudget(value);
                      if (fieldErrors.budget) setFieldErrors((p) => ({ ...p, budget: undefined }));
                    }}
                  />
                </div>

                <div className="auth-row">
                  <div>
                    <label htmlFor="auth-city">City</label>
                    <select
                      id="auth-city"
                      required
                      value={city}
                      onChange={(e) => setCity(e.target.value as (typeof SUPPORTED_CITIES)[number])}
                    >
                      {SUPPORTED_CITIES.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="auth-diet">Diet</label>
                    <select
                      id="auth-diet"
                      required
                      value={diet}
                      onChange={(e) => setDiet(e.target.value as Diet)}
                    >
                      {DIET_OPTIONS.map((d) => (
                        <option key={d} value={d}>
                          {DIET_LABELS[d]}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="auth-address">
                  <label htmlFor="auth-address">
                    Delivery address <span className="auth-opt">(optional)</span>
                  </label>
                  <textarea
                    id="auth-address"
                    rows={2}
                    autoComplete="street-address"
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                    placeholder="Flat 4B, Example Residency, Example Road."
                  />
                </div>

                <AllergenPicker
                  idPrefix="signup"
                  legend="Food allergies (optional)"
                  selected={allergens}
                  onToggle={toggleAllergen}
                  hint={
                    diet === "veg" && allergens.includes("egg")
                      ? "Your egg allergy stays saved if you change your diet."
                      : undefined
                  }
                  hintId="signup-allergen-hint"
                />
              </>
            ) : null}

            {error ? (
              <div
                ref={errorSummaryRef}
                tabIndex={-1}
                className="alert err"
              >
                {error}
              </div>
            ) : null}

            {chatUnavailable ? (
              <div className="alert warn">
                AI chat is temporarily unavailable. You can still sign up, log in, and manage your account.
              </div>
            ) : null}

            {availabilityNotice ? (
              <div className="auth-availability-row">
                <div
                  id="auth-availability-reason"
                  className={`alert ${healthState === "checking" ? "warn" : "err"}`}
                >
                  {availabilityNotice}
                </div>
                {healthState === "unavailable" || healthState === "unreachable" ? (
                  <button
                    type="button"
                    className="btn ghost auth-retry-btn"
                    disabled={checkingHealth}
                    onClick={onRetryHealth}
                  >
                    {checkingHealth ? "Checking..." : "Retry"}
                  </button>
                ) : null}
              </div>
            ) : null}

            <div className="auth-submit-area">
              <span className="sr-only" role="status">
                {submitting ? (mode === "signup" ? "Creating account…" : "Signing in…") : ""}
              </span>
              <button
                type="submit"
                className="btn primary full"
                aria-disabled={submitting || !authReady}
                aria-describedby={availabilityNotice ? "auth-availability-reason" : undefined}
                disabled={submitting || !authReady}
              >
                {submitting
                  ? "Please wait..."
                  : healthState === "checking"
                    ? "Checking availability..."
                    : mode === "login"
                      ? "Log in"
                      : "Create account"}
              </button>
            </div>
          </form>
        </div>
      </div>
    </main>
  );
}

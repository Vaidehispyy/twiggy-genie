"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { AllergenPicker } from "@/components/AllergenPicker";
import { BudgetField, budgetValidationError } from "@/components/BudgetField";
import {
  DIET_LABELS,
  DIET_OPTIONS,
  SUPPORTED_CITIES,
  apiRequest,
  type Diet,
  type UserProfile,
} from "@/lib/api";

interface ProfileModalProps {
  token: string;
  user: UserProfile;
  onClose: () => void;
  onSaved: (user: UserProfile) => void;
}

export function ProfileModal({ token, user, onClose, onSaved }: ProfileModalProps) {
  const [name, setName] = useState(user.name ?? "");
  const [address, setAddress] = useState(user.address ?? "");
  const [city, setCity] = useState(user.city);
  const [diet, setDiet] = useState<Diet>(user.diet);
  const [allergens, setAllergens] = useState<string[]>(user.allergens);
  const [budget, setBudget] = useState(
    user.defaultBudgetRupees !== null ? String(user.defaultBudgetRupees) : "",
  );
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const errorRef = useRef<HTMLDivElement | null>(null);
  const budgetRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current!;
    // Let showModal choose the initial focus; React autoFocus runs while it is hidden.
    if (nameRef.current) nameRef.current.autofocus = true;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  function toggleAllergen(item: string) {
    setAllergens((prev) =>
      prev.includes(item) ? prev.filter((a) => a !== item) : [...prev, item],
    );
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setBudgetError(null);
    setError(null);

    const validationError = budgetValidationError(budgetRef.current);
    if (validationError) {
      setBudgetError(validationError);
      requestAnimationFrame(() => budgetRef.current?.focus());
      return;
    }

    setSaving(true);
    try {
      const parsedBudget = budget.trim() ? Number(budget) : null;
      const res = await apiRequest<{ user: UserProfile }>("/api/profile", {
        method: "PATCH",
        token,
        body: JSON.stringify({
          name: name.trim() || null,
          address: address.trim() || null,
          city,
          diet,
          allergens,
          budget: parsedBudget,
        }),
      });
      onSaved(res.user);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save profile");
      requestAnimationFrame(() => errorRef.current?.focus());
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="profile-dialog"
      aria-labelledby="profile-modal-title"
      onCancel={onClose}
    >
      <div className="modal-card">
        <div className="modal-head">
          <h2 id="profile-modal-title">Edit Profile</h2>
          <button type="button" className="btn ghost" onClick={onClose}>
            Close
          </button>
        </div>

        <form onSubmit={handleSave} className="form-grid" noValidate>
          <div className="form-row">
            <div>
              <label htmlFor="profile-name">
                Name <span className="auth-opt">(optional)</span>
              </label>
              <input
                ref={nameRef}
                id="profile-name"
                autoComplete="name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Asha"
              />
            </div>
            <BudgetField
              id="profile-budget"
              inputRef={budgetRef}
              value={budget}
              error={budgetError}
              onChange={(value) => {
                setBudget(value);
                if (budgetError) setBudgetError(null);
              }}
            />
          </div>

          <div className="form-row">
            <div>
              <label htmlFor="profile-city">City</label>
              <select id="profile-city" value={city} onChange={(e) => setCity(e.target.value)}>
                {SUPPORTED_CITIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="profile-diet">Diet</label>
              <select
                id="profile-diet"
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

          <div>
            <label htmlFor="profile-address">
              Delivery address <span className="auth-opt">(optional)</span>
            </label>
            <textarea
              id="profile-address"
              rows={3}
              autoComplete="street-address"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="Flat 4B, Example Residency, Example Road."
            />
          </div>

          <AllergenPicker
            idPrefix="profile"
            legend="Food allergies (optional)"
            selected={allergens}
            onToggle={toggleAllergen}
            hint={
              diet === "veg" && allergens.includes("egg")
                ? "Your egg allergy stays saved if you change your diet."
                : undefined
            }
            hintId="profile-allergen-hint"
          />

          {error ? (
            <div ref={errorRef} tabIndex={-1} className="alert err">
              {error}
            </div>
          ) : null}

          <div role="status" className="sr-only">{saving ? "Saving profile…" : ""}</div>
          <div className="modal-actions">
            <button type="button" className="btn ghost" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={saving}>
              {saving ? "Saving..." : "Save changes"}
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
}
